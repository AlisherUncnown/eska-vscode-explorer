const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { find, snapshot } = require("./external-spreadsheet-cell-host.cjs");
const { until } = require("./webview-host.cjs");

exports.run = async () => {
  const { root, source } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const original = await snapshot(source);
  const extension = vscode.extensions.all.find(e => e.packageJSON.name === "eska-explorer");
  const explorer = await extension.activate();
  await until(() => explorer.connection.state.kind === "ready" && explorer.tree, "Extension project ready");
  assert.equal(explorer.connection.state.extensionRoleRights, true);
  const role = "onyx_Пользователь", roleId = "role:" + role, objectId = "catalog:onyx_СессииЧата";
  const locate = async id => {
    let entry;
    await until(async () => (entry = await find(explorer, id)), id);
    assert.equal(entry.project.info.type, "extension");
    assert.match(explorer.getTreeItem(entry).contextValue, /RoleRights$/);
    return entry;
  };
  const editor = explorer.roleRightsEditor;
  const entry = await locate(roleId);
  const open = explorer.getTreeItem(entry).command;
  assert.equal(open.command, "eska.explorer.roleRights");
  await vscode.commands.executeCommand(open.command, ...open.arguments);
  let view;
  await until(() => (view = [...editor.views.values()].find(v => v.loaded && !v.busy)), "Role tab loaded");
  assert.equal(view.panel.viewType, "eska.roleRights");
  assert.equal(view.anchor, roleId);
  const row = view.rows.find(row => row.pair.objectId === objectId);
  assert.ok(row?.writable);
  assert.ok(row.rights.some(item => item.name === "Edit" && item.editable && item.enabled));
  assert.ok(!row.rights.some(item => item.name === "InteractiveInsert"));
  const file = "Roles/" + role + "/Ext/Rights.xml";
  const post = (type, extra = {}) => editor.receive(view, { type, revision: view.revision, ...extra });
  await post("toggle", { id: objectId, name: "Edit" });
  await post("preview");
  assert.deepEqual(view.plan?.paths.map(p => p.value), [file]);
  assert.deepEqual(await snapshot(source), original);
  await post("cancelReview");
  assert.deepEqual(await snapshot(source), original);
  await post("reset");
  await vscode.commands.executeCommand("eska.explorer.roleRights", await locate(objectId));
  assert.equal([...editor.views.values()][0], view);
  assert.equal(view.anchor, objectId);
  await post("toggle", { id: roleId, name: "Edit" });
  await post("preview");
  assert.deepEqual(view.plan?.changes, [{ name: "Edit", enabled: false }]);
  await post("apply");
  assert.equal(view.draft.size, 0);
  const body = original[file].toString().replace(
    /(<object>\s*<name>Catalog\.onyx_СессииЧата<\/name>[\s\S]*?<name>Edit<\/name>\s*<value>)true/,
    "$1false",
  );
  assert.notEqual(body, original[file].toString());
  assert.deepEqual(await snapshot(source), { ...original, [file]: Buffer.from(body) });
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({
    passed: true, profile: "own extension explicit role rights; role and object entry, review/cancel/apply; exact XML", editor: vscode.version,
  }));
};
