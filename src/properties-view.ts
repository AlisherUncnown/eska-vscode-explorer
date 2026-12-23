import { isAbsolute, relative, resolve, sep } from "node:path";
import { nativePath } from "./source.js";
import { choiceLinkNames, editingSchema, fieldId, propertyChange, isPropertyKey, type EditingView, type PropertyChange, type EditingField } from "./property-editing.js";
import { typeChoiceGroup, type TypeChoiceGroup } from "./property-type-group.js";
import { renamePlan } from "./metadata-rename.js";
import { reviewRename } from "./property-rename-review.js";
import { pickPropertyValue } from "./property-value-picker.js";
import * as vscode from "vscode";
import { message } from "./messages.js";
import { ExplorerError, isRecord, type WirePath } from "./protocol.js";
import { objectSynonym, propertyChoices, type PropertyChoice, type PropertyKey } from "./properties.js";
import { presentedItems, referenceTargets } from "./property-presentation.js";
import { revealHit } from "./search.js";
import { metadataIcons } from "./icons.js";
import { picturePreview, type PicturePreview } from "./picture.js";
import { visiblePropertyRows, type VisibleProperty } from "./property-rows.js";
import { nodeKey, type MetadataTree, type TreeEntry } from "./tree.js";

const scopedReferenceReviews = {
  PredefinedAccountDimensions: ["subkontoReviewTitle", "subkontoReviewDetail"],
  PredefinedCalculationBase: ["calculationBaseReviewTitle", "calculationBaseReviewDetail"],
  PredefinedCalculationLeading: ["calculationLeadingReviewTitle", "calculationOtherReviewDetail"],
  PredefinedCalculationDisplaced: ["calculationDisplacedReviewTitle", "calculationOtherReviewDetail"],
} as const;

function scopedReferenceReview(domain: string | undefined) {
  return domain && Object.hasOwn(scopedReferenceReviews, domain)
    ? scopedReferenceReviews[domain as keyof typeof scopedReferenceReviews] : undefined;
}


type Language = "ru-RU" | "en-US";

interface TypePickerSession {
  request: number;
  field: number;
  projectVersion: string;
  revision: number;
  schemaSnapshot: string;
  contextSnapshot: string | null | undefined;
  controller: AbortController;
  multiple: boolean;
  options?: { key: PropertyKey; label: string; detail: string; picked: boolean; group?: TypeChoiceGroup }[];
}

function sameType(left: PropertyKey, right: PropertyKey): boolean {
  return left.name === right.name && left.namespace === right.namespace;
}

interface ViewState {
  type: "state";
  revision: number;
  title: string;
  path: string;
  status: "loading" | "ready" | "stale" | "error";
  notice: string;
  readOnly: boolean;
  sourceAvailable: boolean;
  labels: Record<string, string>;
  language: Language;
  icons: Record<string, Record<string, string>>;
  picture: PicturePreview | { status: "loading" } | undefined;
  editing: EditingView;
  choiceLinkRemovable: boolean;
  properties: VisibleProperty[];
}

/** One editor tab belongs to one project-scoped metadata identity. */
class PropertyTab implements vscode.Disposable {
  readonly panel: vscode.WebviewPanel;
  private choices: PropertyChoice[] = [];
  private picture: PicturePreview | undefined;
  private ready = false;
  private disposed = false;
  private revision = 0;
  private dirty = true;
  private version = "";
  private controller: AbortController | undefined;
  private state: ViewState;
  private editor: EditingView = { unlocked: false, busy: false, blocked: false, schema: undefined, drafts: {}, draftTitles: {} };
  private readonly pendingEdits = new Map<string, PropertyChange>();
  private pendingInvalidation = false;
  private lockAfterSave = false;
  private refreshing = false;
  private externalCheck = 0;
  private checkingExternal = false;
  private renameController: AbortController | undefined;
  private renameDraft: string | undefined;
  private choiceLinkPicking = false;
  private typePicker: TypePickerSession | undefined;

  constructor(private readonly context: vscode.ExtensionContext, private tree: MetadataTree, private entry: TreeEntry,
    private readonly language: () => Language, private readonly currentTree: () => MetadataTree | undefined,
    private readonly openXml: (entry: TreeEntry, choice: PropertyChoice) => Promise<void>,
    private readonly openReference: (tree: MetadataTree, entry: TreeEntry) => Promise<void>,
    private readonly closed: () => void) {
    const roots = [vscode.Uri.joinPath(context.extensionUri, "resources", "properties"),
      vscode.Uri.joinPath(context.extensionUri, "resources", "icons"), vscode.Uri.joinPath(context.extensionUri, "resources", "shared"),
      vscode.Uri.joinPath(context.extensionUri, "out")];
    const label = entry.node.label.kind === "name" ? entry.node.label.text : entry.node.label.translations[language()];
    const title = `${label} · ${message(vscode.env.language, "properties")}`;
    this.panel = vscode.window.createWebviewPanel("eska.explorer.properties", title, vscode.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: roots });
    this.state = this.makeState("loading", message(vscode.env.language, "propertyLoading"));
    this.panel.webview.html = this.html();
    this.panel.onDidDispose(() => this.dispose());
    this.panel.onDidChangeViewState(() => {
      if (this.panel.visible && this.dirty && this.tree === this.currentTree()) void this.load();
    });
    this.panel.webview.onDidReceiveMessage((input: unknown) => { void this.receive(input); });
    this.updateTitle();
  }

  /** Prefer a retained entry after rename; logical identity also allows reconnecting an existing tab. */
  matches(entry: TreeEntry, exact = false): boolean {
    return exact ? this.entry === entry : this.entry.project.key === entry.project.key
      && nodeKey(this.entry.node.id) === nodeKey(entry.node.id);
  }

  /** Existing object tabs return to focus and bind to the freshest tree entry. */
  async show(tree: MetadataTree, entry: TreeEntry): Promise<void> {
    this.tree = tree;
    this.entry = entry;
    // Start before reveal: its visibility event must not schedule a second read.
    const loading = this.editor.unlocked || Object.keys(this.editor.drafts).length ? Promise.resolve() : this.load();
    this.panel.reveal(this.panel.viewColumn);
    await loading;
  }

  /** Remember hidden invalidations and ignore presentation-only tree changes. */
  changed(tree: MetadataTree, entries: TreeEntry[] | undefined): void {
    if (this.disposed || this.tree !== tree || this.version === this.projectVersion()) return;
    this.version = this.projectVersion();
    if (entries && !this.editor.schema?.contextSnapshot && !presentedItems(this.choices).some(item => item.status)) {
      let cursor: TreeEntry | undefined = this.entry;
      while (cursor && !entries.includes(cursor)) cursor = tree.parent(cursor);
      if (!cursor) return;
    }
    if (this.refreshing) return;
    if (this.editor.busy) { this.pendingInvalidation = true; return; }
    if (this.editor.unlocked || Object.keys(this.editor.drafts).length) {
      void this.checkExternalChange();
      return;
    }
    this.dirty = true;
    this.controller?.abort();
    this.revision++;
    this.state = this.makeState("loading", message(vscode.env.language, "propertyLoading"));
    this.publish();
    if (this.panel.visible) void this.load();
  }

  /** Ordered backend tokens distinguish data changes from lazy branch repainting. */
  private projectVersion(): string {
    const { generation, eventSequence } = this.entry.project.info;
    return `${generation}:${eventSequence}`;
  }

  /** Show the current status again when VS Code recreates a hidden webview. */
  private publish(): void {
    if (this.ready && !this.disposed) void this.panel.webview.postMessage(this.state);
  }

  /** Read only this object's properties and ignore requests superseded by refresh or disposal. */
  async load(): Promise<void> {
    if (this.disposed || this.editor.busy) return;
    this.dirty = false;
    this.version = this.projectVersion();
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    const revision = ++this.revision;
    const tree = this.tree;
    const entry = this.entry;
    this.picture = undefined;
    this.state = this.makeState("loading", message(vscode.env.language, "propertyLoading"));
    this.publish();
    try {
      if (tree !== this.currentTree() || entry.project.nodes.get(nodeKey(entry.node.id)) !== entry
        || !["object", "standardAttribute"].includes(entry.node.id.kind)) throw new ExplorerError("obsolete");
      if (this.editor.unlocked && entry.node.id.kind === "object") {
        this.editor.schema = editingSchema(await tree.request(entry.project, "metadata/propertyEditing", { objectId: entry.node.id.objectId }, controller.signal));
        if (controller.signal.aborted || this.disposed || revision !== this.revision) return;
      }
      const result = await tree.request(entry.project, "metadata/properties", entry.node.id.kind === "object"
        ? { objectId: entry.node.id.objectId } : { node: entry.node.id }, controller.signal);
      if (controller.signal.aborted || this.disposed || revision !== this.revision) return;
      if (tree !== this.currentTree() || entry.project.nodes.get(nodeKey(entry.node.id)) !== entry) throw new ExplorerError("obsolete");
      if (this.editor.unlocked) {
        this.editor.blocked = false;
        this.pendingEdits.clear();
      }
      this.choices = propertyChoices(result, vscode.env.language);
      this.picture = picturePreview(result.picture);
      this.editor.blocked = false;
      this.updateTitle();
      this.state = this.makeState("ready", "");
      this.publish();
    } catch (error) {
      if (controller.signal.aborted || this.disposed || revision !== this.revision) return;
      const failure = error instanceof ExplorerError ? error : new ExplorerError("requestFailed");
      if (this.editor.unlocked && this.choices.length) {
        this.editor.blocked = true;
        this.state = this.makeState("ready", message(vscode.env.language, "propertyConflict"));
        this.publish();
        return;
      }
      this.choices = [];
      this.updateTitle();
      this.state = this.makeState(failure.code === "obsolete" ? "stale" : "error", message(vscode.env.language,
        failure.code === "obsolete" ? "propertyStale" : failure.code));
      this.publish();
    }
  }

  /** Connection replacement leaves the tab visible but prevents stale XML navigation. */
  stale(): void {
    this.renameController?.abort();
    this.editor.unlocked = false;
    this.editor.blocked = true;
    this.pendingEdits.clear();
    this.controller?.abort();
    this.dirty = false;
    this.revision++;
    this.choices = [];
    this.picture = undefined;
    this.updateTitle();
    this.state = this.makeState("stale", message(vscode.env.language, "propertyStale"));
    this.publish();
  }

  /** Recompute visible labels after a tree-language change. */
  relabel(): void {
    this.updateTitle();
    this.state = this.makeState(this.state.status, this.state.notice);
    this.publish();
  }

  /** Bind XML actions to the snapshot actually displayed, including its original indexes. */
  private async receive(input: unknown): Promise<void> {
    if (!isRecord(input) || this.disposed) return;
    if (input.type === "ready") {
      this.closeTypePicker();
      this.ready = true;
      this.publish();
    } else if (input.type === "closeTypePicker") {
      if (this.typePicker?.request === input.request) this.closeTypePicker();
    } else if (input.type === "refresh") {
      await this.refresh();
    } else if (["toggleLock", "draft", "commit", "applyDraft", "cancelDraft", "pickType", "applyTypes", "pickReference", "pickValue", "addChoiceLink", "removeChoiceLink", "rename", "predefinedMove", "undo", "redo"].includes(String(input.type))) {
      await this.edit(input);
    } else if (input.type === "openReference" && typeof input.target === "string"
      && input.revision === this.state.revision && this.state.status === "ready" && !this.editor.blocked
      && this.tree === this.currentTree() && referenceTargets(this.choices).has(input.target)) {
      await this.followReference(input.target);
    } else if (input.type === "openXml" && input.revision === this.state.revision && Number.isSafeInteger(input.index)) {
      const choice = this.choices[input.index as number];
      if (choice && this.entry.node.id.kind === "object" && this.state.status === "ready" && !this.editor.blocked && this.tree === this.currentTree()) {
        await this.openXml(this.entry, choice);
      }
    }
  }

  /** Explicit reread bypasses a stale descriptor cache even before its watcher event arrives. */
  private async refresh(): Promise<void> {
    if (this.editor.busy || this.refreshing) return;
    this.closeTypePicker();
    this.refreshing = true;
    this.editorNotice("propertyLoading");
    try {
      if (this.editor.unlocked || this.editor.blocked) {
        await this.tree.request(this.entry.project, "metadata/refresh", { node: this.entry.node.id });
      }
      await this.load();
    } catch {
      this.blockEditing("propertyConflict");
    } finally {
      this.refreshing = false;
      this.state = this.makeState(this.state.status, this.state.notice);
      this.publish();
    }
  }

  /** Read external changes without discarding drafts or mistaking our own watcher event for a conflict. */
  private async checkExternalChange(): Promise<void> {
    const expected = this.editor.schema?.snapshot;
    const context = this.editor.schema?.contextSnapshot;
    if (!expected || this.entry.node.id.kind !== "object") return;
    this.closeTypePicker();
    const check = ++this.externalCheck;
    const objectId = this.entry.node.id.objectId;
    this.checkingExternal = true;
    this.state = this.makeState(this.state.status, this.state.notice); this.publish();
    try {
      const result = editingSchema(await this.tree.request(this.entry.project, "metadata/propertyEditing", { objectId }));
      if (this.disposed || check !== this.externalCheck || expected !== this.editor.schema?.snapshot || context !== this.editor.schema?.contextSnapshot
        || this.entry.node.id.kind !== "object" || objectId !== this.entry.node.id.objectId) return;
      if (result.snapshot !== expected || result.contextSnapshot !== context || !result.writable) this.blockEditing("propertyConflict");
      else this.editor.schema = result;
    } catch { if (!this.disposed && check === this.externalCheck) this.blockEditing("propertyConflict"); }
    finally {
      if (check === this.externalCheck) {
        this.checkingExternal = false;
        if (!this.disposed) {
          this.state = this.makeState(this.state.status, this.state.notice); this.publish();
          await this.flushPendingEdit();
        }
      }
    }
  }

  private closeTypePicker(): void {
    this.typePicker?.controller.abort();
    this.typePicker = undefined;
  }

  private isTypePickerCurrent(session: TypePickerSession): boolean {
    const schema = this.editor.schema;
    return !this.disposed && !this.refreshing && !this.checkingExternal && this.tree === this.currentTree()
      && vscode.workspace.isTrusted && this.editor.unlocked && !this.editor.busy && !this.editor.blocked
      && schema?.writable === true && schema.snapshot === session.schemaSnapshot && schema.contextSnapshot === session.contextSnapshot
      && session.revision === this.revision && session.projectVersion === this.projectVersion();
  }

  private async openTypePicker(field: EditingField, index: number, request: number): Promise<void> {
    const schema = this.editor.schema;
    if (!schema || this.entry.node.id.kind !== "object") return;
    this.closeTypePicker();
    const session: TypePickerSession = {
      request, field: index, revision: this.revision, projectVersion: this.projectVersion(), schemaSnapshot: schema.snapshot,
      contextSnapshot: schema.contextSnapshot, controller: new AbortController(),
      multiple: field.schema.kind === "types" && field.schema.singleType !== true
        && !["cubeDimension", "cubeMeasure"].includes(field.schema.domain ?? ""),
    };
    this.typePicker = session;
    const reply = (options?: TypePickerSession["options"], error?: string) => {
      if (this.typePicker !== session || this.disposed) return;
      void this.panel.webview.postMessage({ type: "typeChoices", request, revision: session.revision, field: index,
        multiple: session.multiple, error, options: options?.map(({key, label, detail, picked, group}, index) => {
        const separator = group ? label.indexOf(" · ") : -1;
        return { index, label: separator < 0 ? label : label.slice(separator + 3), detail, name: key.name, picked, ...(group && { group }) };
      }) });
    };
    if (!this.isTypePickerCurrent(session)) { reply(); return; }
    try {
      const result = await this.tree.request(this.entry.project, "metadata/propertyTypeChoices",
        { objectId: this.entry.node.id.objectId, path: field.path }, session.controller.signal);
      if (!this.isTypePickerCurrent(session)) { reply(); return; }
      if (!Array.isArray(result.choices)) { reply(); return; }
      const draft = this.editor.drafts[fieldId(field.path)];
      const stored = field.schema.keys ?? (field.schema.key ? [field.schema.key] : []);
      const current = draft?.kind === "types" ? draft.keys : draft?.kind === "dataType" ? [draft.key] : stored;
      const options = result.choices.flatMap(item => {
        if (!isRecord(item) || !isPropertyKey(item.key) || !isRecord(item.caption)) return [];
        const key = item.key;
        const caption = item.caption[this.language()];
        const group = typeChoiceGroup(item.metadataKind, key.name, this.language());
        return [{ key, label: typeof caption === "string" && caption ? caption : key.name,
          detail: item.metadataKind ? key.name.split(".").slice(1).join(".") : "",
          picked: current.some(previous => sameType(previous, key)), ...(group && { group }) }];
      });
      // A partial registry must never silently discard a stored or draft type.
      const required = current === stored ? stored : [...stored, ...current];
      if (required.some(key => !options.some(item => sameType(item.key, key)))) {
        reply(undefined, message(vscode.env.language, "propertyTypesIncomplete"));
        return;
      }
      session.options = options;
      reply(session.options);
    } catch { reply(); }
  }

  private async applyTypes(field: EditingField, input: Record<string, unknown>): Promise<void> {
    const session = this.typePicker;
    const selection = input.selection;
    const options = session?.options;
    if (!session || !options || session.field !== input.field || session.request !== input.request || !this.isTypePickerCurrent(session)
      || !Array.isArray(selection) || selection.length > options.length
      || (!session.multiple && selection.length !== 1) || new Set(selection).size !== selection.length
      || !selection.every(index => Number.isSafeInteger(index) && index >= 0 && index < options.length)) return;
    const chosen = selection.map(index => options[index]!);
    const id = fieldId(field.path);
    this.closeTypePicker();
    const previous = field.schema.keys ?? (field.schema.key ? [field.schema.key] : []);
    // Preserve the order of retained types, and append new ones only after the retained ones.
    const keys = [...previous.filter(key => chosen.some(item => sameType(item.key, key))),
      ...chosen.filter(item => !previous.some(key => sameType(item.key, key))).map(item => item.key)];
    if (keys.length === previous.length && keys.every((key, index) => sameType(key, previous[index]!))
      && !this.editor.drafts[id]) return;
    if (field.schema.domain === "predefinedCharacteristic") {
      if (!keys.length) { this.editorNotice("characteristicTypeRequired"); return; }
      const removed = previous.filter(key => !keys.some(next => sameType(next, key)));
      if (removed.length) {
        const language = this.language();
        const title = (key: PropertyKey): string => options.find(item => sameType(item.key, key))?.label ?? key.name;
        const apply = message(language, "propertyApply");
        const approved = await vscode.window.showWarningMessage(message(language, "characteristicTypeReviewTitle", this.heading().title),
          { modal: true, detail: message(language, "characteristicTypeReviewDetail", removed.map(title).join(", "), keys.map(title).join(", ")) }, apply);
        if (approved !== apply || !this.isTypePickerCurrent(session)) return;
      }
    }
    const change: PropertyChange = field.schema.kind === "types" ? { kind: "types", keys } : { kind: "dataType", key: chosen[0]!.key };
    this.editor.drafts[id] = change;
    this.editor.draftTitles[id] = keys.map(key => chosen.find(item => sameType(item.key, key))?.label ?? key.name).join(", ");
    await this.writeEdit(id, change);
  }

  /** Keep the displayed snapshot and draft values intact until an explicit reread. */
  private blockEditing(key: "propertyConflict" | "propertyWriteUnknown" | "propertyBusy" | "propertyRecovery"): void {
    this.editor.blocked = true;
    this.pendingEdits.clear();
    this.editorNotice(key);
  }

  private get compactCard(): boolean {
    return this.entry.node.metadataKind === "catalog" || this.entry.node.metadataKind === "document";
  }

  private editingHint(): Parameters<typeof message>[1] {
    return this.editor.schema?.fields.some(field => field.schema.domain === "styleFontHeight")
      ? "propertyStyleFontHeightEditingHint" : this.compactCard ? "propertyCompactEditingHint" : "propertyEditingHint";
  }

  /** Editing status updates reuse the current values rather than starting another source load. */
  private editorNotice(key: Parameters<typeof message>[1]): void {
    this.state = this.makeState(this.state.status, message(vscode.env.language, key === "propertyEditingHint" ? this.editingHint() : key));
    this.publish();
  }

  /** Bind every proposal to the advertised field and displayed revision before queuing it. */
  private async edit(input: Record<string, unknown>): Promise<void> {
    if (this.refreshing || input.revision !== this.revision || this.state.status !== "ready" || this.tree !== this.currentTree()
      || this.entry.node.id.kind !== "object") return;
    if (input.type === "toggleLock") {
      this.closeTypePicker();
      if (this.editor.busy) { this.lockAfterSave = true; this.renameController?.abort(); return; }
      if (this.editor.unlocked) {
        this.editor.unlocked = false;
        this.pendingEdits.clear();
        this.editorNotice("propertyReadOnly");
        return;
      }
      try {
        const revision = this.revision;
        const result = await this.tree.request(this.entry.project, "metadata/propertyEditing", { objectId: this.entry.node.id.objectId });
        if (revision !== this.revision || this.disposed) return;
        this.editor.schema = editingSchema(result);
        if (!this.editor.schema.writable || (!this.editor.schema.fields.length && !this.editor.schema.renameAvailable && !this.editor.schema.predefinedMoveAvailable && !this.editor.schema.choiceLinkList) || !vscode.workspace.isTrusted) { this.editorNotice("propertyLocked"); return; }
        this.editor.unlocked = true;
        this.editor.blocked = false;
        this.editorNotice("propertyEditingHint");
      } catch { this.editorNotice("propertyLocked"); }
      return;
    }
    if (!this.editor.unlocked || !this.editor.schema) return;
    if (input.type === "addChoiceLink" || input.type === "removeChoiceLink") {
      await this.editChoiceLinks(input.type);
      return;
    }
    if (input.type === "rename") { await this.rename(); return; }
    if (input.type === "predefinedMove") { await this.movePredefined(); return; }
    if (input.type === "undo" || input.type === "redo") {
      if (Object.keys(this.editor.drafts).length) { this.editorNotice("propertyDraftsFirst"); return; }
      await this.writeEdit(undefined, undefined, input.type);
      return;
    }
    const field = this.editor.schema.fields[Number(input.field)];
    if (!Number.isSafeInteger(input.field) || !field) return;
    const id = fieldId(field.path);
    if (input.type === "cancelDraft") {
      delete this.editor.drafts[id];
      delete this.editor.draftTitles[id];
      this.pendingEdits.delete(id);
      const notice = !this.editor.blocked && !this.editor.busy && !Object.keys(this.editor.drafts).length
        ? message(vscode.env.language, this.editingHint()) : this.state.notice;
      this.state = this.makeState(this.state.status, notice);
      this.publish();
      return;
    }
    if (input.type === "applyDraft") {
      const change = this.editor.drafts[id];
      if (change) await this.writeEdit(id, change);
      return;
    }
    if (input.type === "pickType" || input.type === "applyTypes") {
      if (!["dataType", "types"].includes(field.schema.kind) || !Number.isSafeInteger(input.request)) return;
      if (input.type === "pickType") await this.openTypePicker(field, input.field as number, input.request as number);
      else await this.applyTypes(field, input);
      return;
    }
    if (input.type === "pickReference") {
      if (this.editor.busy || this.editor.blocked || !["reference", "references"].includes(field.schema.kind)) return;
      try {
        const revision = this.revision;
        const result = await this.tree.request(this.entry.project, "metadata/propertyReferenceChoices", { objectId: this.entry.node.id.objectId, path: field.path });
        const options = (Array.isArray(result.choices) ? result.choices : []).filter(isRecord)
          .filter(item => typeof item.value === "string" && isRecord(item.caption))
          .map(item => ({ label: String((item.caption as Record<string, unknown>)[this.language()] ?? item.value), value: item.value as string }));
        if (field.schema.nullable) options.unshift({ label: message(vscode.env.language, "propertyUnset"), value: "" });
        const draft = this.editor.drafts[id];
        const values = draft?.kind === "references" ? draft.values : field.schema.values ?? [];
        const items = options.map(item => ({ ...item, picked: values.includes(item.value) }));
        const settings = { title: message(vscode.env.language, "propertyChooseReference"), matchOnDescription: true };
        const selected = field.schema.kind === "references" ? await vscode.window.showQuickPick(items, { ...settings, canPickMany: true })
          : await vscode.window.showQuickPick(items, settings);
        if (!selected || revision !== this.revision || this.disposed) return;
        // Keep the relative order of existing references when a picker only changes membership.
        let change: PropertyChange;
        if (Array.isArray(selected)) {
          const picked = new Set(selected.map(item => item.value));
          const retained = values.filter(value => picked.delete(value));
          change = { kind: "references", values: [...retained, ...picked] };
        } else {
          change = { kind: "text", value: selected.value };
        }
        const review = scopedReferenceReview(field.schema.domain);
        if (review && change.kind === "references") {
          const previous = field.schema.values ?? [];
          if (JSON.stringify(previous) === JSON.stringify(change.values)) return;
          const language = this.language();
          const name = this.heading().title;
          const sequence = (list: readonly string[]): string => list.map((value, index) =>
            `${index + 1}. ${options.find(item => item.value === value)?.label ?? value}`).join("\n")
            || message(language, "propertyUnset");
          const apply = message(language, "propertyApply");
          const approved = await vscode.window.showWarningMessage(message(language, review[0], name),
            { modal: true, detail: message(language, review[1], sequence(previous), sequence(change.values)) }, apply);
          if (approved !== apply || revision !== this.revision || this.disposed) return;
        }
        this.editor.drafts[id] = change;
        this.editor.draftTitles[id] = Array.isArray(selected) ? selected.map(item => item.label).join(", ") : selected.label;
        await this.writeEdit(id, change);
      } catch { this.editorNotice("requestFailed"); }
      return;
    }
    if (input.type === "pickValue") {
      if (this.editor.busy || this.editor.blocked || field.schema.kind !== "value") return;
      const revision = this.revision, objectId = this.entry.node.id.objectId;
      try {
        const selected = await pickPropertyValue(vscode.window, field, this.language(), this.editor.drafts[id],
          type => this.tree.request(this.entry.project, "metadata/propertyValueChoices", { objectId, path: field.path, key: type.key }),
          () => this.tree.request(this.entry.project, "metadata/propertyTypeChoices", { objectId, path: field.path }));
        if (!selected || revision !== this.revision || this.disposed) return;
        this.editor.drafts[id] = selected.change;
        this.editor.draftTitles[id] = selected.title;
        this.state = this.makeState(this.state.status, this.state.notice);
        this.publish();
        await this.writeEdit(id, selected.change);
      } catch { this.editorNotice("requestFailed"); }
      return;
    }
    const change = propertyChange(input.change, field);
    if (!change) return;
    if (change.kind === "text" && change.value === field.value) delete this.editor.drafts[id];
    else this.editor.drafts[id] = change;
    // The host retains every draft, including when VS Code destroys a hidden webview.
    this.state = this.makeState(this.state.status, this.state.notice);
    if (input.type === "commit" && this.editor.drafts[id]) {
      if (this.editor.busy) this.pendingEdits.set(id, change);
      else await this.writeEdit(id, change);
    }
  }

  /** A structural operation touches references and payloads throughout the selected source. */
  private dirtyProject(): boolean {
    const source = resolve(nativePath(this.entry.project.info.sourcePath));
    return vscode.workspace.textDocuments.some(document => {
      if (!document.isDirty || document.uri.scheme !== "file") return false;
      const path = relative(source, resolve(document.uri.fsPath));
      return path !== "" && !isAbsolute(path) && !path.split(sep).includes("..");
    });
  }

  /** The backend offers only destinations proven to retain the declaration's source context. */
  private async movePredefined(): Promise<void> {
    if (!this.editor.unlocked || !this.editor.schema?.predefinedMoveAvailable || this.editor.busy || this.checkingExternal || this.editor.blocked
      || !vscode.workspace.isTrusted || this.entry.node.id.kind !== "object") return;
    if (Object.keys(this.editor.drafts).length) { this.editorNotice("propertyDraftsFirst"); return; }
    if (this.dirtyProject()) { this.editorNotice("renameDirtyProject"); return; }
    const objectId = this.entry.node.id.objectId, revision = this.revision, language = this.language();
    const controller = new AbortController(); this.renameController = controller;
    const valid = (): boolean => !this.disposed && !controller.signal.aborted && revision === this.revision && this.tree === this.currentTree();
    this.editor.busy = true;
    let writing = false;
    try {
      const result = await this.tree.request(this.entry.project, "metadata/predefinedMoveTargets", { objectId }, controller.signal);
      if (!valid()) return;
      if (!Array.isArray(result.targets) || !result.targets.every(item => isRecord(item) && typeof item.id === "string"
        && Array.isArray(item.path) && item.path.every((part: unknown) => typeof part === "string"))) throw new ExplorerError("protocolInvalid");
      const targets = result.targets as { id: string; path: string[] }[];
      if (!targets.length) { this.editorNotice("predefinedMoveNone"); return; }
      const selected = await vscode.window.showQuickPick(targets.map(item => ({
        id: item.id, label: item.path.join(" / ") || message(language, "predefinedMoveRoot"),
      })), { title: message(language, "predefinedMoveTitle") });
      if (!selected || !valid()) return;
      const request = { objectId, parent: selected.id };
      const preview = await this.tree.request(this.entry.project, "metadata/predefinedMovePreview", request, controller.signal);
      if (!valid()) return;
      if (preview.applyAvailable === false) { this.editorNotice("predefinedMoveBlocked"); return; }
      const plan = renamePlan(preview);
      if (plan.objectId !== objectId || typeof preview.token !== "string" || !/^[a-f0-9]{64}$/.test(preview.token))
        throw new ExplorerError("protocolInvalid");
      const apply = message(language, "predefinedMoveApply");
      const accepted = await vscode.window.showWarningMessage(message(language, "predefinedMoveConfirm", this.heading().title, selected.label),
        { modal: true, detail: message(language, "predefinedMoveDetail") }, apply);
      if (accepted !== apply || !valid()) return;
      if (this.dirtyProject()) { this.editorNotice("renameDirtyProject"); return; }
      writing = true;
      this.editorNotice("propertySaving");
      const applied = await this.tree.request(this.entry.project, "metadata/predefinedMoveApply", { ...request, token: preview.token });
      if (this.disposed || this.tree !== this.currentTree()) return;
      this.editor.schema = editingSchema(applied.editing);
      this.choices = propertyChoices(applied, vscode.env.language);
      this.picture = picturePreview(applied.picture);
      this.revision++; this.updateTitle(); this.editorNotice("propertySaved");
    } catch (error) {
      if (this.disposed || (controller.signal.aborted && !writing)) return;
      const domain = error instanceof ExplorerError ? error.domain : undefined;
      if (domain === "property_conflict" || domain === "stale_generation") this.blockEditing("propertyConflict");
      else if (domain === "rename_blocked") this.editorNotice("predefinedMoveBlocked");
      else if (writing) this.blockEditing("propertyWriteUnknown");
      else this.editorNotice("requestFailed");
    } finally {
      if (this.renameController === controller) this.renameController = undefined;
      this.editor.busy = false;
      if (this.lockAfterSave) { this.lockAfterSave = false; this.editor.unlocked = false; }
      if (!this.disposed) {
        this.state = this.makeState(this.state.status, this.state.notice); this.publish();
        if (this.pendingInvalidation) { this.pendingInvalidation = false; await this.checkExternalChange(); }
      }
    }
  }

  /** Rename has an explicit review because it changes declared references and physical source paths. */
  private async rename(): Promise<void> {
    if (!this.editor.unlocked || !this.editor.schema?.renameAvailable || this.editor.busy || this.checkingExternal || this.editor.blocked
      || !vscode.workspace.isTrusted || this.entry.node.id.kind !== "object") return;
    const objectId = this.entry.node.id.objectId;
    if (Object.keys(this.editor.drafts).length) { this.editorNotice("propertyDraftsFirst"); return; }
    if (this.dirtyProject()) { this.editorNotice("renameDirtyProject"); return; }
    const name = this.choices.find(choice => choice.key.name === "Name" && choice.value.kind === "text")?.value;
    if (name?.kind !== "text") return;
    const controller = new AbortController(); this.renameController = controller;
    this.editor.busy = true;
    this.editorNotice("propertyEditingHint");
    let applying = false;
    try {
      const next = await vscode.window.showInputBox({ title: message(vscode.env.language, "rename"),
        prompt: message(vscode.env.language, "renamePrompt"), value: this.renameDraft ?? name.text, ignoreFocusOut: true });
      if (next === undefined || next === name.text || controller.signal.aborted) return;
      this.renameDraft = next;
      this.editorNotice("renameScanning");
      const plan = renamePlan(await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
        title: message(vscode.env.language, "renameScanning"), cancellable: false },
      () => this.tree.request(this.entry.project, "metadata/renamePreview", { objectId, newName: next }, controller.signal)));
      if (controller.signal.aborted || this.disposed || this.tree !== this.currentTree()) return;
      const state = this.tree.connection.state;
      const labels = state.kind === "ready" && state.sourceLabels
        ? (paths: WirePath[]) => this.tree.request(this.entry.project, "metadata/sourceLabels", { paths }, controller.signal) : undefined;
      if (!await reviewRename(vscode, this.context, this.entry.project.info.sourcePath, plan, this.language(), controller.signal, labels)) {
        this.renameDraft = undefined; this.editorNotice("propertyEditingHint"); return;
      }
      if (controller.signal.aborted || this.disposed || this.tree !== this.currentTree()) return;
      if (Object.keys(this.editor.drafts).length) { this.editorNotice("propertyDraftsFirst"); return; }
      if (this.dirtyProject()) { this.editorNotice("renameDirtyProject"); return; }
      applying = true;
      this.editorNotice("propertySaving");
      const result = await this.tree.request(this.entry.project, "metadata/renameApply", {
        objectId: plan.objectId, newName: plan.newName, snapshot: plan.snapshot, reviewedUncertain: true,
      });
      if (this.disposed || this.tree !== this.currentTree()) return;
      this.editor.schema = editingSchema(result.editing);
      this.choices = propertyChoices(result, vscode.env.language);
      this.picture = picturePreview(result.picture);
      this.renameDraft = undefined;
      this.revision++; this.updateTitle(); this.editorNotice("propertySaved");
    } catch (error) {
      if (this.disposed || (controller.signal.aborted && !applying)) return;
      const domain = error instanceof ExplorerError ? error.domain : undefined;
      if (domain === "rename_invalid_name") this.editorNotice(error instanceof ExplorerError
        && error.details?.reason === "reserved_property" ? "renameReservedName" : "renameInvalidName");
      else if (domain === "rename_collision") this.editorNotice("renameCollision");
      else if (domain === "property_edit_busy") this.blockEditing("propertyBusy");
      else if (domain === "property_recovery_required") this.blockEditing("propertyRecovery");
      else if (domain === "property_conflict" || domain === "stale_generation") this.blockEditing("propertyConflict");
      else if (applying) this.blockEditing("propertyWriteUnknown");
      else this.editorNotice("requestFailed");
    } finally {
      if (this.renameController === controller) this.renameController = undefined;
      this.editor.busy = false;
      if (this.lockAfterSave) { this.lockAfterSave = false; this.editor.unlocked = false; }
      if (!this.disposed) {
        this.state = this.makeState(this.state.status, this.state.notice); this.publish();
        if (this.pendingInvalidation) { this.pendingInvalidation = false; await this.checkExternalChange(); }
      }
    }
  }

  private async editChoiceLinks(kind: "addChoiceLink" | "removeChoiceLink"): Promise<void> {
    const schema = this.editor.schema;
    const path = schema?.choiceLinkList;
    const node = this.entry.node.id;
    const revision = this.revision;
    const version = this.projectVersion();
    const current = () => !this.disposed && this.editor.unlocked && !this.editor.busy && !this.editor.blocked
      && !this.refreshing && !this.checkingExternal && this.tree === this.currentTree() && vscode.workspace.isTrusted
      && revision === this.revision && version === this.projectVersion()
      && this.editor.schema?.snapshot === schema?.snapshot;
    if (this.choiceLinkPicking || !schema?.writable || !path || node.kind !== "object" || !current()) return;
    if (Object.keys(this.editor.drafts).length) { this.editorNotice("propertyDraftsFirst"); return; }
    this.choiceLinkPicking = true;
    const text = (key: Parameters<typeof message>[1], ...values: string[]) => message(vscode.env.language, key, ...values);
    try {
      let change: PropertyChange;
      if (kind === "addChoiceLink") {
        const result = await this.tree.request(this.entry.project, "metadata/propertyReferenceChoices", { objectId: node.objectId, path });
        if (!current()) return;
        const choices = (Array.isArray(result.choices) ? result.choices : []).filter(isRecord).flatMap(item => {
          if (typeof item.value !== "string" || !isRecord(item.caption)) return [];
          return [{ label: String(item.caption[this.language()] ?? item.value), description: item.value, value: item.value }];
        });
        if (!choices.length) { this.editorNotice("propertyChoiceLinkNoSources"); return; }
        const selected = await vscode.window.showQuickPick(choices, { title: text("propertyChoiceLinkSource"), matchOnDescription: true });
        if (!selected || !current()) return;
        const name = await vscode.window.showInputBox({ title: text("propertyChoiceLinkName", selected.label), prompt: text("propertyParameterName") });
        if (!name || !current()) return;
        change = { kind, name, source: selected.value };
      } else {
        const names = choiceLinkNames(schema);
        if (!names.length) return;
        const name = names.length === 1 ? names[0]
          : await vscode.window.showQuickPick(names, { title: text("propertyRemoveChoiceLink") });
        if (!name || !current()) return;
        const apply = text("propertyConfirmRemoveChoiceLink");
        const accepted = await vscode.window.showQuickPick([{ label: apply, detail: text("propertyChoiceLinkRemoveDetail") }],
          { title: text("propertyChoiceLinkRemoveTitle", name) });
        if (!accepted || !current()) return;
        change = { kind, name };
      }
      if (Object.keys(this.editor.drafts).length) { this.editorNotice("propertyDraftsFirst"); return; }
      await this.tree.request(this.entry.project, "metadata/previewProperty", { objectId: node.objectId, snapshot: schema.snapshot, path, change });
      if (current() && !Object.keys(this.editor.drafts).length) await this.writeEdit(undefined, change);
    } catch (error) {
      if (!current()) return;
      const domain = error instanceof ExplorerError ? error.domain : undefined;
      if (domain === "property_conflict" || domain === "stale_generation") this.blockEditing("propertyConflict");
      else this.editorNotice(domain === "property_invalid" ? "propertyInvalid" : "requestFailed");
    } finally { this.choiceLinkPicking = false; }
  }

  /** Never overwrite a dirty text editor; writes execute once and require an exact backend snapshot. */
  private async writeEdit(id?: string, change?: PropertyChange, direction?: "undo" | "redo"): Promise<void> {
    const schema = this.editor.schema;
    if (!schema || !schema.writable || this.editor.busy || this.editor.blocked || !this.editor.unlocked || this.disposed || this.tree !== this.currentTree()
      || this.entry.node.id.kind !== "object" || !vscode.workspace.isTrusted) return;
    if (direction && (direction === "undo" ? schema.undoRename : schema.redoRename) && this.dirtyProject()) {
      this.editorNotice("renameDirtyProject"); return;
    }
    const field = schema.fields.find(field => fieldId(field.path) === id);
    const listChange = change?.kind === "addChoiceLink" || change?.kind === "removeChoiceLink";
    const editPath = listChange ? schema.choiceLinkList : field?.path;
    if (!direction && (!editPath || !change)) return;
    if (this.checkingExternal) {
      if (id && change && !direction) { this.pendingEdits.set(id, change); this.editorNotice("propertySaving"); }
      return;
    }
    const linked = direction ? (direction === "undo" ? schema.undoLinked : schema.redoLinked) : field?.linked;
    const scoped = Boolean(scopedReferenceReview(field?.schema.domain)) || field?.schema.domain === "predefinedCharacteristic";
    if ((linked || scoped) && this.dirtyProject()) { this.editorNotice("propertyLinkedDirty"); return; }
    const path = resolve(nativePath(this.entry.project.info.sourcePath), nativePath(schema.source));
    if (vscode.workspace.textDocuments.some(document => document.isDirty && document.uri.scheme === "file"
      && relative(path, resolve(document.uri.fsPath)) === "")) {
      this.editorNotice("propertyDirtyXml"); return;
    }
    this.editor.busy = true;
    this.editorNotice("propertySaving");
    let saved = false;
    try {
      const result = await this.tree.request(this.entry.project, direction ? "metadata/undoProperty" : "metadata/updateProperty", {
        objectId: this.entry.node.id.objectId, snapshot: schema.snapshot,
        ...((linked || scoped) ? { contextSnapshot: schema.contextSnapshot } : {}),
        ...(direction ? { direction } : { path: editPath, change }),
      });
      if (this.disposed || this.tree !== this.currentTree()) return;
      this.editor.schema = editingSchema(result.editing);
      if (id && JSON.stringify(this.pendingEdits.get(id)) === JSON.stringify(change)) this.pendingEdits.delete(id);
      if (id && JSON.stringify(this.editor.drafts[id]) === JSON.stringify(change)) {
        delete this.editor.drafts[id];
        delete this.editor.draftTitles[id];
      }
      this.choices = propertyChoices(result, vscode.env.language);
      this.picture = picturePreview(result.picture);
      this.revision++;
      this.updateTitle();
      saved = true;
    } catch (error) {
      if (this.disposed) return;
      const domain = error instanceof ExplorerError ? error.domain : undefined;
      if (domain === "property_dependency" && error instanceof ExplorerError && typeof error.details?.objectName === "string") {
        this.state = this.makeState(this.state.status, message(vscode.env.language, "propertyLinkedDependency", error.details.objectName));
        this.publish();
      } else if (domain === "property_read_only" && error instanceof ExplorerError && typeof error.details?.objectName === "string") {
        this.state = this.makeState(this.state.status, message(vscode.env.language, "propertyLinkedReadOnly", error.details.objectName));
        this.publish();
      } else if (domain === "property_dependency") {
        const property = error instanceof ExplorerError ? error.details?.property : undefined;
        const choice = isRecord(property) ? this.choices.find(choice => choice.key.name === property.name
          && choice.key.namespace === property.namespace) : undefined;
        this.state = this.makeState(this.state.status, message(vscode.env.language, "propertyDependency",
          choice?.caption?.[this.language()] ?? choice?.label ?? message(vscode.env.language, "properties")));
        this.publish();
      } else if (domain === "property_edit_busy") this.blockEditing("propertyBusy");
      else if (domain === "property_recovery_required") this.blockEditing("propertyRecovery");
      else if (domain === "property_invalid") this.editorNotice("propertyInvalid");
      else if (domain === "property_unsupported" || domain === "property_read_only") this.editorNotice("propertyLocked");
      else this.blockEditing(domain === "property_conflict" || domain === "stale_generation" ? "propertyConflict" : "propertyWriteUnknown");
      this.pendingEdits.clear();
    } finally {
      this.editor.busy = false;
      if (this.lockAfterSave) { this.lockAfterSave = false; this.editor.unlocked = false; this.pendingEdits.clear(); }
      if (!this.disposed) {
        const notice = saved ? message(vscode.env.language, "propertySaved") : this.state.notice;
        this.state = this.makeState(this.state.status, notice);
        this.publish();
        if (this.pendingInvalidation) { this.pendingInvalidation = false; await this.checkExternalChange(); }
        await this.flushPendingEdit();
      }
    }
  }

  /** Only the latest completed snapshot check may release a retained field proposal. */
  private async flushPendingEdit(): Promise<void> {
    if (this.disposed || this.editor.busy || this.checkingExternal || this.editor.blocked || !this.editor.unlocked
      || this.tree !== this.currentTree()) return;
    const next = this.pendingEdits.entries().next().value;
    if (next) { this.pendingEdits.delete(next[0]); await this.writeEdit(...next); }
  }

  /** Revalidate ancestry in the same project and discard navigation overtaken by refresh. */
  private async followReference(target: string): Promise<void> {
    const revision = this.revision;
    const tree = this.tree;
    try {
      const entry = await revealHit(tree, this.entry.project, { objectId: target, node: { kind: "object", objectId: target } }, this.controller?.signal);
      if (!this.disposed && revision === this.revision && tree === this.currentTree()) await this.openReference(tree, entry);
    } catch (error) {
      if (this.disposed || revision !== this.revision || tree !== this.currentTree()) return;
      const failure = error instanceof ExplorerError ? error : new ExplorerError("requestFailed");
      this.state = this.makeState("ready", message(vscode.env.language, failure.code));
      this.publish();
    }
  }

  /** The tab title and breadcrumb identify same-named objects in different projects. */
  private heading(): { title: string; path: string } {
    const names: string[] = [];
    let cursor: TreeEntry | undefined = this.entry;
    for (let depth = 0; cursor && depth < 64; depth++) {
      const label = cursor.node.label;
      names.unshift(label.kind === "name" ? label.text : label.translations[this.language()]);
      cursor = this.tree.parent(cursor);
    }
    const project = this.entry.project.info.scope.kind === "member" ? this.entry.project.info.scope.name
      : this.tree.connection.target?.name ?? message(vscode.env.language, this.entry.project.info.type);
    const name = this.choices.find(choice => choice.key.name === "Name" && choice.value.kind === "text")?.value;
    return { title: objectSynonym(this.choices, this.language()) ?? (name?.kind === "text" ? name.text : names.at(-1)) ?? message(vscode.env.language, "properties"),
      path: [project, ...names.slice(0, -1)].join(" › ") };
  }

  /** Keep the native editor tab title synchronized with the tree language. */
  private updateTitle(): void {
    this.panel.title = `${this.heading().title} · ${message(vscode.env.language, "properties")}`;
  }

  /** Keep presentation text local to the host while passing structured values as data. */
  private makeState(status: ViewState["status"], notice: string): ViewState {
    const heading = this.heading();
    const text = (key: Parameters<typeof message>[1], ...values: string[]): string => message(vscode.env.language, key, ...values);
    return {
      type: "state", revision: this.revision, title: heading.title, path: heading.path, status, notice,
      readOnly: this.entry.node.id.kind !== "object", sourceAvailable: this.entry.node.id.kind === "object",
      language: this.language(), editing: { ...this.editor, busy: this.editor.busy || this.refreshing || this.checkingExternal,
        drafts: { ...this.editor.drafts }, draftTitles: { ...this.editor.draftTitles } },
      icons: this.icons(),
      picture: status === "ready" ? this.picture
        : status === "loading" && this.entry.node.metadataKind === "common-picture" ? { status: "loading" } : undefined,
      labels: {
        unlock: text("propertyUnlock"), lock: text("propertyLock"), editing: text("propertyEditing"),
        undo: text("propertyUndo"), redo: text("propertyRedo"), apply: text("propertyApply"), applyComment: text("renameApplyShort"), cancel: text("propertyCancel"),
        typeLoading: text("propertyLoading"), typeError: text("requestFailed"),
        typeSearch: text("propertySearchType"), noTypes: text("propertyNoTypes"), typeMore: text("constructorMore"),
        changeType: text("propertyChangeType"), unchanged: text("propertyOtherValues"),
        chooseReference: text("propertyChooseReference"), unset: text("propertyUnset"),
        chooseValue: text("propertyChooseValue"), rename: text("rename"), predefinedMove: text("predefinedMoveApply"),
        addChoiceLink: text("propertyAddChoiceLink"), removeChoiceLink: text("propertyRemoveChoiceLink"),
        choiceParameterName: text("propertyChoiceParameterName"), parameterName: text("propertyParameterName"),
        integerRange: text("propertyIntegerRange", "{0}", "{1}"),
        styleFontHeight: text("propertyStyleFontHeight"), styleFontHeightRange: text("propertyStyleFontHeightRange"),
        inheritedNumerator: text("propertyInheritedNumerator"),
        hierarchyDisabled: text("propertyHierarchyDisabled"),
        extDimensionTypesMissing: text("propertyExtDimensionTypesMissing"),
        levelLimitDisabled: text("propertyLevelLimitDisabled"),
        linkedUnavailable: text("propertyLinkedUnavailable"),
        linkedDocuments: text("propertyLinkedDocuments", "{0}"),
        numeratorAssignment: text("propertyNumeratorAssignment"),
        notEditable: text("propertyNotEditable"), saved: text("propertySaved"),
        properties: text("properties"), search: text("propertySearch"), refresh: text("propertyRefresh"),
        openXml: text("openXml"), empty: text("propertyEmpty"), noMatches: text("propertyNoMatches"),
        readOnly: text("propertyReadOnly"), fields: text("propertyFields", "{0}"),
        xmlOnly: text("propertyXmlOnly"), count: text("propertyCount", "{0}"),
        items: text("propertyItems", "{0}"), item: text("propertyItem", "{0}"),
        enabled: text("propertyEnabled", "{0}", "{1}"),
        referenceMissing: text("propertyReferenceMissing"),
        referenceUnavailable: text("propertyReferenceUnavailable"),
        picture: text("picturePreview"), pictureLoading: text("pictureLoading"), pictureMissing: text("pictureMissing"),
        pictureUnsupported: text("pictureUnsupported"), pictureInvalid: text("pictureInvalid"),
        pictureTooLarge: text("pictureTooLarge"), pictureUnavailable: text("pictureUnavailable"),
      },
      choiceLinkRemovable: Boolean(this.editor.schema && choiceLinkNames(this.editor.schema).length),
      properties: visiblePropertyRows(this.choices, this.editor),
    };
  }

  /** Reuse the packaged tree artwork; workspace data never supplies resource URLs. */
  private icons(): Record<string, Record<string, string>> {
    const kinds = new Set(presentedItems(this.choices).map(item => item.metadataKind));
    return Object.fromEntries(Object.entries(metadataIcons).filter(([kind]) => kinds.has(kind)).map(([kind, name]) => [kind,
      Object.fromEntries(["light", "dark", "contrast", "contrast-light"].map(theme => [theme,
        this.panel.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "resources", "icons", theme === "light" ? "dark" : theme, `${name}.svg`)).toString()]))]));
  }

  /** Package local CSS/JS with a strict CSP; workspace text reaches the DOM only via textContent. */
  private html(): string {
    const webview = this.panel.webview;
    const common = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "resources", "shared", "ui.css"));
    const icons = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "resources", "shared", "toolbar-icons.css"));
    const css = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "out", "properties-view.css"));
    const script = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "resources", "properties", "view.js"));
    const lang = vscode.env.language.toLowerCase().startsWith("ru") ? "ru" : "en";
    const properties = message(lang, "properties");
    return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: ${webview.cspSource}; style-src ${webview.cspSource}; script-src ${webview.cspSource};">
      <link rel="stylesheet" href="${common}"><link rel="stylesheet" href="${icons}"><link rel="stylesheet" href="${css}"><title>ESKA: ${properties}</title></head>
      <body class="eska-progress-surface${this.compactCard ? " compact-properties" : ""}" aria-busy="true"><main class="page"><header class="heading"><div id="breadcrumb" class="breadcrumb"></div>
      <div class="title-row"><h1 id="title"></h1><button id="read-only" class="badge lock-button" type="button"></button><button id="undo" class="history-button" type="button" hidden></button><button id="redo" class="history-button" type="button" hidden></button></div></header>
      <div class="toolbar"><label class="visually-hidden" for="search"></label>
      <input id="search" type="search" autocomplete="off"><button id="refresh" class="refresh-icon" type="button"></button></div>
      <figure id="picture-preview" class="picture-preview" hidden><div class="picture-frame" id="picture-frame">
      <span id="picture-status" role="status"></span></div>
      <figcaption id="picture-caption"></figcaption></figure>
      <p id="count" class="count" aria-live="polite"></p><p id="notice" class="notice" role="status"></p>
      <section id="items" class="items" aria-label="${properties}"></section></main>
      <script type="module" src="${script}"></script></body></html>`;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.closeTypePicker();
    this.renameController?.abort();
    this.controller?.abort();
    this.panel.dispose();
    this.closed();
  }
}

/** Retain one tab per object even when rename changes its logical identity. */
export class PropertyTabs implements vscode.Disposable {
  private readonly tabs = new Set<PropertyTab>();

  constructor(private readonly context: vscode.ExtensionContext, private readonly language: () => Language,
    private readonly currentTree: () => MetadataTree | undefined,
    private readonly openXml: (entry: TreeEntry, choice: PropertyChoice) => Promise<void>) {}

  async show(tree: MetadataTree, entry: TreeEntry): Promise<void> {
    if (!["object", "standardAttribute"].includes(entry.node.id.kind)) return;
    let tab = [...this.tabs].find(tab => tab.matches(entry, true)) ?? [...this.tabs].find(tab => tab.matches(entry));
    if (tab) {
      await tab.show(tree, entry);
      return;
    }
    tab = new PropertyTab(this.context, tree, entry, this.language, this.currentTree, this.openXml, (tree, entry) => this.show(tree, entry),
      () => { if (tab) this.tabs.delete(tab); });
    this.tabs.add(tab);
    await tab.load();
  }

  /** Keep open tabs but flag their data when the connection is replaced. */
  stale(): void { for (const tab of this.tabs.values()) tab.stale(); }

  /** Visible tabs refresh immediately; hidden tabs defer reads until revealed. */
  changed(tree: MetadataTree, entries: TreeEntry[] | undefined): void {
    for (const tab of this.tabs.values()) tab.changed(tree, entries);
  }

  relabel(): void { for (const tab of this.tabs.values()) tab.relabel(); }

  dispose(): void {
    for (const tab of [...this.tabs.values()]) tab.dispose();
    this.tabs.clear();
  }
}
