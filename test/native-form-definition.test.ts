import { expect, test } from "bun:test";
import { isDynamicList, mainTables, nativeDefinitionProperties } from "../webview/forms/native-form-definition.js";

const cfg = "http://v8.1c.ru/8.1/data/enterprise/current-config";
const reference = (name: string, namespace = cfg) => ({ value: { QualifiedText: { key: { name, namespace } } } });

test("only a single cfg DynamicList advertises table settings", () => {
  expect(isDynamicList({Record: [reference("DynamicList")]})).toBe(true);
  expect(isDynamicList({Record: [reference("DynamicList", "")]})).toBe(false);
  expect(isDynamicList({Record: [reference("DynamicList"), reference("DocumentObject.Заявка")]})).toBe(false);
});

test("main table values come from configuration tables and map to native XML", () => {
  const caption = {"ru-RU": "Заявка", "en-US": "Request"};
  const tableChoices = ["DocumentObject.Заявка", "DocumentRef.Заявка", "ReportObject.Сводка", "CatalogObject.Клиенты"]
    .map(name => ({key: {namespace: cfg,name},caption}));
  expect(mainTables(tableChoices).map(choice => choice.value)).toEqual(["Document.Заявка","Catalog.Клиенты"]);
  expect(nativeDefinitionProperties(false, "")).toEqual([]);
  const properties = nativeDefinitionProperties(true,"Document.Заявка");
  expect(properties.map(p => p.key.name)).toEqual(["MainAttribute","Settings"]);
  expect(JSON.stringify(properties)).toContain('"Text":"Document.Заявка"');
});
