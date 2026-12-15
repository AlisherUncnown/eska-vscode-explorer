const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { find, snapshot } = require("./external-spreadsheet-cell-host.cjs");

exports.run = async () => {
  const { root, source } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const owner = "_ДемоШаблонСообщенияДляЗаказаПокупателя";
  const ownerId = `data-processor:${owner}`;
  const name = "ПроверкаНовогоHTMLМакета";
  const stem = `DataProcessors/${owner}/Templates/${name}`;
  const ownerFile = `DataProcessors/${owner}.xml`;
  const page = `${stem}/Ext/Template/ru.html`;
  const manifest = `${stem}/Ext/Template.xml`;
  const original = await snapshot(source);
  const profile = original["Configuration.xml"].toString().match(/<MetaDataObject[^>]* version="(2\.2[01])"/)?.[1];
  assert.ok(profile);
  const donor = process.env.ESKA_HOST_PROCESSOR_HTML_DONOR;
  const candidate = await fs.readFile(donor);
  const extension = vscode.extensions.all.find(e => e.packageJSON.name === "eska-explorer");
  const explorer = await extension.activate();
  const openEntry = async id => {
    for (let attempt = 0; attempt < 160; attempt++) {
      const tree = explorer.tree;
      if (tree && explorer.connection.state.kind === "ready") {
        const value = await find(explorer, id);
        if (value && explorer.tree === tree && tree.projects.includes(value.project)) return value;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`Missing metadata entry: ${id}`);
  };
  const entry = await openEntry(ownerId);
  const state = explorer.connection.state;
  const key = "dataProcessorHtmlTemplateCreate";
  const marker = "NewDataProcessorHtmlTemplate";
  assert.equal(state[key], true);
  assert.ok(explorer.getTreeItem(entry).contextValue.includes(marker));
  const command = "eska.explorer.createDataProcessorHtmlTemplate";
  const editor = explorer.textTemplateEditor;
  const { api } = editor, { show } = editor.review;
  const errors = [];
  let languages = 0, selections = 0, reviews = 0;
  editor.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
    showInputBox: async () => name,
    showQuickPick: async choices => {
      languages++;
      assert.deepEqual(choices, [{ label: "Русский", description: "ru", object: "language:Русский" }]);
      return choices[0];
    },
    showOpenDialog: async () => { selections++; return [vscode.Uri.file(donor)]; },
    showInformationMessage: async () => {},
    showErrorMessage: async error => errors.push(error),
  } };
  editor.review.show = async (_title, detail) => {
    reviews++;
    assert.match(detail, /HTML source preview, without rendering|Предпросмотр исходного HTML, без отрисовки/);
    assert.ok(detail.includes(page));
    assert.deepEqual(await snapshot(source), original);
    return reviews === 2;
  };
  try {
    state[key] = false;
    assert.ok(!explorer.getTreeItem(entry).contextValue.includes(marker));
    await vscode.commands.executeCommand(command, entry);
    assert.equal(selections, 0);
    state[key] = true;
    await vscode.commands.executeCommand(command, entry);
    assert.deepEqual(await snapshot(source), original);
    await vscode.commands.executeCommand(command, entry);
    assert.deepEqual(errors, []);
    const after = await snapshot(source);
    assert.deepEqual(after, { ...original, [ownerFile]: after[ownerFile], [`${stem}.xml`]: after[`${stem}.xml`], [manifest]: after[manifest], [page]: candidate });
    assert.ok(after[ownerFile].includes(Buffer.from(`<Template>${name}</Template>`)));
    assert.ok(after[`${stem}.xml`].includes(Buffer.from("<TemplateType>HTMLDocument</TemplateType>")));
    assert.match(after[manifest].toString(), new RegExp(`version="${profile}">\\s*<Page>ru</Page>`));
    await vscode.commands.executeCommand("eska.explorer.disconnect");
    await new Promise(resolve => setTimeout(resolve, 750));
    await vscode.commands.executeCommand("eska.explorer.connect");
    const id = `${ownerId}/template:${name}`;
    const reopened = await openEntry(id);
    const info = await explorer.tree.request(reopened.project, "metadata/dataProcessorHtmlTemplate", { objectId: id, language: "ru" });
    assert.equal(info.paths[2].value, page);
    assert.equal(info.writable, true);
    assert.deepEqual(await snapshot(source), after);
  } finally {
    state[key] = true;
    editor.api = api;
    editor.review.show = show;
  }
  assert.equal(languages, 2);
  assert.equal(selections, 2);
  assert.equal(reviews, 2);
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, profile, htmlTemplate: "owned processor cancel/create/reopen; one registered language", editor: vscode.version }));
};
