const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { find, snapshot } = require("./external-spreadsheet-cell-host.cjs");
const { until } = require("./webview-host.cjs");

exports.run = async () => {
  const { root, source } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const original = await snapshot(source);
  const descriptor = "Queues/Probe.xml";
  const xml = original[descriptor].toString("utf8");
  const extension = vscode.extensions.all.find(e => e.packageJSON.name === "eska-explorer");
  const explorer = await extension.activate();
  for (const [objectId, key, before, after] of [
    ["queue:Probe/dimension:Измерение", "Length", "10", "12"],
    ["queue:Probe/attribute:Реквизит", "Digits", "10", "11"],
    ["queue:Probe/attribute:Реквизит", "FractionDigits", "2", "3"],
  ]) {
    let entry;
    await until(async () => (entry = await find(explorer, objectId)), objectId);
    await vscode.commands.executeCommand("eska.explorer.properties", entry);
    const tab = [...explorer.propertiesTabs.tabs.values()].find(tab => tab.entry.node.id.objectId === objectId);
    assert.ok(tab);
    await until(() => tab.state.status === "ready" && !tab.refreshing, "queue properties ready");
    if (!tab.editor.unlocked) await tab.receive({ type: "toggleLock", revision: tab.state.revision });
    assert.ok(tab.editor.unlocked, tab.state.notice);
    const fields = tab.editor.schema.fields;
    const field = fields.findIndex(f => f.path.at(-1).key.name === key);
    assert.ok(field >= 0);
    assert.equal(fields[field].schema.kind, "integer");
    assert.equal(fields[field].value, before);
    assert.equal(fields.filter(f => f.path[0].key.name === "Type").length, objectId.includes("/dimension:") ? 1 : 2);
    const change = { kind: "text", value: after };
    const expected = xml.replace(`<v8:${key}>${before}</v8:${key}>`, `<v8:${key}>${after}</v8:${key}>`);
    const changed = { ...original, [descriptor]: Buffer.from(expected) };
    await tab.receive({ type: "commit", revision: tab.state.revision, field, change });
    assert.deepEqual(await snapshot(source), changed);
    await until(() => !tab.refreshing && !tab.checkingExternal && !tab.editor.busy, "queue editor settled");
    await tab.receive({ type: "undo", revision: tab.state.revision });
    assert.deepEqual(await snapshot(source), original);
    await until(() => !tab.refreshing && !tab.checkingExternal && !tab.editor.busy, "queue undo settled");
    await tab.receive({ type: "redo", revision: tab.state.revision });
    assert.deepEqual(await snapshot(source), changed);
    await until(() => !tab.refreshing && !tab.checkingExternal && !tab.editor.busy, "queue redo settled");
    await tab.receive({ type: "undo", revision: tab.state.revision });
    assert.deepEqual(await snapshot(source), original);
  }
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, profile: "XML 2.22, queue scalar edit/undo/redo × 3", editor: vscode.version }));
};

