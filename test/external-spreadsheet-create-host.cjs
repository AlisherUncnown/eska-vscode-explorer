const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { externalFixture, find, snapshot } = require("./external-spreadsheet-cell-host.cjs");

async function checkExternalTemplateCreation(template) {
  const text = template === "text", binary = template === "binary";
  const { root, kind, profile, source, reference, relative, original, originalRef, explorer, entry, state } = await externalFixture();
  const ownerId = entry.node.id.objectId.split("/")[0];
  const ownerEntry = await find(explorer, ownerId);
  assert.ok(ownerEntry);
  const kindName = binary ? "Binary" : text ? "Text" : "Spreadsheet";
  const command = "eska.explorer.createExternal" + kindName + "Template";
  const capability = "external" + kindName + "TemplateCreate";
  const ext = vscode.extensions.all.find(e => e.packageJSON.name === "eska-explorer");
  const rule = ext.packageJSON.contributes.menus["view/item/context"].find(row => row.command === command);
  const [, regex] = rule.when.match(/=~ \/([^/]+)\//);
  const visible = item => new RegExp(regex).test(explorer.getTreeItem(item).contextValue);
  assert.equal(visible(ownerEntry), true, JSON.stringify({ context: explorer.getTreeItem(ownerEntry).contextValue, id: ownerEntry.node.id, kind: ownerEntry.node.metadataKind, parent: ownerEntry.node.parent, capability: state[capability], regex }));
  assert.equal(visible(entry), false);
  const limits = state[capability];
  assert.equal(limits?.maxBytes, text || binary ? 4_194_304 : 8_388_608);
  const extension = binary ? "bin" : text ? "txt" : "xml";
  const local = path.join(path.dirname(root), "donor." + extension);
  const data = binary ? Buffer.from(Array.from({ length: 131_079 }, (_, index) => index % 256)) : text ? Buffer.from("\uFEFFПервая\r\nВторая\nПоследняя") : original[relative];
  await fs.writeFile(local, data);
  const editor = explorer.textTemplateEditor;
  const api = editor.api, review = editor.review.show;
  const errors = [];
  let reviews = 0, selects = 0;
  editor.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
    showInputBox: async () => "ПробныйМакет",
    showOpenDialog: async () => { selects++; return [vscode.Uri.file(local)]; },
    showInformationMessage: async () => {},
    showErrorMessage: async error => errors.push(error),
  } };
  editor.review.show = async (_title, detail) => {
    reviews++;
    assert.match(detail, /EPF or ERF file is not rebuilt|Файл EPF или ERF не пересобирается/);
    assert.deepEqual(await snapshot(source), original);
    if (binary) assert.match(detail, /not unpacked or executed|не распаковывается и не выполняется/);
    if (reviews === 2) await fs.writeFile(local, Buffer.concat([data, Buffer.from("\n")]));
    return reviews > 1;
  };
  try {
    state[capability] = undefined;
    assert.equal(visible(ownerEntry), false);
    await vscode.commands.executeCommand(command, ownerEntry);
    assert.equal(selects, 0);
    state[capability] = limits;
    await vscode.commands.executeCommand(command, ownerEntry);
    assert.deepEqual(await snapshot(source), original);
    await vscode.commands.executeCommand(command, ownerEntry);
    assert.equal(errors.length, 1);
    assert.match(errors.pop(), /file has changed|файл изменился/i);
    assert.deepEqual(await snapshot(source), original);
    await fs.writeFile(local, data);
    await vscode.commands.executeCommand(command, ownerEntry);
    assert.deepEqual(errors, []);
    const owner = ownerId.split(":")[1];
    const descriptor = path.join(owner, "Templates/ПробныйМакет.xml");
    const payload = path.join(owner, "Templates/ПробныйМакет/Ext/Template." + extension);
    const after = await snapshot(source);
    assert.equal(after[owner + ".xml"].toString().replace(/[\t ]*<Template>ПробныйМакет<\/Template>\r?\n/, ""), original[owner + ".xml"].toString());
    assert.match(after[descriptor].toString(), new RegExp('version="' + profile.replace(".", "\\.") + '"'));
    assert.ok(after[descriptor].toString().includes("<TemplateType>" + (binary ? "BinaryData" : text ? "TextDocument" : "SpreadsheetDocument") + "</TemplateType>"));
    assert.deepEqual(after, { ...original, [owner + ".xml"]: after[owner + ".xml"], [descriptor]: after[descriptor], [payload]: data });
    assert.deepEqual(await snapshot(reference), originalRef);
  } finally {
    state[capability] = limits;
    editor.api = api;
    editor.review.show = review;
  }
  assert.equal(reviews, 3);
  assert.equal(selects, 3);
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, externalTemplateCreate: template, artifact: kind, xmlProfile: profile, editor: vscode.version }));
}

exports.checkExternalTemplateCreation = checkExternalTemplateCreation;
exports.run = () => checkExternalTemplateCreation("spreadsheet");
