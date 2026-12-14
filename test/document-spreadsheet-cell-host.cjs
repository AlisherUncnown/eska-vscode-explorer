const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");

const id = "document:Письмо/template:Лист";
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(get) {
  for (let i = 0; i < 160; i++) {
    const value = await get();
    if (value) return value;
    await pause(50);
  }
  throw new Error("Document spreadsheet test did not become ready");
}
async function find(explorer) {
  let queue = await explorer.getChildren();
  for (let i = 0; i < 8 && queue.length; i++) {
    const found = queue.find(entry => entry.node?.id.objectId === id);
    if (found) return found;
    queue = (await Promise.all(queue.map(entry => explorer.getChildren(entry)))).flat();
  }
}

exports.run = async () => {
  const { root, source } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const extension = vscode.extensions.all.find(e => e.packageJSON.name === "eska-explorer");
  const explorer = await extension.activate();
  await vscode.commands.executeCommand("eska.explorer.disconnect");
  const config = path.join(source, "Configuration.xml");
  const owner = path.join(source, "Documents", "Письмо.xml");
  const descriptor = path.join(source, "Documents", "Письмо", "Templates", "Лист.xml");
  const payload = path.join(source, "Documents", "Письмо", "Templates", "Лист", "Ext", "Template.xml");
  const version = process.env.ESKA_HOST_SPREADSHEET_XML ?? "2.20";
  const configXml = (await fs.readFile(config, "utf8"))
    .replace('version="2.20"', `version="${version}"`)
    .replace("</ChildObjects>", "<Document>Письмо</Document></ChildObjects>");
  const md = `xmlns="http://v8.1c.ru/8.3/MDClasses" version="${version}"`;
  const ownerXml = `<MetaDataObject ${md}><Document uuid="11111111-1111-4111-8111-111111111111"><Properties><Name>Письмо</Name></Properties><ChildObjects><Template>Лист</Template></ChildObjects></Document></MetaDataObject>`;
  const templateXml = `<MetaDataObject ${md}><Template uuid="22222222-2222-4222-8222-222222222222"><Properties><Name>Лист</Name><TemplateType>SpreadsheetDocument</TemplateType></Properties></Template></MetaDataObject>`;
  const columnSet = "ec5659fd-ece2-4768-986a-fec291d05381";
  const body = '\uFEFF<document xmlns="http://v8.1c.ru/8.2/data/spreadsheet" xmlns:v8="http://v8.1c.ru/8.1/data/core">\r\n'
    + `<columns><size>4</size></columns><columns><id>${columnSet}</id><size>2</size></columns>\r\n`
    + `<rowsItem><index>9</index><row><columnsID>${columnSet}</columnsID><c><i>1</i><c><tl><v8:item><v8:lang>ru</v8:lang><v8:content>До</v8:content></v8:item></tl></c></c></row></rowsItem>\r\n</document>\r\n`;
  await fs.mkdir(path.dirname(payload), { recursive: true });
  for (const [file, text] of [[config, configXml], [owner, ownerXml], [descriptor, templateXml], [payload, body]])
    await fs.writeFile(file, text);
  await vscode.commands.executeCommand("eska.explorer.connect");
  const state = await waitFor(() => explorer.connection.state.kind === "ready" && explorer.connection.state);
  const supported = process.env.ESKA_SMOKE_EXPECT_OLD !== "1";
  assert.equal(Boolean(state.documentSpreadsheetCellEditing), supported);
  const entry = await waitFor(() => find(explorer));
  const context = extension.packageJSON.contributes.menus["view/item/context"].find(row => row.command === "eska.explorer.templateContents");
  assert.ok([...context.when.matchAll(/=~ \/([^/]+)\//g)].some(([, regex]) =>
    new RegExp(regex).test(explorer.getTreeItem(entry).contextValue)));
  const editor = explorer.spreadsheetCellEditor, api = editor.api, review = editor.review.show;
  const errors = [], notices = [];
  let confirmations = 0;
  editor.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
    showQuickPick: async choices => choices.find(choice => choice.choice === "cell" && /R10C2/.test(choice.label)),
    showInputBox: async () => "После & <проба>",
    showInformationMessage: async message => notices.push(message),
    showErrorMessage: async message => errors.push(message),
  } };
  editor.review.show = async (_title, detail) => {
    assert.match(detail, /R10C2 · ru[\s\S]*До[\s\S]*После & <проба>/);
    assert.equal(await fs.readFile(payload, "utf8"), body);
    return ++confirmations === 2;
  };
  try {
    await pause(850);
    await vscode.commands.executeCommand("eska.explorer.editSpreadsheetCell", entry);
    assert.equal(await fs.readFile(payload, "utf8"), body);
    await vscode.commands.executeCommand("eska.explorer.editSpreadsheetCell", entry);
  } finally { editor.api = api; editor.review.show = review; }
  assert.deepEqual(errors, []);
  assert.equal(confirmations, supported ? 2 : 0);
  assert.equal(notices.length, supported ? 1 : 0);
  assert.equal(await fs.readFile(payload, "utf8"), supported
    ? body.replace(">До<", ">После &amp; &lt;проба&gt;<") : body);
  for (const [file, text] of [[config, configXml], [owner, ownerXml], [descriptor, templateXml]])
    assert.equal(await fs.readFile(file, "utf8"), text);
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, supported, version, editor: vscode.version }));
};
