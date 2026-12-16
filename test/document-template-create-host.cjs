const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { find, snapshot } = require("./external-spreadsheet-cell-host.cjs");

exports.run = async () => {
  const { root, source } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const binary = process.env.ESKA_HOST_DOCUMENT_CREATE_KIND === "BinaryData" || process.env.ESKA_HOST_REPORT_BINARY === "1";
  const reportBinary = process.env.ESKA_HOST_REPORT_BINARY === "1";
  const report = reportBinary || process.env.ESKA_HOST_REPORT_TEXT === "1";
  const processorBinary = process.env.ESKA_HOST_PROCESSOR_BINARY === "1";
  const processorBsp = process.env.ESKA_HOST_PROCESSOR_TEXT_BSP === "1";
  const processor = processorBinary || processorBsp || process.env.ESKA_HOST_PROCESSOR_TEXT_CREATE === "1";
  let [object, name, suffix, capability, marker, command] = processorBinary
    ? ["_ДемоШаблонСообщенияДляЗаказаПокупателя", "Логотип", "bin", "dataProcessorBinaryTemplateCreate", "NewDataProcessorBinaryTemplate", "createDataProcessorBinaryTemplate"]
    : processor
    ? ["РабочееМестоКладовщика", "КодСканера", "txt", "dataProcessorTextTemplateCreate", "NewDataProcessorTextTemplate", "createDataProcessorTextTemplate"]
    : binary
    ? ["_ДемоСчетНаОплатуПокупателю", "ПФ_DOC_СчетНаОплату_ru", "bin", "documentBinaryTemplateCreate", "NewDocumentBinaryTemplate", "createDocumentBinaryTemplate"]
    : ["СогласиеНаОбработкуПерсональныхДанных", "ПредупреждениеОбУведомленииРКН_ru", "txt", "documentTextTemplateCreate", "NewDocumentTextTemplate", "createDocumentTextTemplate"];
  if (reportBinary) [object, name, suffix, capability, marker, command] = ["СтатистикаВыполненияОбработчиковОбновления", "СхемаЖурнала", "bin", "reportBinaryTemplateCreate", "NewReportBinaryTemplate", "createReportBinaryTemplate"];
  else if (report) [object, name, suffix, capability, marker, command] = ["ПроверкаВнедренияБСП", "ОбластьДанныхОсновныеДанные", "txt", "reportTextTemplateCreate", "NewReportTextTemplate", "createReportTextTemplate"];
  if (processorBsp) [object, name] = ["ЗаполнениеКалендарныхГрафиков", "ДатыПасха"];
  if (binary && process.env.ESKA_HOST_DOCUMENT_BINARY_ORDERS === "1") {
    [object, name] = ["Orders", "Blob"];
  }
  const objectId = `${report ? "report" : processor ? "data-processor" : "document"}:${object}`;
  const owners = report ? "Reports" : processor ? "DataProcessors" : "Documents";
  const format = binary ? "BinaryData" : "TextDocument";
  const folder = `${owners}/${object}/Templates`;
  const owner = `${owners}/${object}.xml`;
  const original = await snapshot(source);
  const profile = original["Configuration.xml"].toString().match(/<MetaDataObject[^>]* version="(2\.2[012])"/)?.[1];
  assert.ok(profile);
  const bsl = processorBsp ? "DataProcessors/_ДемоШаблонСообщенияДляЗаказаПокупателя/Ext/ObjectModule.bsl" : `${owners}/${object}/Ext/${(report || processorBinary) ? "ObjectModule" : "ManagerModule"}.bsl`;
  assert.ok(original[bsl]?.length > 0);
  const candidate = original[`${folder}/${name}/Ext/Template.${suffix}`];
  assert.ok(candidate?.length > 0);
  const file = path.join(path.dirname(root), `document-create.${suffix}`);
  await fs.writeFile(file, candidate);
  const extension = vscode.extensions.all.find(e => e.packageJSON.name === "eska-explorer");
  const explorer = await extension.activate();
  const resolveEntry = async id => {
    for (let attempt = 0; attempt < 160; attempt++) {
      const tree = explorer.tree;
      if (tree && explorer.connection.state.kind === "ready") {
        const entry = await find(explorer, id);
        if (entry && explorer.tree === tree && tree.projects.includes(entry.project)) return entry;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`Missing metadata entry: ${id}`);
  };
  const entry = await resolveEntry(objectId);
  const state = explorer.connection.state;
  const context = () => explorer.getTreeItem(entry).contextValue;
  assert.equal(state[capability], true);
  assert.ok(context().includes(marker));
  const editor = explorer.textTemplateEditor;
  const { api } = editor, { show } = editor.review;
  const newName = "ПроверкаНовогоМакета";
  const errors = [];
  let selects = 0, reviews = 0;
  editor.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
    showInputBox: async () => newName,
    showOpenDialog: async () => { selects++; return [vscode.Uri.file(file)]; },
    showInformationMessage: async () => {},
    showErrorMessage: async error => errors.push(error),
  } };
  editor.review.show = async (_title, detail) => {
    reviews++;
    if (!processor && !report) assert.match(detail, /No print command is created|Команда печати не создаётся/);
    if (binary) assert.match(detail, /not unpacked or executed|не распаковывается и не выполняется/);
    assert.deepEqual(await snapshot(source), original);
    return reviews === 2;
  };
  try {
    state[capability] = false;
    assert.ok(!context().includes(marker));
    await vscode.commands.executeCommand(`eska.explorer.${command}`, entry);
    assert.equal(selects, 0);
    state[capability] = true;
    await vscode.commands.executeCommand(`eska.explorer.${command}`, entry);
    assert.deepEqual(await snapshot(source), original);
    await vscode.commands.executeCommand(`eska.explorer.${command}`, entry);
    assert.deepEqual(errors, []);
    const after = await snapshot(source);
    const descriptor = `${folder}/${newName}.xml`;
    const payload = `${folder}/${newName}/Ext/Template.${suffix}`;
    assert.equal(Object.keys(after).length, Object.keys(original).length + 2);
    assert.deepEqual(after, { ...original, [owner]: after[owner], [descriptor]: after[descriptor], [payload]: candidate });
    assert.ok(after[owner].includes(Buffer.from(`<Template>${newName}</Template>`)));
    assert.ok(after[descriptor].includes(Buffer.from(`version="${profile}"`)));
    assert.ok(after[descriptor].includes(Buffer.from(`<TemplateType>${format}</TemplateType>`)));
    await vscode.commands.executeCommand("eska.explorer.disconnect");
    await new Promise(resolve => setTimeout(resolve, 750));
    await vscode.commands.executeCommand("eska.explorer.connect");
    const created = await resolveEntry(`${objectId}/template:${newName}`);
    const status = await explorer.tree.request(created.project, reportBinary ? "metadata/reportBinaryTemplate" : report ? "metadata/reportTextTemplate" : processorBinary ? "metadata/dataProcessorBinaryTemplate" : processor ? "metadata/dataProcessorTextTemplate" : binary ? "metadata/documentBinaryTemplate" : "metadata/documentTextTemplate", { objectId: created.node.id.objectId });
    assert.equal(status.paths[2].value, payload);
    assert.equal(status.writable, true);
    assert.deepEqual(await snapshot(source), after);
  } finally {
    state[capability] = true;
    editor.api = api;
    editor.review.show = show;
  }
  assert.equal(reviews, 2);
  assert.equal(selects, 2);
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, profile: `XML ${profile} cancel/create/reopen; BSL unchanged`, kind: format, editor: vscode.version }));
};
