const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { find, snapshot } = require("./external-spreadsheet-cell-host.cjs");

exports.run = async () => {
  const { root, source } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const binary = !!process.env.ESKA_HOST_DOCUMENT_BINARY_TEMPLATE || process.env.ESKA_HOST_REPORT_BINARY === "1";
  const reportBinary = process.env.ESKA_HOST_REPORT_BINARY === "1";
  const report = reportBinary || process.env.ESKA_HOST_REPORT_TEXT === "1";
  const processorBinary = process.env.ESKA_HOST_PROCESSOR_BINARY === "1";
  const processorBsp = process.env.ESKA_HOST_PROCESSOR_TEXT_BSP === "1";
  const processor = processorBinary || processorBsp || !!process.env.ESKA_HOST_PROCESSOR_TEXT_TEMPLATE;
  let [object, name, suffix, capability, command] = processorBinary
    ? ["_ДемоШаблонСообщенияДляЗаказаПокупателя", "Логотип", "bin", "dataProcessorBinaryTemplateImport", "eska.explorer.replaceBinaryTemplate"]
    : processor
    ? ["РабочееМестоКладовщика", "КодСканера", "txt", "dataProcessorTextTemplateImport", "eska.explorer.replaceTextTemplate"]
    : binary
    ? ["_ДемоСчетНаОплатуПокупателю", "ПФ_DOC_СчетНаОплату_ru", "bin", "documentBinaryTemplateImport", "eska.explorer.replaceBinaryTemplate"]
    : ["СогласиеНаОбработкуПерсональныхДанных", "ПредупреждениеОбУведомленииРКН_ru", "txt", "documentTextTemplateImport", "eska.explorer.replaceTextTemplate"];
  if (reportBinary) [object, name, suffix, capability, command] = ["СтатистикаВыполненияОбработчиковОбновления", "СхемаЖурнала", "bin", "reportBinaryTemplateImport", "eska.explorer.replaceBinaryTemplate"];
  else if (report) [object, name, suffix, capability, command] = ["ПроверкаВнедренияБСП", "ОбластьДанныхОсновныеДанные", "txt", "reportTextTemplateImport", "eska.explorer.replaceTextTemplate"];
  if (processorBsp) [object, name] = ["ЗаполнениеКалендарныхГрафиков", "ДатыПасха"];
  if (binary && process.env.ESKA_HOST_DOCUMENT_BINARY_ORDERS === "1") {
    [object, name] = ["Orders", "Blob"];
  }
  const objectId = `${report ? "report" : processor ? "data-processor" : "document"}:${object}/template:${name}`;
  const relative = `${report ? "Reports" : processor ? "DataProcessors" : "Documents"}/${object}/Templates/${name}/Ext/Template.${suffix}`;
  const ext = vscode.extensions.all.find(e => e.packageJSON.name === "eska-explorer");
  const explorer = await ext.activate();
  const openEntry = async () => {
    for (let attempt = 0; attempt < 160; attempt++) {
      const tree = explorer.tree;
      if (tree && explorer.connection.state.kind === "ready") {
        const entry = await find(explorer, objectId);
        if (entry && explorer.tree === tree && tree.projects.includes(entry.project)) return entry;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("Document template did not appear in the workspace.");
  };
  let entry = await openEntry();
  assert.equal(entry?.node.id.objectId, objectId);
  assert.match(explorer.getTreeItem(entry).contextValue, /TemplateContents$/);
  const state = explorer.connection.state;
  const limits = state[capability];
  assert.equal(limits?.maxBytes, 4_194_304);
  const original = await snapshot(source);
  const profile = original["Configuration.xml"].toString().match(/<MetaDataObject[^>]* version="(2\.2[012])"/)?.[1];
  assert.ok(profile);
  const donor = path.join(path.dirname(root), "document-text-donor.txt");
  const restoration = path.join(path.dirname(root), "document-text-original.txt");
  let selected = donor;
  const replacement = binary ? Buffer.from([0x50, 0x4B, 3, 4, 0, 0xff, 0x21]) : Buffer.from("\uFEFFСтрока для проверки\r\nПрежняя кодировка");
  await fs.writeFile(donor, replacement);
  await fs.writeFile(restoration, original[relative]);
  const editor = explorer.textTemplateEditor;
  const { api } = editor, { show } = editor.review;
  const errors = [];
  let selects = 0, reviews = 0;
  let expectedBefore = original;
  editor.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
    showOpenDialog: async () => { selects++; return [vscode.Uri.file(selected)]; },
    showInformationMessage: async () => {},
    showErrorMessage: async error => errors.push(error),
  } };
  editor.review.show = async (_title, detail) => {
    reviews++;
    assert.ok(detail.includes(relative));
    if (binary) assert.match(detail, /not unpacked or executed|не распаковывается и не выполняется/);
    assert.deepEqual(await snapshot(source), expectedBefore);
    return reviews !== 1;
  };
  try {
    state[capability] = undefined;
    await vscode.commands.executeCommand(command, entry);
    assert.equal(selects, 0);
    state[capability] = limits;
    await vscode.commands.executeCommand(command, entry);
    assert.deepEqual(await snapshot(source), original);
    await vscode.commands.executeCommand(command, entry);
    assert.deepEqual(errors, []);
    expectedBefore = { ...original, [relative]: replacement };
    assert.deepEqual(await snapshot(source), expectedBefore);
    selected = restoration;
    // Reopen after the write so restore gets a fresh generation even if the editor
    // delivers its file-watcher event after the command resolved.
    await vscode.commands.executeCommand("eska.explorer.disconnect");
    // Write notifications arrive asynchronously in all three hosts.
    await new Promise(resolve => setTimeout(resolve, 750));
    await vscode.commands.executeCommand("eska.explorer.connect");
    entry = await openEntry();
    await vscode.commands.executeCommand(command, entry);
    assert.deepEqual(errors, [], `Restore failed after ${reviews} reviews and ${selects} selections`);
    assert.deepEqual(await snapshot(source), original);
  } finally {
    state[capability] = limits;
    editor.api = api;
    editor.review.show = show;
  }
  assert.equal(reviews, 3);
  assert.equal(selects, 3);
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, profile: `XML ${profile} cancel/replace/restore`, kind: binary ? "BinaryData" : "TextDocument", editor: vscode.version }));
};
