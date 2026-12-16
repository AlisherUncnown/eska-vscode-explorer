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
  const name = "F_EmptyIcon";
  const objectId = `common-picture:${name}`;
  const errors = [];
  let names = 0;
  service.api = {
    Uri: vscode.Uri, ProgressLocation: vscode.ProgressLocation,
    CancellationTokenSource: vscode.CancellationTokenSource, workspace: vscode.workspace,
    window: {
      withProgress: (options, task) => vscode.window.withProgress(options, task),
      showQuickPick: async items => items.find(i => i.metadata?.key === "common-picture"),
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
    const descriptor = "CommonPictures/F_EmptyIcon.xml";
    const after = await snapshot(fixture.source);
    assert.deepEqual(after, { ...initial, "Configuration.xml": after["Configuration.xml"], [descriptor]: after[descriptor] });
    assert.ok(after[descriptor].includes(Buffer.from('<Name>F_EmptyIcon</Name>')));
    assert.ok(after["Configuration.xml"].includes(Buffer.from('<CommonPicture>F_EmptyIcon</CommonPicture>')));
    let entry;
    await until(async () => (entry = await find(explorer, objectId)), "Own common picture in tree");
    assert.equal(entry.node.metadataKind, "common-picture");
    assert.equal(names, 2);
    const adopted = await find(explorer, "common-picture:ProbeIcon");
    const denied = await explorer.tree.request(adopted.project, "metadata/objectSchema", { parent: adopted.node.id.objectId });
    assert.deepEqual(denied.operations, []);
  } finally { service.api = api; }
  await fs.writeFile(path.join(fixture.root, "host-result.json"), JSON.stringify({ passed: true, profile: "empty own extension CommonPicture; original SVG and borrowed resources unchanged", editor: vscode.version }));
};
