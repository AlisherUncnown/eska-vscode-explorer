const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { find, snapshot } = require("./external-spreadsheet-cell-host.cjs");
const { until } = require("./webview-host.cjs");

exports.run = async () => {
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const initial = await snapshot(fixture.source);
  const extension = vscode.extensions.all.find(e => e.packageJSON.name === "eska-explorer");
  const explorer = await extension.activate();
  await until(() => explorer.connection.state.kind === "ready" && explorer.tree, "Extension project ready");
  const root = (await explorer.getChildren()).find(e => e.node);
  assert.equal(root.project.info.type, "extension");
  const service = explorer.metadataObjects;
  const { api } = service;
  const name = "F_Utilities";
  const objectId = `common-module:${name}`;
  const errors = [];
  let names = 0;
  service.api = {
    Uri: vscode.Uri, ProgressLocation: vscode.ProgressLocation,
    CancellationTokenSource: vscode.CancellationTokenSource, workspace: vscode.workspace,
    window: {
      withProgress: (options, task) => vscode.window.withProgress(options, task),
      showQuickPick: async items => items.find(i => i.metadata?.key === "common-module"),
      showInputBox: async options => {
        if (++names === 1) return undefined;
        assert.equal(options.value, "F_");
        assert.equal(options.validateInput?.(name), undefined);
        return name;
      },
      showInformationMessage: async () => {},
      showErrorMessage: async error => errors.push(error),
    },
  };
  try {
    await vscode.commands.executeCommand("eska.explorer.createObject", root);
    assert.deepEqual(await snapshot(fixture.source), initial);
    await vscode.commands.executeCommand("eska.explorer.createObject", root);
    assert.deepEqual(errors, []);
    const descriptor = "CommonModules/F_Utilities.xml";
    const source = "CommonModules/F_Utilities/Ext/Module.bsl";
    const after = await snapshot(fixture.source);
    assert.deepEqual(after, { ...initial, "Configuration.xml": after["Configuration.xml"], [descriptor]: after[descriptor] });
    assert.ok(after[descriptor].includes(Buffer.from('<Name>F_Utilities</Name>')));
    assert.ok(after["Configuration.xml"].includes(Buffer.from('<CommonModule>F_Utilities</CommonModule>')));
    let entry;
    await until(async () => (entry = await find(explorer, objectId)), "Own common module in tree");
    assert.match(explorer.getTreeItem(entry).contextValue, /Parent/);
    await vscode.commands.executeCommand("eska.explorer.createObject", entry);
    assert.deepEqual(errors, []);
    assert.deepEqual(await snapshot(fixture.source), { ...after, [source]: Buffer.alloc(0) });
    assert.equal(names, 2, "Creating the BSL file does not prompt for a name");
    const adopted = await find(explorer, "catalog:ProbeOwner");
    const denied = await explorer.tree.request(adopted.project, "metadata/objectSchema", { parent: adopted.node.id.objectId });
    assert.deepEqual(denied.operations, []);
  } finally { service.api = api; }
  await fs.writeFile(path.join(fixture.root, "host-result.json"), JSON.stringify({ passed: true, profile: "own extension CommonModule and BSL; adopted descriptor unchanged", editor: vscode.version }));
};
