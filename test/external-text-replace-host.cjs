const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { externalFixture, find, snapshot } = require("./external-spreadsheet-cell-host.cjs");

exports.run = async () => {
  const { root, kind, profile, source, reference, relative, original, originalRef, explorer, entry, state } = await externalFixture();
  const notes = await find(explorer, entry.node.id.objectId.replace(":Layout", ":Notes"));
  assert.ok(notes);
  assert.match(explorer.getTreeItem(notes).contextValue, /TemplateContents$/);
  const target = relative.replace("Layout", "Notes").replace(".xml", ".txt");
  const donor = path.join(root, "donor.txt");
  const change = Buffer.from("\uFEFFПервая\r\nВторая\nПоследняя");
  await fs.writeFile(donor, change);
  const limits = state.externalTextTemplateImport;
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
  const command = "eska.explorer.replaceTextTemplate";
  try {
    state.externalTextTemplateImport = undefined;
    await vscode.commands.executeCommand(command, notes);
    assert.equal(selects, 0);
    state.externalTextTemplateImport = limits;
    await vscode.commands.executeCommand(command, entry);
    assert.equal(selects, 0);
    assert.equal(errors.length, 1);
    errors.length = 0;
    await vscode.commands.executeCommand(command, notes);
    assert.deepEqual(await snapshot(source), original);
    await vscode.commands.executeCommand(command, notes);
    assert.equal(errors.length, 1);
    assert.match(errors.pop(), /file has changed|файл изменился/i);
    assert.deepEqual(await snapshot(source), original);
    await fs.writeFile(donor, change);
    await vscode.commands.executeCommand(command, notes);
    assert.deepEqual(errors, [], JSON.stringify({reviews, selects, trace, payload: (await fs.readFile(path.join(source, target))).toString()}));
    assert.deepEqual(await snapshot(source), { ...original, [target]: change });
    await fs.writeFile(donor, original[target]);
    await vscode.commands.executeCommand(command, notes);
    assert.deepEqual(errors, [], JSON.stringify({reviews, selects, trace, payload: (await fs.readFile(path.join(source, target))).toString()}));
    assert.deepEqual(await snapshot(source), original);
    assert.deepEqual(await snapshot(reference), originalRef);
  } finally {
    state.externalTextTemplateImport = limits;
    tree.request = request;
    editor.api = api;
    editor.review.show = review;
  }
  assert.equal(reviews, 4);
  assert.equal(selects, 4);
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, externalTextReplace: kind, xmlProfile: profile, editor: vscode.version }));
};
