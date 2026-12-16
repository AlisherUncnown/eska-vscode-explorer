import { expect, test } from "bun:test";
import type { EditingField, EditingView } from "../src/property-editing.js";
import type { PropertyChoice } from "../src/properties.js";
import { visiblePropertyRows } from "../src/property-rows.js";

const md = "http://v8.1c.ru/8.3/MDClasses";
const key = (name: string) => ({namespace: md,name});
const field = (name: string, value: string): EditingField => ({
  path: [{key:key(name),occurrence:0}], value, language:null,
  captions:[{"ru-RU":"Свойство","en-US":name}], schema:{kind:"text"},
});
const current: PropertyChoice = {
  index:0, label:"Name", description:"Демо", fingerprint:"", range:{start:10,end:15},
  key:key("Name"), qualifiers:[], value:{kind:"text",text:"Демо"},
};
const editing: EditingView = {
  unlocked:true,busy:false,blocked:false,drafts:{},draftTitles:{},
  schema:{ snapshot:"a".repeat(64), source:{encoding:"utf-8",path:"Example.xml"}, writable:true,undo:false,redo:false,
    fields:[field("Name","Демо"),field("Content",""),field("DefaultObjectForm",""),field("DefaultListForm",""),field("IncludeInCommandInterface","true")] },
};

test("schema-only rows appear once and have no source range to open",()=>{
  const rows=visiblePropertyRows([current],editing);
  expect(rows.map(row=>row.key.name)).toEqual(["Name","Content","DefaultObjectForm","DefaultListForm","IncludeInCommandInterface"]);
  expect(rows.map(row=>row.index)).toEqual([0,undefined,undefined,undefined,undefined]);
  expect(rows.at(-1)?.value).toEqual({kind:"text",text:"true"});
  expect(visiblePropertyRows([current],{...editing,unlocked:false}).map(row=>row.key.name)).toEqual(["Name"]);
});

test("only an advertised style font height relabels the existing Value row", () => {
  const original: PropertyChoice = { ...current, key: key("Value"), label: "Value", caption: { "ru-RU": "Значение", "en-US": "Value" } };
  const supported: EditingView = { ...editing, schema: { ...editing.schema!, fields: [
    { ...field("Value", "16"), schema: { kind: "text", domain: "styleFontHeight" } },
  ] } };
  expect(visiblePropertyRows([original], supported)[0]?.caption).toEqual({ "ru-RU": "Размер шрифта", "en-US": "Font size" });
  expect(visiblePropertyRows([original], supported)[0]?.index).toBe(original.index);
  expect(visiblePropertyRows([original], { ...supported, unlocked: false })[0]?.caption).toEqual(original.caption);
  expect(visiblePropertyRows([original], editing)[0]?.caption).toEqual(original.caption);
});
