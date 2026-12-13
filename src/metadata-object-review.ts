import type * as vscode from "vscode";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { ExplorerError, isRecord, isWirePath, type WirePath } from "./protocol.js";
import { hasDirtySource, existingSource, nativePath, resolveSourcePath } from "./source.js";
import { message } from "./messages.js";
import type { CommittedObject } from "./metadata-objects.js";
import { nodeKey, type MetadataTree, type TreeEntry } from "./tree.js";
import type { ObjectPlan } from "./metadata-object-protocol.js";

/** Review remains bounded in memory even when a copied object owns large binary templates. */
export async function verifyObjectSources(api: typeof vscode, root: WirePath, plan: ObjectPlan,
  readOnly: (uri: vscode.Uri) => boolean, current: () => void): Promise<void> {
  const paths = new Map<string, { path: WirePath; changed: boolean }>();
  for (const path of plan.inputs) paths.set(resolveSourcePath(root, path), { path, changed: false });
  for (const file of plan.files) paths.set(resolveSourcePath(root, file.path), { path: file.path, changed: true });
  const checkBuffers = async (): Promise<void> => {
    current();
    if (await hasDirtySource(paths.keys(), api.workspace.textDocuments))
      throw new ExplorerError("requestFailed", "creation_dirty_source");
    current();
    for (const [path, use] of paths) {
      const uri = api.Uri.file(path);
      if (use.changed && readOnly(uri)) throw new ExplorerError("requestFailed", "property_read_only");
    }
  };
  await checkBuffers();
  for (const file of plan.files) {
    if (!file.before) continue;
    const path = await existingSource(root, file.path);
    await verifySnapshot(path, file.before, current);
  }
  // Hashing yields to the editor; a buffer or read-only setting may have changed meanwhile.
  await checkBuffers();
}

async function verifySnapshot(path: string, expected: { bytes: number; snapshot: string }, current: () => void): Promise<void> {
  const metadata = await stat(path); current();
  if (metadata.size !== expected.bytes) throw new ExplorerError("sourceChanged");
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) { current(); digest.update(chunk); }
  if (digest.digest("hex") !== expected.snapshot) throw new ExplorerError("sourceChanged");
}

/** An opaque tree ID may be reused after an external replacement at the same name. */
export async function verifyCommittedSource(tree: MetadataTree, entry: TreeEntry, receipt: CommittedObject, current: () => void): Promise<void> {
  const id = receipt.node;
  if (nodeKey(entry.node.id) !== nodeKey(id)) throw new ExplorerError("protocolInvalid");
  // The owner supplies the source map for virtual form modules too.
  const sourceNode = id.kind === "module" ? { kind: "object", objectId: id.owner } : id;
  const result = await tree.request(entry.project, "metadata/source", { node: sourceNode });
  current();
  if (!Array.isArray(result.sources)) throw new ExplorerError("protocolInvalid");
  const sources = result.sources.filter(source => isRecord(source) && isRecord(source.role)
    && (id.kind === "module" ? source.role.kind === "module" && source.role.role === id.role : source.role.kind === "descriptor"));
  if (sources.length !== 1 || !isWirePath(sources[0].path)) throw new ExplorerError("sourceMissing");
  const root = entry.project.info.sourcePath, path = sources[0].path;
  const expected = receipt.files.find(file => resolveSourcePath(root, file.path) === resolveSourcePath(root, path))?.after;
  if (!expected) throw new ExplorerError("sourceMissing");
  await verifySnapshot(await existingSource(root, path), expected, current);
  current();
}

/** Use existing review tabs and translations; UUID allocations stay inspectable before acceptance. */
export function objectReview(plan: ObjectPlan, language: "ru-RU" | "en-US", blocked = false): string {
  const text = (key: Parameters<typeof message>[1], ...args: string[]): string => message(language, key, ...args);
  const lines = [text("objectSourceOnly"), "", text("objectFiles", String(plan.files.length))];
  for (const file of plan.files) {
    const action = text(file.action === "create" ? "objectFileCreate" : file.action === "delete" ? "objectFileDelete" : "objectFileUpdate");
    lines.push(`${action}  ${nativePath(file.path)}  (${file.before?.bytes ?? 0} → ${file.after?.bytes ?? 0})`);
  }
  const identities = Object.entries(plan.prepared.identities);
  if (identities.length) { lines.push("", text("objectIdentities", String(identities.length))); for (const [source, target] of identities) lines.push(`${source} → ${target}`); }
  if (plan.references.length) {
    lines.push("", text(blocked ? "objectPredefinedBlockers" : "objectReferences", String(plan.references.length)));
    if (!blocked) lines.push(text("objectReferencesNotice"));
    for (const reference of plan.references) {
      const opaque = blocked && reference.reason === "opaque_binary";
      const label = text(opaque ? "objectPredefinedOpaque" : reference.confirmed ? "objectReferenceConfirmed" : "objectReferenceCandidate");
      lines.push(`${label}  ${nativePath(reference.path)}${opaque ? "" : `:${reference.range.start}`}`);
    }
  }
  return lines.join("\n");
}
