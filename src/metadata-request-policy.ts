/** A stateful upload cannot be replayed after a concurrent source event. */
export const resourceUploadPrefixes = [
  "metadata/binaryTemplateImport",
  "metadata/dataProcessorSpreadsheetTemplateImport",
  "metadata/documentBinaryTemplateImport",
  "metadata/dataProcessorBinaryTemplateImport",
  "metadata/dataProcessorHtmlTemplateImport",
  "metadata/documentSpreadsheetTemplateImport",
  "metadata/documentTextTemplateImport",
  "metadata/dataProcessorTextTemplateImport",
  "metadata/reportTextTemplateImport",
  "metadata/reportBinaryTemplateImport",
  "metadata/externalBinaryTemplateCreate",
  "metadata/externalBinaryTemplateImport",
  "metadata/externalHtmlTemplateCreate",
  "metadata/externalHtmlTemplateImport",
  "metadata/externalSpreadsheetTemplateCreate",
  "metadata/externalSpreadsheetTemplateImport",
  "metadata/externalTextTemplateCreate",
  "metadata/externalTextTemplateImport",
  "metadata/htmlPageAdd",
  "metadata/htmlTemplateImport",
  "metadata/pictureImport",
  "metadata/reportSpreadsheetTemplateImport",
  "metadata/spreadsheetTemplateImport",
  "metadata/textTemplateImport",
  "metadata/wsImport",
] as const;

const resourceActions = new Set<string>(resourceUploadPrefixes.flatMap(prefix =>
  ["Begin", "Chunk", "Preview", "Apply", "Close"].map(action => prefix + action),
));
const resourceWrites = new Set<string>(resourceUploadPrefixes.map(prefix => prefix + "Apply"));
const unrepeatable = new Set<string>([
  "metadata/roleRightsApply",
  "metadata/spreadsheetCellApply",
  "metadata/externalSpreadsheetCellApply",
  "metadata/applyXdtoEdit",
  "metadata/styleColorOverrideApply",
  "metadata/styleFontHeightOverrideApply",
  "metadata/updateProperty",
  "metadata/undoProperty",
  "metadata/renameApply",
  "metadata/predefinedMoveApply",
  "metadata/create",
  "metadata/applyObject",
  "metadata/applyFormEdit",
  "metadata/replayFormEdit",
]);
const structural = new Set<string>([
  "metadata/roleRightsApply",
  "metadata/spreadsheetCellApply",
  "metadata/externalSpreadsheetCellApply",
  "metadata/applyXdtoEdit",
  "metadata/styleColorOverrideApply",
  "metadata/styleFontHeightOverrideApply",
  "metadata/renamePreview",
  "metadata/renameApply",
  "metadata/predefinedMoveTargets",
  "metadata/predefinedMovePreview",
  "metadata/predefinedMoveApply",
  "metadata/undoProperty",
  "metadata/create",
  "metadata/previewObject",
  "metadata/applyObject",
  "metadata/previewFormEdit",
  "metadata/applyFormEdit",
  "metadata/replayFormEdit",
]);
const sourceMutations = new Set<string>([
  "metadata/roleRightsApply",
  "metadata/spreadsheetCellApply",
  "metadata/externalSpreadsheetCellApply",
  "metadata/applyXdtoEdit",
  "metadata/styleColorOverrideApply",
  "metadata/styleFontHeightOverrideApply",
  "workspace/close",
  "query/recoveryOpen",
  "query/recoveryClose",
  "query/recoveryRemove",
  "metadata/create",
  "metadata/applyObject",
  "metadata/applyFormEdit",
]);

export function isUnrepeatableMetadataRequest(method: string): boolean {
  return resourceActions.has(method) || unrepeatable.has(method);
}

export function isStructuralMetadataRequest(method: string): boolean {
  return resourceWrites.has(method) || structural.has(method);
}

export function changesSourceAuthorization(method: string): boolean {
  return resourceWrites.has(method) || sourceMutations.has(method)
    || (method.startsWith("query/session") && method !== "query/sessionGet" && method !== "query/sessionComments");
}
