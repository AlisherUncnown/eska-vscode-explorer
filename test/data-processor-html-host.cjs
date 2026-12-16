const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { find, snapshot } = require("./external-spreadsheet-cell-host.cjs");

exports.run = async () => {
  const { root, source } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const owner = "_ДемоШаблонСообщенияДляЗаказаПокупателя";
  const objectId = `data-processor:${owner}/template:МакетПисьмоHTML`;
  const relative = `DataProcessors/${owner}/Templates/МакетПисьмоHTML/Ext/Template/ru.html`;
  const original = await snapshot(source);
  const profile = original["Configuration.xml"].toString().match(/<MetaDataObject[^>]* version="(2\.2[01])"/)?.[1];
  assert.ok(profile);
  const donor = path.join(path.dirname(root), "processor.html");
  const restoration = path.join(path.dirname(root), "original.html");
  const candidate = await fs.readFile(process.env.ESKA_HOST_PROCESSOR_HTML_DONOR);
  assert.notDeepEqual(candidate, original[relative]);
  await fs.writeFile(donor, candidate);
  await fs.writeFile(restoration, original[relative]);
  const extension = vscode.extensions.all.find(e => e.packageJSON.name === "eska-explorer");
  const explorer = await extension.activate();
  const openEntry = async () => {
    for (let attempt = 0; attempt < 160; attempt++) {
      const tree = explorer.tree;
      if (tree && explorer.connection.state.kind === "ready") {
        const value = await find(explorer, objectId);
        if (value && explorer.tree === tree && tree.projects.includes(value.project)) return value;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("Missing data processor HTML template");
  };
  let entry = await openEntry();
  assert.match(explorer.getTreeItem(entry).contextValue, /TemplateContents$/);
  const state = explorer.connection.state;
  const limits = state.dataProcessorHtmlTemplateImport;
  assert.equal(limits?.maxBytes, 4_194_304);
  const command = "eska.explorer.replaceHtmlTemplate";
  const editor = explorer.textTemplateEditor;
  const { api } = editor, { show } = editor.review;
  const errors = [];
  let selected = donor, selections = 0, reviews = 0, languages = 0;
  let before = original;
  editor.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
    showQuickPick: async choices => { assert.deepEqual(choices, ["ru"]); languages++; return "ru"; },
    showOpenDialog: async () => { selections++; return [vscode.Uri.file(selected)]; },
    showInformationMessage: async () => {},
    showErrorMessage: async error => errors.push(error),
  } };
  editor.review.show = async (_title, detail) => {
    reviews++;
    assert.match(detail, /HTML source preview, without rendering|Предпросмотр исходного HTML, без отрисовки/);
    assert.ok(detail.includes(relative));
    assert.deepEqual(await snapshot(source), before);
    return reviews !== 1;
  };
  try {
    state.dataProcessorHtmlTemplateImport = undefined;
    await vscode.commands.executeCommand(command, entry);
    assert.equal(selections, 0);
    state.dataProcessorHtmlTemplateImport = limits;
    await vscode.commands.executeCommand(command, entry);
    assert.deepEqual(await snapshot(source), original);
    await vscode.commands.executeCommand(command, entry);
    assert.deepEqual(errors, []);
    before = { ...original, [relative]: candidate };
    assert.deepEqual(await snapshot(source), before);
    selected = restoration;
    await vscode.commands.executeCommand("eska.explorer.disconnect");
    await new Promise(resolve => setTimeout(resolve, 750));
    await vscode.commands.executeCommand("eska.explorer.connect");
    entry = await openEntry();
    await vscode.commands.executeCommand(command, entry);
    assert.deepEqual(errors, []);
    assert.deepEqual(await snapshot(source), original);
  } finally {
    state.dataProcessorHtmlTemplateImport = limits;
    editor.api = api;
    editor.review.show = show;
  }
  assert.equal(reviews, 3);
  assert.equal(selections, 3);
  assert.equal(languages, 3);
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, profile, htmlTemplate: "owned processor cancel/replace/restore", editor: vscode.version }));
};
