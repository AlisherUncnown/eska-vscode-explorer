import type * as vscode from "vscode";
import { ExplorerError, isWirePath, projectEnabled, type WirePath } from "./protocol.js";
import { hasDirtySource, resolveSourcePath, sourceKey } from "./source.js";
import type { MetadataTree, TreeEntry } from "./tree.js";

type Language = "ru-RU" | "en-US";
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const rgb = (value: unknown): value is string => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
const wirePaths = (value: unknown): value is WirePath[] => Array.isArray(value) && value.length <= 8 && value.every(isWirePath);

export function styleColorOverrideTarget(entry: TreeEntry): boolean {
  return entry.project.info.type === "extension" && projectEnabled(entry.project.info)
    && entry.node.id.kind === "object" && !!entry.node.parent && entry.node.metadataKind === "style";
}

/** Use the project's declared StyleItem collection, without guessing opaque IDs or reading unrelated subtrees. */
async function styleItems(tree: MetadataTree, entry: TreeEntry): Promise<TreeEntry[]> {
  const root = await tree.root(entry.project);
  const groups = await tree.children(root);
  const common = groups.find(group => group.node.id.kind === "collection" && group.node.id.collection.kind === "common");
  const isStyleItems = (group: TreeEntry) => group.node.id.kind === "collection" && group.node.id.collection.kind === "metadata"
    && group.node.id.collection.metadataKind === "style-item";
  const collection = groups.find(isStyleItems) ?? (common ? (await tree.children(common)).find(isStyleItems) : undefined);
  return collection ? (await tree.children(collection)).filter(item =>
    item.node.metadataKind === "style-item" && item.node.id.kind === "object") : [];
}

function label(entry: TreeEntry, language: Language): string {
  const label = entry.node.label;
  return label.kind === "name" ? label.text : label.translations[language];
}

export class StyleColorOverrideEditor {
  private active: vscode.CancellationTokenSource | undefined;

  constructor(private readonly api: typeof vscode, private readonly readOnly: (uri: vscode.Uri, languageId: string) => boolean) {}

  stale(): void { this.active?.cancel(); }
  dispose(): void { this.stale(); }

  async run(tree: MetadataTree, entry: TreeEntry, current: () => boolean, language: Language): Promise<void> {
    if (this.active || !styleColorOverrideTarget(entry) || entry.node.id.kind !== "object" || !this.api.workspace.isTrusted) return;
    const source = new this.api.CancellationTokenSource();
    this.active = source;
    const check = () => {
      if (source.token.isCancellationRequested || !current() || !this.api.workspace.isTrusted
        || !projectEnabled(entry.project.info)) throw new ExplorerError("cancelled");
    };
    const t = (ru: string, en: string) => language === "ru-RU" ? ru : en;
    const title = t("Переопределение цвета стиля", "Style color override");
    const styleId = entry.node.id.objectId;
    let writing = false;
    try {
      check();
      const items = await styleItems(tree, entry);
      check();
      if (!items.length) {
        void this.api.window.showInformationMessage(t("В расширении нет объявленных элементов стиля.", "The extension has no declared style items."));
        return;
      }
      const selected = await this.api.window.showQuickPick(items.map(item => ({ label: label(item, language), item })), {
        title, placeHolder: t("Выберите элемент с существующим RGB-переопределением", "Select a style item with an existing RGB override"),
        ignoreFocusOut: true,
      }, source.token);
      check();
      if (!selected || selected.item.node.id.kind !== "object") return;
      const ids = { styleId, itemId: selected.item.node.id.objectId };
      const read = await tree.request(entry.project, "metadata/styleColorOverride", ids);
      check();
      if (typeof read.writable !== "boolean" || !hash(read.snapshot) || !rgb(read.value) || !wirePaths(read.paths) || !read.paths.length) {
        throw new ExplorerError("protocolInvalid");
      }
      const paths = read.paths.map(path => resolveSourcePath(entry.project.info.sourcePath, path));
      const known = new Set(paths.map(sourceKey));
      if (known.size !== paths.length) throw new ExplorerError("protocolInvalid");

      const guard = async () => {
        check();
        if (await hasDirtySource(paths, this.api.workspace.textDocuments)) throw new ExplorerError("requestFailed", "dirty");
        check();
        if (read.writable !== true || paths.some(path => this.readOnly(this.api.Uri.file(path), "xml"))) {
          throw new ExplorerError("requestFailed", "property_read_only");
        }
      };
      await guard();
      const value = await this.api.window.showInputBox({
        title, value: read.value, prompt: t("Новый цвет в формате #RRGGBB", "New color in #RRGGBB format"), ignoreFocusOut: true,
        validateInput: input => rgb(input) ? undefined : t("Введите # и шесть шестнадцатеричных цифр.", "Enter # followed by six hexadecimal digits."),
      }, source.token);
      check();
      if (value === undefined || !rgb(value)) return;
      await guard();
      const request = { ...ids, snapshot: read.snapshot, value };
      const preview = await tree.request(entry.project, "metadata/styleColorOverridePreview", request);
      check();
      const verifyEdit = (result: Record<string, unknown>, expected?: string) => {
        if (result.snapshot !== request.snapshot || !hash(result.outputSnapshot) || expected && result.outputSnapshot !== expected
          || result.before !== read.value || result.after !== value || result.changed !== (result.before !== result.after)
          || !wirePaths(result.paths) || result.paths.length !== (result.changed ? 1 : 0)
          || result.paths.some(path => !known.has(sourceKey(resolveSourcePath(entry.project.info.sourcePath, path))))) {
          throw new ExplorerError("protocolInvalid");
        }
        return result.outputSnapshot;
      };
      const outputSnapshot = verifyEdit(preview);
      if (!preview.changed) {
        void this.api.window.showInformationMessage(t("Изменений нет.", "No changes."));
        return;
      }
      const apply = t("Применить", "Apply");
      if (await this.api.window.showWarningMessage(title, { modal: true, detail:
        `${label(entry, language)} › ${selected.label}\n${read.value} → ${value}` }, apply) !== apply) return;
      await guard();
      writing = true;
      verifyEdit(await tree.request(entry.project, "metadata/styleColorOverrideApply", { ...request, outputSnapshot }), outputSnapshot);
      if (current()) void this.api.window.showInformationMessage(t("Цвет стиля изменён.", "Style color updated."));
    } catch (error) {
      if (error instanceof ExplorerError && ["cancelled", "obsolete"].includes(error.code) && !writing) return;
      const domain = error instanceof ExplorerError ? error.domain : undefined;
      const message = domain === "dirty" ? t("Сохраните открытые исходники стиля перед изменением.", "Save the open style sources before editing.")
        : domain === "property_read_only" ? t("Исходники доступны только для чтения или элемент заимствован.", "The sources are read-only or the item is borrowed.")
        : domain === "object_invalid" ? t("У выбранного элемента нет поддерживаемого собственного RGB-переопределения в этом стиле.", "The selected item has no supported own RGB override in this style.")
        : domain === "property_conflict" ? t("Исходники изменились. Откройте команду заново.", "The sources changed. Run the command again.")
        : writing ? t("Сохранение не подтверждено. Проверьте текущий цвет перед повтором.", "Save not confirmed. Check the current color before retrying.")
        : t("Не удалось подготовить изменение цвета стиля.", "Could not prepare the style color edit.");
      if (current()) void this.api.window.showErrorMessage(message);
    } finally {
      this.active = undefined;
      source.dispose();
    }
  }
}
