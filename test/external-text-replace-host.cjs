const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { externalFixture, find, snapshot } = require("./external-spreadsheet-cell-host.cjs");

async function checkExternalTemplateReplace(binary) {
  const { root, kind, profile, source, reference, relative, original, originalRef, explorer, entry, state } = await externalFixture();
  const candidateName = binary ? "Blob" : "Notes";
  const item = await find(explorer, entry.node.id.objectId.replace(":Layout", ":" + candidateName));
  assert.ok(item);
  assert.match(explorer.getTreeItem(item).contextValue, /TemplateContents$/);
  const target = relative.replace("Layout", candidateName).replace(".xml", binary ? ".bin" : ".txt");
  const donor = path.join(path.dirname(root), binary ? "donor.bin" : "donor.txt");
  const change = binary ? Buffer.from(Array.from({ length: 131_079 }, (_, index) => index % 256)) : Buffer.from("\uFEFFПервая\r\nВторая\nПоследняя");
  const capability = binary ? "externalBinaryTemplateImport" : "externalTextTemplateImport";
  await fs.writeFile(donor, change);
  const limits = state[capability];
  assert.equal(limits?.maxBytes, 4_194_304);
  const editor = explorer.textTemplateEditor;
  const api = editor.api, review = editor.review.show;
  const errors = [];
  let reviews = 0, selects = 0;
  const tree = explorer.tree;
  const trace = [];
  const request = tree.request;
  tree.request = async function (...args) {
    try {
      const result = await request.apply(this, args);
      trace.push([args[1], result.generation]);
      return result;
    } catch (error) {
      trace.push([args[1], error.code, error.domain, error.details]);
      throw error;
    }
  };
  editor.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
    showOpenDialog: async () => { selects++; return [vscode.Uri.file(donor)]; },
    showInformationMessage: async () => {},
    showErrorMessage: async error => errors.push(error),
  } };
  editor.review.show = async (_title, detail) => {
    reviews++;
    assert.match(detail, /EPF or ERF file is not rebuilt|Файл EPF или ERF не пересобирается/);
    assert.deepEqual(await snapshot(source), reviews >= 4 ? { ...original, [target]: change } : original);
    if (reviews === 2) await fs.writeFile(donor, Buffer.concat([change, Buffer.from("\r")]));
    return reviews > 1;
  };
  const command = binary ? "eska.explorer.replaceBinaryTemplate" : "eska.explorer.replaceTextTemplate";
  try {
    state[capability] = undefined;
    await vscode.commands.executeCommand(command, item);
    assert.equal(selects, 0);
    state[capability] = limits;
    await vscode.commands.executeCommand(command, entry);
    assert.equal(selects, 0);
    assert.equal(errors.length, 1);
    errors.length = 0;
    await vscode.commands.executeCommand(command, item);
    assert.deepEqual(await snapshot(source), original);
    await vscode.commands.executeCommand(command, item);
    assert.equal(errors.length, 1);
    assert.match(errors.pop(), /file has changed|файл изменился/i);
    assert.deepEqual(await snapshot(source), original);
    await fs.writeFile(donor, change);
    await vscode.commands.executeCommand(command, item);
    assert.deepEqual(errors, [], JSON.stringify({reviews, selects, trace, payloadLength: (await fs.stat(path.join(source, target))).size}));
    assert.deepEqual(await snapshot(source), { ...original, [target]: change });
    await fs.writeFile(donor, original[target]);
    await vscode.commands.executeCommand(command, item);
    assert.deepEqual(errors, [], JSON.stringify({reviews, selects, trace, payloadLength: (await fs.stat(path.join(source, target))).size}));
    assert.deepEqual(await snapshot(source), original);
    assert.deepEqual(await snapshot(reference), originalRef);
  } finally {
    state[capability] = limits;
    tree.request = request;
    editor.api = api;
    editor.review.show = review;
  }
  assert.equal(reviews, 4);
  assert.equal(selects, 4);
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, externalTemplateReplace: binary ? "binary" : "text", artifact: kind, xmlProfile: profile, editor: vscode.version }));
}

exports.checkExternalTemplateReplace = checkExternalTemplateReplace;
exports.run = () => checkExternalTemplateReplace(false);
