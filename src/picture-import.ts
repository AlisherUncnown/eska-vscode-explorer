import type * as vscode from "vscode";
import { basename } from "node:path";
import { ApplyReview } from "./apply-review.js";
import { resourceDigest, selectedBytes, transferResource } from "./local-resource-import.js";
import { ExplorerError, isRecord, isToken, isWirePath } from "./protocol.js";
import { hasDirtySource, resolveSourcePath } from "./source.js";
import type { MetadataTree, TreeEntry } from "./tree.js";
import type { PictureImportLimits, WsImportLimits } from "./ws-import-protocol.js";

type Language = "ru-RU" | "en-US";
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export function pictureImportTarget(entry: TreeEntry, limits: PictureImportLimits): boolean {
  const type = entry.project.info.type;
  return entry.node.id.kind === "object" && entry.node.metadataKind === "common-picture"
    && (type === "configuration" || (type === "extension" && limits.extension === true));
}

function dimensions(value: unknown): string {
  const valid = (size: unknown): size is number => typeof size === "number" && Number.isInteger(size) && size >= 1 && size <= 4096;
  if (!isRecord(value) || !valid(value.width) || !valid(value.height)) throw new ExplorerError("protocolInvalid");
  return `${value.width} × ${value.height}`;
}

export class PictureImportEditor {
  private active = false;
  private revision = 0;
  private readonly review: ApplyReview;
  constructor(private readonly api: typeof vscode, private readonly readOnly: (uri: vscode.Uri) => boolean) {
    this.review = new ApplyReview(api);
  }

  stale(): void { this.revision++; this.review.dispose(); }
  dispose(): void { this.stale(); }

  async run(tree: MetadataTree, entry: TreeEntry, limits: WsImportLimits, current: () => boolean, language: Language): Promise<void> {
    if (this.active || entry.node.id.kind !== "object" || entry.node.metadataKind !== "common-picture" || !this.api.workspace.isTrusted) return;
    this.active = true;
    const revision = this.revision;
    const t = (ru: string, en: string) => language === "ru-RU" ? ru : en;
    const check = () => {
      if (!current() || !this.api.workspace.isTrusted || this.revision !== revision) throw new ExplorerError("cancelled");
    };
    const request = (method: string, params: Record<string, unknown> = {}) => tree.request(entry.project, method, params);
    const objectId = entry.node.id.objectId;
    const title = t("Загрузить PNG в общую картинку", "Import PNG into common picture");
    let uploadId: string | undefined, writing = false;
    try {
      check();
      const model = await request("metadata/commonPicture", { objectId });
      check();
      if (typeof model.writable !== "boolean" || !hash(model.snapshot)
        || !Array.isArray(model.paths) || model.paths.length !== 4 || !model.paths.every(isWirePath)
        || !(model.png === null || typeof model.png === "string" && model.png.length <= 4 * Math.ceil(limits.maxBytes / 3)
          && /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(model.png))) throw new ExplorerError("protocolInvalid");
      const paths = model.paths.map(path => resolveSourcePath(entry.project.info.sourcePath, path));
      const targets = paths.slice(2).map(path => this.api.Uri.file(path));
      const guard = async (input?: string) => {
        check();
        if (!model.writable || targets.some(this.readOnly)) throw new ExplorerError("requestFailed", "property_read_only");
        if (await hasDirtySource(input ? [...paths, input] : paths, this.api.workspace.textDocuments))
          throw new ExplorerError("requestFailed", "picture_dirty");
        check();
      };
      await guard();
      const selected = (await this.api.window.showOpenDialog({ title, openLabel: t("Выбрать PNG", "Choose PNG"),
        canSelectFiles: true, canSelectFolders: false, canSelectMany: false, filters: { PNG: ["png"] } }))?.[0];
      check();
      if (!selected) return;
      if (selected.scheme !== "file") throw new ExplorerError("requestFailed", "resource_file");
      await guard(selected.fsPath);
      const bytes = await selectedBytes(selected.fsPath, limits.maxBytes);
      check();
      const inputDigest = resourceDigest(bytes);
      const begun = await request("metadata/pictureImportBegin", { objectId, snapshot: model.snapshot, bytes: bytes.length, digest: inputDigest });
      if (!isToken(begun.uploadId) || begun.uploadId === "0") throw new ExplorerError("protocolInvalid");
      uploadId = begun.uploadId;
      await transferResource(request, "metadata/pictureImportChunk", uploadId, bytes, limits, check);
      const preview = await request("metadata/pictureImportPreview", { uploadId });
      check();
      if (!hash(preview.outputSnapshot) || preview.snapshot !== model.snapshot || typeof preview.changed !== "boolean")
        throw new ExplorerError("protocolInvalid");
      if (!preview.changed) {
        void this.api.window.showInformationMessage(t("Изображение уже совпадает с выбранным файлом.", "The image already matches the selected file."));
        return;
      }
      const before = preview.before === null ? t("До: пусто", "Before: empty") : t("До: ", "Before: ") + dimensions(preview.before);
      const after = t("После: ", "After: ") + dimensions(preview.after);
      const action = preview.before === null ? t("Добавить", "Add") : t("Заменить", "Replace");
      const detail = `${basename(selected.fsPath)}\n${t("Ссылки на общую картинку не изменятся.", "References to the common picture stay unchanged.")}`;
      if (!await this.review.show(title, detail, action, t("Отмена", "Cancel"), [{ label: before, png: model.png },
        { label: after, png: bytes.toString("base64") }])) return;
      await guard(selected.fsPath);
      if (resourceDigest(await selectedBytes(selected.fsPath, limits.maxBytes)) !== inputDigest) throw new ExplorerError("sourceChanged");
      await guard(selected.fsPath);
      writing = true;
      const saved = await request("metadata/pictureImportApply", { uploadId, outputSnapshot: preview.outputSnapshot });
      if (saved.changed !== true || saved.outputSnapshot !== preview.outputSnapshot) throw new ExplorerError("protocolInvalid");
      if (current()) void this.api.window.showInformationMessage(t("Общая картинка обновлена.", "Common picture updated."));
    } catch (problem) {
      if (problem instanceof ExplorerError && ["cancelled", "obsolete"].includes(problem.code) && !writing) return;
      const code = problem instanceof ExplorerError ? problem.domain ?? problem.code : undefined;
      const reason = problem instanceof ExplorerError && isRecord(problem.details) ? problem.details.reason : undefined;
      const notice = reason === "unsupported_layout" ? t("Можно добавить PNG к пустой картинке или заменить одиночный PNG.", "You can add a PNG to an empty picture or replace a single PNG.")
        : reason === "invalid_png" || reason === "animated_png" || code === "resource_empty" ? t("Выбери корректный статический PNG.", "Choose a valid static PNG.")
        : code === "resource_size" || reason === "image_too_large" ? t("PNG превышает допустимый размер.", "The PNG exceeds the size limit.")
        : code === "picture_dirty" ? t("Сохрани исходники и файл PNG перед записью.", "Save the sources and PNG file before applying.")
        : code === "property_read_only" ? t("Картинка доступна только для чтения.", "The picture is read-only.")
        : code === "picture_upload_stale" || code === "sourceChanged" ? t("Файл изменился. Повтори предпросмотр.", "A file has changed. Preview the import again.")
        : writing ? t("Запись не подтверждена. Открой картинку заново и проверь результат.", "Write not confirmed. Reopen the picture and check the result.")
        : t("Не удалось подготовить импорт PNG.", "Could not prepare PNG import.");
      if (current()) void this.api.window.showErrorMessage(notice);
    } finally {
      if (uploadId && current()) await request("metadata/pictureImportClose", { uploadId }).catch(() => undefined);
      this.active = false;
    }
  }
}
