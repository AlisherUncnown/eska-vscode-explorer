import type * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { ExplorerError, isRecord, isWirePath, type WirePath } from "./protocol.js";
import { hasDirtySource, nativePath, resolveSourcePath } from "./source.js";
import { readRestrictions, type RestrictionsState } from "./role-restrictions-read.js";
import { MIN_ROLE_PAGE, limitRolePage } from "./role-table-page.js";
import { ordinaryRoleRightLabel } from "./role-right-labels.js";
import type { MetadataTree, TreeEntry } from "./tree.js";

type Language = "ru-RU" | "en-US";
type Identity = { id: string; name: string; kind?: string | undefined; configuration?: true | undefined };
const additionalObjectKinds = ["information-register", "accumulation-register", "report", "data-processor", "subsystem", "accounting-register", "calculation-register", "chart-of-accounts", "chart-of-calculation-types", "document-journal", "exchange-plan", "chart-of-characteristic-types", "business-process", "task", "constant", "common-form", "external-data-source", "common-command"];
type Right = { objectId: string; roleId: string; name: string; enabled: boolean; declared?: boolean | undefined; editable: boolean; restricted: boolean; category?: string | undefined; caption?: Record<Language, string> | undefined };
const hash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
export function roleRightsTarget(entry: TreeEntry, extensions = false): { roleId: string } | { objectId: string } | undefined {
  const type = entry.project.info.type;
  if ((type !== "configuration" && !(extensions && type === "extension")) || entry.node.id.kind !== "object") return;
  const id = entry.node.id.objectId;
  if (/^role:[^/]+$/.test(id)) return { roleId: id };
  if ((type === "extension" ? /^catalog:[^/]+$/ : /^(catalog|document):[^/]+$/).test(id)
    || type === "configuration" && additionalObjectKinds.includes(entry.node.metadataKind ?? "") && !id.includes("/")) return { objectId: id };
}

function identities(value: unknown): Identity[] {
  if (!Array.isArray(value) || value.length > 10_000) throw new ExplorerError("protocolInvalid");
  const seen = new Set<string>();
  return value.map(item => {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.name !== "string" || seen.has(item.id))
      throw new ExplorerError("protocolInvalid");
    seen.add(item.id);
    return { id: item.id, name: item.name, kind: typeof item.kind === "string" ? item.kind : undefined, configuration: item.scope === "configuration" ? true : undefined };
  });
}
function readRights(value: unknown, objectId: string, roleId: string, configuration: boolean): Right[] {
  if (!Array.isArray(value) || value.length > 128) throw new ExplorerError("protocolInvalid");
  const seen = new Set<string>();
  return value.map(row => {
    if (!isRecord(row) || row.objectId !== objectId || row.roleId !== roleId || typeof row.name !== "string"
      || typeof row.enabled !== "boolean" || typeof row.editable !== "boolean" || typeof row.restricted !== "boolean"
      || seen.has(row.name)) throw new ExplorerError("protocolInvalid");
    seen.add(row.name);
    const text = row.caption;
    const caption = configuration && isRecord(text) && typeof text["ru-RU"] === "string" && typeof text["en-US"] === "string"
      ? { "ru-RU": text["ru-RU"], "en-US": text["en-US"] } : undefined;
    const category = configuration && typeof row.category === "string" ? row.category : undefined;
    return { objectId, roleId, name: row.name, enabled: row.enabled, editable: row.editable && (!configuration || !!caption),
      declared: typeof row.declared === "boolean" ? row.declared : undefined, restricted: row.restricted, category, caption };
  });
}
function sourcePaths(value: unknown): WirePath[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 12 || !value.every(isWirePath))
    throw new ExplorerError("protocolInvalid");
  return value;
}

type Target = NonNullable<ReturnType<typeof roleRightsTarget>>;
type Mode = "object" | "role";
type Pair = { roleId: string; objectId: string };
type Row = Identity & { pair: Pair; snapshot: string; paths: WirePath[]; writable: boolean; rights: Right[] };
type Change = { name: string; enabled: boolean };
type Plan = { row: Row; changes: Change[]; outputSnapshot: string; paths: WirePath[] };
type Relation = { revision: string; ids: Set<string>; complete: boolean };
type RelationStatus = "loading" | "partial" | "stale" | "failed" | "";
type View = {
  panel: vscode.WebviewPanel; tree: MetadataTree; project: TreeEntry["project"]; language: Language; current: () => boolean;
  mode: Mode; anchor: string; anchorKind?: string | undefined; focus: string; revision: number;
  canReadRestrictions: boolean; restrictions?: RestrictionsState;
  relationsAvailable: boolean; related: boolean; relation?: Relation; relationStatus: RelationStatus;
  objects: Identity[]; roles: Identity[]; configuration?: Identity | undefined; configurationMode?: boolean | undefined; rows: Row[]; unavailable: string[]; busy: boolean;
  search: string; offset: number; total: number; pageSize: number; draft: Map<string, boolean>; plan?: Plan;
  notice: string; needsRefresh: boolean; loaded: boolean;
};
const numberOf = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) ? value : -1;
const modeOf = (target: Target): Mode => "roleId" in target ? "role" : "object";
const idOf = (target: Target) => "roleId" in target ? target.roleId : target.objectId;
function expected(mode: Mode, id: string): Target { return mode === "role" ? { roleId: id } : { objectId: id }; }

/** One editor tab per project. Only the extension host can authorize XML writes. */
export class RoleRightsEditor {
  private readonly views = new Map<TreeEntry["project"], View>();
  private disposed = false;
  constructor(private readonly api: typeof vscode, private readonly policyReadOnly: (uri: vscode.Uri) => boolean, private readonly extensionUri: vscode.Uri) {}

  stale(): void { for (const view of this.views.values()) view.panel.dispose(); this.views.clear(); }
  dispose(): void { this.disposed = true; this.stale(); }

  /** Never present an old filtered list as current after metadata invalidation. */
  changed(tree: MetadataTree): void {
    for (const v of this.views.values()) {
      if (v.tree !== tree || !v.relation || v.relation.revision === this.relationRevision(v)) continue;
      delete v.relation;
      if (v.related && !v.configurationMode) {
        v.relationStatus = "stale";
        void this.publish(v).catch(() => undefined);
      }
    }
  }

  async run(tree: MetadataTree, entry: TreeEntry, current: () => boolean, language: Language, extensions = false, restrictions = false, relations = false): Promise<void> {
    const target = roleRightsTarget(entry, extensions);
    if (!target || this.disposed || !this.api.workspace.isTrusted) return;
    let view = this.views.get(entry.project);
    if (view && !this.valid(view)) { view.panel.dispose(); view = undefined; }
    if (view) {
      view.panel.reveal();
      if (view.busy || view.mode === modeOf(target) && view.anchor === idOf(target)) return;
      if (view.draft.size) { view.notice = this.t(view,"Сначала примени или сбрось черновик.", "Apply or discard the draft first."); await this.publish(view); return; }
      await this.action(view, () => this.navigate(view, target), false);
      return;
    }
    const assets = this.api.Uri.joinPath(this.extensionUri, "out");
    const shared = this.api.Uri.joinPath(this.extensionUri, "resources", "shared");
    const panel = this.api.window.createWebviewPanel("eska.roleRights", language === "ru-RU" ? "Роли и права 1С" : "1C Roles and Permissions",
      this.api.ViewColumn.Active, { enableScripts: true, localResourceRoots: [assets, shared] });
    const relationsAvailable = relations && entry.project.info.type === "configuration";
    const newView: View = { panel, tree, project: entry.project, current, language, mode: modeOf(target), anchor: idOf(target), focus: "", revision: 0,
      objects: [], roles: [], rows: [], unavailable: [], canReadRestrictions: restrictions && entry.project.info.type === "configuration",
      relationsAvailable, related: relationsAvailable, relationStatus: "", busy: false, search: "", offset: 0, total: 0, pageSize: MIN_ROLE_PAGE, draft: new Map(), notice: "", needsRefresh: false, loaded: false };
    this.views.set(entry.project, newView);
    panel.onDidDispose(() => { if (this.views.get(entry.project) === newView) this.views.delete(entry.project); });
    panel.webview.onDidReceiveMessage(message => { void this.receive(newView, message).catch(() => undefined); });
    const nonce = randomBytes(18).toString("base64");
    const uri = (name: string) => panel.webview.asWebviewUri(this.api.Uri.joinPath(assets, name));
    panel.webview.html = `<!DOCTYPE html><html lang="${language}"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src ${panel.webview.cspSource}"><link rel="stylesheet" href="${uri("role-rights.css")}"><link rel="stylesheet" href="${uri("progress.css")}"><link rel="stylesheet" href="${panel.webview.asWebviewUri(this.api.Uri.joinPath(shared, "toolbar-icons.css"))}"></head><body><main id="root"></main><script nonce="${nonce}" src="${uri("role-rights.js")}"></script></body></html>`;
    await this.action(newView, () => this.refresh(newView), false);
  }

  private valid(v: View): boolean {
    return !this.disposed && this.views.get(v.project) === v && v.current() && this.api.workspace.isTrusted;
  }
  private check(v: View): void { if (!this.valid(v)) throw new ExplorerError("cancelled"); }
  private t(v: View, ru: string, en: string): string { return v.language === "ru-RU" ? ru : en; }
  private own(v: View): Identity[] { return v.mode === "object" ? v.objects : v.roles; }
  private other(v: View): Identity[] { return v.mode === "object" ? v.roles : v.objects; }
  private request(v: View, method: string, args: Record<string, unknown> = {}) {
    this.check(v);
    return v.tree.request(v.project, method, args);
  }

  private async refresh(v: View): Promise<void> {
    delete v.restrictions; delete v.relation; v.relationStatus = "";
    const directory = await this.request(v, "metadata/roleRights");
    this.check(v);
    const objects = identities(directory.objects);
    v.configuration = objects.find(item => item.configuration);
    v.configurationMode = !!v.configuration && v.configurationMode;
    v.objects = objects.filter(item => !item.configuration);
    v.roles = identities(directory.roles);
    const current = this.own(v).find(item => item.id === v.anchor);
    v.anchorKind = current?.kind;
    if (!current) {
      v.anchor = ""; v.rows = []; v.unavailable = []; v.total = 0; v.focus = ""; v.revision++;
      v.needsRefresh = false;
      v.notice = this.t(v,"Объект не поддерживается редактором прав.", "The permissions editor does not support this target.");
      await this.publish(v, true);
      return;
    }
    v.needsRefresh = false;
    await this.publish(v, true);
    await this.load(v);
  }

  private async navigate(v: View, target: Target, focus = ""): Promise<void> {
    const mode = modeOf(target), id = idOf(target);
    const current = (mode === "object" ? v.objects : v.roles).find(item => item.id === id);
    if (!current) {
      v.notice = this.t(v,"Объект не поддерживается редактором прав.", "The permissions editor does not support this target.");
      return;
    }
    if (mode !== v.mode) v.configurationMode = false;
    delete v.relation; v.relationStatus = "";
    v.mode = mode; v.anchor = id; v.anchorKind = current.kind; v.focus = focus; v.offset = 0; v.search = "";
    await this.load(v);
  }

  private relationRevision(v: View): string {
    return `${v.project.info.generation}:${v.project.info.eventSequence}`;
  }

  private async relatedChoices(v: View, available: Identity[]): Promise<Identity[]> {
    try {
      if (!v.relation || v.relation.revision !== this.relationRevision(v)) {
        const revision = this.relationRevision(v);
        v.relationStatus = "loading";
        await this.publish(v);
        const result = await this.request(v, "metadata/roleDirectRelations", expected(v.mode, v.anchor));
        if (revision !== this.relationRevision(v)) {
          v.relationStatus = "stale";
          return [];
        }
        const matched = identities(result.matches), incomplete = identities(result.incomplete);
        if (typeof result.complete !== "boolean") throw new ExplorerError("protocolInvalid");
        v.relation = { revision, ids: new Set(matched.map(item => item.id)),
          complete: result.complete && !incomplete.length };
      }
      v.relationStatus = v.relation.complete ? "" : "partial";
      return available.filter(item => v.relation!.ids.has(item.id));
    } catch {
      v.relationStatus = "failed";
      return [];
    }
  }

  private async load(v: View, keepFocus = false): Promise<void> {
    delete v.restrictions;
    const query = v.search.toLocaleLowerCase(v.language);
    const configuration = v.configurationMode && v.mode === "role" ? v.configuration : undefined;
    const available = configuration ? [configuration]
      : v.related && v.anchor ? await this.relatedChoices(v, this.other(v)) : this.other(v);
    this.check(v);
    const relevant = !configuration && query ? available.filter(item =>
      item.name.toLocaleLowerCase(v.language).includes(query) || item.id.toLocaleLowerCase(v.language).includes(query)) : available;
    if (configuration || !v.related) v.relationStatus = "";
    v.total = relevant.length;
    const position = keepFocus ? relevant.findIndex(item => item.id === v.focus) : -1;
    const first = position >= 0 ? position : Math.min(v.offset, Math.max(v.total - 1, 0));
    v.offset = Math.max(0, Math.floor(first / v.pageSize) * v.pageSize);
    const page = v.anchor ? relevant.slice(v.offset, v.offset + v.pageSize) : [];
    const relation = v.relation;
    const rows: View["rows"] = [], unavailable: string[] = [];
    const fixed = v.anchor, mode = v.mode;
    for (let offset = 0; offset < page.length; offset += 2) {
      this.check(v);
      const slice = await Promise.all(page.slice(offset, offset + 2).map(async item => {
        const pair = mode === "object" ? { objectId: fixed, roleId: item.id } : { roleId: fixed, objectId: item.id };
        try {
          const info = await this.request(v, "metadata/roleRights", pair);
          if (!hash(info.snapshot) || typeof info.writable !== "boolean" || configuration && info.scope !== "configuration") throw new ExplorerError("protocolInvalid");
          return { ...item, pair, snapshot: info.snapshot, paths: sourcePaths(info.paths),
            writable: info.writable, rights: readRights(info.rights, pair.objectId, pair.roleId, !!configuration) };
        } catch { return item.id; }
      }));
      this.check(v);
      for (const row of slice) if (typeof row === "string") unavailable.push(row); else rows.push(row);
    }
    // Commit one complete page. Publishing each batch makes the matrix redraw while scrolling or selecting.
    v.rows = rows; v.unavailable = unavailable; v.revision++;
    if (relation && v.related && !configuration && relation.revision !== this.relationRevision(v)) v.relationStatus = "stale";
    if (!v.rows.some(row => row.id === v.focus)) v.focus = v.rows[0]?.id ?? "";
  }

  private async publish(v: View, directory = false): Promise<void> {
    if (!this.valid(v)) return;
    await v.panel.webview.postMessage({ type: "roleState", language: v.language, mode: v.mode, anchor: v.anchor, focus: v.focus, revision: v.revision,
      ...(directory ? { objects: v.objects, roles: v.roles } : {}),
      configurationAvailable: !!v.configuration, configurationMode: !!v.configurationMode,
      relationsAvailable: v.relationsAvailable, related: v.related, relationStatus: v.relationStatus,
      restrictionsAvailable: !!this.restrictionRow(v), restrictions: v.restrictions ?? null,
      rows: v.rows.map(row => ({ id: row.id, name: row.name, kind: row.kind, writable: row.writable,
        rights: row.rights.map(({ name, enabled, declared, editable, restricted, caption, category }) => ({ name, enabled, declared, editable, restricted, caption, category })) })),
      busy: v.busy, unavailable: v.unavailable.map(id => this.other(v).find(entry => entry.id === id)?.name ?? id),
      query: v.search, offset: v.offset, total: v.total, pageSize: v.pageSize, notice: v.notice, needsRefresh: v.needsRefresh,
      draft: [...v.draft].map(([name, enabled]) => ({ name, enabled })),
      review: v.plan ? { paths: v.plan.paths.map(nativePath), changes: v.plan.changes } : null,
    });
  }

  private restrictionRow(v: View): Row | undefined {
    if (!v.canReadRestrictions || v.configurationMode) return;
    const row = v.rows.find(item => item.id === v.focus);
    if (row && (v.mode === "object" ? v.anchorKind : row.kind) === "Document") return row;
  }

  private async inspectRestrictions(v: View): Promise<void> {
    const row = this.restrictionRow(v);
    if (v.restrictions || !row || v.needsRefresh) return;
    const pending = { kind: "pending" } as const;
    v.restrictions = pending;
    await this.publish(v);
    const current = () => this.valid(v) && v.restrictions === pending && this.restrictionRow(v) === row;
    if (!current()) return;
    let state: RestrictionsState;
    try {
      const result = await this.request(v, "metadata/roleRights", { ...row.pair, includeRestrictions: true });
      state = result.snapshot === row.snapshot
        ? { kind: "ready", details: readRestrictions(result.restrictions) }
        : { kind: "stale" };
    } catch (problem) {
      state = { kind: problem instanceof ExplorerError && problem.details?.reason === "unsupported_role_restrictions_profile"
        ? "unsupported" : "error" };
    }
    if (!current()) return;
    v.restrictions = state;
    await this.publish(v);
  }

  private async guard(v: View, row: Row, paths = row.paths): Promise<void> {
    this.check(v);
    const root = v.project.info.sourcePath;
    if (paths.some(path => this.policyReadOnly(this.api.Uri.file(resolveSourcePath(root, path)))))
      throw new ExplorerError("requestFailed", "role_read_only");
    if (await hasDirtySource(row.paths.map(path => resolveSourcePath(root, path)), this.api.workspace.textDocuments))
      throw new ExplorerError("requestFailed", "role_dirty");
    this.check(v);
  }

  private async preview(v: View): Promise<void> {
    const row = v.rows.find(r => r.id === v.focus);
    if (!row?.writable || !v.draft.size || v.needsRefresh) return;
    const changes = [...v.draft].map(([name, enabled]) => ({ name, enabled }));
    await this.guard(v, row, []);
    const plan = await this.request(v, "metadata/roleRightsPreview", { ...row.pair, snapshot: row.snapshot, changes });
    const paths = sourcePaths(plan.paths), original = new Set(row.paths.map(nativePath));
    if (plan.snapshot !== row.snapshot || !hash(plan.outputSnapshot) || plan.changed !== true ||
      paths.some(path => !original.has(nativePath(path)))) throw new ExplorerError("protocolInvalid");
    await this.guard(v, row, paths);
    v.plan = { row, changes, outputSnapshot: plan.outputSnapshot, paths };
  }

  private async apply(v: View): Promise<void> {
    const plan = v.plan;
    if (!plan || v.needsRefresh) return;
    await this.guard(v, plan.row, plan.paths);
    delete v.plan; v.needsRefresh = true;
    const applied = await this.request(v, "metadata/roleRightsApply", { ...plan.row.pair, snapshot: plan.row.snapshot,
      changes: plan.changes, outputSnapshot: plan.outputSnapshot });
    if (applied.changed !== true || applied.outputSnapshot !== plan.outputSnapshot) throw new ExplorerError("protocolInvalid");
    v.draft.clear(); v.needsRefresh = false; delete v.relation;
    await this.load(v);
    v.notice = this.t(v,"Права роли сохранены.", "Role permissions saved.");
  }

  private async action(v: View, work: () => Promise<void>, writing: boolean): Promise<void> {
    if (!this.valid(v) || v.busy) return;
    v.busy = true; v.notice = "";
    try {
      await this.publish(v);
      await work();
    } catch (problem) {
      const code = problem instanceof ExplorerError ? problem.domain ?? problem.code : undefined;
      const details = problem instanceof ExplorerError ? problem.details : undefined;
      const row = v.rows.find(item => item.id === v.focus);
      const caption = (name: string) => row?.rights.find(right => right.name === name)?.caption?.[v.language]
        ?? (v.configurationMode ? name : ordinaryRoleRightLabel(name, v.language));
      const missing = details?.missing;
      v.notice = details?.reason === "role_right_dependencies" && typeof details.right === "string"
        && Array.isArray(missing) && missing.length > 0 && missing.every((name): name is string => typeof name === "string")
        ? this.t(v, `Для права «${caption(details.right)}» недоступны обязательные права: ${missing.map(caption).join(", ")}.`,
          `“${caption(details.right)}”: required permissions unavailable: ${missing.map(caption).join(", ")}.`)
        : code === "role_dirty" ? this.t(v,"Сохрани открытые файлы роли и конфигурации, затем повтори.", "Save the open role and configuration files, then try again.")
        : code === "role_read_only" ? this.t(v,"Файл прав доступен только для чтения.", "The rights file is read-only.")
        : writing && v.needsRefresh ? this.t(v,"Не удалось подтвердить запись. Обнови данные перед повтором.", "Write could not be confirmed. Refresh before retrying.")
        : this.t(v,"Не удалось проверить изменения. Проверь зависимости прав и актуальность файлов.", "Could not review the changes. Check permission dependencies and file freshness.");
    } finally { v.busy = false; await this.publish(v); }
  }

  private async receive(v: View, value: unknown): Promise<void> {
    if (!isRecord(value) || !this.valid(v)) return;
    if (value.type === "ready") { v.loaded = true; await this.publish(v, true); return; }
    if (v.busy || value.revision !== v.revision) return;
    const noDraft = () => {
      if (!v.draft.size) return true;
      v.notice = this.t(v,"Сначала примени или сбрось черновик.", "Apply or discard the draft first.");
      return false;
    };
    switch (value.type) {
      case "select":
        if (typeof value.id === "string" && v.anchor !== value.id && noDraft()) {
          const id = value.id;
          await this.action(v, () => this.navigate(v, expected(v.mode, id)), false); return;
        }
        break;
      case "configuration":
        if (v.mode === "role" && v.configuration && noDraft()) {
          v.configurationMode = !v.configurationMode; v.offset = 0; v.focus = "";
          await this.action(v, () => this.load(v), false); return;
        }
        break;
      case "mode":
        if ((value.mode === "object" || value.mode === "role") && value.mode !== v.mode && noDraft()) {
          const mode = value.mode, anchor = !v.configurationMode && v.rows.find(row => row.id === v.focus)?.id || this.other(v)[0]?.id;
          if (anchor) await this.action(v, () => this.navigate(v, expected(mode, anchor), v.anchor), false);
          return;
        }
        break;
      case "related":
        if (v.relationsAvailable && !v.configurationMode && typeof value.enabled === "boolean" && v.related !== value.enabled && noDraft()) {
          v.related = value.enabled; v.offset = 0;
          await this.action(v, () => this.load(v), false); return;
        }
        break;
      case "pageSize": {
        const size = numberOf(value.size);
        if (size > 0 && !v.configurationMode && !v.draft.size && !v.needsRefresh && limitRolePage(size) !== v.pageSize) {
          const previous = v.pageSize; v.pageSize = limitRolePage(size);
          if (v.offset || v.total > Math.min(previous, v.pageSize)) await this.action(v, () => this.load(v, true), false);
          else await this.publish(v);
        }
        return;
      }
      case "page":
        if (!v.configurationMode && (value.delta === -1 ? v.offset > 0 : value.delta === 1 && v.offset + v.pageSize < v.total) && noDraft()) {
          v.offset = Math.max(0, v.offset + numberOf(value.delta) * v.pageSize);
          await this.action(v, () => this.load(v), false); return;
        }
        break;
      case "search":
        if (!v.configurationMode && typeof value.query === "string" && value.query.length <= 128 && value.query !== v.search && noDraft()) {
          v.search = value.query; v.offset = 0;
          await this.action(v, () => this.load(v), false); return;
        }
        break;
      case "refresh":
        if (noDraft() || v.needsRefresh) {
          v.draft.clear(); delete v.plan;
          await this.action(v, () => this.refresh(v), false); return;
        }
        break;
      case "focus":
        if (v.focus !== value.id && typeof value.id === "string" && v.rows.some(row => row.id === value.id) && noDraft()) { v.focus = value.id; delete v.restrictions; v.notice = ""; }
        break;
      case "toggle": {
        const row = v.rows.find(r => r.id === value.id);
        const right = row?.rights.find(r => r.name === value.name);
        if (!row?.writable || !right?.editable || right.restricted || v.plan || v.needsRefresh) break;
        if (v.focus !== row.id && !noDraft()) break;
        if (v.focus !== row.id) delete v.restrictions;
        v.focus = row.id;
        if (v.draft.has(right.name)) v.draft.delete(right.name);
        else v.draft.set(right.name, !right.enabled);
        v.notice = "";
        break;
      }
      case "showRestrictions": await this.inspectRestrictions(v); return;
      case "hideRestrictions": delete v.restrictions; break;
      case "reset": v.draft.clear(); delete v.plan; v.notice = ""; break;
      case "preview": if (v.draft.size && !v.plan && !v.needsRefresh) await this.action(v, () => this.preview(v), false); return;
      case "cancelReview": delete v.plan; break;
      case "apply": if (v.plan && !v.needsRefresh) await this.action(v, () => this.apply(v), true); return;
      default: return;
    }
    await this.publish(v);
  }
}
