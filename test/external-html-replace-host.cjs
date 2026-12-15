const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { find, snapshot } = require("./external-spreadsheet-cell-host.cjs");

exports.run = async () => {
  const { root } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const fixture = process.env.ESKA_HOST_EXTERNAL_HTML;
  const ref = process.env.ESKA_HOST_EXTERNAL_REFERENCE;
  assert.ok(fixture && ref);
  const owner = "_ДемоШаблонСообщенияДляЗаказаПокупателя";
  const objectId = "data-processor:" + owner + "/template:МакетПисьмоHTML";
  const source = path.join(root, "external-src");
  const reference = path.join(path.dirname(root), "reference");
  const file = path.join(owner, "Templates/МакетПисьмоHTML/Ext/Template/ru.html");
  const ext = vscode.extensions.all.find(e => e.packageJSON.name === "eska-explorer");
  const explorer = await ext.activate();
  await vscode.commands.executeCommand("eska.explorer.disconnect");
  await fs.cp(path.join(fixture, "src"), source, { recursive: true });
  await fs.cp(ref, reference, { recursive: true });
  await fs.writeFile(path.join(root, "eska.toml"), '[project]\ntype="processing"\nsource="external-src"\n[analysis.configuration]\nsource="../reference"\n');
  const original = await snapshot(source), originalRef = await snapshot(reference);
  await vscode.commands.executeCommand("eska.explorer.connect");
  let entry, state;
  for (let attempt = 0; attempt < 160; attempt++) {
    const tree = explorer.tree;
    if (tree && explorer.connection.state.kind === "ready") {
      entry = await find(explorer, objectId);
      state = explorer.connection.state;
      if (entry && explorer.tree === tree && state.kind === "ready" && tree.projects.includes(entry.project)) break;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(entry?.node.id.objectId, objectId);
  assert.match(explorer.getTreeItem(entry).contextValue, /TemplateContents$/);
  const limits = state.externalHtmlTemplateImport;
  assert.equal(limits?.maxBytes, 4_194_304);
  const donor = path.join(path.dirname(root), "donor.html");
  const change = Buffer.from("\uFEFF<!DOCTYPE html>\r\n<p>Пример &amp; проверка</p>");
  await fs.writeFile(donor, change);
  const editor = explorer.textTemplateEditor;
  const api = editor.api, review = editor.review.show;
  const errors = [];
  let reviews = 0, selects = 0, languages = 0;
  editor.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
    showQuickPick: async choices => { assert.deepEqual(choices, ["ru"]); languages++; return "ru"; },
    showOpenDialog: async () => { selects++; return [vscode.Uri.file(donor)]; },
    showInformationMessage: async () => {},
    showErrorMessage: async error => errors.push(error),
  } };
  editor.review.show = async (_title, detail) => {
    reviews++;
    assert.match(detail, /EPF or ERF file is not rebuilt|Файл EPF или ERF не пересобирается/);
    assert.match(detail, /HTML source preview, without rendering|Предпросмотр исходного HTML, без отрисовки/);
    assert.deepEqual(await snapshot(source), reviews >= 4 ? { ...original, [file]: change } : original);
    if (reviews === 2) await fs.writeFile(donor, Buffer.concat([change, Buffer.from("\r")]));
    return reviews > 1;
  };
  const command = "eska.explorer.replaceHtmlTemplate";
  try {
    state.externalHtmlTemplateImport = undefined;
    await vscode.commands.executeCommand(command, entry);
    assert.equal(selects, 0);
    state.externalHtmlTemplateImport = limits;
    await vscode.commands.executeCommand(command, entry);
    assert.deepEqual(await snapshot(source), original);
    await vscode.commands.executeCommand(command, entry);
    assert.equal(errors.length, 1);
    assert.match(errors.pop(), /file has changed|файл изменился/i);
    assert.deepEqual(await snapshot(source), original);
    await fs.writeFile(donor, change);
    await vscode.commands.executeCommand(command, entry);
    assert.deepEqual(errors, []);
    assert.deepEqual(await snapshot(source), { ...original, [file]: change });
    await fs.writeFile(donor, original[file]);
    await vscode.commands.executeCommand(command, entry);
    assert.deepEqual(errors, []);
    assert.deepEqual(await snapshot(source), original);
    assert.deepEqual(await snapshot(reference), originalRef);
  } finally {
    state.externalHtmlTemplateImport = limits;
    editor.api = api;
    editor.review.show = review;
  }
  assert.equal(reviews, 4);
  assert.equal(selects, 4);
  assert.equal(languages, 4);
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, externalHtmlReplace: "BSP EPF", xmlProfile: "2.20", editor: vscode.version }));
};
