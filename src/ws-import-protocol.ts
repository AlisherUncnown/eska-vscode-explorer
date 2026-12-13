import { isRecord } from "./protocol.js";

export type WsImportLimits = { maxBytes: number; chunkBytes: number };

export function wsImportLimits(response: unknown): WsImportLimits | undefined {
  if (!isRecord(response) || !isRecord(response.capabilities) || !isRecord(response.apiVersion)
    || response.apiVersion.major !== 1 || typeof response.apiVersion.minor !== "number" || response.apiVersion.minor < 69) return;
  const limits = response.capabilities.wsImport;
  if (!isRecord(limits) || typeof limits.maxBytes !== "number" || typeof limits.chunkBytes !== "number"
    || !Number.isSafeInteger(limits.maxBytes) || !Number.isSafeInteger(limits.chunkBytes)
    || limits.maxBytes < 1 || limits.chunkBytes < 1 || limits.chunkBytes > limits.maxBytes) return;
  return { maxBytes: Math.min(limits.maxBytes, 4_194_304), chunkBytes: Math.min(limits.chunkBytes, 131_072) };
}
