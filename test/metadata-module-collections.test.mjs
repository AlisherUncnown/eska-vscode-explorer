import { test } from "node:test";
import assert from "node:assert/strict";
import { LegacyModuleCollections, isModuleCollection } from "../out/metadata-module-collections.js";

const owner = "document:NoModules";
const entry = () => ({
  project: { key: "project", info: { type: "configuration", root: { objectId: "root" } } },
  node: { id: { kind: "object", objectId: owner }, objectCreation: true }, children: [],
});
const title = { "ru-RU": "Модуль объекта", "en-US": "Object module" };
const schema = { schemaVersion: 1, parent: owner, kinds: [], operations: ["create"], kindOptions: [],
  requiredProperties: {}, referenceProperties: {}, typeProperties: {}, uniqueProperties: {}, propertyCaptions: {},
  moduleOptions: [{ role: "object", caption: title }] };

test("old tree presents the empty group from the authoritative schema once per snapshot", async () => {
  const fix = new LegacyModuleCollections(), object = entry();
  let calls = 0;
  const tree = { request: async (project, method, params) => {
    calls++; assert.equal(project, object.project); assert.equal(method, "metadata/objectSchema");
    assert.deepEqual(params, { parent: owner }); return schema;
  } };
  const branch = object.children;
  const [a,b] = await Promise.all([fix.get(tree, object, branch),fix.get(tree, object, branch)]);
  assert.equal(calls,1); assert.equal(a,b); assert.ok(isModuleCollection(a));
  assert.equal(a.node.id.owner,owner); assert.equal(a.node.state,"empty");
  assert.deepEqual(branch,[], "not inserted into the backend cache");
  object.children = [a];
  assert.equal(await fix.get(tree, object, object.children),undefined);
  assert.equal(calls,1,"real group needs no schema request");
});

test("old tree never invents writable modules or accepts an invalidated response", async () => {
  const fix = new LegacyModuleCollections(), object = entry();
  assert.equal(await fix.get({ request: async () => ({ ...schema, operations: [] }) },object,object.children),undefined);
  object.children = [];
  const previous = object.children;
  let ready;
  const pending = fix.get({ request: () => new Promise(resolve => { ready = resolve; }) },object,previous);
  object.children = [];
  ready(schema);
  assert.equal(await pending,undefined);
});

test("an existing legacy group keeps its identity but has no create action when exhausted", async () => {
  const fix = new LegacyModuleCollections(), object = entry();
  const group = { node: { id: { kind: "collection", owner, collection: { kind: "modules" } } } };
  object.children = [group];
  assert.equal(await fix.get({ request: async () => ({ ...schema, moduleOptions: [] }) },object,object.children),undefined);
  assert.equal(object.children[0],group);
  assert.equal(group.node.objectCreation,false);
});
