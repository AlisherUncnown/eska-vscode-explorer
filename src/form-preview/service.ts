import * as vscode from "vscode";
import { createHash, randomBytes } from "node:crypto";
import { clipboardFragment, choosePasteBindings, reviewPasteBindings } from "./clipboard.js";
import type { ClipboardFragment } from "./clipboard.js";
import { watchFile, unwatchFile, type Stats } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, extname, basename } from "node:path";
import { ExplorerError, isRecord, projectEnabled, type WirePath } from "../protocol.js";
import { existingSource, nativePath, resolveSource, isForm, sourceKey } from "../source.js";
import { relativeFile, revealFile } from "../reveal.js";
import { type MetadataTree, type ProjectTree, type TreeEntry, nodeKey } from "../tree.js";
import type { Connection } from "../connection.js";
import { querySnapshot } from "../query/text-transfer.js";
import { inspectorIcons } from "../icons.js";
import { FormEditor } from "./editor.js";
import { eventTarget, type EventTarget } from "./handler-protocol.js";
import { createHandlerModule, applyHandlerPlan, handlerFailure } from "./handler-edit.js";
import { FormSession } from "./client.js";
import { identityKey, isIdentity, isDataPath, isExpandedDataPath, MAX_FORM_DEPENDENCIES, type FormInput, type FormInputSource, type FormPreparation, type FormDependency, type FormSnapshot, type ElementIdentity, type FormNode, type FormPalette, type FormTarget, type Location } from "./protocol.js";
import { formStrings } from "./strings.js";
import { parsePreviewNavigation, type PreviewNavigation } from "./navigation.js";
import { formEditorRange } from "./source.js";
import { movePreviewToNewWindow } from "./window.js";
import { defaultInspectorUi, parseInspectorState, type InspectorState } from "./inspector-state.js";

const VIEW_TYPE = "eska.formViewer";
const INSPECTOR_STATE_KEY = "formInspector.states";
const MAX_SAVED_INSPECTORS = 40;
type Role = "main" | "preview";
type ClipboardElement = { kind: "element"; id: number };
type FormClipboard = { token: string; path: string; snapshot: string; action: "copy" | "cut"; targets: ClipboardElement[]; fragment?: ClipboardFragment };
function clipboardElement(value: unknown): value is ClipboardElement {
  return isRecord(value) && value.kind === "element" && Number.isSafeInteger(value.id);
}
type InputPath = Pick<FormInput, "root" | "path">;
type InputLocation = Pick<FormDependency, "id" | "root" | "path" | "role">;
type InputRoot = { wire: WirePath; path: string };
interface Frame { panel: vscode.WebviewPanel; role: Role; ready: boolean; pendingReveal?: { identity: ElementIdentity; preserveFocus: boolean }; editSchema?: Record<string, unknown> | undefined }
interface View {
  key: string; path: string; entry: TreeEntry; tree: MetadataTree; application: string | undefined; title: string; frames: Map<Role, Frame>;
  client: FormSession | undefined; snapshot: FormSnapshot | undefined; nodes: Map<string, FormNode>; selected: ElementIdentity | undefined; identities?: ElementIdentity[];
  phase: "loading" | "ready" | "stale" | "disconnected"; notice: string; sequence: number; wanted: number; running: Promise<void> | undefined;
  timer: ReturnType<typeof setTimeout> | undefined; suspended: boolean; closed: boolean; watchers: vscode.Disposable[]; watchKey: string;
  inputs: Map<string, string>; generation: string; activityKey: string; navigation: number;
  inputRoots: InputRoot[]; formInputs: Map<string, FormInputSource>;
  previewNavigation?: PreviewNavigation;
  palette: FormPalette | undefined;
  inspectorState: InspectorState | undefined;
  expandedData: Map<string, string[]>;
  editor?: FormEditor;
  handlerEditing?: boolean;
}
async function formEntry(tree: MetadataTree, path: string): Promise<TreeEntry> {
  const found = await revealFile(tree, path);
  const entry = found && "owner" in found ? found.owner : found;
  if (!entry || !isForm(entry) || !projectEnabled(entry.project.info)) throw new ExplorerError("sourceMissing");
  return entry;
}
function inputKey(input: InputPath): string { return JSON.stringify([input.root, input.path]); }
function isXml(path: string): boolean { return extname(path).toLowerCase() === ".xml"; }
function isResourceCandidate(path: string): boolean { return /[\\/](?:StyleItems|Styles|CommonPictures)[\\/]/.test(path); }
async function checkedInputPath(input: InputPath): Promise<string> {
  return sourceKey(await realpath(await existingSource(input.root, input.path)));
}
function inputInRoots(roots: readonly InputRoot[], file: string): InputPath | undefined {
  for (const root of roots) {
    const path = relativeFile(root.path, file);
    if (path !== undefined) return { root: root.wire, path: { value: path, encoding: "utf-8" } };
  }
}

/** Panels are disposable consumers of one backend session. File events never focus or reopen a panel. */
export class FormPreviewService implements vscode.Disposable {
  private clipboard: FormClipboard | undefined;
  private readonly views = new Map<string, View>();
  private readonly opening = new Map<string, Promise<View>>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly closing = new Set<Promise<void>>();
  private stopping: Promise<void> | undefined;
  private disposed = false;
  private inspectorStates: Map<string, InspectorState> | undefined;
  private inspectorTimer: ReturnType<typeof setTimeout> | undefined;
  private inspectorWrite: PromiseLike<void> = Promise.resolve();

  constructor(private readonly context: vscode.ExtensionContext, private readonly connection: Connection,
    private readonly tree: () => MetadataTree | undefined, private readonly ensureTree: () => Promise<MetadataTree | undefined>,
    private readonly application: () => string | undefined, private readonly locale: () => string,
    private readonly sourceUri: (path: string) => Promise<vscode.Uri>,
    private readonly settleReadonlyRule: (uri: vscode.Uri) => Promise<string | undefined>, private readonly log: (value: string) => void) {
    const changed = (document: vscode.TextDocument) => { void this.documentChanged(document).catch(error => this.log(String(error))); };
    this.disposables.push(vscode.workspace.onDidChangeTextDocument(event => changed(event.document)), vscode.workspace.onDidSaveTextDocument(changed),
      vscode.workspace.onDidCloseTextDocument(changed),
      vscode.workspace.onDidChangeConfiguration(event => {
        for (const view of this.views.values()) {
          if (!view.editor || !this.canEdit(view)) continue;
          const uri = vscode.Uri.file(view.path);
          if (event.affectsConfiguration("files.readonlyInclude", uri) || event.affectsConfiguration("files.readonlyExclude", uri))
            void view.editor.synchronize({ readonlyChanged: true }).catch(error => this.log("form_edit_policy " + String(error)));
        }
      }), connection.beforeStop(() => this.suspend()),
      vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, { deserializeWebviewPanel: (panel, state) => this.restore(panel, state) }));
  }
  private strings(): Record<string, string> { return formStrings(this.locale()); }
  async show(entry: TreeEntry): Promise<void> {
    if (this.disposed || !isForm(entry)) return;
    const tree = this.tree(); if (!tree || !tree.projects.includes(entry.project)) return;
    const path = (await resolveSource(tree, entry, "form")).path;
    const view = await this.view(tree, entry, path, this.application());
    const frame = view.frames.get("main") ?? this.frame(view, "main"); frame.panel.reveal();
    this.schedule(view, 0);
  }
  private async view(tree: MetadataTree, entry: TreeEntry, path: string, application: string | undefined): Promise<View> {
    const key = `${sourceKey(path)}\0${application ?? ""}`;
    const existing = this.views.get(key) ?? [...this.views.values()].find(view => sourceKey(view.path) === sourceKey(path) && application !== undefined && view.application === application);
    if (existing) return existing;
    const pending = this.opening.get(key); if (pending) return pending;
    const create = Promise.resolve().then(() => {
      const inspectorState = this.savedInspectors().get(this.inspectorKey(key));
      const view: View = { key, tree, entry, path, application, inspectorState, title: `${this.strings().title}: ${entry.node.label.kind === "name" ? entry.node.label.text : ""}`,
        frames: new Map(), expandedData: new Map(), client: undefined, snapshot: undefined, palette: undefined, nodes: new Map(), selected: inspectorState?.selection, phase: "loading", notice: "", sequence: 0, wanted: 0,
        running: undefined, timer: undefined, suspended: false, closed: false, watchers: [], watchKey: "", inputs: new Map(), generation: "", activityKey: "", navigation: 0, inputRoots: [], formInputs: new Map() };
      this.views.set(key, view); return view;
    });
    this.opening.set(key, create); try { return await create; } finally { this.opening.delete(key); }
  }
  pendingWritePaths(): string[] {
    return [...this.views.values()].filter(view => view.editor?.hasPendingWrite).map(view => view.path);
  }

  private inspectorKey(key: string): string {
    return createHash("sha256").update(key).digest("hex");
  }
  private savedInspectors(): Map<string, InspectorState> {
    if (this.inspectorStates) return this.inspectorStates;
    const stored = this.context.workspaceState.get<unknown>(INSPECTOR_STATE_KEY);
    this.inspectorStates = new Map();
    if (isRecord(stored)) {
      for (const [key, value] of Object.entries(stored).slice(-MAX_SAVED_INSPECTORS)) {
        const state = parseInspectorState(value);
        if (state && /^[a-f0-9]{64}$/.test(key)) this.inspectorStates.set(key, state);
      }
    }
    return this.inspectorStates;
  }
  private rememberInspector(view: View, state: InspectorState): void {
    view.inspectorState = { ui: state.ui, ...(view.selected ? { selection: view.selected } : {}) };
    const states = this.savedInspectors(), key = this.inspectorKey(view.key);
    states.delete(key);
    states.set(key, view.inspectorState);
    if (states.size > MAX_SAVED_INSPECTORS) states.delete(states.keys().next().value!);
    this.inspectorTimer ??= setTimeout(() => { void this.flushInspectors(); }, 350);
  }
  private flushInspectors(): PromiseLike<void> {
    if (!this.inspectorTimer) return this.inspectorWrite;
    clearTimeout(this.inspectorTimer);
    this.inspectorTimer = undefined;
    const saved = Object.fromEntries(this.savedInspectors());
    this.inspectorWrite = Promise.resolve(this.inspectorWrite)
      .then(() => this.context.workspaceState.update(INSPECTOR_STATE_KEY, saved))
      .catch(error => this.log(`form_inspector_state ${String(error)}`));
    return this.inspectorWrite;
  }
  private frame(view: View, role: Role, restored?: vscode.WebviewPanel): Frame {
    const pictureRoot = vscode.Uri.joinPath(this.context.extensionUri, "resources", "forms", "jet");
    const localResourceRoots = [vscode.Uri.joinPath(this.context.extensionUri, "out"), pictureRoot];
    if (role === "main") localResourceRoots.push(vscode.Uri.joinPath(this.context.extensionUri, "resources", "icons"));
    const panel = restored ?? vscode.window.createWebviewPanel(VIEW_TYPE, role === "main" ? view.title : `${view.title} — ${this.strings().preview}`,
      role === "main" ? vscode.ViewColumn.One : vscode.ViewColumn.Beside, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots });
    const frame: Frame = { panel, role, ready: false }; view.frames.set(role, frame);
    panel.webview.options = { enableScripts: true, localResourceRoots };
    panel.webview.onDidReceiveMessage(value => { void this.receive(view, frame, value).catch(error => this.failure(view, error)); });
    panel.onDidDispose(() => { if (view.frames.get(role) === frame) view.frames.delete(role); if (!view.frames.size) this.release(view); else this.publish(view); });
    panel.webview.html = this.html(panel.webview, role === "main", pictureRoot);
    return frame;
  }
  private html(webview: vscode.Webview, inspector: boolean, pictureRoot: vscode.Uri): string {
    const nonce = randomBytes(16).toString("hex"), base = vscode.Uri.joinPath(this.context.extensionUri, "out");
    const script = webview.asWebviewUri(vscode.Uri.joinPath(base, "form-preview.js")), style = webview.asWebviewUri(vscode.Uri.joinPath(base, "form-preview.css"));
    const pictureBase = webview.asWebviewUri(pictureRoot).toString() + "/";
    const artwork = inspector ? this.inspectorArtwork(webview) : "";
    return `<!doctype html><html lang="${this.locale().startsWith("ru") ? "ru" : "en"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; img-src ${webview.cspSource} data:; font-src ${webview.cspSource}; connect-src ${webview.cspSource}; script-src 'nonce-${nonce}' ${webview.cspSource} 'wasm-unsafe-eval'"><link rel="stylesheet" href="${style}">${artwork}</head><body><div id="root"></div><script id="form-preview-script" data-picture-root="${pictureBase}" nonce="${nonce}" src="${script}"></script></body></html>`;
  }
  /** Resolve trusted asset names once per view; the webview theme selects the artwork. */
  private inspectorArtwork(webview: vscode.Webview): string {
    const themes = { light: "light", dark: "dark", "high-contrast": "contrast", "high-contrast-light": "contrast-light" };
    const base = vscode.Uri.joinPath(this.context.extensionUri, "resources", "icons");
    const rules = Object.entries(themes).flatMap(([theme, folder]) => Object.entries(inspectorIcons).map(([role, icon]) => {
      const uri = webview.asWebviewUri(vscode.Uri.joinPath(base, folder, `${icon}.svg`)).toString();
      return `.vscode-${theme} [data-form-artwork="${role}"]{background-image:url(${JSON.stringify(uri)})}`;
    }));
    return `<style>${rules.join("")}</style>`;
  }
  private canEdit(view: View): boolean {
    const state = this.connection.state;
    return !view.closed && !view.suspended && !this.disposed && view.phase !== "stale" && view.phase !== "disconnected"
      && this.tree() === view.tree && vscode.workspace.isTrusted && state.kind === "ready"
      && state.formEditor === true && projectEnabled(view.entry.project.info);
  }

  private editor(view: View): FormEditor {
    const storageKey = "formDraft." + this.inspectorKey(view.key);
    return view.editor ??= new FormEditor(() => {
      if (!this.canEdit(view) || !view.snapshot) return undefined;
      const origin = view.inputs.get(sourceKey(view.path));
      if (!origin || origin !== view.snapshot.model.root.identity.source) return undefined;
      const state = this.connection.state;
      return { tree: view.tree, entry: view.entry, path: view.path, snapshot: view.snapshot, origin,
        choiceLinks: state.kind === "ready" && state.formChoiceLinkSource === true,
        choiceLinkAdds: state.kind === "ready" && state.formChoiceLinkAdd === true,
        useAlways: state.kind === "ready" && state.formUseAlways === true };
    }, this.sourceUri, this.settleReadonlyRule, (render, selected) => {
      if (selected?.kind === "element" && view.snapshot) {
        view.identities = [];
        view.selected = { ...view.snapshot.model.root.identity, key: { kind: "xml", value: String(selected.id) } };
      }
      this.publish(view, false);
      if (render) this.schedule(view, 0);
    }, this.context.workspaceState.get(storageKey), value => this.context.workspaceState.update(storageKey, value), () => this.strings());
  }

  private async onClipboard(view: View, value: Record<string, unknown>): Promise<void> {
    const state = this.connection.state, editor = view.editor;
    if (state.kind !== "ready" || !state.formLayoutEdit || !editor || !this.canEdit(view) || view.handlerEditing)
      throw new ExplorerError("sourceChanged");
    const path = sourceKey(view.path);
    if (value.action === "copy" || value.action === "cut") {
      const targets = value.targets;
      if (!Array.isArray(targets) || targets.length === 0 || targets.length > 1024 || !targets.every(clipboardElement))
        throw new ExplorerError("protocolInvalid");
      const { snapshot, fragment } = await editor.clipboardSnapshot(value.action === "copy" ? targets : undefined);
      const token = "ESKA form elements " + randomBytes(16).toString("hex");
      await vscode.env.clipboard.writeText(token);
      this.clipboard = { token, path, snapshot, action: value.action, targets, ...(fragment ? { fragment: clipboardFragment(fragment) } : {}) };
      return;
    }
    if (value.action !== "paste") return;
    const clipboard = this.clipboard;
    if (!clipboard || await vscode.env.clipboard.readText() !== clipboard.token)
      throw new ExplorerError("requestFailed", "form_clipboard_empty");
    const { parent, before } = value;
    if ((!isRecord(parent) || parent.kind !== "root" && !clipboardElement(parent))
        || before != null && !Number.isSafeInteger(before))
      throw new ExplorerError("protocolInvalid");
    const placement = { parent, before: before ?? null };
    if (path === clipboard.path && clipboard.action === "cut") {
      if (await editor.applyClipboard({ kind: "moveElements", targets: clipboard.targets, ...placement }, clipboard.snapshot)
          && this.clipboard === clipboard) this.clipboard = undefined;
      return;
    }
    if (path === clipboard.path && (await editor.clipboardSnapshot()).snapshot === clipboard.snapshot) {
      const applied = await editor.applyClipboard({ kind: "copyElements", targets: clipboard.targets, ...placement }, clipboard.snapshot);
      if (applied && this.clipboard === clipboard) this.clipboard = { ...clipboard, snapshot: applied };
      return;
    }
    if (!clipboard.fragment || !view.snapshot) throw new ExplorerError("requestFailed", "form_clipboard_other_form");
    const snapshot = view.snapshot, strings = this.strings();
    const bindings = await choosePasteBindings(clipboard.fragment, snapshot.model, strings);
    if (!bindings) return;
    if (this.clipboard !== clipboard || view.snapshot !== snapshot || !this.canEdit(view)) throw new ExplorerError("sourceChanged");
    const expected = (await editor.clipboardSnapshot()).snapshot;
    await editor.applyClipboard({ kind: "pasteElements", fragment: clipboard.fragment.xml, bindings, ...placement }, expected,
      async () => await reviewPasteBindings(bindings, strings) && this.clipboard === clipboard && this.canEdit(view));
  }

  private readonly attributeGestures = new WeakMap<View, {key: string, snapshot: View["snapshot"]}>();

  private async receive(view: View, frame: Frame, value: unknown): Promise<void> {
    if (view.closed || this.disposed || !isRecord(value)) return;
    if (view.frames.get(frame.role) === frame && value.type === "attributeGesture" && frame.role === "main") {
      this.attributeGestures.delete(view);
      if (typeof value.key === "string" && this.canEdit(view)) this.attributeGestures.set(view, {key:value.key, snapshot:view.snapshot});
      void view.frames.get("preview")?.panel.webview.postMessage({type:"attributeGesture", key:this.attributeGestures.get(view)?.key});
      return;
    }
    if (view.frames.get(frame.role) === frame && value.type === "placeAttribute" && frame.role === "preview") {
      const gesture = this.attributeGestures.get(view);
      this.attributeGestures.delete(view);
      if (gesture && gesture.key === value.key && gesture.snapshot === view.snapshot && this.canEdit(view)) {
        void view.frames.get("main")?.panel.webview.postMessage({type:"placeAttribute", key:gesture.key, parent:value.parent, before:value.before});
      }
      return;
    }
    if (value.type === "formDraft" && view.frames.get(frame.role) === frame) {
      const action = value.action;
      const operations = value.operations;
      const layoutEditing = this.connection.state.kind === "ready" && this.connection.state.formLayoutEdit;
      const previewStructure = action === "change" && value.merge === undefined && Array.isArray(operations)
        && (layoutEditing ? operations.length > 0 && operations.every(item => isRecord(item)
          && ["moveElement", "moveElements", "groupElements", "ungroupElements", "addElement", "addTablePart", "copyElement", "remove"].includes(String(item.kind)))
          : operations.length === 1 && isRecord(operations[0]) && operations[0].kind === "moveElement");
      const renameAllowed = action !== "renameAttribute" || this.connection.state.kind === "ready" && this.connection.state.formAttributeRename === true;
      if (renameAllowed && view.editor && !view.handlerEditing && (action === "discard" && frame.role === "main" ||
        this.canEdit(view) && (frame.role === "main" || previewStructure || action === "undo" || action === "redo" || action === "save")))
        await view.editor.receive(value, reply => { void frame.panel.webview.postMessage(reply); });
      else void frame.panel.webview.postMessage({ type: "formDraftResult", id: value.id, message: "editUnavailable" });
      return;
    }
    if (value.type === "formClipboard" && view.frames.get(frame.role) === frame) {
      const strings = this.strings();
      try { await this.onClipboard(view, value); }
      catch (error) {
        const reason = error instanceof ExplorerError ? error.domain : undefined;
        this.log(JSON.stringify({ event: "form_clipboard_failed", code: error instanceof ExplorerError ? error.code : "requestFailed", reason }));
        await vscode.window.showWarningMessage(reason === "form_clipboard_empty" ? strings.clipboardEmpty!
          : reason === "form_clipboard_other_form" ? strings.clipboardOtherForm! : strings.clipboardConflict!);
      }
      return;
    }
    if (value.type === "confirmDiscard" && frame.role === "main" && view.editor?.dirty && !view.handlerEditing) {
      const s = this.strings(), discard = s.editDiscard!;
      if (await vscode.window.showWarningMessage(s.editDiscardQuestion!, { modal: true }, discard) === discard
        && view.frames.get("main") === frame && !view.handlerEditing)
        await view.editor.receive({ action: "discard", id: 1 }, () => {});
      return;
    }
    if (value.type === "ready") {
      frame.ready = true;
      view.previewNavigation ??= parsePreviewNavigation(value.previewNavigation) ?? { pages: {}, collapsed: {} };
      this.publish(view, true, frame);
      if (frame.pendingReveal) this.showOnForm(view, frame.pendingReveal.identity, frame.pendingReveal.preserveFocus);
      return;
    }
    if (value.type === "inspectorState" && frame.role === "main" && view.frames.get("main") === frame) {
      const state = parseInspectorState(value);
      if (state) {
        // Layout snapshots may predate a theme accepted from either panel.
        state.ui.previewTheme = view.inspectorState?.ui.previewTheme ?? "vscode";
        this.rememberInspector(view, state);
      }
      return;
    }
    if (value.type === "previewTheme" && (value.previewTheme === "vscode" || value.previewTheme === "light" || value.previewTheme === "dark")) {
      if (view.frames.get(frame.role) !== frame) return;
      const ui: InspectorState["ui"] = { ...(view.inspectorState?.ui ?? defaultInspectorUi()), previewTheme: value.previewTheme };
      this.rememberInspector(view, { ...view.inspectorState, ui });
      // A queued model publication can carry the previous choice back to the sender.
      for (const target of view.frames.values()) if (target.ready)
        void target.panel.webview.postMessage({ type: "previewTheme", previewTheme: ui.previewTheme });
      return;
    }
    if (value.type === "previewNavigation") {
      if (view.frames.get(frame.role) !== frame) return;
      const navigation = parsePreviewNavigation(value.previewNavigation); if (!navigation) return;
      view.previewNavigation = navigation;
      for (const target of view.frames.values()) if (target !== frame && target.ready)
        void target.panel.webview.postMessage({ type: "previewNavigation", previewNavigation: navigation });
      return;
    }
    if (value.type === "refresh") {
      if (!this.tree()) await this.ensureTree();
      view.suspended = false;
      view.editor?.invalidateCatalogs();
      this.schedule(view, 0);
      return;
    }
    if (value.type === "searchProperties" && frame.role === "main" && typeof value.query === "string" && value.query.length <= 512) {
      const { client, snapshot } = view;
      if (client?.limits.propertySearch && snapshot && value.revision === snapshot.revision && value.formSessionId === snapshot.formSessionId) {
        const results = await client.searchProperties(snapshot, value.query, this.locale().startsWith("ru") ? "ru-RU" : "en-US")
          .catch(() => []);
        if (!view.closed && view.snapshot === snapshot && view.frames.get("main") === frame)
          void frame.panel.webview.postMessage({ type: "propertyMatches", query: value.query, revision: snapshot.revision,
            formSessionId: snapshot.formSessionId, results });
      }
      return;
    }
    if (value.type === "expandData" && frame.role === "main" && view.client?.limits.referenceData
      && value.revision === view.snapshot?.revision && value.formSessionId === view.snapshot?.formSessionId
      && isExpandedDataPath(value.path)) {
      const path = value.path as string[], key = path.join(".");
      if (view.expandedData.has(key) || view.expandedData.size >= 128
        || !view.snapshot?.model.attributes.some(attribute => attribute.name === path[0])) return;
      view.expandedData.set(key, path);
      this.schedule(view, 0);
      return;
    }
    if (value.type === "select" && isIdentity(value.identity) && view.nodes.has(identityKey(value.identity))) {
      view.selected = value.identity;
      const identities = Array.isArray(value.identities) && value.identities.length <= 1024 ? value.identities.filter(
        (identity): identity is ElementIdentity => isIdentity(identity) && view.nodes.has(identityKey(identity))) : [];
      const selectedKey = identityKey(value.identity);
      view.identities = identities.some(identity => identityKey(identity) === selectedKey) ? identities : [];
      this.rememberInspector(view, { ui: { ...(view.inspectorState?.ui ?? defaultInspectorUi()), inspectedData: "" } });
      for (const target of view.frames.values()) if (target.ready) void target.panel.webview.postMessage({ type: "selection", identity: value.identity, identities: view.identities, external: target !== frame });
      await this.updatePalette(view); return;
    }
    if (value.type === "validateRelationships" && frame.role === "main" && view.frames.get("main") === frame) {
      const { client, snapshot } = view;
      if (client?.limits.handlerNavigation && snapshot && value.revision === snapshot.revision && value.formSessionId === snapshot.formSessionId)
        await this.validateRelationships(view, frame, client, snapshot);
      return;
    }
    if (value.type === "showOnForm" && isIdentity(value.identity)) {
      this.showOnForm(view, value.identity, value.preserveFocus === true);
      return;
    }
    if (value.type === "copyInspectorType" && frame.role === "main" && typeof value.value === "string" && value.value.length <= 262_144) {
      await vscode.env.clipboard.writeText(value.value);
      void frame.panel.webview.postMessage({ type: "inspectorTypeCopied" });
      return;
    }
    if (value.type === "detach") { await this.detach(view); return; }
    if (view.frames.get(frame.role) === frame && this.canEdit(view) &&
      (value.type === "editSelectedTitle" && frame.role === "preview" || value.type === "returnPreviewFocus" && frame.role === "main")) {
      const target = view.frames.get(frame.role === "preview" ? "main" : "preview");
      const id = view.selected?.key.kind === "xml" ? Number(view.selected.key.value) : undefined;
      if (!target || (value.type === "editSelectedTitle" && !Number.isSafeInteger(id))) return;
      target.panel.reveal(undefined, false);
      void target.panel.webview.postMessage({type:value.type, id});
      return;
    }
    if (value.type === "revealPreview") { view.frames.get("preview")?.panel.reveal(); return; }
    if (value.type === "dock") { const main = view.frames.get("main") ?? this.frame(view, "main"); view.frames.get("preview")?.panel.dispose(); main.panel.reveal(); this.publish(view); return; }
    if (value.type === "source") { view.navigation++; await vscode.window.showTextDocument(await this.openSource(view.path), { preview: false }); return; }
    if (value.type === "handlerEdit" && frame.role === "main" && Number.isSafeInteger(value.id)) {
      const target = eventTarget(value.target);
      if (!target || typeof value.event !== "string" || value.event.length > 128) return;
      const reply = (result: Record<string, unknown>): void => { if (!view.closed && view.frames.get(frame.role) === frame)
        void frame.panel.webview.postMessage({ type: "formHandlerResult", id: value.id, target, event: value.event, ...result }); };
      if (!this.canEdit(view) || view.handlerEditing || !view.client?.limits.handlerAuthoring) { reply({ message: "editUnavailable" }); return; }
      view.handlerEditing = true;
      const navigation = ++view.navigation;
      try { reply(await this.editHandler(view, target, value.event, navigation)); }
      catch (error) { this.log(`form_handler_edit ${String(error)}`); reply({ message: handlerFailure(error) }); }
      finally { view.handlerEditing = false; }
      return;
    }
    if (value.type === "handler" && Number.isSafeInteger(value.index) && (value.index as number) >= 0) {
      // Handler indexes identify entries only within the snapshot that rendered the link.
      const snapshot = view.snapshot;
      if (view.frames.get(frame.role) !== frame || !snapshot
        || value.revision !== snapshot.revision || value.formSessionId !== snapshot.formSessionId) return;
      const navigation = ++view.navigation;
      try { await this.handler(view, value.index as number, navigation); }
      catch (error) {
        if (!view.closed && !this.disposed && view.navigation === navigation) { view.notice = this.strings().handlerUnavailable!; this.log(`form_handler ${String(error)}`); this.publish(view, false); }
      }
      return;
    }
    if (value.type === "locate" && isRecord(value.target)) {
      if (value.revision !== undefined && (value.revision !== view.snapshot?.revision || value.formSessionId !== view.snapshot?.formSessionId)) return;
      await this.locate(view, value.target as unknown as FormTarget);
    }
  }
  private showOnForm(view: View, identity: ElementIdentity, preserveFocus = false): void {
    const target = view.frames.get("preview") ?? view.frames.get("main");
    if (!target || view.selected === undefined || identityKey(view.selected) !== identityKey(identity)) return;
    if (!target.ready) { target.pendingReveal = { identity, preserveFocus }; return; }
    delete target.pendingReveal;
    if (!preserveFocus) target.panel.reveal(undefined, false);
    void target.panel.webview.postMessage({ type: "showOnForm", identity });
  }

  /** Resolve the asynchronous editor activation before invoking the native move command. */
  private async detach(view: View): Promise<void> {
    const existing = view.frames.get("preview");
    if (existing) { existing.panel.reveal(undefined, false); return; }
    const frame = this.frame(view, "preview"); this.publish(view);
    if (!await movePreviewToNewWindow(frame.panel)) { view.notice = this.strings().floatFailed!; this.publish(view); }
  }
  private async documentChanged(document: vscode.TextDocument): Promise<void> {
    if (this.disposed || document.uri.scheme !== "file") return;
    const file = await realpath(document.uri.fsPath).catch(() => document.uri.fsPath);
    const path = sourceKey(file);
    for (const view of this.views.values()) if (view.inputs.has(path) || sourceKey(view.path) === path
      || document.isDirty && isXml(path) && isResourceCandidate(file) && inputInRoots(view.inputRoots, file) !== undefined) this.schedule(view);
  }
  private schedule(view: View, delay = 120): void {
    if (view.closed || view.suspended || this.disposed) return;
    view.wanted++; if (view.timer) clearTimeout(view.timer);
    view.timer = setTimeout(() => { view.timer = undefined; if (!view.running) { view.running = this.refresh(view).finally(() => { view.running = undefined; }); } }, delay);
  }
  private async refresh(view: View): Promise<void> {
    for (;;) {
      const wanted = view.wanted;
      if (view.closed || view.suspended || this.disposed) return;
      try {
        const tree = this.tree(); const state = this.connection.state;
        if (!tree || state.kind !== "ready" || !state.formPreview) throw new ExplorerError("incompatible");
        const activityKey = JSON.stringify(tree.projects.map(project => [project.key, projectEnabled(project.info)]));
        if (tree !== view.tree || !view.client || view.generation !== view.entry.project.info.generation) {
          const entry = await formEntry(tree, view.path);
          if (view.client && (tree !== view.tree || nodeKey(entry.node.id) !== nodeKey(view.entry.node.id))) { await view.client.close().catch(() => {}); view.client = undefined; }
          view.tree = tree; view.entry = entry;
        }
        if (view.client && view.activityKey !== activityKey) {
          // A removed extension invalidates its old input IDs. Reopen before
          // collecting dirty overlays; reactivation must discover their latest text.
          await view.client.close().catch(() => {}); view.client = undefined;
        }
        if (!view.snapshot || view.phase !== "ready") {
          view.phase = "loading"; view.notice = this.strings().updating!; this.publish(view, false);
        }
        const opened = !view.client;
        if (opened) this.watchInitial(view);
        let prepared: FormPreparation;
        try { prepared = await FormSession.prepare(this.connection, tree, view.entry, view.application); }
        catch (error) {
          if (error instanceof ExplorerError && error.details?.reason === "application_required" && Array.isArray(error.details.available)) {
            const available = error.details.available.filter((value): value is string => typeof value === "string");
            const chosen = await vscode.window.showQuickPick(available, { placeHolder: this.strings().application! });
            if (!chosen) throw error; view.application = chosen;
            prepared = await FormSession.prepare(this.connection, tree, view.entry, chosen);
          } else throw error;
        }
        if (view.closed || view.suspended || this.disposed) return;
        await this.prepareInputs(view, prepared);
        const inputs = await this.collectInputs(view);
        if (!view.client) {
          if (view.closed || view.suspended || this.disposed) return;
          const client = await FormSession.open(this.connection, tree, view.entry, state.formPreview, inputs, view.application, [...view.expandedData.values()]);
          if (view.closed || view.suspended || this.disposed) { await client.close(); return; }
          view.client = client;
        }
        await this.watch(view, view.client.current.dependencies);
        const snapshot = await this.refreshInputs(view, opened, wanted, inputs);
        if (view.closed || view.suspended || this.disposed) return;
        view.generation = view.entry.project.info.generation; view.activityKey = activityKey; await this.watch(view, snapshot.dependencies);
        if (wanted === view.wanted) {
          const nodes = new Map<string, FormNode>();
          const visit = (node: FormNode): void => { nodes.set(identityKey(node.identity), node); node.children.forEach(visit); node.auxiliary.forEach(visit); };
          visit(snapshot.model.root);
          const selectedNode = () => (view.selected && nodes.get(identityKey(view.selected))) || snapshot.model.root;
          const candidate = selectedNode();
          const palette = await this.readPalette(view.client, snapshot, candidate);
          if (view.closed || view.suspended || this.disposed) return;
          if (wanted === view.wanted) {
            const selected = selectedNode();
            view.snapshot = snapshot; view.nodes = nodes; view.selected = selected.identity;
            view.identities = view.identities?.filter(identity => nodes.has(identityKey(identity))) ?? [];
            view.phase = "ready"; view.notice = snapshot.modelComplete ? "" : this.strings().incomplete!;
            view.palette = selected === candidate ? palette : undefined;
            this.publish(view);
            if (selected !== candidate) void this.updatePalette(view);
            if (this.canEdit(view) && view.frames.has("main")) void this.editor(view).synchronize()
              .catch(error => this.log("form_edit_schema " + String(error)));
          }
        }
      } catch (error) {
        // Our acknowledged write can invalidate an in-flight preview request before
        // save reloads its schema. Keep that context usable until save finishes.
        if (error instanceof ExplorerError && error.domain === "stale_generation" && view.editor?.status.saving) {
          this.schedule(view);
          return;
        }
        if (wanted === view.wanted && !view.suspended) this.failure(view, error);
      }
      if (wanted === view.wanted) return;
      if (view.timer) { clearTimeout(view.timer); view.timer = undefined; }
    }
  }
  private async prepareInputs(view: View, prepared: FormPreparation): Promise<void> {
    const [roots, forms] = await Promise.all([
      Promise.all(prepared.roots.map(async wire => ({ wire, path: await realpath(nativePath(wire)) }))),
      Promise.all(prepared.forms.map(async input => [await checkedInputPath(input), input] as const)),
    ]);
    if (view.closed || view.suspended || this.disposed) return;
    view.inputRoots = roots;
    view.formInputs = new Map(forms);
    if (!view.client) await this.watch(view, prepared.forms.map(input => ({ ...input, role: "form" as const })));
  }
  private async collectInputs(view: View): Promise<FormInput[]> {
    const result = new Map<string, FormInput>();
    const dependencies = view.client?.current.dependencies ?? view.snapshot?.dependencies ?? [];
    const allowedRoots = new Set(view.inputRoots.map(root => JSON.stringify(root.wire)));
    for (const document of vscode.workspace.textDocuments) {
      if (document.uri.scheme !== "file" || !document.isDirty || !isXml(document.uri.fsPath)) continue;
      const file = await realpath(document.uri.fsPath).catch(() => undefined); if (!file) continue;
      const path = sourceKey(file), form = view.formInputs.get(path);
      if (basename(file).toLowerCase() === "form.xml" && !form) continue;
      const known = dependencies.find(input => input.role !== "picture" && input.id === view.inputs.get(path)
        && allowedRoots.has(JSON.stringify(input.root)));
      const location = form ?? known ?? inputInRoots(view.inputRoots, file);
      if (!location) continue;
      const key = inputKey(location), text = document.getText(), previous = result.get(key);
      if (previous && previous.text !== text) throw new ExplorerError("sourceChanged");
      result.set(key, { root: location.root, path: location.path, text, version: String(document.version) });
    }
    const draft = view.editor?.overlay;
    const source = draft && view.formInputs.get(sourceKey(view.path));
    if (draft && source) result.set(inputKey(source), { root: source.root, path: source.path, ...draft });
    return [...result.values()];
  }
  private async refreshInputs(view: View, opened: boolean, wanted: number, inputs: FormInput[]): Promise<FormSnapshot> {
    const client = view.client;
    if (!client) throw new ExplorerError("obsolete");
    // Each pass can discover another already-dirty resource. Publish only after
    // its overlay set stabilizes, bounded by the protocol's dependency limit.
    for (let pass = 0; pass <= MAX_FORM_DEPENDENCIES; pass++) {
      if (view.closed || view.suspended || this.disposed) throw new ExplorerError("obsolete");
      const snapshot = opened ? client.current : await client.update(inputs, [...view.expandedData.values()]);
      opened = false;
      await this.watch(view, snapshot.dependencies);
      if (wanted !== view.wanted) return snapshot;
      const next = await this.collectInputs(view), pending = new Map(next.map(overlay => [inputKey(overlay), overlay]));
      if (next.length === inputs.length && inputs.every(overlay => {
        const value = pending.get(inputKey(overlay));
        return value?.version === overlay.version && value.text === overlay.text;
      })) return snapshot;
      inputs = next;
    }
    throw new ExplorerError("sourceChanged");
  }
  private watchInitial(view: View): void {
    if (view.watchKey) return;
    // A malformed first disk snapshot has no backend dependencies yet. Watch its checked file
    // so correcting the source recovers the panel without closing or manually refreshing it.
    const uri = vscode.Uri.file(view.path), parent = vscode.Uri.joinPath(uri, "..");
    this.watchFiles(view, new vscode.RelativePattern(parent, uri.path.split("/").at(-1)!), () => this.schedule(view));
    view.watchKey = "initial";
  }
  private watchFiles(view: View, pattern: vscode.RelativePattern, changed: (uri: vscode.Uri) => void): void {
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    view.watchers.push(watcher, watcher.onDidChange(changed), watcher.onDidCreate(changed), watcher.onDidDelete(changed));
  }
  private clearWatchers(view: View): void {
    for (const watcher of view.watchers) watcher.dispose();
    view.watchers = [];
    view.watchKey = "";
  }
  private async watch(view: View, dependencies: readonly InputLocation[]): Promise<void> {
    if (view.closed || view.suspended || this.disposed) return;
    const key = JSON.stringify([dependencies.map(dependency => [dependency.id, dependency.root, dependency.path]), view.inputRoots.map(root => root.wire)]);
    if (view.watchKey === key) return;
    const inputs = new Map<string, string>(), watched = new Set<string>(), roots = new Map<string, vscode.Uri>();
    for (const dependency of dependencies) {
      const path = await checkedInputPath(dependency);
      watched.add(path);
      if (dependency.role !== "picture") inputs.set(path, dependency.id);
      const root = nativePath(dependency.root); roots.set(sourceKey(root), vscode.Uri.file(root));
    }
    for (const root of view.inputRoots) roots.set(sourceKey(root.path), vscode.Uri.file(nativePath(root.wire)));
    if (view.closed || view.suspended || this.disposed) return;
    this.clearWatchers(view);
    view.inputs = inputs;
    view.watchKey = key;
    const formChanges = new Map<string, () => void>();
    for (const [file, source] of view.formInputs) {
      if (watched.has(file)) formChanges.set(file, this.watchFormInput(view, file, source));
    }
    for (const root of roots.values()) {
      this.watchFiles(view, new vscode.RelativePattern(root, "**/*"), uri => {
        const path = sourceKey(uri.fsPath);
        if (/[\\/](?:StyleItems|Styles)[\\/]/.test(uri.fsPath)) view.editor?.invalidateCatalogs();
        const formChanged = formChanges.get(path);
        if (formChanged) formChanged();
        else if (watched.has(path) || isResourceCandidate(uri.fsPath)) this.schedule(view);
      });
    }
  }
  /** Git replaces files by pathname. A recursive workspace watcher can coalesce those
   * events or skip an excluded directory. Keep an exact watch for each open form input. */
  private watchFormInput(view: View, file: string, source: FormInputSource): () => void {
    let active = true;
    let sequence = 0;
    const check = async () => {
      const token = ++sequence;
      const snapshot = view.snapshot;
      const dependency = snapshot?.dependencies.find(input => input.id === source.id);
      if (dependency?.version === null) {
        try {
          const path = await existingSource(source.root, source.path);
          if ((await stat(path)).size <= 16 * 1024 * 1024) {
            const hash = createHash("sha256").update(await readFile(path)).digest("hex");
            // A pending refresh may already have read an intermediate checkout.
            if (hash === dependency.snapshot && snapshot === view.snapshot && !view.running && view.phase === "ready") return;
          }
        } catch { /* A removed or unreadable input also goes through the normal refresh. */ }
      }
      if (active && token === sequence) this.schedule(view);
    };
    const changed = () => { void check(); };
    const onStat = (current: Stats, previous: Stats) => {
      if (current.mtimeMs !== previous.mtimeMs || current.ctimeMs !== previous.ctimeMs || current.size !== previous.size
        || current.ino !== previous.ino || current.nlink !== previous.nlink) changed();
    };
    watchFile(file, { persistent: false, interval: 500 }, onStat);
    view.watchers.push({ dispose: () => { active = false; unwatchFile(file, onStat); } });
    return changed;
  }
  private async readPalette(client: FormSession, snapshot: FormSnapshot, node: FormNode): Promise<FormPalette | undefined> {
    if (!client.limits.propertyPalette || snapshot.status !== "ready") return;
    try { return await client.inspect(snapshot, node); }
    catch (error) { if (!(error instanceof ExplorerError && error.code === "obsolete")) this.log(`form_palette ${String(error)}`); }
  }
  private async updatePalette(view: View): Promise<void> {
    const { client, snapshot, selected } = view;
    if (!client || !snapshot || !selected || view.phase !== "ready") return;
    const selectedKey = identityKey(selected);
    const node = view.nodes.get(selectedKey);
    if (!node || (view.palette?.revision === snapshot.revision && identityKey(view.palette.identity) === selectedKey)) return;
    const palette = await this.readPalette(client, snapshot, node);
    if (!palette || view.closed || view.suspended || this.disposed || view.client !== client || view.snapshot !== snapshot
      || view.phase !== "ready" || !view.selected || identityKey(view.selected) !== selectedKey) return;
    view.palette = palette;
    this.publish(view, false);
  }
  // Only the ready handshake initializes navigation; model refreshes retain live UI state.
  private publish(view: View, model = true, initializeNavigation?: Frame): void {
    for (const frame of view.frames.values()) if (frame.ready) {
      const showSchema = frame.role === "main" || this.connection.state.kind === "ready" && this.connection.state.formLayoutEdit;
      const schema = showSchema ? view.editor?.schema : undefined;
      const updateSchema = showSchema && frame === initializeNavigation || frame.editSchema !== schema;
      const reuseTypeOptions = frame !== initializeNavigation && schema?.typeOptions !== undefined && schema.typeOptions === frame.editSchema?.typeOptions;
      frame.editSchema = schema;
      void frame.panel.webview.postMessage({ type: "state", sequence: ++view.sequence, title: frame.panel.title,
      previewTheme: view.inspectorState?.ui.previewTheme ?? "vscode", role: frame.role, phase: view.phase, notice: view.notice, locale: this.locale(), culture: Intl.DateTimeFormat().resolvedOptions().locale, os: process.platform, strings: this.strings(), detached: view.frames.has("preview"), handlerNavigation: view.client?.limits.handlerNavigation === true, handlerAuthoring: view.client?.limits.handlerAuthoring === true, referenceData: view.client?.limits.referenceData === true,
      ...(frame === initializeNavigation ? { previewNavigation: view.previewNavigation,
        ...(frame.role === "main" && view.inspectorState ? { inspectorState: view.inspectorState } : {}) } : {}),
      restore: { path: view.path, application: view.application ?? view.snapshot?.application ?? undefined, role: frame.role },
      draftStatus: view.editor?.status ?? null,
      propertySearch: view.client?.limits.propertySearch === true,
      ...(updateSchema ? reuseTypeOptions ? { editSchema: { ...schema, typeOptions: undefined }, reuseTypeOptions: true }
        : { editSchema: schema ?? null } : {}),
      authoring: !!view.editor?.schema?.writable && this.canEdit(view),
      formAttributeRename: this.connection.state.kind === "ready" && this.connection.state.formAttributeRename === true,
      formLayoutEdit: this.connection.state.kind === "ready" && this.connection.state.formLayoutEdit === true,
      formClipboard: this.connection.state.kind === "ready" && this.connection.state.formLayoutEdit === true,
      formLayout: this.connection.state.kind === "ready" ? this.connection.state.formLayout ?? null : null,
      ...(frame.role === "main" ? { palette: view.palette ?? null } : {}),
      // Status and palette updates can race with selection messages from another frame.
      ...((model || frame === initializeNavigation) && view.selected ? { selection: view.selected, identities: view.identities ?? [] } : {}),
      ...(model && view.snapshot ? { model: view.snapshot.model, profile: view.snapshot.profile, compatibilityMode: view.snapshot.compatibilityMode, interfaceCompatibilityMode: view.snapshot.interfaceCompatibilityMode, revision: view.snapshot.revision, formSessionId: view.snapshot.formSessionId } : {}) });
    }
  }
  private failure(view: View, error: unknown): void {
    if (view.closed || this.disposed) return;
    view.phase = view.snapshot ? "stale" : "loading";
    const reason = error instanceof ExplorerError ? error.details?.reason : undefined;
    view.notice = error instanceof ExplorerError && error.code === "incompatible" ? this.strings().incompatible!
      : view.snapshot ? this.strings().stale! : reason === "not_managed_form" ? this.strings().notManaged! : this.strings().unavailable!;
    this.log(JSON.stringify({ event: "form_preview_failed", code: error instanceof ExplorerError ? error.code : "requestFailed", reason })); this.publish(view, false);
  }
  private async openSource(path: string): Promise<vscode.TextDocument> {
    return vscode.workspace.openTextDocument(await this.sourceUri(path));
  }
  private navigationGuard(view: View, client: FormSession, snapshot: FormSnapshot, navigation: number): () => boolean {
    return () => !this.disposed && !view.closed && view.phase === "ready" && view.navigation === navigation
      && view.client === client && view.snapshot === snapshot && client.current === snapshot;
  }
  private async revealLocation(document: vscode.TextDocument, text: string, bytes: Buffer, location: Location,
    current: () => boolean): Promise<boolean> {
    if (!current()) return false;
    if (document.getText() !== text || querySnapshot(bytes.toString("utf8")) !== location.snapshot) throw new ExplorerError("sourceChanged");
    const position = formEditorRange(bytes, location.range.start, location.range.end, text,
      document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n");
    const editor = await vscode.window.showTextDocument(document, { preview: false });
    if (!current() || document.getText() !== text) return false;
    editor.selection = new vscode.Selection(document.positionAt(position.start), document.positionAt(position.end));
    editor.revealRange(editor.selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    return true;
  }
  private async locate(view: View, target: FormTarget): Promise<void> {
    const navigation = ++view.navigation, { client, snapshot } = view;
    if (!client || !snapshot || view.phase !== "ready") return;
    if (target.kind === "dataPath") {
      if (!isDataPath(target.path) || !snapshot.model.dataFields?.some(field => field.origin
        && field.path.length === target.path.length && field.path.every((part, index) => part === target.path[index]))) return;
    } else if (target.kind !== "definition" && (!isIdentity(target.identity) || !view.nodes.has(identityKey(target.identity)))) return;
    const current = this.navigationGuard(view, client, snapshot, navigation);
    try {
      const location = await client.locate(snapshot, target);
      if (!current()) return;
      const path = await existingSource(location.root, location.path);
      const dependency = snapshot.dependencies.find(dependency => dependency.id === location.source);
      if (!dependency) throw new ExplorerError("sourceChanged");
      if (dependency.version?.startsWith("eska-form-")) {
        await vscode.window.showTextDocument(await this.openSource(path), { preview: false });
        return;
      }
      const document = await this.openSource(path);
      const saved = dependency.version === null ? await readFile(path) : undefined;
      const text = document.getText();
      await this.revealLocation(document, text, saved ?? Buffer.from(text, "utf8"), location, current);
    } catch (error) { if (current()) throw error; }
  }
  private async settleHandler(view: View): Promise<void> {
    await view.running;
    if (view.timer) { clearTimeout(view.timer); view.timer = undefined; }
    view.wanted++;
    const running = this.refresh(view); view.running = running;
    try { await running; } finally { if (view.running === running) view.running = undefined; }
    if (view.closed || this.disposed || view.phase !== "ready") throw new ExplorerError("sourceChanged");
  }
  private async editHandler(view: View, target: EventTarget, event: string, navigation: number): Promise<{ name: string; bound: boolean }> {
    await this.settleHandler(view);
    const checked = () => {
      if (view.closed || this.disposed || view.navigation !== navigation || !this.canEdit(view)) throw new ExplorerError("sourceChanged");
    };
    checked();
    let client = view.client!, snapshot = view.snapshot!;
    let source = await client.handlerEditSource(target, event);
    checked();
    const original = { name: source.name, source: source.source, root: source.root, path: source.path };
    const context = () => ({ connection: this.connection, tree: view.tree, entry: view.entry, formPath: view.path,
      formSnapshot: snapshot.dependencies.find(input => input.role === "form" && input.id === snapshot.model.root.identity.source)?.snapshot ?? "", current: () => {
      checked(); if (client !== view.client || snapshot !== view.snapshot || client.current !== snapshot) throw new ExplorerError("sourceChanged");
    } });
    if (!source.exists) {
      // Validate the exact template before committing even an empty module.
      await client.handlerEditPlan(target, event, source, "", "new");
      await createHandlerModule(context(), source);
      await this.settleHandler(view); checked();
      client = view.client!; snapshot = view.snapshot!;
      source = await client.handlerEditSource(target, event);
      if (JSON.stringify(original) !== JSON.stringify({ name: source.name, source: source.source, root: source.root, path: source.path }) || !source.exists) throw new ExplorerError("sourceChanged");
    }
    const document = await this.openSource(await existingSource(source.root, source.path));
    let plan = await client.handlerEditPlan(target, event, source, document.getText(), String(document.version));
    context().current();
    if (await applyHandlerPlan(context(), document, plan)) {
      await this.settleHandler(view); checked(); client = view.client!; snapshot = view.snapshot!;
      source = await client.handlerEditSource(target, event);
      if (source.name !== original.name || source.source !== original.source) throw new ExplorerError("sourceChanged");
      plan = await client.handlerEditPlan(target, event, source, document.getText(), String(document.version));
      if (plan.change) throw new ExplorerError("sourceChanged");
    }
    const text = document.getText();
    if (!await this.revealLocation(document, text, Buffer.from(text, "utf8"), plan, this.navigationGuard(view, client, snapshot, navigation))) throw new ExplorerError("sourceChanged");
    return { name: source.name, bound: source.bound };
  }

  private async validateRelationships(view: View, frame: Frame, client: FormSession, snapshot: FormSnapshot): Promise<void> {
    const handlers: { index: number; resolved: boolean }[] = [];
    const documents = new Map<string, Promise<vscode.TextDocument>>();
    const resolved = new Map<string, boolean>();
    const current = () => !view.closed && !this.disposed && view.snapshot === snapshot && view.client === client
      && view.frames.get("main") === frame;
    for (const [index, handler] of (snapshot.model.handlers ?? []).entries()) {
      if (!current()) return;
      try {
        const source = await client.handlerSource(index, snapshot.revision);
        const key = JSON.stringify([source.root, source.path]);
        let open = documents.get(key);
        if (!open) {
          open = existingSource(source.root, source.path).then(path => this.openSource(path));
          documents.set(key, open);
        }
        const document = await open;
        const version = String(document.version), declaration = JSON.stringify([key, version, handler.name]);
        let success = resolved.get(declaration);
        if (success === undefined) {
          success = await client.locateHandler(index, source, document.getText(), version).then(() => true, error => {
            if (current() && error instanceof ExplorerError && ["handler_not_found", "handler_ambiguous"].includes(error.domain ?? "")) return false;
            throw error;
          });
          resolved.set(declaration, success);
        }
        handlers.push({ index, resolved: success });
      } catch (error) {
        if (!current()) return;
        if (error instanceof ExplorerError && (error.code === "sourceMissing" || error.domain === "handler_unavailable"))
          handlers.push({ index, resolved: false });
      }
    }
    if (current()) void frame.panel.webview.postMessage({ type: "relationshipValidation", revision: snapshot.revision, formSessionId: snapshot.formSessionId, handlers });
  }

  private async handler(view: View, index: number, navigation: number): Promise<void> {
    const { client, snapshot } = view;
    if (!client || !snapshot?.model.handlers?.[index] || view.phase !== "ready") throw new ExplorerError("sourceChanged");
    const current = this.navigationGuard(view, client, snapshot, navigation);
    const source = await client.handlerSource(index, snapshot.revision);
    if (!current()) return;
    const path = await existingSource(source.root, source.path);
    const document = await this.openSource(path);
    if (!current()) return;
    const text = document.getText(), location = await client.locateHandler(index, source, text, String(document.version));
    if (await this.revealLocation(document, text, Buffer.from(text, "utf8"), location, current)) {
      view.notice = snapshot.modelComplete ? "" : this.strings().incomplete!;
      this.publish(view, false);
    }
  }

  /** Reconnect only to the replacement tree supplied by the owning Explorer, preserving the visible last model. */
  changed(tree: MetadataTree | undefined, declarations?: ProjectTree): void {
    for (const view of this.views.values()) {
      if (!tree || (view.tree === tree && !projectEnabled(view.entry.project.info))) {
        this.clearWatchers(view);
        view.activityKey = "";
        view.suspended = true;
        view.phase = "disconnected";
        view.notice = this.strings().disconnected!;
        this.publish(view, false);
        continue;
      }
      const catalogsChanged = view.tree === tree && view.entry.project === declarations && view.editor !== undefined;
      if (catalogsChanged) view.editor?.invalidateCatalogs();
      // The root declaration notification can arrive after checkout refreshed the form XML.
      // Ordinary metadata repaints leave the open editor and its input watchers alone.
      if (catalogsChanged || view.suspended || view.tree !== tree
        || view.activityKey !== JSON.stringify(tree.projects.map(project => [project.key, projectEnabled(project.info)]))) {
        view.suspended = false;
        this.schedule(view);
      }
    }
  }
  private async restore(panel: vscode.WebviewPanel, state: unknown): Promise<void> {
    try {
      if (!isRecord(state) || state.schemaVersion !== 1 || typeof state.path !== "string" || !isAbsolute(state.path) || !["main", "preview"].includes(String(state.role))) throw new ExplorerError("sourceMissing");
      const tree = await this.ensureTree(); if (!tree) throw new ExplorerError("obsolete");
      const entry = await formEntry(tree, state.path);
      const view = await this.view(tree, entry, state.path, typeof state.application === "string" ? state.application : undefined);
      if (!view.selected && isIdentity(state.selection)) view.selected = state.selection;
      const role = state.role as Role; if (view.frames.has(role)) { panel.dispose(); view.frames.get(role)?.panel.reveal(); return; }
      if (role === "main") {
        const inspector = parseInspectorState(state);
        if (inspector) {
          // Workspace state can contain a newer choice made in the detached panel.
          inspector.ui.previewTheme = view.inspectorState?.ui.previewTheme ?? inspector.ui.previewTheme;
          view.inspectorState = inspector;
          if (inspector.selection && !view.snapshot) view.selected = inspector.selection;
        }
      }
      this.frame(view, role, panel); this.schedule(view, 0);
    } catch (error) { panel.dispose(); this.log(`form_restore ${error instanceof ExplorerError ? error.code : "requestFailed"}`); }
  }
  private release(view: View): void {
    if (view.closed) return;
    view.closed = true;
    view.editor?.dispose();
    this.views.delete(view.key);
    if (view.timer) clearTimeout(view.timer);
    this.clearWatchers(view);
    const closing = (async () => { await view.running; await view.client?.close(); })().catch(error => this.log(`form_close ${String(error)}`));
    this.closing.add(closing); void closing.finally(() => this.closing.delete(closing));
  }
  private async suspend(): Promise<void> {
    const views = [...this.views.values()]; this.changed(undefined);
    for (const view of views) { if (view.timer) clearTimeout(view.timer); await view.running; await view.client?.close().catch(() => {}); view.client = undefined; }
  }
  shutdown(): Promise<void> {
    if (!this.stopping) this.stopping = (async () => { this.disposed = true; for (const disposable of this.disposables) disposable.dispose(); for (const view of [...this.views.values()]) { this.release(view); for (const frame of view.frames.values()) frame.panel.dispose(); } await Promise.allSettled([...this.closing]); await this.flushInspectors(); })();
    return this.stopping;
  }
  dispose(): void { void this.shutdown(); }
}
