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
  const entry = await locate("common-form:F_PictureOwn");
  assert.equal(entry.project.info.type, "extension");
  const schema = node => explorer.tree.request(node.project, "metadata/objectSchema", { parent:node.node.id.objectId });
  assert.deepEqual((await schema(entry)).operations, ["create"]);
  assert.deepEqual((await schema(entry)).moduleOptions.map(option => option.role), ["module"]);
  const modules = async owner => {
    const group = (await explorer.getChildren(owner)).find(item => item.node?.id.collection?.kind === "modules");
    assert.ok(group, "Modules collection");
    return group;
  };
  const service = explorer.metadataObjects;
  const { api } = service;
  const errors = [];
  let prompts = 0;
  service.api = {
    Uri: vscode.Uri, ProgressLocation: vscode.ProgressLocation,
    CancellationTokenSource: vscode.CancellationTokenSource, workspace: vscode.workspace,
    window: {
      withProgress: (options, task) => vscode.window.withProgress(options, task),
      showQuickPick: async () => { prompts++; return undefined; },
      showInputBox: async () => { prompts++; return undefined; },
      showErrorMessage: async message => errors.push(message),
      showInformationMessage: async () => {},
    },
  };
  try {
    await vscode.commands.executeCommand("eska.explorer.createObject", await modules(entry));
    assert.deepEqual(errors, []);
    const code = "CommonForms/F_PictureOwn/Ext/Form/Module.bsl";
    assert.deepEqual(await snapshot(source), { ...original, [code]: Buffer.alloc(0) });
    assert.equal(prompts, 0);
    const fresh = await locate("common-form:F_PictureOwn");
    assert.deepEqual((await schema(fresh)).moduleOptions, []);
  } finally { service.api = api; }
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, profile: "own extension common form BSL; exact XML and pictures", editor: vscode.version }));
};
