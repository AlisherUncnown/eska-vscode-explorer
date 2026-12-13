import { isRecord } from "./protocol.js";

export type WsImportLimits = { maxBytes: number; chunkBytes: number };

export function wsImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "wsImport", 69);
}

export function pictureImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "pictureImport", 70);
}

export function textTemplateImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "textTemplateImport", 71);
}

export function htmlTemplateImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "htmlTemplateImport", 72);
}

function resourceLimits(response: unknown, capability: string, version: number): WsImportLimits | undefined {
  if (!isRecord(response) || !isRecord(response.capabilities) || !isRecord(response.apiVersion)
    || response.apiVersion.major !== 1 || typeof response.apiVersion.minor !== "number" || response.apiVersion.minor < version) return;
  const limits = response.capabilities[capability];
  if (!isRecord(limits) || typeof limits.maxBytes !== "number" || typeof limits.chunkBytes !== "number"
    || !Number.isSafeInteger(limits.maxBytes) || !Number.isSafeInteger(limits.chunkBytes)
    || limits.maxBytes < 1 || limits.chunkBytes < 1 || limits.chunkBytes > limits.maxBytes) return;
  return { maxBytes: Math.min(limits.maxBytes, 4_194_304), chunkBytes: Math.min(limits.chunkBytes, 131_072) };
}
