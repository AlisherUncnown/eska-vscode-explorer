import { message } from "./messages.js";
import type { EditingView } from "./property-editing.js";
import type { PropertyChoice, PropertyKey } from "./properties.js";

export type VisibleProperty = Pick<PropertyChoice, "label" | "key" | "caption" | "qualifiers" |
  "value" | "description" | "presentation"> & { index?: number };
const id = (key: PropertyKey) => JSON.stringify([key.namespace, key.name]);

/** Editable absent fields have no byte range or Open XML action. */
export function visiblePropertyRows(choices: readonly PropertyChoice[], state: EditingView): VisibleProperty[] {
  const rows: VisibleProperty[] = choices.map(({ index, label, key, caption, qualifiers, value, description, presentation }) =>
    ({ index, label, key, ...(caption ? { caption } : {}), qualifiers, value, description, ...(presentation ? { presentation } : {}) }));
  if (!state.unlocked || !state.schema?.writable) return rows;
  for (const field of state.schema.fields) {
    const step = field.path[0];
    if (field.schema.kind !== "text" || field.schema.domain !== "styleFontHeight" || field.path.length !== 1 || !step || step.occurrence !== 0) continue;
    const displayed = rows.find(row => id(row.key) === id(step.key));
    if (displayed) {
      displayed.caption = { "ru-RU": message("ru-RU", "propertyStyleFontHeight"), "en-US": message("en-US", "propertyStyleFontHeight") };
    }
  }
  const seen = new Set(rows.map(row => id(row.key)));
  const choiceLinks = state.schema.choiceLinkList?.[0].key;
  if (choiceLinks && !seen.has(id(choiceLinks))) {
    const caption = { "ru-RU": message("ru-RU", "propertyChoiceLinks"), "en-US": message("en-US", "propertyChoiceLinks") };
    rows.push({ label: caption["ru-RU"], key: choiceLinks, caption, qualifiers: [],
      value: { kind: "text", text: "" }, description: "" });
    seen.add(id(choiceLinks));
  }
  for (const field of state.schema.fields) {
    const step = field.path[0];
    if (field.path.length !== 1 || !step || step.occurrence !== 0 || seen.has(id(step.key))) continue;
    const caption = field.captions[0];
    rows.push({ label: step.key.name, key: step.key, ...(caption ? { caption } : {}), qualifiers: [],
      value: {kind: "text", text: field.value }, description: field.value });
    seen.add(id(step.key));
  }
  return rows;
}
