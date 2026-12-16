import type { PropertyCaption, PropertyKey } from "../../src/properties.js";

const cfg = "http://v8.1c.ru/8.1/data/enterprise/current-config";
const form = "http://v8.1c.ru/8.3/xcf/logform";
const xsi = "http://www.w3.org/2001/XMLSchema-instance";
type TypeRecord = { Record: { value: { QualifiedText?: { key: PropertyKey } } }[] };
type TypeChoice = { key: PropertyKey; caption: PropertyCaption };

export function isDynamicList(type: TypeRecord | undefined): boolean {
  const keys = type?.Record.flatMap(item => item.value.QualifiedText ? [item.value.QualifiedText.key] : []) ?? [];
  return keys.length === 1 && keys[0]?.namespace === cfg && keys[0].name === "DynamicList";
}

/** Offer only document or catalog tables already declared in the active metadata context. */
export function mainTables(choices: readonly TypeChoice[]) {
  return choices.flatMap(choice => {
    if (choice.key.namespace !== cfg) return [];
    const match = /^(Document|Catalog)Object\.(.+)$/.exec(choice.key.name);
    return match ? [{ value: `${match[1]}.${match[2]}`, caption: choice.caption }] : [];
  });
}

function scalar(name: string, value: string) {
  return { key: { name, namespace: form }, qualifiers: [], value: { Text: value } };
}

/** Designer's automatic list mode; execution remains in 1C. */
export function nativeDefinitionProperties(main: boolean, mainTable: string) {
  const settings = mainTable ? [{
    key: { name: "Settings", namespace: form },
    qualifiers: [[{ namespace: xsi, name: "type" }, "DynamicList"]] as [PropertyKey, string][],
    value: { Record: [scalar("ManualQuery", "false"), scalar("DynamicDataRead", "true"), scalar("MainTable", mainTable), scalar("ListSettings", "")] },
  }] : [];
  return [...(main ? [scalar("MainAttribute", "true")] : []), ...settings];
}
