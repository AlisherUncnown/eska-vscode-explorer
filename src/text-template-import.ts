import type * as vscode from "vscode";
import { basename } from "node:path";
import { ApplyReview } from "./apply-review.js";
import { resourceDigest, selectedBytes, transferResource } from "./local-resource-import.js";
import { ExplorerError, isRecord, isToken, isWirePath } from "./protocol.js";
import { existingSource, hasDirtySource, nativePath, resolveSourcePath } from "./source.js";
import { textTemplateExcerpts } from "./text-template-preview.js";
import type { MetadataTree, TreeEntry } from "./tree.js";
import type { WsImportLimits } from "./ws-import-protocol.js";

type Language = "ru-RU" | "en-US";
type T = (ru: string, en: string) => string;
type Mode = "create" | "replace";
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const eol = { cr: "CR", lf: "LF", crLf: "CRLF" } as const;

function templateFacts(value: unknown, bytes: Buffer, t: T): string {
  if (!isRecord(value) || value.byteLength !== bytes.length || value.snapshot !== resourceDigest(bytes)
    || typeof value.bom !== "boolean" || !isRecord(value.lineEndings)) throw new ExplorerError("protocolInvalid");
  const { lf, crLf, cr, finalEol } = value.lineEndings;
  if (!count(lf) || !count(crLf) || !count(cr) || lf + 2 * crLf + cr > bytes.length
    || !(finalEol === "none" || finalEol === "cr" || finalEol === "lf" || finalEol === "crLf"))
    throw new ExplorerError("protocolInvalid");
  const last = finalEol === "none" ? t("нет", "none") : eol[finalEol];
  return [
    t("Байты: ", "Bytes: ") + value.byteLength,
    t("BOM: ", "BOM: ") + (value.bom ? t("есть", "present") : t("нет", "none")),
    "LF: " + lf + " · CRLF: " + crLf + " · CR: " + cr,
    t("Перевод строки в конце: ", "Final line ending: ") + last,
  ].join("\n");
}

export class TextTemplateEditor {
  private active = false;
  private revision = 0;
  private readonly review: ApplyReview;
  constructor(private readonly api: typeof vscode, private readonly readOnly: (uri: vscode.Uri) => boolean) {
    this.review = new ApplyReview(api);
  }

  stale(): void { this.revision++; this.review.dispose(); }
  dispose(): void { this.stale(); }

  async run(tree: MetadataTree, entry: TreeEntry, mode: Mode, limits: WsImportLimits, current: () => boolean, language: Language): Promise<void> {
    const node = entry.node;
    if (this.active || !this.api.workspace.isTrusted || entry.project.info.type !== "configuration" || node.id.kind !== "object"
      || (mode === "create" ? node.parent !== null : node.metadataKind !== "common-template")) return;
    this.active = true;
    const t: T = (ru, en) => language === "ru-RU" ? ru : en;
    const revision = this.revision, root = entry.project.info.sourcePath;
    const title = mode === "create" ? t("Создать общий текстовый макет", "Create common text template")
      : t("Заменить содержимое текстового макета", "Replace text template contents");
    const check = () => {
      if (!current() || !this.api.workspace.isTrusted || this.revision !== revision) throw new ExplorerError("cancelled");
    };
    const request = (method: string, args: Record<string, unknown> = {}) => tree.request(entry.project, method, args);
    const upload = (action: string, args: Record<string, unknown>) => request("metadata/textTemplateImport" + action, args);
    let paths: string[] = [], targets: string[] = [], listed: string[] = [];
    let uploadId: string | undefined, writing = false;
    const guard = async (input?: string) => {
      check();
      if (targets.some(path => this.readOnly(this.api.Uri.file(path)))) throw new ExplorerError("requestFailed", "property_read_only");
      if (await hasDirtySource(input ? [...paths, input] : paths, this.api.workspace.textDocuments))
        throw new ExplorerError("requestFailed", "template_dirty");
      check();
    };
    try {
      check();
      let destination: Record<string, string>, old: Buffer | undefined;
      if (mode === "create") {
        const name = (await this.api.window.showInputBox({ title, prompt: t("Имя макета в конфигурации 1С", "Template name in the 1C configuration"), ignoreFocusOut: true }))?.trim();
        check();
        if (!name) return;
        destination = { name };
      } else {
        const objectId = node.id.objectId;
        const model = await request("metadata/commonTextTemplate", { objectId });
        check();
        if (!hash(model.snapshot) || typeof model.writable !== "boolean" || !Array.isArray(model.paths)
          || model.paths.length !== 3 || !model.paths.every(isWirePath)) throw new ExplorerError("protocolInvalid");
        if (!model.writable) throw new ExplorerError("requestFailed", "property_read_only");
        paths = model.paths.map(path => resolveSourcePath(root, path));
        const payloadPath = model.paths[2];
        if (!payloadPath) throw new ExplorerError("protocolInvalid");
        const payload = await existingSource(root, payloadPath);
        targets = [payload];
        await guard();
        old = await selectedBytes(payload, limits.maxBytes);
        templateFacts(model.text, old, t);
        destination = { objectId, snapshot: model.snapshot };
      }
      const selected = (await this.api.window.showOpenDialog({ title, openLabel: t("Выбрать текстовый файл", "Choose text file"),
        canSelectFiles: true, canSelectFolders: false, canSelectMany: false, filters: { "UTF-8": ["txt"] } }))?.[0];
      check();
      if (!selected) return;
      if (selected.scheme !== "file") throw new ExplorerError("requestFailed", "resource_file");
      await guard(selected.fsPath);
      const candidate = await selectedBytes(selected.fsPath, limits.maxBytes);
      check();
      const digest = resourceDigest(candidate);
      const begun = await upload("Begin", { ...destination, bytes: candidate.length, digest });
      if (!isToken(begun.uploadId) || begun.uploadId === "0") throw new ExplorerError("protocolInvalid");
      uploadId = begun.uploadId;
      await transferResource(request, "metadata/textTemplateImportChunk", uploadId, candidate, limits, check);
      const preview = await upload("Preview", { uploadId });
      check();
      if (!hash(preview.outputSnapshot) || typeof preview.changed !== "boolean") throw new ExplorerError("protocolInvalid");
      if (mode === "create") {
        if (typeof preview.objectId !== "string" || !preview.changed || !Array.isArray(preview.paths)
          || preview.paths.length !== 3 || !preview.paths.every(isWirePath)) throw new ExplorerError("protocolInvalid");
        paths = preview.paths.map(path => resolveSourcePath(root, path));
        targets = paths;
        listed = preview.paths.map(nativePath);
      } else if (preview.snapshot !== destination.snapshot || !hash(preview.resultSnapshot) || !old) throw new ExplorerError("protocolInvalid");
      const summary = templateFacts(preview.after, candidate, t);
      if (!preview.changed) {
        if (!old || !old.equals(candidate)) throw new ExplorerError("protocolInvalid");
        void this.api.window.showInformationMessage(t("Байты макета уже совпадают с выбранным файлом.", "Template bytes already match the selected file."));
        return;
      }
      await guard(selected.fsPath);
      const excerpts = textTemplateExcerpts(old, candidate);
      const before = !old || !excerpts.before ? "" : [
        versionSummary(t("До", "Before"), templateFacts(preview.before, old, t), excerpts.before, t), "",
      ].join("\n\n");
      const detail = [
        mode === "create" ? destination.name : destination.objectId,
        basename(selected.fsPath),
        ...listed,
        "",
        before + versionSummary(t("После", "After"), summary, excerpts.after, t),
      ].join("\n");
      if (!await this.review.show(title, detail, mode === "create" ? t("Создать", "Create") : t("Заменить", "Replace"),
        t("Отмена", "Cancel"))) return;
      await guard(selected.fsPath);
      if (resourceDigest(await selectedBytes(selected.fsPath, limits.maxBytes)) !== digest) throw new ExplorerError("sourceChanged");
      await guard(selected.fsPath);
      writing = true;
      const saved = await upload("Apply", { uploadId, outputSnapshot: preview.outputSnapshot });
      if (saved.changed !== true || saved.outputSnapshot !== preview.outputSnapshot
        || (mode === "create" ? saved.objectId !== preview.objectId : saved.resultSnapshot !== preview.resultSnapshot))
        throw new ExplorerError("protocolInvalid");
      if (current()) void this.api.window.showInformationMessage(mode === "create"
        ? t("Текстовый макет создан.", "Text template created.") : t("Содержимое макета заменено.", "Template contents replaced."));
    } catch (problem) {
      if (problem instanceof ExplorerError && ["cancelled", "obsolete"].includes(problem.code) && !writing) return;
      const code = problem instanceof ExplorerError ? problem.domain ?? problem.code : undefined;
      const reason = problem instanceof ExplorerError && isRecord(problem.details) ? problem.details.reason : undefined;
      const notice = reason === "unsupported_type" || reason === "unsupported_layout"
        ? t("Поддерживается общий текстовый макет с одним файлом содержимого.", "Only a common text template with a single payload is supported.")
        : reason === "unsupported_version" ? t("Нужна выгрузка XML 2.20 или 2.22.", "An XML 2.20 or 2.22 export is required.")
        : code === "creation_collision" ? t("Макет с таким именем уже существует или его папка занята.", "A template with this name exists or its folder is occupied.")
        : code === "creation_invalid_name" ? t("Укажи допустимое имя объекта 1С.", "Enter a valid 1C object name.")
        : reason === "invalid_text" || code === "resource_empty" ? t("Нужен непустой текст UTF-8 без нулевых символов.", "Choose non-empty UTF-8 text without NUL characters.")
        : code === "resource_size" || reason === "too_large" ? t("Текстовый файл слишком большой.", "The text file exceeds the size limit.")
        : code === "template_dirty" ? t("Сохрани исходники и выбранный файл перед записью.", "Save the sources and selected file before applying.")
        : code === "property_read_only" ? t("Макет доступен только для чтения.", "The template is read-only.")
        : code === "template_upload_stale" || code === "property_conflict" || code === "sourceChanged" ? t("Файл изменился. Повтори предпросмотр.", "A file has changed. Preview the operation again.")
        : writing ? t("Запись не подтверждена. Обнови дерево и проверь макет.", "Write not confirmed. Refresh the tree and check the template.")
        : t("Не удалось подготовить текстовый макет.", "Could not prepare the text template.");
      if (current()) void this.api.window.showErrorMessage(notice);
    } finally {
      if (uploadId && current()) await upload("Close", { uploadId }).catch(() => undefined);
      this.active = false;
    }
  }
}

function versionSummary(label: string, info: string, excerpt: ReturnType<typeof textTemplateExcerpts>["after"], t: T): string {
  const { text, start, end, size } = excerpt;
  const note = start === 0 && end === size ? "" : t(
    `[Фрагмент: байты ${start + 1}–${end} из ${size} без BOM. Остальной текст не показан.]`,
    `[Excerpt: bytes ${start + 1}–${end} of ${size} excluding BOM. The rest is not shown.]`,
  );
  return [label, info, "", ...note ? [note] : [], text].join("\n");
}
