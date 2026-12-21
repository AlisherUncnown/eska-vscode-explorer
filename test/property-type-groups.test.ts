import { test, expect } from "bun:test";
import { typeChoiceGroup } from "../src/property-type-group";
import { searchableTypeChoices, type Choice } from "../webview/properties/type-choice-rows";

const catalog = typeChoiceGroup("catalog", "CatalogRef.Items", "ru-RU")!;
const document = typeChoiceGroup("document", "DocumentRef.Invoice", "ru-RU")!;
const choices: Choice[] = [
  {index:0,label:"Строка",detail:"",picked:true},
  {index:1,label:"Товары",detail:"Номенклатура",picked:false,group:catalog},
  {index:2,label:"Счёт",detail:"Invoice",picked:false,group:document},
  {index:3,label:"Товары",detail:"ВнешниеТовары",picked:false,group:catalog},
  {index:4,label:"Число",detail:"",picked:false},
];

test("group captions distinguish reference types and preserve native names and special families", () => {
  expect(catalog.label).toBe("СправочникСсылка");
  expect(typeChoiceGroup("catalog", "CatalogRef.Items", "en-US")?.label).toBe("Catalog reference");
  expect(typeChoiceGroup("catalog", "CatalogObject.Items", "ru-RU")?.id).toBe("CatalogObject");
  expect(typeChoiceGroup("external-dimension-table", "ExternalDataSourceCubeDimensionTableRef.A.B.C", "ru-RU")?.label).toBe("Таблица измерения");
  expect(typeChoiceGroup(null, "boolean", "ru-RU")).toBeUndefined();
});

test("simple types precede groups; counts and identities keep backend order", () => {
  const match = searchableTypeChoices(choices);
  expect(match("").standalone.map(x => x.index)).toEqual([0,4]);
  expect(match("").grouped.map(row => [row.group.id, row.choices.map(x => x.index)])).toEqual([
    ["CatalogRef",[1,3]],["DocumentRef",[2]],
  ]);
});

test("search includes group and native names, ignores case and Russian ё, and keeps distinct IDs", () => {
  const match = searchableTypeChoices(choices);
  expect(match("СПРАВОЧНИК товары").grouped[0]?.choices.map(x => x.index)).toEqual([1,3]);
  expect(match("документ счет").grouped[0]?.choices.map(x => x.index)).toEqual([2]);
  expect(match("номенклатура").grouped[0]?.choices.map(x => x.index)).toEqual([1]);
  expect(match("неизвестный")).toEqual({ standalone: [], grouped: [] });
});

test("all 1207 members are searchable even when a group only renders its first page", () => {
  const match = searchableTypeChoices(Array.from({length:1207}, (_, index) => ({
    index, label: `Позиция_${index}`, detail: "", group: catalog, picked: false,
  })));
  expect(match("").grouped[0]?.choices.length).toBe(1207);
  expect(match("позиция_1206").grouped[0]?.choices[0]?.index).toBe(1206);
});

test("full technical name finds the exact type with a duplicate synonym across and within groups", () => {
  const match = searchableTypeChoices([
    {index:0,label:"Товары",detail:"Номенклатура",name:"CatalogRef.Номенклатура",picked:false,group:catalog},
    {index:1,label:"Товары",detail:"ВнешниеТовары",name:"CatalogRef.ВнешниеТовары",picked:false,group:catalog},
    {index:2,label:"Товары",detail:"Номенклатура",name:"CatalogManager.Номенклатура",picked:false,
      group:typeChoiceGroup("catalog","CatalogManager.Номенклатура","ru-RU")!},
  ]);
  expect(match("товары").grouped.map(row => row.choices.map(x => x.index))).toEqual([[0,1],[2]]);
  expect(match("CatalogRef.Номенклатура").grouped.map(row => row.choices.map(x => x.index))).toEqual([[0]]);
  expect(match("CatalogManager.Номенклатура").grouped.map(row => row.choices.map(x => x.index))).toEqual([[2]]);
});
