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
