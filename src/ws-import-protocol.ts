import { isRecord } from "./protocol.js";

export type WsImportLimits = { maxBytes: number; chunkBytes: number };

export function wsImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "wsImport", 69);
}

export type PictureImportLimits = WsImportLimits & { extension?: true };

export function pictureImportLimits(response: unknown): PictureImportLimits | undefined {
  const limits = resourceLimits(response, "pictureImport", 70);
  if (!limits) return undefined;
  return resourceLimits(response, "pictureImport", 112) ? { ...limits, extension: true } : limits;
}

export function textTemplateImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "textTemplateImport", 71);
}

export function reportBinaryTemplateImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "reportBinaryTemplateImport", 111);
}

export function reportTextTemplateImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "reportTextTemplateImport", 110);
}

export function dataProcessorTextTemplateImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "dataProcessorTextTemplateImport", 105);
}

export function documentTextTemplateImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "documentTextTemplateImport", 102);
}

export function htmlTemplateImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "htmlTemplateImport", 72);
}

export function binaryTemplateImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "binaryTemplateImport", 74);
}

export function dataProcessorHtmlTemplateImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "dataProcessorHtmlTemplateImport", 108);
}

export function dataProcessorBinaryTemplateImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "dataProcessorBinaryTemplateImport", 107);
}

export function documentBinaryTemplateImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "documentBinaryTemplateImport", 103);
}

export function spreadsheetTemplateImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "spreadsheetTemplateImport", 80, 8_388_608);
}

export function documentSpreadsheetTemplateImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "documentSpreadsheetTemplateImport", 84, 8_388_608);
}

export function reportSpreadsheetTemplateImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "reportSpreadsheetTemplateImport", 89, 8_388_608);
}

export function dataProcessorSpreadsheetTemplateImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "dataProcessorSpreadsheetTemplateImport", 91, 8_388_608);
}

export function externalHtmlTemplateImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "externalHtmlTemplateImport", 99);
}

export function externalBinaryTemplateCreateLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "externalBinaryTemplateCreate", 98);
}

export function externalBinaryTemplateImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "externalBinaryTemplateImport", 97);
}

export function externalTextTemplateCreateLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "externalTextTemplateCreate", 96);
}

export function externalTextTemplateImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "externalTextTemplateImport", 95);
}

export function externalSpreadsheetTemplateCreateLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "externalSpreadsheetTemplateCreate", 94, 8_388_608);
}

export function externalSpreadsheetTemplateImportLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "externalSpreadsheetTemplateImport", 93, 8_388_608);
}

function resourceLimits(response: unknown, capability: string, version: number, ceiling = 4_194_304): WsImportLimits | undefined {
  if (!isRecord(response) || !isRecord(response.capabilities) || !isRecord(response.apiVersion)
    || response.apiVersion.major !== 1 || typeof response.apiVersion.minor !== "number" || response.apiVersion.minor < version) return;
  const limits = response.capabilities[capability];
  if (!isRecord(limits) || typeof limits.maxBytes !== "number" || typeof limits.chunkBytes !== "number"
    || !Number.isSafeInteger(limits.maxBytes) || !Number.isSafeInteger(limits.chunkBytes)
    || limits.maxBytes < 1 || limits.chunkBytes < 1 || limits.chunkBytes > limits.maxBytes) return;
  return { maxBytes: Math.min(limits.maxBytes, ceiling), chunkBytes: Math.min(limits.chunkBytes, 131_072) };
}

export function externalHtmlTemplateCreateLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "externalHtmlTemplateCreate", 100);
}

export function htmlPageAddLimits(response: unknown): WsImportLimits | undefined {
  return resourceLimits(response, "htmlPageAdd", 101);
}
