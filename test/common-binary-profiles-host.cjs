const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { find, snapshot } = require("./external-spreadsheet-cell-host.cjs");

exports.run = async function () {
  const { root, source, profile } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  assert.ok(["2.20", "2.21", "2.22"].includes(profile));
  const extension = vscode.extensions.getExtension("1c-tooling.eska-explorer");
  const explorer = await extension.activate();
  await vscode.commands.executeCommand("eska.explorer.connect");
  let item, state;
  for (let attempt = 0; attempt < 160; attempt++) {
    state = explorer.connection.state;
    if (state.kind === "ready") {
      item = await find(explorer, "common-template:Probe");
      if (item) break;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(item, "registered common template visible");
  assert.match(explorer.getTreeItem(item).contextValue, /TemplateContents$/);
  assert.equal(state.binaryTemplateImport?.maxBytes, 4_194_304);
  const target = "CommonTemplates/Probe/Ext/Template.bin";
  const original = await snapshot(source);
  const donor = path.join(path.dirname(root), "donor.bin");
  const replacement = Buffer.from([255, 0, 7, 13, 10, 9]);
  await fs.writeFile(donor, replacement);
  const editor = explorer.textTemplateEditor;
  const api = editor.api, review = editor.review.show;
  const errors = [];
  let reviews = 0;
  editor.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
    showOpenDialog: async () => [vscode.Uri.file(donor)],
    showInformationMessage: async () => {},
    showErrorMessage: async message => errors.push(message),
  } };
  editor.review.show = async () => {
    reviews++;
    assert.deepEqual(await snapshot(source), reviews === 4 ? { ...original, [target]: replacement } : original);
    if (reviews === 2) await fs.appendFile(donor, Buffer.from([8]));
    return reviews > 1;
  };
  const write = () => vscode.commands.executeCommand("eska.explorer.replaceBinaryTemplate", item);
  try {
    await write();
    assert.deepEqual(await snapshot(source), original);
    await write();
    assert.match(errors.pop(), /file has changed|файл изменился/i);
    assert.deepEqual(await snapshot(source), original);
    await fs.writeFile(donor, replacement);
    await write();
    assert.deepEqual(errors, []);
    assert.deepEqual(await snapshot(source), { ...original, [target]: replacement });
    await fs.writeFile(donor, original[target]);
    await write();
    assert.deepEqual(errors, []);
    assert.deepEqual(await snapshot(source), original);
  } finally {
    editor.api = api;
    editor.review.show = review;
  }
  assert.equal(reviews, 4);
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({
    passed: true, commonBinaryReplace: profile, editor: vscode.version, checks: "cancel/stale/exact/restore",
  }));
};
