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
  const objectId = "data-processor:" + owner;
  const source = path.join(root, "external-src");
  const reference = path.join(path.dirname(root), "reference");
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

  const command = "eska.explorer.createExternalHtmlTemplate";
  const rule = ext.packageJSON.contributes.menus["view/item/context"].find(row => row.command === command);
  const [, regex] = rule.when.match(/=~ \/([^/]+)\//);
  const visible = item => new RegExp(regex).test(explorer.getTreeItem(item).contextValue);
  assert.equal(visible(entry), true);
  assert.equal(visible(await find(explorer, objectId + "/template:МакетПисьмоHTML")), false);
  const limits = state.externalHtmlTemplateCreate;
  assert.equal(limits?.maxBytes, 4_194_304);
  const donor = path.join(path.dirname(root), "donor.html");
  const change = Buffer.from("\uFEFF<!DOCTYPE html>\r\n<p>Пример &amp; проверка</p>");
  await fs.writeFile(donor, change);
  const editor = explorer.textTemplateEditor;
  const api = editor.api, review = editor.review.show;
  const errors = [];
  let reviews = 0, selects = 0, languages = 0;
  editor.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
    showInputBox: async () => "ПробныйHTML",
    showQuickPick: async choices => {
      assert.equal(choices.length, 1);
      assert.equal(choices[0].description, "ru");
      languages++;
      return choices[0];
    },
    showOpenDialog: async () => { selects++; return [vscode.Uri.file(donor)]; },
    showInformationMessage: async () => {},
    showErrorMessage: async error => errors.push(error),
  } };
  editor.review.show = async (_title, detail) => {
    reviews++;
    assert.match(detail, /EPF or ERF file is not rebuilt|Файл EPF или ERF не пересобирается/);
    assert.match(detail, /HTML source preview, without rendering|Предпросмотр исходного HTML, без отрисовки/);
    assert.match(detail, /(?:Page language|Язык страницы): ru/);
    assert.deepEqual(await snapshot(source), original);
    if (reviews === 2) await fs.writeFile(donor, Buffer.concat([change, Buffer.from("\r")]));
    return reviews > 1;
  };
  try {
    state.externalHtmlTemplateCreate = undefined;
    assert.equal(visible(entry), false);
    await vscode.commands.executeCommand(command, entry);
    assert.equal(selects, 0);
    state.externalHtmlTemplateCreate = limits;
    await vscode.commands.executeCommand(command, entry);
    assert.deepEqual(await snapshot(source), original);
    await vscode.commands.executeCommand(command, entry);
    assert.equal(errors.length, 1);
    assert.match(errors.pop(), /file has changed|файл изменился/i);
    assert.deepEqual(await snapshot(source), original);
    await fs.writeFile(donor, change);
    await vscode.commands.executeCommand(command, entry);
    assert.deepEqual(errors, []);
    const descriptor = path.join(owner, "Templates/ПробныйHTML.xml");
    const manifest = path.join(owner, "Templates/ПробныйHTML/Ext/Template.xml");
    const file = path.join(owner, "Templates/ПробныйHTML/Ext/Template/ru.html");
    const ownerFile = owner + ".xml", after = await snapshot(source);
    assert.equal(after[ownerFile].toString().replace(/[\t ]*<Template>ПробныйHTML<\/Template>\r?\n/, ""), original[ownerFile].toString());
    assert.match(after[descriptor].toString(), /<TemplateType>HTMLDocument<\/TemplateType>/);
    assert.match(after[manifest].toString(), /<Page>ru<\/Page>/);
    assert.deepEqual(after, { ...original, [ownerFile]: after[ownerFile], [descriptor]: after[descriptor], [manifest]: after[manifest], [file]: change });
    assert.deepEqual(await snapshot(reference), originalRef);
  } finally {
    state.externalHtmlTemplateCreate = limits;
    editor.api = api;
    editor.review.show = review;
  }
  assert.equal(reviews, 3);
  assert.equal(selects, 3);
  assert.equal(languages, 3);
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, externalHtmlCreate: "BSP EPF", xmlProfile: "2.20", editor: vscode.version }));
};
