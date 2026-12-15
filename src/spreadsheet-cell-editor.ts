import type * as vscode from "vscode";
import { ApplyReview } from "./apply-review.js";
import { ExplorerError, isRecord, isWirePath } from "./protocol.js";
import { hasDirtySource, nativePath, resolveSourcePath } from "./source.js";
import type { MetadataTree, TreeEntry } from "./tree.js";

const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const maxTextBytes = 16 * 1024;

function address(value: string) {
  const match = /^R([1-9][0-9]{0,9})C([1-9][0-9]{0,9})$/i.exec(value.trim());
  if (!match) return;
  const row = Number(match[1]) - 1, column = Number(match[2]) - 1;
  if (row > 0xffffffff || column > 0xffffffff) return;
  return { row, column };
}

type Address = { row: number; column: number; language: string };
type Cursor = { snapshot: string; after: Address };
type Translate = (ru: string, en: string) => string;
type Request = (method: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
type CellPick =
  | { choice: "cell"; label: string; description: string; cell: Address }
  | { choice: "next" | "manual"; label: string; alwaysShow: true };

function wireAddress(value: unknown): value is Address {
  const validIndex = (index: unknown) => typeof index === "number" && Number.isInteger(index) && index >= 0 && index <= 0xffffffff;
  return isRecord(value) && validIndex(value.row) && validIndex(value.column)
    && typeof value.language === "string" && /^[A-Za-z0-9_-]{2,32}$/.test(value.language);
}
const compare = (left: Address, right: Address) => left.row - right.row || left.column - right.column
  || (left.language < right.language ? -1 : left.language === right.language ? 0 : 1);
const formatAddress = (cell: Address) => `R${cell.row + 1}C${cell.column + 1} · ${cell.language}`;

export function isDocumentSpreadsheetCellTarget(entry: TreeEntry): boolean {
  return entry.node.metadataKind === "template" && entry.node.id.kind === "object"
    && /^document:[^/]+\/template:[^/]+$/.test(entry.node.id.objectId);
}

export function isReportSpreadsheetCellTarget(entry: TreeEntry): boolean {
  return entry.node.metadataKind === "template" && entry.node.id.kind === "object"
    && /^report:[^/]+\/template:[^/]+$/.test(entry.node.id.objectId);
}

export function isDataProcessorSpreadsheetCellTarget(entry: TreeEntry): boolean {
  return entry.node.metadataKind === "template" && entry.node.id.kind === "object"
    && /^data-processor:[^/]+\/template:[^/]+$/.test(entry.node.id.objectId);
}

export function isExternalTemplateTarget(entry: TreeEntry): boolean {
  return (entry.project.info.type === "processing" && isDataProcessorSpreadsheetCellTarget(entry))
    || (entry.project.info.type === "report" && isReportSpreadsheetCellTarget(entry));
}

export class SpreadsheetCellEditor {
  private active = false;
  private revision = 0;
  private readonly review: ApplyReview;
  constructor(private readonly api: typeof vscode, private readonly readOnly: (uri: vscode.Uri) => boolean) {
    this.review = new ApplyReview(api);
  }

  stale(): void { this.revision++; this.review.dispose(); }
  dispose(): void { this.stale(); }

  async run(tree: MetadataTree, entry: TreeEntry, current: () => boolean, locale: "ru-RU" | "en-US", listing = false): Promise<void> {
    const nested = isDocumentSpreadsheetCellTarget(entry) || isReportSpreadsheetCellTarget(entry) || isDataProcessorSpreadsheetCellTarget(entry);
    const external = isExternalTemplateTarget(entry);
    if (this.active || !this.api.workspace.isTrusted || (!external && entry.project.info.type !== "configuration")
      || (!nested && entry.node.metadataKind !== "common-template") || entry.node.id.kind !== "object") return;
    this.active = true;
    const t = (ru: string, en: string) => locale === "ru-RU" ? ru : en;
    const title = t("Изменить текст ячейки табличного макета", "Edit spreadsheet cell text");
    const revision = this.revision;
    const check = () => {
      if (!current() || !this.api.workspace.isTrusted || this.revision !== revision)
        throw new ExplorerError("cancelled");
    };
    const prefix = external ? "metadata/externalSpreadsheetCell" : "metadata/spreadsheetCell";
    const request = (suffix: string, args: Record<string, unknown>) => tree.request(entry.project, prefix + suffix, args);
    let writing = false;
    try {
      check();
      const objectId = entry.node.id.objectId;
      const selection = listing ? await this.pickCell(request, objectId, title, t, check) : { kind: "manual" as const };
      if (!selection) return;
      const cell = selection.kind === "cell" ? selection.cell : await this.manualAddress(title, t, check);
      if (!cell) return;
      const target = { objectId: entry.node.id.objectId, cell };
      const info = await request("", target);
      check();
      if (!digest(info.snapshot) || typeof info.text !== "string" || typeof info.writable !== "boolean"
        || !Array.isArray(info.paths) || info.paths.length !== (nested && !external ? 4 : 3) || !info.paths.every(isWirePath)
        || Buffer.byteLength(info.text) > maxTextBytes) throw new ExplorerError("protocolInvalid");
      if (selection.kind === "cell" && info.snapshot !== selection.snapshot)
        throw new ExplorerError("requestFailed", "spreadsheet_listing_stale");
      if (!info.writable) throw new ExplorerError("requestFailed", "property_read_only");
      if (/[\r\n\t]/.test(info.text)) {
        void this.api.window.showInformationMessage(t("Многострочный текст или текст с табуляцией можно изменить через ESKA CLI.",
          "Use ESKA CLI to edit multiline cell text or text containing tabs."));
        return;
      }
      const paths = info.paths.map(path => resolveSourcePath(entry.project.info.sourcePath, path));
      const payload = paths[2];
      if (!payload) throw new ExplorerError("protocolInvalid");
      const guard = async () => {
        check();
        if (this.readOnly(this.api.Uri.file(payload))) throw new ExplorerError("requestFailed", "property_read_only");
        if (await hasDirtySource(paths, this.api.workspace.textDocuments)) throw new ExplorerError("requestFailed", "template_dirty");
        check();
      };
      await guard();
      const text = await this.api.window.showInputBox({
        title, prompt: t("Текст ячейки", "Cell text"), value: info.text, ignoreFocusOut: true,
        validateInput: value => Buffer.byteLength(value) <= maxTextBytes ? undefined : t("Текст слишком длинный.", "The text is too long."),
      });
      check();
      if (text === undefined || text === info.text) return;
      if (Buffer.byteLength(text) > maxTextBytes || /[\r\n\t]/.test(text)) throw new ExplorerError("protocolInvalid");
      await guard();
      const args = { ...target, snapshot: info.snapshot, text };
      const plan = await request("Preview", args);
      check();
      const relative = info.paths[2];
      if (!relative || plan.changed !== true || plan.snapshot !== info.snapshot || plan.before !== info.text
        || plan.after !== text || !digest(plan.outputSnapshot) || !digest(plan.resultSnapshot)
        || !Array.isArray(plan.paths) || plan.paths.length !== 1 || !isWirePath(plan.paths[0])
        || nativePath(plan.paths[0]) !== nativePath(relative)) throw new ExplorerError("protocolInvalid");
      await guard();
      const detail = [
        formatAddress(cell), nativePath(relative),
        "", t("Было", "Before"), info.text, "", t("Стало", "After"), text, "",
        t("Меняется только текст выбранной ячейки.", "Only the selected cell text will change."),
      ].join("\n");
      if (!await this.review.show(title, detail, t("Применить", "Apply"), t("Отмена", "Cancel"))) return;
      await guard();
      writing = true;
      const result = await request("Apply", { ...args, outputSnapshot: plan.outputSnapshot });
      if (result.changed !== true || result.outputSnapshot !== plan.outputSnapshot || result.resultSnapshot !== plan.resultSnapshot)
        throw new ExplorerError("protocolInvalid");
      if (current() && this.revision === revision) void this.api.window.showInformationMessage(t("Текст ячейки сохранён.", "Cell text saved."));
    } catch (problem) {
      if (problem instanceof ExplorerError && ["cancelled", "obsolete"].includes(problem.code) && !writing) return;
      const code = problem instanceof ExplorerError ? problem.domain ?? problem.code : undefined;
      const reason = problem instanceof ExplorerError && isRecord(problem.details) ? problem.details.reason : undefined;
      const notice = reason === "unsupported_spreadsheet_cell"
        ? t("Нет существующего обычного текста на этом языке, либо адрес внутри объединения.", "No existing plain text in that language, or the address is inside a merged cell.")
        : reason === "unsupported_type" || reason === "unsupported_layout" || reason === "unsupported_version"
        ? external
          ? t("Нужен табличный макет внешнего объекта в XML 2.20, 2.21 или 2.22 с совпадающими дескрипторами.", "External spreadsheets require matching Designer XML 2.20, 2.21, or 2.22 descriptors.")
          : t("Нужен табличный макет в поддерживаемой версии XML с совпадающими дескрипторами.", "Spreadsheets require a supported Designer XML version and matching descriptors.")
        : code === "spreadsheet_listing_stale"
        ? t("Макет изменился после загрузки списка. Открой список заново.", "The template changed after listing. Open the list again.")
        : code === "template_dirty"
        ? t("Сохрани открытые файлы макета, владельца и конфигурации и повтори.", "Save the open template, owner and configuration files, then try again.")
        : code === "property_read_only"
        ? t("Макет доступен только для чтения.", "The template is read-only.")
        : writing
        ? t("Не удалось подтвердить запись. Проверь текущее содержимое перед повтором.", "Write could not be confirmed. Check the current content before trying again.")
        : t("Не удалось подготовить правку ячейки.", "Could not prepare the cell edit.");
      void this.api.window.showErrorMessage(notice);
    } finally { this.active = false; }
  }
  private async manualAddress(title: string, t: Translate, check: () => void): Promise<Address | undefined> {
    const position = await this.api.window.showInputBox({
      title,
      prompt: t("Строка и столбец, считая с 1", "Row and column, starting at 1"),
      placeHolder: "R5C6",
      ignoreFocusOut: true,
      validateInput: value => address(value) ? undefined : t("Укажи адрес в формате R5C6.", "Enter an address such as R5C6."),
    });
    check();
    const coords = position === undefined ? undefined : address(position);
    if (!coords) return;
    const language = await this.api.window.showInputBox({
      title, prompt: t("Код существующего языка текста ячейки", "Existing cell text language code"),
      value: "ru", ignoreFocusOut: true,
      validateInput: value => /^[A-Za-z0-9_-]{2,32}$/.test(value) ? undefined : t("Укажи код языка, например ru.", "Enter a language code, such as ru."),
    });
    check();
    if (!language || !/^[A-Za-z0-9_-]{2,32}$/.test(language)) return;
    return { ...coords, language };
  }

  private async pickCell(request: Request, objectId: string, title: string, t: Translate, check: () => void):
    Promise<{ kind: "cell"; cell: Address; snapshot: string } | { kind: "manual" } | undefined> {
    let cursor: Cursor | undefined;
    while (true) {
      let page: Record<string, unknown>;
      try {
        page = await request("s", { objectId, ...(cursor && { cursor }) });
      } catch (problem) {
        check();
        if (problem instanceof ExplorerError && isRecord(problem.details)
          && problem.details.reason === "spreadsheet_listing_too_complex") {
          void this.api.window.showInformationMessage(t("Список слишком сложный. Можно указать адрес ячейки.", "The list is too complex. You can enter a cell address."));
          return { kind: "manual" };
        }
        throw problem;
      }
      check();
      if (!digest(page.snapshot) || typeof page.writable !== "boolean" || !Array.isArray(page.items) || page.items.length > 32)
        throw new ExplorerError("protocolInvalid");
      if (!page.writable) throw new ExplorerError("requestFailed", "property_read_only");
      if (cursor && cursor.snapshot !== page.snapshot) throw new ExplorerError("requestFailed", "spreadsheet_listing_stale");
      let last = cursor?.after;
      const picks: CellPick[] = [];
      for (const item of page.items) {
        if (!isRecord(item) || !wireAddress(item.address) || typeof item.excerpt !== "string"
          || [...item.excerpt].length > 97 || /[\r\n\t]/.test(item.excerpt)
          || (last && compare(last, item.address) >= 0)) throw new ExplorerError("protocolInvalid");
        last = item.address;
        picks.push({ choice: "cell", cell: last, label: formatAddress(last),
          description: item.excerpt || t("(пустой текст)", "(empty text)") });
      }
      const next = page.next;
      if (next !== null) {
        if (!isRecord(next) || next.snapshot !== page.snapshot || !wireAddress(next.after)
          || page.items.length !== 32 || !last || compare(last, next.after) !== 0)
          throw new ExplorerError("protocolInvalid");
        picks.push({ choice: "next", alwaysShow: true, label: t("Следующие ячейки…", "Next cells…") });
      }
      picks.push({ choice: "manual", alwaysShow: true, label: t("Указать адрес вручную…", "Enter address manually…") });
      const selected = await this.api.window.showQuickPick(picks, {
        title, placeHolder: page.items.length
          ? t("Поиск по адресу или тексту на этой странице", "Filter by address or text on this page")
          : t("Однострочных ячеек нет", "No single-line cells available"),
        matchOnDescription: true, ignoreFocusOut: true,
      });
      check();
      if (!selected) return;
      if (selected.choice === "manual") return { kind: "manual" };
      if (selected.choice === "cell") return { kind: "cell", cell: selected.cell, snapshot: page.snapshot };
      if (!isRecord(next) || !last) throw new ExplorerError("protocolInvalid");
      cursor = { snapshot: page.snapshot, after: last };
    }
  }

}
