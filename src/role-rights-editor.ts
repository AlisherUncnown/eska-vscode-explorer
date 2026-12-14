import type * as vscode from "vscode";
import { ApplyReview } from "./apply-review.js";
import { ExplorerError, isRecord, isWirePath, type WirePath } from "./protocol.js";
import { hasDirtySource, nativePath, resolveSourcePath } from "./source.js";
import type { MetadataTree, TreeEntry } from "./tree.js";

type Language = "ru-RU" | "en-US";
type Identity = { id: string; name: string };
type Right = { objectId: string; roleId: string; name: string; enabled: boolean; editable: boolean; restricted: boolean };
type Pick = vscode.QuickPickItem & { right: Right; locked: boolean };
const hash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const rightsLabels: ReadonlyMap<string, [string, string]> = new Map([
  ["Read", ["Чтение", "Read"]], ["View", ["Просмотр", "View"]],
  ["Update", ["Изменение", "Update"]], ["Edit", ["Редактирование", "Edit"]],
  ["Insert", ["Добавление", "Insert"]], ["InteractiveInsert", ["Интерактивное добавление", "Interactive insert"]],
]);

export function roleRightsTarget(entry: TreeEntry): { roleId: string } | { objectId: string } | undefined {
  if (entry.project.info.type !== "configuration" || entry.node.id.kind !== "object") return;
  const id = entry.node.id.objectId;
  if (/^role:[^/]+$/.test(id)) return { roleId: id };
  if (/^(catalog|document):[^/]+$/.test(id)) return { objectId: id };
}

function identities(value: unknown): Identity[] {
  if (!Array.isArray(value) || value.length > 10_000) throw new ExplorerError("protocolInvalid");
  const seen = new Set<string>();
  return value.map(item => {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.name !== "string" || seen.has(item.id))
      throw new ExplorerError("protocolInvalid");
    seen.add(item.id);
    return { id: item.id, name: item.name };
  });
}
function readRights(value: unknown, objectId: string, roleId: string): Right[] {
  if (!Array.isArray(value) || value.length > 128) throw new ExplorerError("protocolInvalid");
  const seen = new Set<string>();
  return value.map(row => {
    if (!isRecord(row) || row.objectId !== objectId || row.roleId !== roleId || typeof row.name !== "string"
      || typeof row.enabled !== "boolean" || typeof row.editable !== "boolean" || typeof row.restricted !== "boolean"
      || seen.has(row.name)) throw new ExplorerError("protocolInvalid");
    seen.add(row.name);
    return { objectId, roleId, name: row.name, enabled: row.enabled, editable: row.editable, restricted: row.restricted };
  });
}
function sourcePaths(value: unknown): WirePath[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 12 || !value.every(isWirePath))
    throw new ExplorerError("protocolInvalid");
  return value;
}

/** The host keeps the original rights and snapshot; selections cannot create new identifiers. */
export class RoleRightsEditor {
  private active = false;
  private disposed = false;
  private readonly review: ApplyReview;
  constructor(private readonly api: typeof vscode, private readonly policyReadOnly: (uri: vscode.Uri) => boolean) {
    this.review = new ApplyReview(api);
  }

  dispose(): void { this.disposed = true; this.review.dispose(); }

  async run(tree: MetadataTree, entry: TreeEntry, current: () => boolean, language: Language): Promise<void> {
    const target = roleRightsTarget(entry);
    if (!target || this.active || this.disposed || !this.api.workspace.isTrusted) return;
    this.active = true;
    const t = (ru: string, en: string) => language === "ru-RU" ? ru : en;
    const title = t("Роли и права", "Roles and Permissions");
    const valid = () => current() && !this.disposed && this.api.workspace.isTrusted;
    const check = () => { if (!valid()) throw new ExplorerError("cancelled"); };
    let writing = false;
    try {
      const request = (method: string, args: Record<string, unknown>) => tree.request(entry.project, method, args);
      const catalog = await request("metadata/roleRights", target);
      check();
      const byRole = "roleId" in target;
      const candidates = identities(byRole ? catalog.objects : catalog.roles);
      if (!candidates.length) {
        void this.api.window.showInformationMessage(t("Нет объектов или ролей, доступных для просмотра.", "No objects or roles are available."));
        return;
      }
      const choice = await this.api.window.showQuickPick(candidates.map(item => ({ label: item.name, description: item.id, id: item.id })),
        { title, placeHolder: byRole ? t("Выбрать справочник или документ", "Choose a catalog or document") : t("Выбрать роль", "Choose a role"),
          matchOnDescription: true, ignoreFocusOut: true });
      check();
      if (!choice) return;
      const objectId = byRole ? choice.id : target.objectId;
      const roleId = byRole ? target.roleId : choice.id;
      const pair = { objectId, roleId };
      const info = await request("metadata/roleRights", pair);
      check();
      const originalPaths = sourcePaths(info.paths);
      const paths = originalPaths.map(path => resolveSourcePath(entry.project.info.sourcePath, path));
      if (!hash(info.snapshot) || typeof info.writable !== "boolean") throw new ExplorerError("protocolInvalid");
      const rights = readRights(info.rights, objectId, roleId);
      const picks: Pick[] = rights.map(right => {
        const label = rightsLabels.get(right.name)?.[language === "ru-RU" ? 0 : 1] ?? right.name;
        const locked = !info.writable || !right.editable || right.restricted;
        const restriction = right.restricted ? t(" · ограничение доступа (RLS)", " · data access restriction (RLS)") : "";
        return { label: locked ? `$(lock) ${label}` : label, description: locked
          ? `${right.enabled ? t("разрешено", "granted") : t("выключено", "not granted")}${restriction}` : right.name,
          picked: right.enabled && !locked, right, locked };
      });
      const selected = await this.api.window.showQuickPick(picks, {
        title: `${title} · ${choice.label}`, canPickMany: true, ignoreFocusOut: true,
        placeHolder: t("Отметь права. Строки с замком не изменяются.", "Select permissions. Locked entries cannot be changed."),
      });
      check();
      if (!selected) return;
      const enabled = new Set(selected.map(item => item.right.name));
      const changes = picks.filter(item => !item.locked && item.right.enabled !== enabled.has(item.right.name))
        .map(item => ({ name: item.right.name, enabled: enabled.has(item.right.name) }));
      if (!changes.length) return;
      const guard = async (changed: string[] = []) => {
        check();
        if (changed.some(path => this.policyReadOnly(this.api.Uri.file(path))))
          throw new ExplorerError("requestFailed", "role_read_only");
        if (await hasDirtySource(paths, this.api.workspace.textDocuments))
          throw new ExplorerError("requestFailed", "role_dirty");
        check();
      };
      await guard();
      const args = { ...pair, snapshot: info.snapshot, changes };
      const plan = await request("metadata/roleRightsPreview", args);
      check();
      const changedPaths = sourcePaths(plan.paths);
      const checkedPaths = new Set(originalPaths.map(nativePath));
      if (plan.snapshot !== info.snapshot || !hash(plan.outputSnapshot) || plan.changed !== true
        || changedPaths.some(path => !checkedPaths.has(nativePath(path)))) throw new ExplorerError("protocolInvalid");
      const resolved = changedPaths.map(path => resolveSourcePath(entry.project.info.sourcePath, path));
      await guard(resolved);
      const detail = [
        `${objectId} · ${roleId}`, ...changedPaths.map(nativePath), "",
        ...changes.map(change => `${change.enabled ? "+" : "−"} ${rightsLabels.get(change.name)?.[language === "ru-RU" ? 0 : 1] ?? change.name}`),
        "", t("Изменяются только указанные декларации. Эффективный доступ пользователей здесь не вычисляется.",
          "Only the listed declarations change. Effective user permissions are not calculated here."),
      ].join("\n");
      if (!await this.review.show(title, detail, t("Применить", "Apply"), t("Отмена", "Cancel"))) return;
      await guard(resolved);
      writing = true;
      const applied = await request("metadata/roleRightsApply", { ...args, outputSnapshot: plan.outputSnapshot });
      if (applied.changed !== true || applied.outputSnapshot !== plan.outputSnapshot)
        throw new ExplorerError("protocolInvalid");
      if (valid()) void this.api.window.showInformationMessage(t("Права роли сохранены.", "Role permissions saved."));
    } catch (problem) {
      if (!writing && problem instanceof ExplorerError && ["cancelled", "obsolete"].includes(problem.code)) return;
      const code = problem instanceof ExplorerError ? problem.domain ?? problem.code : undefined;
      const notice = writing ? t("Не удалось подтвердить запись. Перед повтором перечитай права.", "Could not confirm the write. Read the permissions before retrying.")
        : code === "role_dirty" ? t("Сохрани открытые файлы роли и конфигурации, затем повтори.", "Save the open role and configuration files, then try again.")
        : code === "role_read_only" ? t("Файл прав доступен только для чтения.", "The rights file is read-only.")
        : t("Не удалось открыть или проверить правку прав роли.", "Could not open or review the role permissions.");
      if (valid()) void this.api.window.showErrorMessage(notice);
    } finally { this.active = false; }
  }
}
