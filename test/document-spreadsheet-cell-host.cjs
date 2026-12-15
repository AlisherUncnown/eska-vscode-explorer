const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");

const reportFixture = process.env.ESKA_HOST_REPORT_SPREADSHEET;
const id = reportFixture ? "report:АнализВерсийОбъектов/template:МакетОтчета" : "document:Письмо/template:Лист";
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(get) {
  for (let i = 0; i < 160; i++) {
    const value = await get();
    if (value) return value;
    await pause(50);
  }
  throw new Error("Document spreadsheet test did not become ready");
}
async function find(explorer, objectId = id) {
  let queue = await explorer.getChildren();
  for (let i = 0; i < 8 && queue.length; i++) {
    const found = queue.find(entry => entry.node?.id.objectId === objectId);
    if (found) return found;
    queue = (await Promise.all(queue.map(entry => explorer.getChildren(entry)))).flat();
  }
}

exports.run = async () => {
  const { root, source } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const extension = vscode.extensions.all.find(e => e.packageJSON.name === "eska-explorer");
  const explorer = await extension.activate();
  if (!reportFixture) await vscode.commands.executeCommand("eska.explorer.disconnect");
  const config = path.join(source, "Configuration.xml");
  const folder = reportFixture ? "Reports" : "Documents";
  const name = reportFixture ? "АнализВерсийОбъектов" : "Письмо";
  const template = reportFixture ? "МакетОтчета" : "Лист";
  const owner = path.join(source, folder, name + ".xml");
  const descriptor = path.join(source, folder, name, "Templates", template + ".xml");
  const payload = path.join(source, folder, name, "Templates", template, "Ext", "Template.xml");
  const version = process.env.ESKA_HOST_SPREADSHEET_XML ?? "2.20";
  let configXml = (await fs.readFile(config, "utf8"))
    .replace('version="2.20"', `version="${version}"`)
    .replace("</ChildObjects>", "<Document>Письмо</Document></ChildObjects>");
  const md = `xmlns="http://v8.1c.ru/8.3/MDClasses" version="${version}"`;
  let ownerXml = `<MetaDataObject ${md}><Document uuid="11111111-1111-4111-8111-111111111111"><Properties><Name>Письмо</Name></Properties><ChildObjects><Template>Лист</Template></ChildObjects></Document></MetaDataObject>`;
  let templateXml = `<MetaDataObject ${md}><Template uuid="22222222-2222-4222-8222-222222222222"><Properties><Name>Лист</Name><TemplateType>SpreadsheetDocument</TemplateType></Properties></Template></MetaDataObject>`;
  const columnSet = "ec5659fd-ece2-4768-986a-fec291d05381";
  let body = '\uFEFF<document xmlns="http://v8.1c.ru/8.2/data/spreadsheet" xmlns:v8="http://v8.1c.ru/8.1/data/core">\r\n'
    + `<columns><size>4</size></columns><columns><id>${columnSet}</id><size>2</size></columns>\r\n`
    + `<rowsItem><index>9</index><row><columnsID>${columnSet}</columnsID><c><i>1</i><c><tl><v8:item><v8:lang>ru</v8:lang><v8:content>До</v8:content></v8:item></tl></c></c></row></rowsItem>\r\n</document>\r\n`;
  if (reportFixture) {
    [configXml, ownerXml, templateXml, body] = await Promise.all(
      [config, owner, descriptor, payload].map(file => fs.readFile(file, "utf8")));
  }
  const address = reportFixture ? "R11C1" : "R10C2";
  const previous = reportFixture ? "Примечание" : "До";
  const edited = body.replace(">" + previous + "<", ">После &amp; &lt;проба&gt;<");
  assert.notEqual(body, edited);
  if (!reportFixture) {
    await fs.mkdir(path.dirname(payload), { recursive: true });
    for (const [file, text] of [[config, configXml], [owner, ownerXml], [descriptor, templateXml], [payload, body]])
      await fs.writeFile(file, text);
  }
  await vscode.commands.executeCommand("eska.explorer.connect");
  const state = await waitFor(() => explorer.connection.state.kind === "ready" && explorer.connection.state);
  const supported = process.env.ESKA_SMOKE_EXPECT_OLD !== "1";
  assert.equal(Boolean(reportFixture ? state.reportSpreadsheetCellEditing : state.documentSpreadsheetCellEditing), supported);
  const entry = await waitFor(() => find(explorer));
  const context = extension.packageJSON.contributes.menus["view/item/context"].find(row => row.command === "eska.explorer.templateContents");
  const menuShown = () => [...context.when.matchAll(/=~ \/([^/]+)\//g)].some(([, regex]) =>
    new RegExp(regex).test(explorer.getTreeItem(entry).contextValue));
  assert.equal(menuShown(), supported || !reportFixture);
  const editor = explorer.spreadsheetCellEditor, api = editor.api, review = editor.review.show;
  const errors = [], notices = [];
  let confirmations = 0;
  editor.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
    showQuickPick: async choices => choices.find(choice => choice.choice === "cell" && choice.label.includes(address)),
    showInputBox: async () => "После & <проба>",
    showInformationMessage: async message => notices.push(message),
    showErrorMessage: async message => errors.push(message),
  } };
  editor.review.show = async (_title, detail) => {
    assert.match(detail, new RegExp(address + " · ru[\\s\\S]*" + previous + "[\\s\\S]*После & <проба>"));
    assert.equal(await fs.readFile(payload, "utf8"), body);
    return ++confirmations === 2;
  };
  try {
    await pause(850);
    if (reportFixture && supported) {
      // A server without the negotiated capability may still return the report tree.
      state.reportSpreadsheetCellEditing = false;
      const limits = state.reportSpreadsheetTemplateImport;
      state.reportSpreadsheetTemplateImport = undefined;
      try {
        assert.equal(menuShown(), false);
        await vscode.commands.executeCommand("eska.explorer.editSpreadsheetCell", entry);
        assert.equal(confirmations, 0);
        assert.equal(await fs.readFile(payload, "utf8"), body);
      } finally { state.reportSpreadsheetCellEditing = true; state.reportSpreadsheetTemplateImport = limits; }
    }
    await vscode.commands.executeCommand("eska.explorer.editSpreadsheetCell", entry);
    assert.equal(await fs.readFile(payload, "utf8"), body);
    await vscode.commands.executeCommand("eska.explorer.editSpreadsheetCell", entry);
  } finally { editor.api = api; editor.review.show = review; }
  assert.deepEqual(errors, []);
  assert.equal(confirmations, supported ? 2 : 0);
  assert.equal(notices.length, supported ? 1 : 0);
  assert.equal(await fs.readFile(payload, "utf8"), supported
    ? edited : body);
  for (const [file, text] of [[config, configXml], [owner, ownerXml], [descriptor, templateXml]])
    assert.equal(await fs.readFile(file, "utf8"), text);
  const reportAuthoring = Boolean(reportFixture && supported && state.reportSpreadsheetTemplateImport);
  if (process.env.ESKA_HOST_EXPECT_REPORT_AUTHORING === "1") assert.equal(reportAuthoring, true);
  if (reportAuthoring) await checkReportAuthoring(explorer, extension, source, root, owner, payload, body, version);
  const creationSource = process.env.ESKA_HOST_SPREADSHEET_CREATE_SOURCE;
  if (creationSource) {
    assert.equal(version, "2.22");
    const selected = path.join(root, "selected-spreadsheet.xml");
    const sourceBytes = await fs.readFile(creationSource);
    await fs.writeFile(selected, sourceBytes);
    const doc = await waitFor(() => find(explorer, "document:Письмо"));
    const configuration = (await explorer.getChildren()).find(node => node.node && !node.node.parent);
    assert.ok(configuration);
    const importer = explorer.textTemplateEditor;
    const importerApi = importer.api, originalReview = importer.review.show;
    const createdFiles = [
      path.join(source, "CommonTemplates/НовыйОбщий/Ext/Template.xml"),
      path.join(source, "Documents/Письмо/Templates/НовыйВложенный/Ext/Template.xml"),
    ];
    let name = "НовыйОбщий", reviewed = 0;
    importer.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
      showInputBox: async () => name, showOpenDialog: async () => [vscode.Uri.file(selected)],
      showInformationMessage: async () => {}, showErrorMessage: async message => errors.push(message),
    } };
    importer.review.show = async (_title, detail) => {
      const expected = name === "НовыйОбщий" ? createdFiles[0] : createdFiles[1];
      assert.match(detail, new RegExp(name));
      await assert.rejects(fs.access(expected), { code: "ENOENT" });
      reviewed++;
      return true;
    };
    try {
      await vscode.commands.executeCommand("eska.explorer.createSpreadsheetTemplate", configuration);
      name = "НовыйВложенный";
      await vscode.commands.executeCommand("eska.explorer.createDocumentSpreadsheetTemplate", doc);
    } finally { importer.api = importerApi; importer.review.show = originalReview; }
    assert.deepEqual(errors, []);
    assert.equal(reviewed, 2);
    for (const file of createdFiles) {
      assert.deepEqual(await fs.readFile(file), sourceBytes);
      const xml = await fs.readFile(path.join(path.dirname(path.dirname(file)) + ".xml"), "utf8");
      assert.match(xml, /version="2[.]22">/);
      assert.match(xml, /<TemplateType>SpreadsheetDocument<\/TemplateType>/);
    }
    assert.equal(await fs.readFile(descriptor, "utf8"), templateXml);
    assert.equal(await fs.readFile(payload, "utf8"), body.replace(">До<", ">После &amp; &lt;проба&gt;<"));
  }
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, supported, version, creation: !!creationSource, reportAuthoring, editor: vscode.version }));
};


async function checkReportAuthoring(explorer, extension, source, root, owner, payload, original, version) {
  const report = await waitFor(() => find(explorer, "report:АнализВерсийОбъектов"));
  const menu = extension.packageJSON.contributes.menus["view/item/context"].find(row => row.command === "eska.explorer.createReportSpreadsheetTemplate");
  assert.ok([...menu.when.matchAll(/=~ \/([^/]+)\//g)].some(([, regex]) =>
    new RegExp(regex).test(explorer.getTreeItem(report).contextValue)));
  const selected = path.join(root, "report-template.xml");
  await fs.writeFile(selected, original);
  const target = path.join(source, "Reports/АнализВерсийОбъектов/Templates/НовыйМакет/Ext/Template.xml");
  const ownerBefore = await fs.readFile(owner, "utf8");
  const dcs = path.join(source, "Reports/АнализВерсийОбъектов/Templates/ОсновнаяСхемаКомпоновкиДанных/Ext/Template.xml");
  const dcsBefore = await fs.readFile(dcs);
  const importer = explorer.textTemplateEditor;
  const api = importer.api, review = importer.review.show;
  const errors = [];
  let reviews = 0;
  importer.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
    showInputBox: async () => "НовыйМакет", showOpenDialog: async () => [vscode.Uri.file(selected)],
    showInformationMessage: async () => {}, showErrorMessage: async message => errors.push(message),
  } };
  importer.review.show = async (_title, detail) => {
    if (++reviews <= 2) {
      assert.match(detail, /НовыйМакет/);
      assert.match(detail, /main data composition schema|Основная схема компоновки/i);
      await assert.rejects(fs.access(target), { code: "ENOENT" });
      assert.equal(await fs.readFile(owner, "utf8"), ownerBefore);
      return reviews === 2;
    }
    assert.match(detail, /replaces the whole XML|Заменяется XML целиком/i);
    assert.notEqual(await fs.readFile(payload, "utf8"), original);
    return true;
  };
  try {
    await vscode.commands.executeCommand("eska.explorer.createReportSpreadsheetTemplate", report);
    await assert.rejects(fs.access(target), { code: "ENOENT" });
    await vscode.commands.executeCommand("eska.explorer.createReportSpreadsheetTemplate", report);
    assert.equal(await fs.readFile(target, "utf8"), original);
    const descriptor = await fs.readFile(path.join(path.dirname(path.dirname(target)) + ".xml"), "utf8");
    assert.ok(descriptor.includes(`version="${version}"`), descriptor);
    assert.match(descriptor, /<TemplateType>SpreadsheetDocument<\/TemplateType>/);
    const ownerAfter = await fs.readFile(owner, "utf8");
    assert.equal(ownerAfter.replace(/^[ \t]*<Template>НовыйМакет<\/Template>\r?\n/m, ""), ownerBefore);
    // Start the replacement in a fresh session after the structural write.
    await vscode.commands.executeCommand("eska.explorer.disconnect");
    await vscode.commands.executeCommand("eska.explorer.connect");
    await waitFor(() => find(explorer, "report:АнализВерсийОбъектов/template:НовыйМакет"));
    const sheet = await waitFor(() => find(explorer));
    await vscode.commands.executeCommand("eska.explorer.replaceSpreadsheetTemplate", sheet);
    assert.deepEqual(errors, []);
    assert.equal(reviews, 3, "replacement reached the review");
    assert.equal(await fs.readFile(payload, "utf8"), original);
    assert.equal(await fs.readFile(owner, "utf8"), ownerAfter);
    assert.deepEqual(await fs.readFile(dcs), dcsBefore);
  } finally { importer.api = api; importer.review.show = review; }
  assert.deepEqual(errors, []);
  assert.equal(reviews, 3);
}
