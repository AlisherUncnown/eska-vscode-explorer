const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { find, snapshot } = require("./external-spreadsheet-cell-host.cjs");

exports.run = async () => {
  const { root } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const fixture = process.env.ESKA_HOST_COMMON_HTML;
  const langs = process.env.ESKA_HOST_HTML_LANGUAGES;
  assert.ok(fixture && langs);
  // Only the original template files are native. This test config and addition are synthetic.
  const source = path.join(root, "html-src");
  const name = process.env.ESKA_HOST_HTML_TEMPLATE ?? "ИнструкцияКакВыполнитьУстановкуОбновленияВручную";
  const profile = process.env.ESKA_HOST_HTML_XML ?? "2.20";
  const objectId = "common-template:" + name;
  const manifest = path.join("CommonTemplates", name, "Ext/Template.xml");
  const page = path.join("CommonTemplates", name, "Ext/Template/en.html");
  const ext = vscode.extensions.all.find(e => e.packageJSON.name === "eska-explorer");
  const explorer = await ext.activate();
  await vscode.commands.executeCommand("eska.explorer.disconnect");
  await fs.cp(fixture, source, { recursive: true });
  await fs.cp(langs, path.join(source, "Languages"), { recursive: true });
  const cfg = path.join(source, "Configuration.xml");
  const registered = (await fs.readFile(cfg, "utf8"))
    .replace("</Properties>", "<DefaultLanguage>Language.АнглийскийПечать</DefaultLanguage></Properties>")
    .replace("<ChildObjects>", "<ChildObjects><Language>Русский</Language><Language>АнглийскийПечать</Language>");
  await fs.writeFile(cfg, registered);
  await fs.writeFile(path.join(root, "eska.toml"), '[project]\ntype="configuration"\nsource="html-src"\n');
  const original = await snapshot(source);
  assert.ok(original[manifest].includes(Buffer.from(`version="${profile}"`)));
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
  const limits = state.htmlPageAdd;
  assert.equal(limits?.maxBytes, 4_194_304);
  const donor = path.join(path.dirname(root), "donor.html");
  const change = Buffer.from("\uFEFF<!DOCTYPE html>\r\n<p>Example &amp; пример</p>");
  await fs.writeFile(donor, change);
  const editor = explorer.textTemplateEditor;
  const api = editor.api, review = editor.review.show;
  const errors = [];
  let reviews = 0, selects = 0, languages = 0;
  editor.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
    showQuickPick: async choices => {
      assert.deepEqual(choices, [{ label: "АнглийскийПечать", description: "en", object: "language:АнглийскийПечать" }]);
      languages++;
      return choices[0];
    },
    showOpenDialog: async () => { selects++; return [vscode.Uri.file(donor)]; },
    showInformationMessage: async () => {},
    showErrorMessage: async error => errors.push(error),
  } };
  editor.review.show = async (_title, detail) => {
    reviews++;
    assert.match(detail, /Existing pages are unchanged|Существующие страницы не меняются/);
    assert.match(detail, /HTML source preview, without rendering|Предпросмотр исходного HTML, без отрисовки/);
    assert.match(detail, /(?:Page language|Язык страницы): en/);
    assert.deepEqual(await snapshot(source), original);
    if (reviews === 2) await fs.writeFile(donor, Buffer.concat([change, Buffer.from("\r")]));
    return reviews > 1;
  };
  const command = "eska.explorer.addHtmlTemplatePage";
  try {
    state.htmlPageAdd = undefined;
    await vscode.commands.executeCommand(command, entry);
    assert.equal(selects, 0);
    state.htmlPageAdd = limits;
    await vscode.commands.executeCommand(command, entry);
    assert.deepEqual(await snapshot(source), original);
    await vscode.commands.executeCommand(command, entry);
    assert.equal(errors.length, 1);
    assert.match(errors.pop(), /file has changed|файл изменился/i);
    assert.deepEqual(await snapshot(source), original);
    await fs.writeFile(donor, change);
    await vscode.commands.executeCommand(command, entry);
    assert.deepEqual(errors, []);
    const after = await snapshot(source);
    assert.equal(after[manifest].toString().replace(/\r?\n\t<Page>en<\/Page>/, ""), original[manifest].toString());
    assert.deepEqual(after, { ...original, [manifest]: after[manifest], [page]: change });
    const tree = explorer.tree;
    const listed = await tree.request(entry.project, "metadata/commonHtmlTemplate", { objectId });
    assert.deepEqual(listed.languages, ["ru", "en"]);
  } finally {
    state.htmlPageAdd = limits;
    editor.api = api;
    editor.review.show = review;
  }
  assert.equal(reviews, 3);
  assert.equal(selects, 3);
  assert.equal(languages, 3);
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, commonHtmlPageAdd: `synthetic ${profile} configuration around original BSP template`, editor: vscode.version }));
};
