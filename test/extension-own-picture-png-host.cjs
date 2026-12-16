const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { find, snapshot } = require("./external-spreadsheet-cell-host.cjs");
const { until } = require("./webview-host.cjs");

exports.run = async () => {
  const { root, source } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const original = await snapshot(source);
  const ext = vscode.extensions.all.find(e => e.packageJSON.name === "eska-explorer");
  const explorer = await ext.activate();
  await until(() => explorer.connection.state.kind === "ready" && explorer.tree, "Extension project ready");
  assert.equal(explorer.connection.state.pictureImport.extension, true);
  const project = explorer.tree.projects[0];
  const name = "onyx_ИконкаПодсистемы";
  const locate = async name => {
    let entry;
    await until(async () => (entry = await find(explorer, "common-picture:" + name)), name);
    assert.equal(entry.project.info.type, "extension");
    assert.match(explorer.getTreeItem(entry).contextValue, /Png$/);
    return entry;
  };
  const editor = explorer.pictureImportEditor;
  const { api, review } = editor;
  const saved = review.show;
  const file = path.join(root, "donor.png");
  const donor = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGklEQVR4nGNgGAUYQLQn4T8peNSAUQOGiQEAJCMgEOHR2kkAAAAASUVORK5CYII=", "base64");
  await fs.writeFile(file, donor);
  const errors = [], infos = [];
  let approved = false;
  editor.api = { Uri: vscode.Uri, workspace: vscode.workspace, window: {
    showOpenDialog: async () => [vscode.Uri.file(file)],
    showErrorMessage: async message => errors.push(message),
    showInformationMessage: async message => infos.push(message),
  }};
  review.show = async () => approved;
  try {
    await vscode.commands.executeCommand("eska.explorer.importCommonPicture", await locate(name));
    assert.deepEqual(await snapshot(source), original);
    assert.deepEqual(infos, []);
    approved = true;
    await vscode.commands.executeCommand("eska.explorer.importCommonPicture", await locate(name));
    assert.deepEqual(errors, []);
    assert.equal(infos.length, 1);
    const payload = "CommonPictures/" + name + "/Ext/Picture/Picture.png";
    assert.deepEqual(await snapshot(source), { ...original, [payload]: donor });
    const newName = "onyx_Empty";
    const plan = await explorer.tree.request(project, "metadata/previewObject", { request: {
      operation: "create", kind: "CommonPicture", name: newName, parent: null, template: null,
      propertyValues: {}, propertyReferences: {}, propertyTypes: {},
    }});
    await explorer.tree.request(project, "metadata/applyObject", { prepared: plan.prepared });
    await vscode.commands.executeCommand("eska.explorer.disconnect");
    await vscode.commands.executeCommand("eska.explorer.connect");
    const initial = await snapshot(source);
    await vscode.commands.executeCommand("eska.explorer.importCommonPicture", await locate(newName));
    const base = "CommonPictures/" + newName + "/Ext/";
    const after = await snapshot(source);
    assert.deepEqual(errors, []);
    assert.equal(infos.length, 2);
    assert.deepEqual(after, { ...initial, [base + "Picture.xml"]: after[base + "Picture.xml"], [base + "Picture/Picture.png"]: donor });
    assert.match(after[base + "Picture.xml"].toString(), /version="2\.20"/);
  } finally { editor.api = api; review.show = saved; }
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, profile: "own extension PNG 2.20: cancel, replace and first load", editor: vscode.version }));
};
