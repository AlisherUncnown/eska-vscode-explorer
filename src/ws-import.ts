import type * as vscode from "vscode";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename } from "node:path";
import { ApplyReview } from "./apply-review.js";
import { ExplorerError, isRecord, isToken, isWirePath } from "./protocol.js";
import { hasDirtySource, resolveSourcePath } from "./source.js";
import type { MetadataTree, TreeEntry } from "./tree.js";
import type { WsImportLimits } from "./ws-import-protocol.js";

type Language = "ru-RU" | "en-US";
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function selectedBytes(path: string, limit: number): Promise<Buffer> {
  const hint = await stat(path);
  if (!hint.isFile()) throw new ExplorerError("requestFailed", "wsdl_file");
  if (hint.size > limit) throw new ExplorerError("requestFailed", "wsdl_size");
  const file = await open(path, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NONBLOCK));
  try {
    const before = await file.stat();
    if (!before.isFile()) throw new ExplorerError("requestFailed", "wsdl_file");
    if (before.size > limit) throw new ExplorerError("requestFailed", "wsdl_size");
    // Reserve no more than the negotiated ceiling even if the file grows during the read.
    const bytes = Buffer.allocUnsafe(before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const part = await file.read(bytes, offset, bytes.length - offset, offset);
      if (part.bytesRead === 0) break;
      offset += part.bytesRead;
    }
    const after = await file.stat();
    if (offset !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs
      || before.ctimeMs !== after.ctimeMs) throw new ExplorerError("sourceChanged");
    if (!offset) throw new ExplorerError("requestFailed", "wsdl_invalid_contract");
    return bytes.subarray(0, offset);
  } finally { await file.close(); }
}

function contract(value: unknown): { label: string; ports: string[] } {
  if (!isRecord(value) || !(value.namespace === null || typeof value.namespace === "string") || !Array.isArray(value.ports))
    throw new ExplorerError("protocolInvalid");
  return { label: value.namespace ?? "", ports: value.ports.map(port => {
    if (!isRecord(port) || typeof port.service !== "string" || typeof port.port !== "string"
      || !Array.isArray(port.operations) || !port.operations.every(op => typeof op === "string")) throw new ExplorerError("protocolInvalid");
    return `${port.service} / ${port.port}: ${port.operations.join(", ")}`;
  }) };
}

function operations(value: unknown): string[] {
  if (!Array.isArray(value)) throw new ExplorerError("protocolInvalid");
  return value.map(op => {
    if (!isRecord(op) || typeof op.service !== "string" || typeof op.port !== "string" || typeof op.operation !== "string")
      throw new ExplorerError("protocolInvalid");
    return `${op.service} / ${op.port} / ${op.operation}`;
  });
}

/** Explorer requests a local file, shows Rust's review and never opens a service address or writes source itself. */
export class WsImportEditor {
  private active = false;
  private revision = 0;
  private readonly review: ApplyReview;
  constructor(private readonly api: typeof vscode, private readonly readOnly: (uri: vscode.Uri) => boolean) {
    this.review = new ApplyReview(api);
  }

  stale(): void { this.revision++; this.review.dispose(); }
  dispose(): void { this.stale(); }

  async run(tree: MetadataTree, entry: TreeEntry, limits: WsImportLimits, current: () => boolean, language: Language): Promise<void> {
    if (this.active || entry.node.id.kind !== "object" || entry.node.metadataKind !== "ws-reference" || !this.api.workspace.isTrusted) return;
    this.active = true;
    const revision = this.revision;
    const t = (ru: string, en: string) => language === "ru-RU" ? ru : en;
    const check = () => {
      if (!current() || !this.api.workspace.isTrusted || this.revision !== revision) throw new ExplorerError("cancelled");
    };
    const request = (method: string, params: Record<string, unknown> = {}) => tree.request(entry.project, method, params);
    const objectId = entry.node.id.objectId;
    const title = t("Заменить контракт WS-ссылки", "Replace WS reference contract");
    let uploadId: string | undefined, writing = false;
    try {
      check();
      const model = await request("metadata/wsReference", { objectId });
      check();
      if (typeof model.writable !== "boolean" || !hash(model.snapshot)
        || !Array.isArray(model.paths) || model.paths.length !== 3 || !model.paths.every(isWirePath)) throw new ExplorerError("protocolInvalid");
      const paths = model.paths.map(path => resolveSourcePath(entry.project.info.sourcePath, path));
      const target = this.api.Uri.file(paths[2]!);
      const guard = async (input?: string) => {
        check();
        if (!model.writable || this.readOnly(target)) throw new ExplorerError("requestFailed", "property_read_only");
        if (await hasDirtySource(input ? [...paths, input] : paths, this.api.workspace.textDocuments))
          throw new ExplorerError("requestFailed", "wsdl_dirty");
        check();
      };
      await guard();
      const selected = (await this.api.window.showOpenDialog({ title, openLabel: t("Выбрать WSDL", "Choose WSDL"),
        canSelectFiles: true, canSelectFolders: false, canSelectMany: false, filters: { "WSDL": ["wsdl", "xml"] } }))?.[0];
      check();
      if (!selected) return;
      if (selected.scheme !== "file") throw new ExplorerError("requestFailed", "wsdl_file");
      await guard(selected.fsPath);
      const bytes = await selectedBytes(selected.fsPath, limits.maxBytes);
      check();
      const inputDigest = digest(bytes);
      const begun = await request("metadata/wsImportBegin", { objectId, snapshot: model.snapshot, bytes: bytes.length, digest: inputDigest });
      if (!isToken(begun.uploadId) || begun.uploadId === "0") throw new ExplorerError("protocolInvalid");
      uploadId = begun.uploadId;
      for (let offset = 0; offset < bytes.length; offset += limits.chunkBytes) {
        check();
        const part = bytes.subarray(offset, Math.min(offset + limits.chunkBytes, bytes.length));
        const uploaded = await request("metadata/wsImportChunk", { uploadId, offset, data: part.toString("base64") });
        if (uploaded.received !== offset + part.length) throw new ExplorerError("protocolInvalid");
      }
      check();
      const change = await request("metadata/wsImportPreview", { uploadId });
      check();
      if (change.outputSnapshot !== inputDigest || change.snapshot !== model.snapshot || typeof change.changed !== "boolean")
        throw new ExplorerError("protocolInvalid");
      if (!change.changed) {
        void this.api.window.showInformationMessage(t("Контракт уже совпадает с выбранным файлом.", "The contract already matches the selected file."));
        return;
      }
      const before = contract(change.before), after = contract(change.after);
      const added = operations(change.addedOperations), removed = operations(change.removedOperations);
      const detail = [
        basename(selected.fsPath), "",
        t("До:", "Before:"), before.label, ...before.ports,
        "", t("После:", "After:"), after.label, ...after.ports, "",
        ...(removed.length ? [t("Удаляемые операции:", "Removed operations:"), ...removed.map(op => `− ${op}`)] : []),
        ...(added.length ? [t("Добавляемые операции:", "Added operations:"), ...added.map(op => `+ ${op}`)] : []),
        ...(!added.length && !removed.length ? [t("Список операций не меняется, содержимое WSDL отличается.", "Operation list unchanged; WSDL bytes differ.")] : []),
      ].join("\n");
      if (!await this.review.show(title, detail, t("Заменить", "Replace"), t("Отмена", "Cancel"))) return;
      await guard(selected.fsPath);
      if (digest(await selectedBytes(selected.fsPath, limits.maxBytes)) !== inputDigest) throw new ExplorerError("sourceChanged");
      await guard(selected.fsPath);
      writing = true;
      const saved = await request("metadata/wsImportApply", { uploadId, outputSnapshot: inputDigest });
      if (saved.changed !== true || saved.outputSnapshot !== inputDigest) throw new ExplorerError("protocolInvalid");
      if (current()) void this.api.window.showInformationMessage(t("Контракт WS-ссылки заменён.", "WS reference contract replaced."));
    } catch (problem) {
      if (problem instanceof ExplorerError && ["cancelled", "obsolete"].includes(problem.code) && !writing) return;
      const code = problem instanceof ExplorerError ? problem.domain ?? problem.code : undefined;
      const notice = code === "wsdl_dependencies_unsupported" ? t("WSDL с внешними зависимостями пока не поддерживается.", "WSDL with external dependencies is not supported.")
        : code === "wsdl_invalid_contract" ? t("Нужен корректный самодостаточный WSDL 1.1 в UTF-8.", "Choose a valid, self-contained UTF-8 WSDL 1.1 file.")
        : code === "wsdl_size" ? t(`Файл превышает лимит ${limits.maxBytes} байт.`, `The file exceeds the ${limits.maxBytes}-byte limit.`)
        : code === "wsdl_dirty" ? t("Сохраните открытые исходники и файл WSDL перед заменой.", "Save the open sources and WSDL file before replacing.")
        : code === "property_read_only" ? t("WS-ссылка доступна только для чтения.", "The WS reference is read-only.")
        : code === "wsdl_upload_stale" || code === "sourceChanged" ? t("Исходники изменились. Повторите предпросмотр.", "Sources have changed. Preview the replacement again.")
        : writing ? t("Запись не подтверждена. Откройте WS-ссылку заново и проверьте результат.", "Write not confirmed. Reopen the WS reference and check the result.")
        : t("Не удалось подготовить замену WSDL.", "Could not prepare WSDL replacement.");
      if (current()) void this.api.window.showErrorMessage(notice);
    } finally {
      if (uploadId && current()) await request("metadata/wsImportClose", { uploadId }).catch(() => undefined);
      this.active = false;
    }
  }
}
