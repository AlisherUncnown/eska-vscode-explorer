const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { externalFixture, snapshot } = require("./external-spreadsheet-cell-host.cjs");

exports.run = async () => {
  const { root, kind, profile, source, reference, relative, original, originalRef, explorer, entry, state, menuShown } = await externalFixture();
  const limits = state.externalSpreadsheetTemplateImport;
  assert.equal(limits?.maxBytes, 8_388_608);
  const local = path.join(root, "donor.xml");
  const input = original[relative].toString();
  const changedText = input.replace(">Примечание<", ">Проба &amp; &lt;1&gt;<");
  assert.notEqual(changedText, input);
  const changed = Buffer.from(changedText);
  await fs.writeFile(local, changed);
  const command = "eska.explorer.replaceSpreadsheetTemplate";
  const editor = explorer.textTemplateEditor;
  const api = editor.api, review = editor.review.show;
  const errors = [];
  let reviews = 0, selects = 0;
  editor.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
    showOpenDialog: async () => { selects++; return [vscode.Uri.file(local)]; },
    showInformationMessage: async () => {},
    showErrorMessage: async error => errors.push(error),
  } };
  editor.review.show = async (_title, detail) => {
    reviews++;
    assert.match(detail, /EPF or ERF file is not rebuilt|Файл EPF или ERF не пересобирается/);
    assert.deepEqual(await snapshot(source), original);
    if (reviews === 2) await fs.writeFile(local, Buffer.concat([changed, Buffer.from("\n")]));
    return reviews > 1;
  };
  try {
    state.externalSpreadsheetTemplateImport = undefined;
    assert.equal(menuShown(), true); // The earlier single-cell operation remains available.
    await vscode.commands.executeCommand(command, entry);
    assert.equal(selects, 0);
    state.externalSpreadsheetTemplateImport = limits;
    state.externalSpreadsheetCellEditing = false;
    assert.equal(menuShown(), true); // The new option does not require the cell editor.
    await vscode.commands.executeCommand(command, entry);
    assert.deepEqual(await snapshot(source), original);
    await vscode.commands.executeCommand(command, entry);
    assert.equal(errors.length, 1);
    assert.match(errors.pop(), /file has changed|файл изменился/i);
    assert.deepEqual(await snapshot(source), original);
    await fs.writeFile(local, changed);
    await vscode.commands.executeCommand(command, entry);
    assert.deepEqual(errors, []);
    assert.deepEqual(await snapshot(source), { ...original, [relative]: changed });
    assert.deepEqual(await snapshot(reference), originalRef);
  } finally {
    state.externalSpreadsheetCellEditing = true;
    state.externalSpreadsheetTemplateImport = limits;
    editor.api = api;
    editor.review.show = review;
  }
  assert.equal(reviews, 3);
  assert.equal(selects, 3);
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, externalSpreadsheetReplace: kind, xmlProfile: profile, editor: vscode.version }));
};
