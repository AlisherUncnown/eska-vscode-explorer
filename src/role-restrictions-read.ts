import { ExplorerError, isRecord } from "./protocol.js";

type TemplateReference = {
  name: string;
  provenance: "localDefinition" | "noLocalDefinition" | "ambiguousLocalDefinition";
};
type Block = { fields: string[]; condition: string | null; unmodeledXml: boolean; templateReference?: TemplateReference };
type RestrictedRight = { name: string; blocks: Block[]; unmodeledXml: boolean };
type Template = { name: string | null; condition: string | null; unmodeledXml: boolean };
export type Restrictions = { writable: false; rights: RestrictedRight[]; templates: Template[] };
export type RestrictionsState = { kind: "pending" | "unsupported" | "stale" | "error" } | { kind: "ready"; details: Restrictions };

const malformed = () => new ExplorerError("protocolInvalid");
function list<T>(value: unknown, read: (entry: unknown) => T): T[] {
  if (!Array.isArray(value)) throw malformed();
  return value.map(read);
}
function name(value: unknown): string {
  if (typeof value !== "string") throw malformed();
  return value;
}
function scalar(value: unknown): string | null {
  return value === null ? null : name(value);
}
function flag(value: unknown): boolean {
  if (typeof value !== "boolean") throw malformed();
  return value;
}
function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw malformed();
  return value;
}
function block(value: unknown): Block {
  const { fields, condition, unmodeledXml, templateReference } = record(value);
  let ref: TemplateReference | undefined;
  if (templateReference !== undefined) {
    const { name: raw, provenance } = record(templateReference);
    if (provenance !== "localDefinition" && provenance !== "noLocalDefinition" && provenance !== "ambiguousLocalDefinition")
      throw malformed();
    ref = { name: name(raw), provenance };
  }
  return { fields: list(fields, name), condition: scalar(condition), unmodeledXml: flag(unmodeledXml), ...(ref ? { templateReference: ref } : {}) };
}

/** Decode the additive read-only shape; never infer or evaluate a condition from source text. */
export function readRestrictions(value: unknown): Restrictions {
  const { writable, rights, templates } = record(value);
  if (writable !== false) throw malformed();
  return { writable, rights: list(rights, entry => {
    const row = record(entry);
    return { name: name(row.name), blocks: list(row.blocks, block), unmodeledXml: flag(row.unmodeledXml) };
  }), templates: list(templates, entry => {
    const row = record(entry);
    return { name: scalar(row.name), condition: scalar(row.condition), unmodeledXml: flag(row.unmodeledXml) };
  }) };
}
