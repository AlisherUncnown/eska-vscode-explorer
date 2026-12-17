const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { find, snapshot } = require("./external-spreadsheet-cell-host.cjs");
const { until } = require("./webview-host.cjs");

exports.run = async () => {
  const { root, source } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const before = await snapshot(source);
  const descriptor = "StyleItems/F_ProbeColor.xml";
  const original = before[descriptor].toString("utf8");
  assert.match(original, />#008800<\/Value>/);
  const expected = { ...before, [descriptor]: Buffer.from(original.replace(">#008800</Value>", ">#007700</Value>")) };

  const objectId = "style-item:F_ProbeColor";
  const explorer = await vscode.extensions.all.find(item => item.packageJSON.name === "eska-explorer").activate();
  let entry;
  await until(async () => (entry = await find(explorer, objectId)), objectId);
  await vscode.commands.executeCommand("eska.explorer.properties", entry);
  const tab = [...explorer.propertiesTabs.tabs.values()].find(tab => tab.entry.node.id.objectId === objectId);
  assert.ok(tab);
  await until(() => tab.state.status === "ready" && !tab.refreshing, "style item properties ready");
  if (!tab.editor.unlocked) await tab.receive({ type: "toggleLock", revision: tab.state.revision });
  assert.ok(tab.editor.unlocked, tab.state.notice);
  const fields = tab.editor.schema.fields;
  const index = fields.findIndex(field => field.path[0].key.name === "Value");
  assert.ok(index >= 0);
  assert.equal(fields[index].schema.domain, "styleRgb");
  assert.equal(fields[index].value, "#008800");

  const settled = () => until(() => !tab.refreshing && !tab.checkingExternal && !tab.editor.busy, "style item editor settled");
  await tab.receive({ type: "commit", revision: tab.state.revision, field: index, change: { kind: "text", value: "#007700" } });
  assert.deepEqual(await snapshot(source), expected);
  await settled();
  await tab.receive({ type: "undo", revision: tab.state.revision });
  assert.deepEqual(await snapshot(source), before);
  await settled();
  await tab.receive({ type: "redo", revision: tab.state.revision });
  assert.deepEqual(await snapshot(source), expected);
  await settled();
  await tab.receive({ type: "undo", revision: tab.state.revision });
  assert.deepEqual(await snapshot(source), before);
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, profile: "Own StyleItem RGB, XML 2.20, edit/undo/redo", editor: vscode.version }));
};
