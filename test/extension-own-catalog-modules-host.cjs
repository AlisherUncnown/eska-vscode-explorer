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
  const locate = async id => {
    let entry;
    await until(async () => (entry = await find(explorer, id)), id);
    return entry;
  };
  const id = "catalog:F_OwnCatalog";
  const entry = await locate(id);
  assert.equal(entry.project.info.type, "extension");
  const moduleRoles = async node => (await explorer.tree.request(node.project, "metadata/objectSchema",
    { parent: node.node.id.objectId })).moduleOptions.map(option => option.role).sort();
  assert.deepEqual(await moduleRoles(await locate("catalog:ProbeOwner")), []);
  assert.deepEqual(await moduleRoles(entry), ["manager", "object"]);
  const modules = async owner => {
    const group = (await explorer.getChildren(owner)).find(item => item.node?.id.collection?.kind === "modules");
    assert.ok(group, "Modules collection");
    return group;
  };
  const service = explorer.metadataObjects;
  const { api } = service;
  const errors = [];
  let role;
  service.api = {
    Uri: vscode.Uri, ProgressLocation: vscode.ProgressLocation,
    CancellationTokenSource: vscode.CancellationTokenSource, workspace: vscode.workspace,
    window: {
      withProgress: (options, task) => vscode.window.withProgress(options, task),
      showQuickPick: async options => {
        const picked = options.find(option => option.role === role);
        assert.ok(picked, role);
        return picked;
      },
      showInputBox: async () => { throw new Error("Module creation does not need free text"); },
      showErrorMessage: async message => errors.push(message),
      showInformationMessage: async () => {},
    },
  };
  try {
    const expected = { ...original };
    for (const [wanted, file, remaining] of [
      ["object", "ObjectModule.bsl", ["manager"]],
      ["manager", "ManagerModule.bsl", []],
    ]) {
      role = wanted;
      await vscode.commands.executeCommand("eska.explorer.createObject", await modules(await locate(id)));
      assert.deepEqual(errors, []);
      expected["Catalogs/F_OwnCatalog/Ext/" + file] = Buffer.alloc(0);
      assert.deepEqual(await snapshot(source), expected);
      assert.deepEqual(await moduleRoles(await locate(id)), remaining);
    }
  } finally { service.api = api; }
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({
    passed: true, profile: "own extension catalog object/manager modules; other files unchanged", editor: vscode.version,
  }));
};
