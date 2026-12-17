import { randomBytes } from "node:crypto";
import type * as vscode from "vscode";
import { ExplorerError, isRecord, isWirePath, projectEnabled, type WirePath } from "./protocol.js";
import { objectSynonym, propertyChoices } from "./properties.js";
import { hasDirtySource, resolveSourcePath, sourceKey } from "./source.js";
import type { MetadataTree, TreeEntry } from "./tree.js";
import { fontPoints, isRgb, sameRgb, styleTarget, type Language, type StyleRow, type StyleState, type StyleNotice } from "./style-color-view.js";

const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const wirePaths = (value: unknown): value is WirePath[] => Array.isArray(value) && value.length <= 8 && value.every(isWirePath);

export function styleColorOverrideTarget(entry: TreeEntry): boolean {
  return entry.project.info.type === "extension" && projectEnabled(entry.project.info)
    && entry.node.id.kind === "object" && !!entry.node.parent && entry.node.metadataKind === "style";
}

// Built-in corporate color names from the 1C 8.3.27 runtime, not custom StyleItem names.
const corporateColors = new Map<string, NonNullable<StyleRow["captions"]>>([
  ["ActivityColor", ["Цвет активности", "Activity color"]],
  ["NavigationColor", ["Цвет навигации", "Navigation color"]],
  ["AuxiliaryNavigationColor", ["Цвет дополнительной навигации", "Auxiliary navigation color"]],
  ["AccentColor", ["Цвет акцентирования", "Accent color"]],
  ["ImportantColor", ["Цвет важного", "Important color"]],
]);

function readCaptions(name: string, kind: StyleRow["kind"], synonyms: unknown): StyleRow["captions"] {
  if (!name.startsWith("StyleItem.")) return kind === "color" ? corporateColors.get(name) : undefined;
  if (synonyms === undefined) return undefined;
  if (!Array.isArray(synonyms)) throw new ExplorerError("protocolInvalid");
  const names = new Map<string, string>();
  for (const item of synonyms) {
    if (!isRecord(item) || typeof item.language !== "string" || typeof item.content !== "string")
      throw new ExplorerError("protocolInvalid");
    const language = item.language.toLowerCase(), text = item.content.trim();
    if (text && !names.has(language)) names.set(language, text);
  }
  const first = names.values().next().value;
  return first === undefined ? undefined : [names.get("ru-ru") ?? names.get("ru") ?? first,
    names.get("en-us") ?? names.get("en") ?? first];
}

export function readStyleColorRows(value: unknown): StyleRow[] {
  if (!Array.isArray(value) || value.length > 10_000) throw new ExplorerError("protocolInvalid");
  const names = new Set<string>(), ids = new Set<string>();
  return value.map(row => {
    if (!isRecord(row) || typeof row.name !== "string" || !row.name || typeof row.writable !== "boolean"
      || (row.kind !== "color" && row.kind !== "font" && row.kind !== "other")
      || (row.value !== null && !isRgb(row.value))
      || (row.itemId !== null && (typeof row.itemId !== "string" || !row.itemId || row.kind !== "color" || !isRgb(row.value)))
      || (row.writable && row.itemId === null) || names.has(row.name) || (row.itemId !== null && ids.has(row.itemId))) {
      throw new ExplorerError("protocolInvalid");
    }
    const font = row.fontHeight;
    if (font !== undefined && (!isRecord(font) || row.kind !== "font" || typeof font.itemId !== "string"
      || !font.itemId || typeof font.value !== "string" || font.value.includes(",") || !fontPoints(font.value)
      || typeof font.writable !== "boolean" || ids.has(font.itemId))) throw new ExplorerError("protocolInvalid");
    if (isRecord(font)) ids.add(font.itemId as string);
    names.add(row.name);
    if (row.itemId !== null) ids.add(row.itemId);
    const captions = readCaptions(row.name, row.kind, row.synonyms);
    return { name: row.name, itemId: row.itemId, value: row.value, kind: row.kind, writable: row.writable,
      ...(isRecord(font) ? { fontHeight: { itemId: font.itemId as string, value: font.value as string, writable: font.writable === true } } : {}),
      ...(captions ? { captions } : {}) };
  });
}

type Intent = { styleId: string; itemId: string; snapshot: string; value: string };
type ColorSource = { before: string; native: string[]; snapshot: string };
type View = {
  panel: vscode.WebviewPanel; tree: MetadataTree; entry: TreeEntry; styleId: string; current: () => boolean;
  canWrite: boolean; canWriteFont: boolean; state: StyleState; ready: boolean;
  displayNames?: Record<Language, string | undefined>; naming?: AbortController;
};

function styleTitle(name: string, language: Language): string {
  return `${name} · ${language === "ru-RU" ? "Стиль" : "Style"}`;
}

function verifyEdit(result: Record<string, unknown>, request: Intent, source: ColorSource, root: WirePath, expected?: string): string {
  const known = new Set(source.native.map(sourceKey));
  if (result.snapshot !== request.snapshot || !hash(result.outputSnapshot) || (expected && result.outputSnapshot !== expected)
    || result.before !== source.before || result.after !== request.value || result.changed !== (result.before !== result.after)
    || !wirePaths(result.paths) || result.paths.length !== (result.changed ? 1 : 0)
    || result.paths.some(path => !known.has(sourceKey(resolveSourcePath(root, path))))) {
    throw new ExplorerError("protocolInvalid");
  }
  return result.outputSnapshot;
}

/** One compact tab per style. The frontend can draft, but only the host holds the reviewed write token. */
export class StyleColorOverrideEditor {
  private readonly views = new Map<string, View>();
  private disposed = false;

  constructor(private readonly api: typeof vscode, private readonly readOnly: (uri: vscode.Uri, languageId: string) => boolean,
    private readonly extensionUri: vscode.Uri) {}

  stale(): void {
    for (const view of this.views.values()) view.panel.dispose();
    this.views.clear();
  }
  dispose(): void { this.disposed = true; this.stale(); }

  private updateIdentity(view: View): void {
    const { language } = view.state, label = view.entry.node.label;
    const technicalName = label.kind === "name" ? label.text : label.translations[language];
    const name = view.displayNames?.[language] ?? technicalName;
    view.state.name = name;
    if (name === technicalName) delete view.state.technicalName;
    else view.state.technicalName = technicalName;
    view.panel.title = styleTitle(name, language);
    this.publish(view, false);
  }

  /** Relabel open tabs without reloading the document or invalidating the current draft. */
  relabel(language: Language): void {
    for (const view of this.views.values()) {
      if (!this.valid(view) || view.state.language === language) continue;
      view.state.language = language;
      this.updateIdentity(view);
    }
  }

  async run(tree: MetadataTree, entry: TreeEntry, current: () => boolean, language: Language, canWrite: boolean, canWriteFont = false): Promise<void> {
    if (this.disposed || !styleColorOverrideTarget(entry) || entry.node.id.kind !== "object") return;
    const existing = this.views.get(entry.key);
    if (existing && this.valid(existing)) { existing.panel.reveal(); return; }
    existing?.panel.dispose();
    const label = entry.node.label;
    const name = label.kind === "name" ? label.text : label.translations[language];
    const assets = this.api.Uri.joinPath(this.extensionUri, "out");
    const panel = this.api.window.createWebviewPanel("eska.styleColor", styleTitle(name, language),
      this.api.ViewColumn.Active, { enableScripts: true, localResourceRoots: [assets] });
    const view: View = { panel, tree, entry, current, styleId: entry.node.id.objectId, canWrite, canWriteFont, ready: false,
      state: { language, name, revision: 0, reset: 0, rows: [], busy: true, stale: false, notice: "loading" } };
    this.views.set(entry.key, view);
    panel.onDidDispose(() => {
      view.naming?.abort();
      if (this.views.get(entry.key) === view) this.views.delete(entry.key);
    });
    panel.webview.onDidReceiveMessage(message => { void this.receive(view, message); });
    const nonce = randomBytes(18).toString("base64");
    const uri = (name: string) => panel.webview.asWebviewUri(this.api.Uri.joinPath(assets, name));
    panel.webview.html = `<!DOCTYPE html><html lang="${language}"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src ${panel.webview.cspSource}"><link rel="stylesheet" href="${uri("style-colors.css")}"></head><body><main id="root"></main><script nonce="${nonce}" src="${uri("style-colors.js")}"></script></body></html>`;
    await this.perform(view, () => this.load(view));
  }

  private valid(v: View): boolean {
    return !this.disposed && this.views.get(v.entry.key) === v && v.current() && projectEnabled(v.entry.project.info);
  }
  private check(v: View): void { if (!this.valid(v)) throw new ExplorerError("cancelled"); }
  private publish(v: View, advanceRevision = true): void {
    if (advanceRevision) v.state.revision++;
    if (v.ready && this.valid(v)) void v.panel.webview.postMessage({ type: "styleState", state: v.state });
  }
  private async request(v: View, method: string, args: Record<string, unknown>) {
    this.check(v);
    return v.tree.request(v.entry.project, method, args);
  }
  private async load(v: View, saved = false): Promise<void> {
    const rows = this.request(v, "metadata/styleColorOverrides", { styleId: v.styleId, ...(v.canWriteFont ? { includeFontHeights: true } : {}) });
    if (!saved) void this.loadIdentity(v);
    const { items } = await rows;
    this.check(v);
    v.state.rows = readStyleColorRows(items).map(row => ({ ...row, writable: row.writable && v.canWrite && this.api.workspace.isTrusted,
      ...(row.fontHeight ? { fontHeight: { ...row.fontHeight, writable: row.fontHeight.writable && v.canWriteFont && this.api.workspace.isTrusted } } : {}) }));
    v.state.stale = false; v.state.reset++;
    v.state.notice = saved ? "saved" : v.state.rows.length ? "ready" : "empty";
  }
  /** Optional presentation: never delay rows or change a write revision. */
  private async loadIdentity(v: View): Promise<void> {
    v.naming?.abort();
    const naming = new AbortController();
    v.naming = naming;
    let names: View["displayNames"];
    try {
      this.check(v);
      const properties = propertyChoices(await v.tree.request(v.entry.project, "metadata/properties",
        { objectId: v.styleId }, naming.signal), "en-US");
      names = { "ru-RU": objectSynonym(properties, "ru-RU"), "en-US": objectSynonym(properties, "en-US") };
    } catch { /* Older or unavailable property data must not prevent editing the style. */ }
    if (!this.valid(v) || v.naming !== naming || naming.signal.aborted) return;
    delete v.naming;
    if (names) v.displayNames = names;
    else delete v.displayNames;
    this.updateIdentity(v);
  }

  private async guard(v: View, source: ColorSource, font: boolean): Promise<void> {
    this.check(v);
    if (!(font ? v.canWriteFont : v.canWrite) || !this.api.workspace.isTrusted) throw new ExplorerError("requestFailed", "property_read_only");
    if (await hasDirtySource(source.native, this.api.workspace.textDocuments)) throw new ExplorerError("requestFailed", "dirty");
    this.check(v);
    if (!this.api.workspace.isTrusted || source.native.some(path => this.readOnly(this.api.Uri.file(path), "xml"))) {
      throw new ExplorerError("requestFailed", "property_read_only");
    }
  }
  private async commit(v: View, row: StyleRow, value: string): Promise<void> {
    const target = styleTarget(row), font = !!row.fontHeight;
    if (!target.itemId || !target.writable || (font ? fontPoints(target.value) === value : sameRgb(target.value, value))) return;
    const method = font ? "metadata/styleFontHeightOverride" : "metadata/styleColorOverride";
    const ids = { styleId: v.styleId, itemId: target.itemId };
    const read = await this.request(v, method, ids);
    if (typeof read.writable !== "boolean" || !hash(read.snapshot) || typeof read.value !== "string"
      || !(font ? fontPoints(read.value) : isRgb(read.value)) || !wirePaths(read.paths) || !read.paths.length) {
      throw new ExplorerError("protocolInvalid");
    }
    if (read.value !== target.value) throw new ExplorerError("sourceChanged");
    if (!read.writable) throw new ExplorerError("requestFailed", "property_read_only");
    const root = v.entry.project.info.sourcePath;
    const source = { before: read.value, native: read.paths.map(path => resolveSourcePath(root, path)), snapshot: read.snapshot };
    if (new Set(source.native.map(sourceKey)).size !== source.native.length) throw new ExplorerError("protocolInvalid");
    await this.guard(v, source, font);
    const request = { ...ids, snapshot: source.snapshot, value };
    const preview = await this.request(v, method + "Preview", request);
    this.check(v);
    const outputSnapshot = verifyEdit(preview, request, source, root);
    await this.guard(v, source, font);
    // Publish exactly the verified plan, once. Never replay an uncertain write.
    let applied: Record<string, unknown>;
    try {
      applied = await this.request(v, method + "Apply", { ...request, outputSnapshot });
      verifyEdit(applied, request, source, root, outputSnapshot);
    } catch (error) {
      if (error instanceof ExplorerError && ["property_conflict", "property_read_only", "object_invalid"].includes(error.domain ?? "")) throw error;
      throw new ExplorerError("requestFailed", "unknown_write");
    }
    v.state.reset++;
    try { await this.load(v, true); } catch { v.state.stale = true; v.state.notice = "savedRefresh"; }
  }
  private async perform(v: View, work: () => Promise<void>): Promise<void> {
    v.state.busy = true; this.publish(v);
    try { await work(); }
    catch (error) {
      if (!this.valid(v)) return;
      const code = error instanceof ExplorerError ? error.code : "";
      const domain = error instanceof ExplorerError ? error.domain : undefined;
      const stale = ["sourceChanged", "branchInvalid", "obsolete"].includes(code) || ["property_conflict", "object_invalid", "stale_generation", "unknown_write"].includes(domain ?? "");
      const notice: StyleNotice = domain === "dirty" ? "dirty" : domain === "property_read_only" ? "readOnly"
        : domain === "unknown_write" ? "unknownWrite" : stale ? "stale" : "failed";
      v.state.notice = notice;
      v.state.stale ||= stale;
    } finally { v.state.busy = false; this.publish(v); }
  }
  private async receive(v: View, message: unknown): Promise<void> {
    if (!this.valid(v) || !isRecord(message)) return;
    if (message.type === "ready") { v.ready = true; this.publish(v); return; }
    if (message.revision !== v.state.revision || v.state.busy) return;
    if (message.type === "refresh") {
      await this.perform(v, () => this.load(v)); return;
    }
    if (message.type === "cancel") {
      v.state.reset++;
      if (!v.state.stale) v.state.notice = v.state.rows.length ? "ready" : "empty";
      this.publish(v); return;
    }
    if (v.state.stale || !this.api.workspace.isTrusted) return;
    if (message.type === "commit" && typeof message.itemId === "string") {
      const row = v.state.rows.find(row => styleTarget(row).itemId === message.itemId);
      if (!row || !styleTarget(row).writable) return;
      const value = row.fontHeight ? fontPoints(message.value) : isRgb(message.value) ? message.value : undefined;
      if (value !== undefined) await this.perform(v, () => this.commit(v, row, value));
    }
  }
}
