import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { nodeKey } from "../out/tree.js";
import { ExplorerError } from "../out/protocol.js";

/** Exercise the real tab controller with deterministic visibility and delayed backend responses. */
function fixture(t) {
  const requests = [], opened = [], states = [];
  let receive;
  const vscode = {
    workspace: { isTrusted: true, textDocuments: [] },
    env: { language: "ru-RU" }, ViewColumn: { Active: -1 },
    Uri: { joinPath: (...parts) => parts.join("/") },
    window: { createWebviewPanel: () => {
      let viewChanged, closed;
      return {
        visible: true, title: "", viewColumn: 1,
        webview: { cspSource: "local:", asWebviewUri: value => value, onDidReceiveMessage(listener) { receive = listener; }, postMessage(value) { states.push(value); } },
        onDidChangeViewState(listener) { viewChanged = listener; },
        onDidDispose(listener) { closed = listener; },
        reveal() { this.setVisible(true); },
        setVisible(visible) { this.visible = visible; viewChanged(); },
        dispose() { closed(); },
      };
    } },
  };
  const require = createRequire(new URL("../out/properties-view.js", import.meta.url));
  const adapter = { exports: {} };
  runInNewContext(`(function(require,module,exports){${readFileSync(new URL("../out/properties-view.js", import.meta.url), "utf8")}\n})`, { AbortController })(
    name => name === "vscode" ? vscode : require(name), adapter, adapter.exports);
  const project = { key: "project", nodes: new Map(), info: { generation: "1", eventSequence: "0", scope: { kind: "standalone" }, type: "configuration", sourcePath: { value: "/project/src", encoding: "utf-8" } } };
  const tree = {
    connection: {},
    parent: entry => entry.node.parent ? project.nodes.get(nodeKey(entry.node.parent)) : undefined,
    request: (_project, _method, _params, signal) => new Promise((resolve, reject) => requests.push({ resolve, reject, signal, method: _method, params: _params, project: _project })),
  };
  let currentTree = tree;
  const tabs = new adapter.exports.PropertyTabs({ extensionUri: "/extension" }, () => "ru-RU", () => currentTree,
    async (_entry, choice) => { opened.push(choice.label); });
  t.after(() => tabs.dispose());
  /** Link actual node identities so ancestor invalidations can be tested independently of labels. */
  function entry(name, parent) {
    const node = { id: { kind: "object", objectId: name }, parent: parent?.node.id, label: { kind: "name", text: name } };
    const value = { node, project };
    project.nodes.set(nodeKey(node.id), value);
    return value;
  }
  const root = entry("root");
  const object = entry("object", root);
  const sibling = entry("sibling", root);
  /** Advance backend tokens; a repaint without a token change is not a data invalidation. */
  function change(entries) {
    project.info.eventSequence = String(Number(project.info.eventSequence) + 1);
    tabs.changed(tree, entries);
  }
  return { tabs, tree, root, object, sibling, requests, opened, states, change, vscode, receive: value => receive(value),
    replaceTree(value) { currentTree = value; } };
}

/** Keep raw property ranges and order in responses, including deliberately reordered snapshots. */
function response(names = ["Name", "Comment"]) {
  return { properties: names.map((name, i) => ({ key: { namespace: null, name }, range: { start: i * 10, end: i * 10 + 9 },
    value: { kind: "text", text: name } })) };
}

/** Allow a fire-and-forget visibility refresh to publish its resolved state. */
async function settle() { await new Promise(resolve => setImmediate(resolve)); }

test("focus and unrelated repaints do not reload; hidden invalidations are coalesced", async t => {
  const f = fixture(t);
  const opening = f.tabs.show(f.tree, f.object);
  f.requests[0].resolve(response());
  await opening;
  const [tab] = f.tabs.tabs.values();
  tab.panel.setVisible(true);
  tab.panel.setVisible(false);
  tab.panel.setVisible(true);
  f.tabs.changed(f.tree, [f.object]);
  f.change([f.sibling]);
  assert.equal(f.requests.length, 1);
  f.change([f.root]);
  assert.equal(f.requests.length, 2, "ancestor invalidation includes the object");
  f.requests[1].resolve(response());
  await settle();
  tab.panel.setVisible(false);
  f.change([f.object]);
  f.change([f.object]);
  assert.equal(f.requests.length, 2);
  tab.panel.setVisible(true);
  tab.panel.setVisible(true);
  assert.equal(f.requests.length, 3);
  f.requests[2].resolve(response());
  await settle();
  tab.panel.setVisible(false);
  f.change([f.object]);
  const reopening = f.tabs.show(f.tree, f.object);
  assert.equal(f.requests.length, 4, "revealing an invalidated tab starts exactly one read");
  f.requests[3].resolve(response());
  await reopening;
  assert.equal(tab.state.status, "ready");
});

test("XML clicks are bound to the displayed revision even when properties move", async t => {
  const f = fixture(t);
  const opening = f.tabs.show(f.tree, f.object);
  f.requests[0].resolve(response());
  await opening;
  const [tab] = f.tabs.tabs.values();
  const old = { type: "openXml", index: 1, revision: tab.state.revision };
  f.change([f.object]);
  await tab.receive(old);
  f.requests[1].resolve(response(["Comment", "Name"]));
  await settle();
  await tab.receive(old);
  await tab.receive({ type: "openXml", index: 1 });
  assert.deepEqual(f.opened, []);
  await tab.receive({ type: "openXml", index: 0, revision: tab.state.revision });
  assert.deepEqual(f.opened, ["Comment"]);
});

test("late responses cannot replace refreshed data or revive disconnected tabs", async t => {
  const f = fixture(t);
  const opening = f.tabs.show(f.tree, f.object);
  const [tab] = f.tabs.tabs.values();
  f.change([f.object]);
  assert.equal(f.requests[0].signal.aborted, true);
  f.requests[1].resolve(response(["Current"]));
  await settle();
  f.requests[0].resolve(response(["Old"]));
  await opening;
  assert.equal(tab.choices[0].label, "Current");
  f.change([f.object]);
  f.replaceTree(undefined);
  f.tabs.stale();
  f.requests[2].resolve(response(["After disconnect"]));
  await settle();
  tab.panel.setVisible(true);
  assert.equal(tab.state.status, "stale");
  assert.equal(f.requests.length, 3);
  f.replaceTree(f.tree);
  const reopening = f.tabs.show(f.tree, f.object);
  f.requests[3].resolve(response(["Reconnected"]));
  await reopening;
  assert.equal(tab.choices[0].label, "Reconnected");
  tab.dispose();
  assert.equal(f.tabs.tabs.size, 0);
});

test("a hidden failed tab recovers after its object changes", async t => {
  const f = fixture(t);
  const opening = f.tabs.show(f.tree, f.object);
  f.requests[0].reject(new Error("unavailable"));
  await opening;
  const [tab] = f.tabs.tabs.values();
  assert.equal(tab.state.status, "error");
  tab.panel.setVisible(false);
  f.change([f.object]);
  tab.panel.setVisible(true);
  f.requests[1].resolve(response());
  await settle();
  assert.equal(tab.state.status, "ready");
});

test("picture failures keep properties available and refresh replaces the displayed image", async t => {
  const f = fixture(t);
  f.object.node.metadataKind = "common-picture";
  const opening = f.tabs.show(f.tree, f.object);
  const [tab] = f.tabs.tabs.values();
  assert.equal(tab.state.picture.status, "loading");
  const first = { status: "ready", mimeType: "image/png", fileName: "100.png", data: "YWJj" };
  f.requests[0].resolve({ ...response(), picture: first });
  await opening;
  assert.equal(tab.state.picture.data, first.data);
  const refresh = tab.receive({ type: "refresh" });
  assert.equal(tab.state.picture.status, "loading");
  f.requests[1].resolve({ ...response(), picture: { status: "missing" } });
  await refresh;
  assert.equal(tab.state.status, "ready");
  assert.equal(tab.state.properties.length, 2);
  assert.equal(tab.state.picture.status, "missing");
  const recovery = tab.receive({ type: "refresh" });
  f.requests[2].resolve({ ...response(), picture: { ...first, data: "bmV3" } });
  await recovery;
  assert.equal(tab.state.picture.data, "bmV3");
  f.tabs.stale();
  assert.equal(tab.state.picture, undefined);
});

/** A derived reference is authorized only by the validated snapshot from the same project. */
function linkedResponse() {
  const value = response(["DefaultForm"]);
  value.properties[0].presentation = { kind: "reference", caption: { "ru-RU": "Форма", "en-US": "Form" },
    category: { "ru-RU": "Общая форма", "en-US": "Common form" }, metadataKind: "common-form", status: "resolved", target: "sibling" };
  return value;
}

test("reference actions reject forged and stale identities and open a separate property tab", async t => {
  const f = fixture(t);
  f.root.project.info.root = f.root.node.id;
  f.tree.root = async () => f.root;
  f.tree.children = async () => [f.object, f.sibling];
  const opening = f.tabs.show(f.tree, f.object);
  f.requests[0].resolve(linkedResponse());
  await opening;
  const [tab] = f.tabs.tabs.values();
  await tab.receive({ type: "openReference", revision: tab.state.revision, target: "forged" });
  await tab.receive({ type: "openReference", revision: tab.state.revision - 1, target: "sibling" });
  assert.equal(f.requests.length, 1);
  const click = tab.receive({ type: "openReference", revision: tab.state.revision, target: "sibling" });
  assert.equal(f.requests[1].method, "metadata/reveal");
  assert.equal(f.requests[1].project, f.object.project);
  f.requests[1].resolve({ ancestry: [f.root.node.id, f.sibling.node.id], generation: "1" });
  await settle();
  assert.equal(f.tabs.tabs.size, 2);
  assert.equal(f.requests[2].params.objectId, "sibling");
  f.requests[2].resolve(response());
  await click;
});

test("reference captions reload when a target changes and late navigation cannot open old tabs", async t => {
  const f = fixture(t);
  f.root.project.info.root = f.root.node.id;
  f.tree.root = async () => f.root;
  f.tree.children = async () => [f.object, f.sibling];
  const opening = f.tabs.show(f.tree, f.object);
  f.requests[0].resolve(linkedResponse());
  await opening;
  const [tab] = f.tabs.tabs.values();
  const click = tab.receive({ type: "openReference", revision: tab.state.revision, target: "sibling" });
  f.change([f.sibling]);
  assert.equal(f.requests.length, 3, "a referenced object's change invalidates the displayed synonym");
  f.requests[1].resolve({ ancestry: [f.root.node.id, f.sibling.node.id], generation: "1" });
  await click;
  assert.equal(f.tabs.tabs.size, 1);
  f.requests[2].resolve(linkedResponse());
  await settle();
});

/** The schema's paths, snapshot and writable flag come from the backend, not webview input. */
function editable(value = "before", snapshot = "a".repeat(64)) {
  return { snapshot, source: { value: "Configuration.xml", encoding: "utf-8" }, writable: true, undo: false, redo: false,
    fields: [{ path: [{ key: { namespace: null, name: "Comment" }, occurrence: 0 }], value, language: null,
      captions: [{ "ru-RU": "Комментарий", "en-US": "Comment" }], schema: { kind: "text" } }] };
}

/** Open locked, then explicitly unlock through the same message path as the webview. */
async function openEditable(f, schema = editable()) {
  const opening = f.tabs.show(f.tree, f.object);
  f.requests[0].resolve(response()); await opening;
  const [tab] = f.tabs.tabs.values();
  assert.equal(tab.state.editing.unlocked, false);
  const unlock = tab.receive({ type: "toggleLock", revision: tab.state.revision });
  f.requests[1].resolve(schema); await unlock;
  assert.equal(tab.state.editing.unlocked, true);
  return tab;
}

/** Reference controls save the selected backend option, rejecting raw webview proposals. */
test("reference picker uses backend choices and nullable clearing without accepting arbitrary strings", async t => {
  const f = fixture(t), schema = editable("");
  schema.fields[0].schema = {kind:"reference",domain:"CommonForm",nullable:true};
  const tab = await openEditable(f, schema);
  await tab.receive({type:"commit",revision:tab.state.revision,field:0,change:{kind:"text",value:"CommonForm.Injected"}});
  assert.equal(f.requests.length,2);
  f.vscode.window.showQuickPick = async options => {
    assert.equal(options[0].value, "");
    return options.find(option => option.value === "CommonForm.Report");
  };
  const picking = tab.receive({type:"pickReference",revision:tab.state.revision,field:0});
  assert.equal(f.requests[2].method,"metadata/propertyReferenceChoices");
  f.requests[2].resolve({choices:[{value:"CommonForm.Report",caption:{"ru-RU":"Общая форма · Отчет"}}]});
  await settle();
  assert.equal(f.requests[3].method,"metadata/updateProperty");
  assert.equal(f.requests[3].params.change.value,"CommonForm.Report");
  const next = {...schema,snapshot:"b".repeat(64),fields:[{...schema.fields[0],value:"CommonForm.Report"}]};
  f.requests[3].resolve({...response(),editing:next}); await picking;
  assert.equal(Object.keys(tab.state.editing.drafts).length,0);
});

test("edits keep drafts through external conflicts and never write while blocked", async t => {
  const f = fixture(t), tab = await openEditable(f);
  const change = { kind: "text", value: "mine" };
  await tab.receive({ type: "draft", revision: tab.state.revision, field: 0, change });
  f.change([f.object]);
  assert.equal(f.requests[2].method, "metadata/propertyEditing");
  f.requests[2].resolve(editable("external", "b".repeat(64))); await settle();
  assert.equal(tab.state.editing.blocked, true);
  assert.equal(Object.values(tab.state.editing.drafts)[0].value, "mine");
  await tab.receive({ type: "commit", revision: tab.state.revision, field: 0, change });
  assert.equal(f.requests.length, 3, "a conflict cannot trigger an automatic overwrite");
  await tab.receive({ type: "openXml", revision: tab.state.revision, index: 0 });
  assert.equal(f.opened.length, 0);
  const reload = tab.receive({ type: "refresh" });
  assert.equal(f.requests[3].method, "metadata/refresh", "explicit reread invalidates the stale backend cache");
  f.requests[3].resolve({}); await settle();
  assert.equal(f.requests[4].method, "metadata/propertyEditing");
  f.requests[4].resolve(editable("external", "b".repeat(64))); await settle();
  f.requests[5].resolve(response()); await reload;
  assert.equal(tab.state.status, "ready");
  assert.equal(tab.state.editing.blocked, false);
  assert.equal(tab.state.editing.busy, false);
  assert.equal(Object.values(tab.state.editing.drafts)[0].value, "mine");
});

test("accepted edits wait for the latest external check and coalesce without duplicate writes", async t => {
  const f = fixture(t), tab = await openEditable(f);
  f.change([f.object]);
  const latest = tab.checkExternalChange();
  for (const value of ["first", "latest"]) {
    await tab.receive({ type: "commit", revision: tab.state.revision, field: 0, change: { kind: "text", value } });
  }
  assert.equal(f.requests.length, 4, "no write precedes validation");
  f.requests[2].resolve(editable()); await settle();
  assert.equal(f.requests.length, 4, "a superseded check cannot release pending edits");
  f.requests[3].resolve(editable()); await settle();
  assert.equal(f.requests[4].method, "metadata/updateProperty");
  assert.equal(f.requests[4].params.change.value, "latest");
  assert.equal(f.requests[4].params.snapshot, "a".repeat(64));
  f.requests[4].resolve({ ...response(), editing: editable("latest", "b".repeat(64)) }); await latest;
  assert.equal(f.requests.length, 5, "one accepted field produces one write");
  assert.equal(Object.keys(tab.state.editing.drafts).length, 0);
});

test("queued edits cannot bypass a conflict, cancellation, lock or replaced connection", async t => {
  for (const outcome of ["conflict", "read-only", "failure", "cancel", "lock", "disconnect", "dispose"]) {
    await t.test(outcome, async t => {
      const f = fixture(t), tab = await openEditable(f);
      const checking = tab.checkExternalChange();
      await tab.receive({ type: "commit", revision: tab.state.revision, field: 0, change: { kind: "text", value: "mine" } });
      if (outcome === "cancel") await tab.receive({ type: "cancelDraft", revision: tab.state.revision, field: 0 });
      if (outcome === "lock") await tab.receive({ type: "toggleLock", revision: tab.state.revision });
      if (outcome === "disconnect") f.replaceTree({});
      if (outcome === "dispose") tab.dispose();
      if (outcome === "failure") f.requests[2].reject(new Error("disconnected"));
      else f.requests[2].resolve(outcome === "conflict" ? editable("external", "b".repeat(64))
        : { ...editable(), writable: outcome !== "read-only" });
      await checking;
      assert.equal(f.requests.length, 3, "validation never writes an unsafe or cancelled proposal");
      if (["conflict", "read-only", "failure"].includes(outcome)) {
        assert.equal(tab.state.editing.blocked, true);
        assert.equal(Object.values(tab.state.editing.drafts)[0].value, "mine");
      }
      if (outcome === "lock") {
        const unlocking = tab.receive({ type: "toggleLock", revision: tab.state.revision });
        f.requests[3].resolve(editable()); await unlocking;
        const rechecking = tab.checkExternalChange();
        f.requests[4].resolve(editable()); await rechecking;
        assert.equal(f.requests.length, 5, "unlocking cannot resurrect a cancelled save");
        assert.equal(Object.values(tab.state.editing.drafts)[0].value, "mine");
      }
    });
  }
});

/** A failed picker selection remains visible and can only be retried from the host's retained draft. */
test("reference drafts keep captions across conflicts and require an explicit save after rereading", async t => {
  const f = fixture(t), schema = editable("");
  schema.fields[0].schema = { kind: "reference", domain: "CommonForm", nullable: true };
  const tab = await openEditable(f, schema);
  f.vscode.window.showQuickPick = async options => options.at(-1);
  const picking = tab.receive({ type: "pickReference", revision: tab.state.revision, field: 0 });
  f.requests[2].resolve({ choices: [{ value: "CommonForm.Report", caption: { "ru-RU": "Общая форма · Отчет" } }] });
  await settle();
  f.requests[3].reject(new Error("connection closed")); await picking;
  assert.equal(Object.values(tab.state.editing.draftTitles)[0], "Общая форма · Отчет");
  await tab.receive({ type: "applyDraft", revision: tab.state.revision, field: 0 });
  assert.equal(f.requests.length, 4, "blocked drafts are not written");
  const reload = tab.receive({ type: "refresh" });
  f.requests[4].resolve({}); await settle();
  f.requests[5].resolve({ ...schema, snapshot: "b".repeat(64) }); await settle();
  f.requests[6].resolve(response()); await reload;
  assert.equal(Object.values(tab.state.editing.draftTitles)[0], "Общая форма · Отчет");
  assert.equal(f.requests.length, 7, "rereading never retries a write");
  const saving = tab.receive({ type: "applyDraft", revision: tab.state.revision, field: 0,
    change: { kind: "text", value: "CommonForm.Injected" } });
  assert.equal(f.requests[7].params.change.value, "CommonForm.Report");
  assert.equal(f.requests[7].params.snapshot, "b".repeat(64));
  f.requests[7].resolve({ ...response(), editing: schema }); await saving;
  assert.equal(Object.keys(tab.state.editing.draftTitles).length, 0);
  assert.equal(Object.keys(tab.state.editing.drafts).length, 0);
});

test("successful autosave survives its own invalidation and keeps newer draft input", async t => {
  const f = fixture(t), tab = await openEditable(f);
  const revision = tab.state.revision;
  const saving = tab.receive({ type: "commit", revision, field: 0, change: { kind: "text", value: "first" } });
  assert.equal(f.requests[2].method, "metadata/updateProperty");
  assert.equal(f.requests[2].params.snapshot, "a".repeat(64));
  f.change([f.object]);
  assert.equal(f.requests.length, 3);
  await tab.receive({ type: "commit", revision, field: 0, change: { kind: "text", value: "first" } });
  await tab.receive({ type: "draft", revision, field: 0, change: { kind: "text", value: "second" } });
  f.requests[2].resolve({ ...response(), editing: { ...editable("first", "b".repeat(64)), undo: true } });
  await settle();
  f.requests[3].resolve({ ...editable("first", "b".repeat(64)), undo: true }); await settle();
  assert.equal(f.requests.length, 4, "Enter followed by blur cannot save the same accepted value twice");
  await saving;
  assert.equal(tab.state.editing.blocked, false);
  assert.equal(Object.values(tab.state.editing.drafts)[0].value, "second");
  assert.equal(tab.state.editing.schema.undo, true);
  await tab.receive({ type: "cancelDraft", revision: tab.state.revision, field: 0 });
  assert.equal(Object.keys(tab.state.editing.drafts).length, 0);
});

test("unknown write outcomes preserve input; re-opening creates a locked tab", async t => {
  const f = fixture(t), tab = await openEditable(f);
  const saving = tab.receive({ type: "commit", revision: tab.state.revision, field: 0, change: { kind: "text", value: "keep" } });
  f.requests[2].reject(new Error("connection ended after dispatch")); await saving;
  assert.equal(f.requests.length, 3);
  assert.equal(tab.state.editing.blocked, true);
  assert.equal(Object.values(tab.state.editing.drafts)[0].value, "keep");
  tab.dispose();
  const opening = f.tabs.show(f.tree, f.object);
  f.requests[3].resolve(response()); await opening;
  const [reopened] = f.tabs.tabs.values();
  assert.equal(reopened.state.editing.unlocked, false);
});

/** A native value dialog may remain open while a filesystem notification blocks the tab. */
test("value input stays a draft after an external change and cannot bypass the host picker", async t => {
  const f = fixture(t), schema = editable("");
  const key = { namespace: "http://www.w3.org/2001/XMLSchema", name: "string" };
  schema.fields[0].schema = { kind: "value", key: null, types: [{ key, constraints: { kind: "string", maxLength: 20 }, caption: { "ru-RU": "Строка", "en-US": "String" } }] };
  const tab = await openEditable(f, schema);
  await tab.receive({ type: "commit", revision: tab.state.revision, field: 0, change: { kind: "value", key, value: "Injected" } });
  assert.equal(f.requests.length, 2);
  let entered;
  f.vscode.window.showQuickPick = async options => options.at(-1);
  f.vscode.window.showInputBox = () => new Promise(resolve => { entered = resolve; });
  const picking = tab.receive({ type: "pickValue", revision: tab.state.revision, field: 0 });
  await settle();
  f.change([f.object]);
  f.requests[2].resolve({ ...schema, snapshot: "b".repeat(64) }); await settle();
  entered("Keep input"); await picking;
  assert.equal(tab.state.editing.blocked, true);
  assert.equal(Object.values(tab.state.editing.drafts)[0].value, "Keep input");
  assert.match(Object.values(tab.state.editing.draftTitles)[0], /Keep input/);
  assert.equal(f.requests.length, 3, "accepting the dialog never overwrites a known conflict");
});

/** Domain rejection preserves the draft and leaves dependent controls available for explicit correction. */
test("an incompatible type reports its dependent property without blocking the tab", async t => {
  const f = fixture(t), schema = editable("old");
  schema.fields[0].schema = { kind: "dataType", key: { namespace: "xs", name: "string" } };
  const tab = await openEditable(f, schema);
  const message = { revision: tab.state.revision, request: 1, field: 0 };
  const loading = tab.receive({ ...message, type: "pickType" });
  f.requests[2].resolve({ choices: [
    { key: { namespace: "xs", name: "boolean" }, caption: { "ru-RU": "Булево" } },
    { key: schema.fields[0].schema.key, caption: { "ru-RU": "Строка" } },
  ] });
  await loading;
  const picking = tab.receive({ ...message, type: "applyTypes", selection: [0] });
  const { ExplorerError } = await import("../out/protocol.js");
  f.requests[3].reject(new ExplorerError("requestFailed", "property_dependency", { property: { namespace: null, name: "Comment" } }));
  await picking;
  assert.equal(tab.state.editing.blocked, false);
  assert.match(tab.state.notice, /Comment/);
  assert.equal(Object.values(tab.state.editing.draftTitles)[0], "Булево");
  assert.equal(f.requests.length, 4);
});

/** A concurrent or interrupted structural operation keeps the draft and never resubmits it automatically. */
for (const [domain, notice] of [["property_edit_busy", /Другой процесс/], ["property_recovery_required", /Изменение.*прервано/]]) {
  test(`${domain} blocks further autosaves and preserves input`, async t => {
    const f = fixture(t), tab = await openEditable(f);
    const change = { kind: "text", value: "keep" };
    const saving = tab.receive({ type: "commit", revision: tab.state.revision, field: 0, change });
    f.requests[2].reject(new ExplorerError("requestFailed", domain)); await saving;
    assert.equal(tab.state.editing.blocked, true);
    assert.match(tab.state.notice, notice);
    assert.equal(Object.values(tab.state.editing.drafts)[0].value, "keep");
    await tab.receive({ type: "commit", revision: tab.state.revision, field: 0, change });
    assert.equal(f.requests.length, 3);
  });
}

/** A moved descriptor keeps its drafts but adopts the new source before dirty-editor checks allow writing. */
test("an unchanged renamed child updates its source and reuses the same property tab", async t => {
  const f = fixture(t), tab = await openEditable(f);
  const revision = tab.state.revision;
  await tab.receive({ type: "draft", revision, field: 0, change: { kind: "text", value: "keep" } });
  f.object.node.id.objectId = "new/child";
  f.project = f.object.project;
  f.project.nodes.set(nodeKey(f.object.node.id), f.object);
  f.change([f.object]);
  assert.equal(tab.state.editing.busy, true);
  f.requests[2].resolve({ ...editable(), source: { value: "New/Child.xml", encoding: "utf-8" } });
  await settle();
  assert.equal(tab.state.editing.schema.source.value, "New/Child.xml");
  assert.equal(Object.values(tab.state.editing.drafts)[0].value, "keep");
  await f.tabs.show(f.tree, f.object);
  assert.equal(f.tabs.tabs.size, 1);
  f.vscode.workspace.textDocuments.push({ isDirty: true, uri: { scheme: "file", fsPath: "/project/src/New/Child.xml" } });
  await tab.receive({ type: "commit", revision: tab.state.revision, field: 0, change: { kind: "text", value: "keep" } });
  assert.equal(f.requests.length, 3);
  assert.match(tab.state.notice, /несохранённые изменения/);
});

/** Related descriptors have their own fingerprint; an unchanged primary snapshot cannot conceal a conflict. */
test("linked editing keeps drafts when a sibling changes its dependency token", async t => {
  const f = fixture(t), schema = { ...editable(), contextSnapshot: "c".repeat(64), linkedObjects: 1 };
  schema.fields[0].linked = true;
  const tab = await openEditable(f, schema);
  await tab.receive({ type: "draft", revision: tab.state.revision, field: 0, change: { kind: "text", value: "mine" } });
  f.change([f.sibling]);
  assert.equal(f.requests[2].method, "metadata/propertyEditing");
  f.requests[2].resolve({ ...schema, contextSnapshot: "d".repeat(64) }); await settle();
  assert.equal(tab.state.editing.blocked, true);
  assert.equal(Object.values(tab.state.editing.drafts)[0].value, "mine");
  assert.equal(f.requests.length, 3);
});

/** An atomic change or its undo cannot overwrite an unsaved dependent document. */
test("linked writes pass the displayed context and block while project XML has unsaved changes", async t => {
  const f = fixture(t), schema = { ...editable(), contextSnapshot: "c".repeat(64), linkedObjects: 1 };
  schema.fields[0].linked = true;
  const tab = await openEditable(f, schema);
  f.vscode.workspace.textDocuments = [{ isDirty: true, uri: { scheme: "file", fsPath: "/project/src/Documents/Other.xml" } }];
  const input = { type: "commit", revision: tab.state.revision, field: 0, change: { kind: "text", value: "mine" } };
  await tab.receive(input);
  assert.equal(f.requests.length, 2);
  f.vscode.workspace.textDocuments = [];
  const saving = tab.receive(input);
  assert.equal(f.requests[2].params.contextSnapshot, schema.contextSnapshot);
  f.requests[2].resolve({ ...response(), editing: { ...schema, snapshot: "b".repeat(64), undo: true, undoLinked: true } }); await saving;
  const undo = tab.receive({ type: "undo", revision: tab.state.revision });
  assert.equal(f.requests[3].params.contextSnapshot, schema.contextSnapshot);
  f.requests[3].resolve({ ...response(), editing: schema }); await undo;
});

/** A multi-file validation failure identifies the document that must be repaired and retains the input. */
test("linked dependency errors show the blocking document without losing the draft", async t => {
  const f = fixture(t), schema = { ...editable(), contextSnapshot: "c".repeat(64) };
  schema.fields[0].linked = true;
  const tab = await openEditable(f, schema);
  const saving = tab.receive({ type: "commit", revision: tab.state.revision, field: 0, change: { kind: "text", value: "mine" } });
  f.requests[2].reject(new ExplorerError("requestFailed", "property_dependency", { objectId: "document:A", objectName: "Приход" }));
  await saving;
  assert.match(tab.state.notice, /«Приход»/);
  assert.equal(Object.values(tab.state.editing.drafts)[0].value, "mine");
  assert.equal(f.requests.length, 3);
});

test("references stay in the native checked multi-select", async t => {
  const f = fixture(t), schema = editable('');
  schema.fields[0].schema = {kind:'references',domain:'CatalogOwners',values:['Catalog.Customer']};
  const tab = await openEditable(f,schema);
  f.vscode.window.showQuickPick = async (items,options) => {
    assert.equal(options.canPickMany,true); assert.equal(items[0].picked,true); assert.equal(items[1].picked,false);
    return items;
  };
  const picking = tab.receive({type:'pickReference',revision:tab.state.revision,field:0});
  f.requests[2].resolve({choices:[{value:'Catalog.Customer',caption:{'ru-RU':'Клиент'}},{value:'Catalog.Contract',caption:{'ru-RU':'Договор'}}]});
  await settle();
  assert.equal(f.requests[3].method,'metadata/updateProperty');
  assert.deepEqual(JSON.parse(JSON.stringify(f.requests[3].params.change)), {kind:'references',values:['Catalog.Customer','Catalog.Contract']});
  f.requests[3].resolve({...response(),editing:{...schema,snapshot:'b'.repeat(64)}}); await picking;
  assert.equal(Object.keys(tab.state.editing.drafts).length,0);
});

for (const multiple of [false, true]) test(`inline type picker enforces field cardinality (multiple=${multiple}) and ignores cancelled choices`, async t => {
  const f = fixture(t), schema = editable('');
  const old = {namespace:'http://www.w3.org/2001/XMLSchema',name:'boolean'};
  const key = {namespace:'http://v8.1c.ru/8.1/data/core',name:'UUID'};
  schema.fields[0].schema = {kind:'types',domain:'dimensionField',keys:[old],...(!multiple && {singleType:true})};
  const tab = await openEditable(f,schema);
  await tab.receive({type:"ready"});
  const choices = {choices:[{key:old,caption:{'ru-RU':'Булево'}},{key,caption:{'ru-RU':'Уникальный идентификатор'}}]};
  const message = {revision:tab.state.revision,field:0,request:1};
  const cancelled = tab.receive({...message,type:'pickType'});
  await tab.receive({...message,type:'closeTypePicker'});
  assert.equal(f.requests[2].signal.aborted,true);
  f.requests[2].resolve(choices); await cancelled;
  await tab.receive({...message,type:'applyTypes',selection:[1]});
  assert.equal(f.requests.length,3);
  const reopened = {...message,request:2};
  const pending = tab.receive({...reopened,type:'pickType'});
  f.requests[3].resolve(choices); await pending;
  const reply = f.states.at(-1);
  assert.equal(reply.type,'typeChoices');
  assert.equal(reply.multiple,multiple);
  assert.deepEqual(JSON.parse(JSON.stringify(reply.options)), [
    {index:0,label:'Булево',detail:'',name:'boolean',picked:true}, {index:1,label:'Уникальный идентификатор',detail:'',name:'UUID',picked:false}
  ]);
  await tab.receive({...reopened,type:'applyTypes', selection:[3]});
  await tab.receive({...reopened,type:'applyTypes', selection:[1,1]});
  if (!multiple) await tab.receive({...reopened,type:'applyTypes', selection:[0,1]});
  assert.equal(f.requests.length,4);
  const selected = tab.receive({...reopened,type:'applyTypes',selection:multiple ? [1,0] : [1]});
  assert.equal(f.requests[4].method,'metadata/updateProperty');
  assert.deepEqual(JSON.parse(JSON.stringify(f.requests[4].params.change)), {kind:'types',keys:multiple ? [old,key] : [key]});
  f.requests[4].resolve({...response(),editing:{...schema,snapshot:'b'.repeat(64)}}); await selected;
});

test("standard attribute tabs retain project identity and cannot unlock or open XML", async t => {
  const f = fixture(t);
  f.object.project.nodes.delete(nodeKey(f.object.node.id));
  f.object.node.id = { kind: "standardAttribute", owner: "object", name: "Code" };
  f.object.node.label = { kind: "key", key: "platform-value-StandardAttribute-Code", translations: { "ru-RU": "Код", "en-US": "Code" } };
  f.object.project.nodes.set(nodeKey(f.object.node.id), f.object);
  const opening = f.tabs.show(f.tree, f.object);
  assert.equal(f.requests[0].method, "metadata/properties");
  assert.equal(f.requests[0].project, f.object.project);
  assert.deepEqual(JSON.parse(JSON.stringify(f.requests[0].params)), { node: f.object.node.id });
  f.requests[0].resolve({ ...response(), readOnly: true, sourceAvailable: false });
  await opening;
  await f.receive({ type: "ready" });
  const state = f.states.at(-1);
  assert.equal(state.status, "ready");
  assert.equal(state.readOnly, true);
  assert.equal(state.sourceAvailable, false);
  assert.equal(state.editing.unlocked, false);
  await f.receive({ type: "toggleLock", revision: state.revision });
  await f.receive({ type: "openXml", revision: state.revision, index: 0 });
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.opened, []);
});

test('subkonto review shows named order, cancel writes nothing and apply carries dependency token', async t => {
  const f = fixture(t), schema = {...editable(''),contextSnapshot:'c'.repeat(64)};
  const material = 'ChartOfCharacteristicTypes.Analytics.Material', warehouse = 'ChartOfCharacteristicTypes.Analytics.Warehouse';
  schema.fields[0].schema = {kind:'references',domain:'PredefinedAccountDimensions',values:[material,warehouse]};
  const tab = await openEditable(f,schema);
  f.vscode.window.showQuickPick = async (items, options) => {
    assert.equal(options.canPickMany,true);
    assert.ok(items.every(item => item.picked));
    return [items[0]];
  };
  let confirmed = false;
  f.vscode.window.showWarningMessage = async (title, options, apply) => {
    assert.match(title,/субконто/i);
    assert.match(options.detail,/1\. Материал\n2\. Склад/);
    assert.match(options.detail,/После изменения:\n1\. Материал\n\nПроводки не проверялись/);
    assert.equal(options.modal,true);
    return confirmed ? apply : undefined;
  };
  const pick = async () => {
    const index = f.requests.length;
    const pending = tab.receive({type:'pickReference',revision:tab.state.revision,field:0});
    f.requests[index].resolve({choices:[{value:material,caption:{'ru-RU':'Материал'}},{value:warehouse,caption:{'ru-RU':'Склад'}}]});
    await settle();
    return {pending,index};
  };
  const cancelled = await pick();
  await cancelled.pending;
  assert.equal(f.requests.length,cancelled.index+1);
  confirmed = true;
  const accepted = await pick();
  const write = f.requests[accepted.index+1];
  assert.equal(write.method,'metadata/updateProperty');
  assert.equal(write.params.contextSnapshot,schema.contextSnapshot);
  assert.deepEqual(JSON.parse(JSON.stringify(write.params.change)),{kind:'references',values:[material]});
  write.resolve({...response(),editing:{...schema,snapshot:'b'.repeat(64)}});
  await accepted.pending;
});

test('characteristic type review blocks empty selections, names dropped types and sends the observed chart token', async t => {
  const f = fixture(t), schema = {...editable(''),contextSnapshot:'c'.repeat(64)};
  const string={namespace:'http://www.w3.org/2001/XMLSchema',name:'string'};
  const number={namespace:'http://www.w3.org/2001/XMLSchema',name:'decimal'};
  schema.fields[0].schema = {kind:'types',domain:'predefinedCharacteristic',keys:[string,number]};
  const tab = await openEditable(f,schema);
  const choices = [{key:string,caption:{'ru-RU':'Строка'}},{key:number,caption:{'ru-RU':'Число'}}];
  let selected = [], confirmed = false, reviews=0;
  f.vscode.window.showWarningMessage = async (title, options, apply) => {
    reviews++;
    assert.match(title,/набор типов/i);
    assert.match(options.detail,/Исключаются: Строка\nОстанутся: Число/);
    assert.match(options.detail,/Существующие значения не проверялись/);
    return confirmed ? apply : undefined;
  };
  const pick = async () => {
    const index = f.requests.length;
    const message = { revision:tab.state.revision, field:0, request:index };
    const loading = tab.receive({...message,type:'pickType'});
    f.requests[index].resolve({choices}); await loading;
    const pending = tab.receive({...message,type:'applyTypes',selection:selected});
    await settle();
    return {pending,index};
  };
  const empty = await pick();
  await empty.pending;
  assert.equal(f.requests.length,empty.index+1);
  assert.equal(reviews,0);
  assert.match(tab.state.notice,/хотя бы один тип/);
  selected=[1];
  const cancelled = await pick();
  await cancelled.pending;
  assert.equal(f.requests.length,cancelled.index+1);
  assert.equal(reviews,1);
  confirmed=true;
  const accepted = await pick();
  const write=f.requests[accepted.index+1];
  assert.equal(write.method,'metadata/updateProperty');
  assert.equal(write.params.contextSnapshot,schema.contextSnapshot);
  assert.deepEqual(JSON.parse(JSON.stringify(write.params.change)),{kind:'types',keys:[number]});
  write.resolve({...response(),editing:{...schema,snapshot:'b'.repeat(64)}});
  await accepted.pending;
});

test('predefined item move uses backend destinations, previews once and cancels without a write', async t => {
  const f = fixture(t), schema = {...editable(''),predefinedMoveAvailable:true};
  const tab = await openEditable(f,schema);
  const objectId = f.object.node.id.objectId;
  const parent = 'catalog:Goods/predefined-item:Target';
  let approved=false;
  f.vscode.window.showQuickPick = async (options) => {
    assert.equal(options[0].label,'Корень этого объекта');
    assert.equal(options[1].label,'Склады / Целевой');
    return options[1];
  };
  f.vscode.window.showWarningMessage = async (title, options, apply) => {
    assert.match(title,/Склады \/ Целевой/);
    assert.match(options.detail,/UUID/);
    return approved ? apply : undefined;
  };
  const pick = async () => {
    const index = f.requests.length;
    const pending = tab.receive({type:'predefinedMove',revision:tab.state.revision});
    assert.equal(f.requests[index].method,'metadata/predefinedMoveTargets');
    f.requests[index].resolve({targets:[{id:'catalog:Goods',path:[]},{id:parent,path:['Склады','Целевой']}]});
    await settle();
    assert.equal(f.requests[index+1].method,'metadata/predefinedMovePreview');
    assert.equal(f.requests[index+1].params.parent,parent);
    f.requests[index+1].resolve({applyAvailable:true,token:'a'.repeat(64),plan:{objectId,newObjectId:parent+'/predefined-item:Leaf',oldName:'Leaf',newName:'Leaf',snapshot:'b'.repeat(64),files:[],moves:[],issues:[]}});
    await settle();
    return {pending,index};
  };
  const cancelled=await pick();
  await cancelled.pending;
  assert.equal(f.requests.length,cancelled.index+2);
  approved=true;
  const accepted=await pick();
  const write=f.requests[accepted.index+2];
  assert.equal(write.method,'metadata/predefinedMoveApply');
  assert.equal(write.params.parent,parent);
  assert.equal(write.params.token,'a'.repeat(64));
  write.resolve({...response(),editing:{...schema,snapshot:'d'.repeat(64),undo:true,undoRename:true}});
  await accepted.pending;
});

for (const [domain, title, detail] of [
  ['PredefinedCalculationBase', /базовые виды расчёта/i, /Ведущие и вытесняющие виды не изменятся/],
  ['PredefinedCalculationLeading', /ведущие виды расчёта/i, /Другие списки связей не изменятся/],
  ['PredefinedCalculationDisplaced', /виды, вытесняющие/i, /Другие списки связей не изменятся/],
]) test(`calculation review previews only the selected list and uses the dependency snapshot: ${domain}`, async t => {
  const f=fixture(t), schema={...editable(''),contextSnapshot:'c'.repeat(64)};
  const salary='ChartOfCalculationTypes.Main.Salary', outside=domain==='PredefinedCalculationDisplaced' ? 'ChartOfCalculationTypes.Main.Additional' : 'ChartOfCalculationTypes.Additional.Salary';
  schema.fields[0].schema={kind:'references',domain,values:[salary]};
  const tab=await openEditable(f,schema);
  const choices=[{value:salary,caption:{'ru-RU':'Основные › Оклад'}},{value:outside,caption:{'ru-RU':'Дополнительные › Оклад'}}];
  f.vscode.window.showQuickPick=async (items, options) => {
    assert.equal(options.canPickMany,true);
    assert.deepEqual(items.map(item=>item.picked),[true,false]);
    return [items[1],items[0]];
  };
  let confirm=false;
  f.vscode.window.showWarningMessage=async (dialogTitle, options, apply) => {
    assert.match(dialogTitle,title);
    assert.match(options.detail,/После изменения:\n1\. Основные › Оклад\n2\. Дополнительные › Оклад/);
    assert.match(options.detail,detail);
    return confirm ? apply : undefined;
  };
  const pick=async()=> {
    const index=f.requests.length;
    const pending=tab.receive({type:'pickReference',revision:tab.state.revision,field:0});
    f.requests[index].resolve({choices});
    await settle();
    return {index,pending};
  };
  const cancelled=await pick();
  await cancelled.pending;
  assert.equal(f.requests.length,cancelled.index+1);
  confirm=true;
  const accepted=await pick(), write=f.requests[accepted.index+1];
  assert.equal(write.method,'metadata/updateProperty');
  assert.equal(write.params.contextSnapshot,schema.contextSnapshot);
  assert.deepEqual(JSON.parse(JSON.stringify(write.params.change)),{kind:'references',values:[salary,outside]});
  write.resolve({...response(),editing:{...schema,snapshot:'b'.repeat(64)}});
  await accepted.pending;
});

for (const missingIn of ['stored', 'draft']) test(`incomplete type choices cannot remove an unavailable ${missingIn} type`, async t => {
  const f = fixture(t), schema = editable('');
  const known = {namespace:'http://www.w3.org/2001/XMLSchema',name:'string'};
  const missing = {namespace:'http://v8.1c.ru/8.1/data/enterprise/current-config',name:'CatalogRef.Missing'};
  schema.fields[0].schema = {kind:'types',domain:'value',keys:missingIn === 'stored' ? [known,missing] : [known]};
  const tab = await openEditable(f,schema);
  await tab.receive({type:'ready'});
  if (missingIn === 'draft') tab.editor.drafts[JSON.stringify(schema.fields[0].path)] = {kind:'types',keys:[known,missing]};
  const message = {revision:tab.state.revision,field:0,request:1};
  const loading = tab.receive({...message,type:'pickType'});
  f.requests[2].resolve({choices:[{key:known,caption:{'ru-RU':'Строка'}},
    {key:{...missing,namespace:'other'},caption:{'ru-RU':'Одноимённый тип'}}]});
  await loading;
  const reply = f.states.at(-1);
  assert.equal(reply.type,'typeChoices');
  assert.equal(reply.options,undefined,'incomplete choices cannot be applied');
  assert.match(reply.error,/нет некоторых выбранных типов/);
  await tab.receive({...message,type:'applyTypes',selection:[0]});
  await tab.receive({...message,type:'closeTypePicker'});
  await tab.receive({...message,type:'applyTypes',selection:[]});
  assert.equal(f.requests.filter(request => request.method === 'metadata/updateProperty').length,0);
});

test('explicit removal of an available type writes once and publishes one completed save state', async t => {
  const f = fixture(t), schema = editable('');
  const keys = ['string','boolean'].map(name => ({namespace:'http://www.w3.org/2001/XMLSchema',name}));
  schema.fields[0].schema = {kind:'types',domain:'value',keys};
  const tab = await openEditable(f,schema);
  await tab.receive({type:'ready'});
  const message = {revision:tab.state.revision,field:0,request:1};
  const loading = tab.receive({...message,type:'pickType'});
  f.requests[2].resolve({choices:keys.map(key => ({key,caption:{'ru-RU':key.name}}))});
  await loading;
  const saving = tab.receive({...message,type:'applyTypes',selection:[0]});
  assert.equal(f.requests[3].method,'metadata/updateProperty');
  assert.deepEqual(JSON.parse(JSON.stringify(f.requests[3].params.change)),{kind:'types',keys:[keys[0]]});
  const before = f.states.length;
  f.requests[3].resolve({...response(),editing:{...schema,snapshot:'b'.repeat(64)}});
  await saving;
  assert.equal(f.states.length,before+1,'successful save publishes one final card update');
  assert.equal(f.states.at(-1).editing.busy,false);
});
