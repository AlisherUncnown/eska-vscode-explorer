import type * as vscode from "vscode";
import { ApplyReview } from "./apply-review.js";
import { ExplorerError, isRecord, isWirePath } from "./protocol.js";
import { hasDirtySource, resolveSourcePath } from "./source.js";
import type { MetadataTree, TreeEntry } from "./tree.js";

type Language = "ru-RU" | "en-US";
type Element = { owner: string; name: string; primitive: string; lowerBound: number; upperBound: number; nillable: boolean };
type Operation = { op: "add-object"; name: string } | { op: "add-value" | "set-value-base"; name: string; base: string }
  | { op: "add-element" | "set-element"; element: Element };

const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const bound = (value: unknown, min: number, max = 2147483647): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

function preview(value: Record<string, unknown>) {
  if (typeof value.changed !== "boolean" || !hash(value.outputSnapshot) || !Array.isArray(value.replacements)
    || !value.replacements.every(item => isRecord(item) && bound(item.start, 0) && bound(item.end, item.start) && typeof item.before === "string" && typeof item.text === "string")
    || value.changed !== (value.replacements.length > 0)) throw new ExplorerError("protocolInvalid");
  return { changed: value.changed, outputSnapshot: value.outputSnapshot,
    snippets: value.replacements.flatMap(item => [item.before ? `− ${item.before.trim()}` : "", item.text ? `+ ${item.text.trim()}` : ""].filter(Boolean)) };
}

/** The editor collects a typed intent, shows the Rust preview and never writes XML. */
export class XdtoEditor {
  private readonly review: ApplyReview;
  private active: vscode.CancellationTokenSource | undefined;

  constructor(private readonly api: typeof vscode, private readonly readOnly: (uri: vscode.Uri) => boolean) {
    this.review = new ApplyReview(api);
  }

  stale(): void { this.active?.cancel(); this.review.dispose(); }
  dispose(): void { this.stale(); }

  async run(tree: MetadataTree, entry: TreeEntry, current: () => boolean, language: Language): Promise<void> {
    if (this.active || entry.node.id.kind !== "object" || entry.node.metadataKind !== "xdto-package"
      || !this.api.workspace.isTrusted) return;
    const tokenSource = new this.api.CancellationTokenSource();
    this.active = tokenSource;
    const token = tokenSource.token;
    const t = (ru: string, en: string) => language === "ru-RU" ? ru : en;
    const check = () => {
      if (token.isCancellationRequested || !current() || !this.api.workspace.isTrusted) throw new ExplorerError("cancelled");
    };
    const title = t("Типы и свойства XDTO", "XDTO types and elements");
    const pick = <T extends vscode.QuickPickItem>(items: readonly T[], placeHolder?: string) =>
      this.api.window.showQuickPick(items, { title, ...(placeHolder === undefined ? {} : {placeHolder}), ignoreFocusOut: true, matchOnDescription: true }, token);
    const input = (prompt: string, value?: string, validateInput?: (value: string) => string | undefined) =>
      this.api.window.showInputBox({ title, prompt, ...(value === undefined ? {} : {value}), ...(validateInput ? {validateInput} : {}), ignoreFocusOut: true }, token);
    const objectId = entry.node.id.objectId;
    let writing = false;
    try {
      check();
      const model = await tree.request(entry.project, "metadata/xdtoTypes", { objectId });
      check();
      if (typeof model.writable !== "boolean" || typeof model.namespace !== "string" || !hash(model.snapshot)
        || !Array.isArray(model.paths) || model.paths.length !== 3 || !model.paths.every(isWirePath)
        || !Array.isArray(model.availableBases) || !model.availableBases.every(base => typeof base === "string")
        || !Array.isArray(model.types) || !model.types.every(type => isRecord(type) && typeof type.name === "string"
          && ["object", "value"].includes(String(type.kind)) && Array.isArray(type.properties))) throw new ExplorerError("protocolInvalid");
      const paths = model.paths.map(path => resolveSourcePath(entry.project.info.sourcePath, path));
      const payload = paths[2]!;
      const guard = async () => {
        check();
        if (await hasDirtySource(paths, this.api.workspace.textDocuments)) throw new ExplorerError("requestFailed", "dirty");
        check();
        if (!model.writable || this.readOnly(this.api.Uri.file(payload))) throw new ExplorerError("requestFailed", "read_only");
      };
      const types = model.types as Record<string, unknown>[];
      const first = await pick([
        ...(model.writable ? [
          { label: t("Добавить объектный тип", "Add object type"), key: "add-object" as const },
          { label: t("Добавить простой тип", "Add value type"), key: "add-value" as const },
        ] : []),
        ...types.map(type => ({ label: String(type.name), description: type.kind === "object"
          ? t("Объектный тип", "Object type") : String(type.base ?? t("Простой тип", "Value type")), key: "type" as const, type })),
      ], model.namespace);
      check();
      if (!first) return;
      const base = async (initial?: string): Promise<string | undefined> => {
        const choices = [...model.availableBases as string[]];
        if (initial && choices.includes(initial)) choices.splice(0, 0, ...choices.splice(choices.indexOf(initial), 1));
        return (await pick(choices.map(label => ({ label, description: label === initial ? t("Текущий", "Current") : "" })),
          t("Тип XML Schema", "XML Schema type")))?.label;
      };
      const required = (value: string) => !value.trim() ? t("Введите имя", "Enter a name") : undefined;
      let operation: Operation;
      if (first.key !== "type") {
        await guard();
        const name = (await input(t("Имя типа", "Type name"), undefined, required))?.trim();
        if (!name) return;
        if (first.key === "add-object") operation = { op: first.key, name };
        else {
          const selected = await base();
          if (!selected) return;
          operation = { op: first.key, name, base: selected };
        }
      } else if (first.type.kind === "value") {
        if (!model.writable || first.type.baseEditable !== true) {
          void this.api.window.showInformationMessage(t("Базовый тип доступен только для просмотра.", "The base type is read-only."));
          return;
        }
        await guard();
        const selected = await base(typeof first.type.base === "string" ? first.type.base : undefined);
        if (!selected) return;
        operation = { op: "set-value-base", name: first.label, base: selected };
      } else {
        const items = (first.type.properties as unknown[]).filter(isRecord);
        const choice = await pick([
          ...(model.writable && first.type.canAddElement === true ? [{ label: t("Добавить элемент", "Add element"), action: "add" as const }] : []),
          ...items.map(property => ({ label: String(property.name ?? property.reference ?? "?"),
            description: [property.typeName, property.form, property.editable === true && model.writable ? undefined
              : t("Только просмотр", "Read-only")].filter(Boolean).join(" · "),
            action: "property" as const, property })),
        ], first.label);
        check();
        if (!choice || choice.action === "property" && (choice.property.editable !== true || !model.writable)) return;
        await guard();
        const original = choice.action === "property" ? choice.property : undefined;
        const name = original ? (typeof original.name === "string" ? original.name : undefined)
          : (await input(t("Имя элемента", "Element name"), undefined, required))?.trim();
        if (!name) return;
        const primitive = await base(typeof original?.typeName === "string" ? original.typeName : undefined);
        if (!primitive) return;
        const readBound = async (label: string, value: string, min: number, lower?: number) => {
          const valid = (text: string) => /^-?[0-9]+$/.test(text) && bound(Number(text), min, lower === undefined ? 4294967295 : 2147483647)
            && (lower === undefined || Number(text) === -1 || Number(text) >= lower);
          const text = await input(label, value, value => valid(value) ? undefined
            : t("Некорректная кратность", "Invalid multiplicity"));
          return text !== undefined && valid(text) ? Number(text) : undefined;
        };
        const lowerBound = await readBound(t("Минимум повторов (0 = необязательно)", "Minimum occurrences (0 = optional)"),
          String(original?.lowerBound ?? 0), 0);
        if (lowerBound === undefined) return;
        const upperBound = await readBound(t("Максимум повторов (−1 = без ограничения)", "Maximum occurrences (-1 = unlimited)"),
          String(original?.upperBound ?? Math.max(1, lowerBound)), -1, lowerBound);
        if (upperBound === undefined) return;
        const nil = (await pick([original?.nillable === true, original?.nillable !== true].map(value => ({
          label: value ? t("Разрешить nil", "Allow nil") : t("Запретить nil", "Disallow nil"), value,
        })), t("Явное пустое значение", "Explicit nil value")))?.value;
        if (nil === undefined) return;
        operation = { op: original ? "set-element" : "add-element",
          element: { owner: first.label, name, primitive, lowerBound, upperBound, nillable: nil } };
      }
      await guard();
      const request = { objectId, snapshot: model.snapshot, operation };
      const proposed = preview(await tree.request(entry.project, "metadata/previewXdtoEdit", request));
      check();
      if (!proposed.changed) {
        void this.api.window.showInformationMessage(t("Изменений нет.", "No changes."));
        return;
      }
      const target = "element" in operation ? [operation.element.owner, operation.element.name].join(" → ") : operation.name;
      if (!await this.review.show(title, [model.namespace, target, "", t("Изменения XML:", "XML changes:"), ...proposed.snippets].join("\n"),
        t("Применить", "Apply"), t("Отмена", "Cancel"))) return;
      await guard();
      writing = true;
      const applied = preview(await tree.request(entry.project, "metadata/applyXdtoEdit", { ...request, outputSnapshot: proposed.outputSnapshot }));
      if (!applied.changed || applied.outputSnapshot !== proposed.outputSnapshot) throw new ExplorerError("protocolInvalid");
      if (current()) void this.api.window.showInformationMessage(t("Пакет XDTO обновлён.", "XDTO package updated."));
    } catch (problem) {
      if (problem instanceof ExplorerError && ["cancelled", "obsolete"].includes(problem.code) && !writing) return;
      const domain = problem instanceof ExplorerError ? problem.domain : undefined;
      const text = domain === "dirty" ? t("Сохраните открытые исходники пакета XDTO перед изменением.", "Save the open XDTO sources before editing.")
        : domain === "read_only" || domain === "property_read_only" ? t("Пакет доступен только для чтения.", "The package is read-only.")
        : writing ? t("Сохранение не подтверждено. Откройте пакет заново и проверьте результат.", "Save not confirmed. Reopen the package and check the result.")
        : t("Не удалось подготовить изменение XDTO.", "Could not prepare the XDTO edit.");
      if (current()) void this.api.window.showErrorMessage(text);
    } finally {
      this.active = undefined;
      tokenSource.dispose();
    }
  }
}
