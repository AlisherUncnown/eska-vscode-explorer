import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { ExplorerError } from "./protocol.js";
import type { WsImportLimits } from "./ws-import-protocol.js";

export const resourceDigest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export async function selectedBytes(path: string, limit: number): Promise<Buffer> {
  const hint = await stat(path);
  if (!hint.isFile()) throw new ExplorerError("requestFailed", "resource_file");
  if (hint.size > limit) throw new ExplorerError("requestFailed", "resource_size");
  const file = await open(path, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NONBLOCK));
  try {
    const before = await file.stat();
    if (!before.isFile()) throw new ExplorerError("requestFailed", "resource_file");
    if (before.size > limit) throw new ExplorerError("requestFailed", "resource_size");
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
    if (!offset) throw new ExplorerError("requestFailed", "resource_empty");
    return bytes.subarray(0, offset);
  } finally { await file.close(); }
}

export async function transferResource(
  send: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>,
  method: string,
  uploadId: string,
  bytes: Buffer,
  limits: WsImportLimits,
  check: () => void,
): Promise<void> {
  for (let offset = 0; offset < bytes.length; offset += limits.chunkBytes) {
    check();
    const part = bytes.subarray(offset, Math.min(offset + limits.chunkBytes, bytes.length));
    const uploaded = await send(method, { uploadId, offset, data: part.toString("base64") });
    if (uploaded.received !== offset + part.length) throw new ExplorerError("protocolInvalid");
  }
  check();
}
