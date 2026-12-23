import type { EditingField, EditingView, FieldStep } from "../../src/property-editing.js";
import type { PropertyField } from "../../src/properties.js";

function address(path: readonly FieldStep[]): string {
  return JSON.stringify(path.map(({ key, occurrence }) => [key.namespace, key.name, occurrence]));
}

/** Prefer the complete type-list control over its overlapping legacy leaf controls.
 * Numeric/string/date qualifiers and standalone leaf editors remain independent.
 * Keep schema indexes intact: they are the backend's write addresses.
 */
export function editableFields(property: PropertyField, editing?: EditingView): {field: EditingField; index: number}[] {
  if (!editing?.unlocked) return [];
  const fields = (editing.schema?.fields ?? []).map((field, index) => ({ field, index }))
    .filter(({ field }) => field.path[0]?.key.name === property.key.name && field.path[0].key.namespace === property.key.namespace);
  const aggregates = new Set(fields.filter(({ field }) => field.schema.kind === "types").map(({ field }) => address(field.path)));
  return fields.filter(({ field }) => field.schema.kind !== "dataType" || !aggregates.has(address(field.path.slice(0, -1))));
}
