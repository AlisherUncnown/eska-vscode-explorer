import { expect, test } from "bun:test";
import { editableFields } from "../webview/properties/editable-fields.js";
import type { EditingField, EditingView, FieldStep } from "../src/property-editing.js";
import type { PropertyField } from "../src/properties.js";
const md = "http://v8.1c.ru/8.3/MDClasses";
const core = "http://v8.1c.ru/8.1/data/core";
const step = (name: string, namespace = md, occurrence = 0): FieldStep => ({key: {name, namespace}, occurrence});
const field = (path: FieldStep[], kind: EditingField["schema"]["kind"]): EditingField => ({path, schema:{kind}, language:null, value:"", captions:[]});
const root = step("Type");
const property: PropertyField = {key:root.key, qualifiers:[], value:{kind:"record",fields:[]}};
const view = (fields: EditingField[]): EditingView => ({unlocked:true,busy:false,blocked:false,drafts:{},draftTitles:{},schema:{snapshot:"",source:{value:"x",encoding:"utf-8"},writable:true,undo:false,redo:false,fields}});
test("one type-list control hides only overlapping individual type controls and retains their original schema indexes for all other controls", () => {
  const fields = [
    field([step("Name")],"text"),
    field([root,step("Type",core)],"dataType"),
    field([root],"types"),
    field([root,step("Type",core,1)],"dataType"),
    field([root,step("StringQualifiers",core),step("Length",core)],"integer"),
    field([step("Type",md,1),step("Type",core)],"dataType"),
  ];
  expect(editableFields(property,view(fields)).map(item=>item.index)).toEqual([2,4,5]);
  expect(editableFields(property,view([fields[1]!,fields[4]!])).map(item=>item.index)).toEqual([0,1]);
  expect(editableFields(property,{...view(fields),unlocked:false})).toEqual([]);
});

test("large schemas reuse an index without changing namespace or occurrence write addresses", () => {
  const fields = Array.from({length:1500}, (_, i) => field([step(`Property${i}`)], "text"));
  fields.push(field([step("Type", "other")], "dataType"), field([root], "types"), field([root,step("Type",core)], "dataType"));
  const editing = view(fields);
  const selected = {...property,key:step("Property1499").key};
  const first = editableFields(selected,editing);
  expect(first.map(item => item.index)).toEqual([1499]);
  expect(first[0]!.field.path).toBe(fields[1499]!.path);
  expect(editableFields(selected,editing)).toBe(first);
  expect(editableFields(property,editing).map(item => item.index)).toEqual([1501]);
  expect(editableFields({...property,key:step("Type","other").key},editing).map(item => item.index)).toEqual([1500]);
  const updated = view([field([root],"dataType")]);
  expect(editableFields(property,updated).map(item => item.index)).toEqual([0]);
});
