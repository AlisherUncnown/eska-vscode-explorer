import type { EditingField, EditingSchema, EditingView, FieldStep } from "../../src/property-editing.js";
import type { PropertyField } from "../../src/properties.js";

function address(path: readonly FieldStep[]): string {
  return JSON.stringify(path.map(({ key, occurrence }) => [key.namespace, key.name, occurrence]));
}

type IndexedField = { field: EditingField; index: number };
const indexes = new WeakMap<EditingSchema, Map<string, IndexedField[]>>();
const propertyId = (key: PropertyField["key"]): string => JSON.stringify([key.namespace, key.name]);

/** Prefer the complete type-list control over its overlapping legacy leaf controls.
 * Numeric/string/date qualifiers and standalone leaf editors remain independent.
 * Keep schema indexes intact: they are the backend's write addresses.
 */
export function editableFields(property: PropertyField, editing?: EditingView): IndexedField[] {
  const schema = editing?.schema;
  if (!editing?.unlocked || !schema) return [];
  let index = indexes.get(schema);
  if (!index) {
    index = new Map();
    const aggregates = new Set(schema.fields.filter(field => field.schema.kind === "types").map(field => address(field.path)));
    for (const [position, field] of schema.fields.entries()) {
      const root = field.path[0];
      if (!root || field.schema.kind === "dataType" && aggregates.has(address(field.path.slice(0, -1)))) continue;
      const id = propertyId(root.key);
      const fields = index.get(id) ?? [];
      fields.push({ field, index: position });
      index.set(id, fields);
    }
    indexes.set(schema, index);
  }
  return index.get(propertyId(property.key)) ?? [];
}
