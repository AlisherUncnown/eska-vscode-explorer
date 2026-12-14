const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");

const ownerId = "data-processor:ПереносФайлов";
const templateId = ownerId + "/template:МакетОтчета";
const ownerDir = "DataProcessors/ПереносФайлов";
const bodyFile = ownerDir + "/Templates/МакетОтчета/Ext/Template.xml";

async function waitFor(get) {
  for (let i = 0; i < 160; i++) {
    const value = await get();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("Processor spreadsheet test did not become ready");
}

async function find(explorer) {
  let queue = await explorer.getChildren();
  for (let depth = 0; depth < 8 && queue.length; depth++) {
    const entry = queue.find(item => item.node?.id.objectId === templateId);
    if (entry) return entry;
    queue = (await Promise.all(queue.map(item => explorer.getChildren(item)))).flat();
  }
}

exports.run = async () => {
  const { root, source } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const fixture = process.env.ESKA_HOST_PROCESSOR_SPREADSHEET;
  assert.ok(fixture, "set ESKA_HOST_PROCESSOR_SPREADSHEET to the pinned BSP fixture");
  const extension = vscode.extensions.all.find(e => e.packageJSON.name === "eska-explorer");
  const explorer = await extension.activate();
  await vscode.commands.executeCommand("eska.explorer.disconnect");
  const config = path.join(source, "Configuration.xml");
  const originalConfig = await fs.readFile(path.join(fixture, "Configuration.xml"), "utf8");
  const compact = originalConfig.replace(/<ChildObjects>[\s\S]*?<\/ChildObjects>/, "<ChildObjects><DataProcessor>ПереносФайлов</DataProcessor></ChildObjects>");
  assert.notEqual(compact, originalConfig);
  await fs.writeFile(config, compact);
  await fs.mkdir(path.join(source, "DataProcessors"), { recursive: true });
  await fs.copyFile(path.join(fixture, ownerDir + ".xml"), path.join(source, ownerDir + ".xml"));
  await fs.cp(path.join(fixture, ownerDir), path.join(source, ownerDir), { recursive: true });
  const body = path.join(source, bodyFile);
  const before = await fs.readFile(body, "utf8");
  const expected = before.replace(">Причина<", ">Причина &amp; &lt;контроль&gt;<");
  assert.notEqual(before, expected);
  await vscode.commands.executeCommand("eska.explorer.connect");
  const state = await waitFor(() => explorer.connection.state.kind === "ready" && explorer.connection.state);
  assert.equal(state.dataProcessorSpreadsheetCellEditing, true);
  const importLimits = state.dataProcessorSpreadsheetTemplateImport;
  const entry = await waitFor(() => find(explorer));
  const menu = extension.packageJSON.contributes.menus["view/item/context"].find(row => row.command === "eska.explorer.templateContents");
  const menuShown = () => [...menu.when.matchAll(/=~ \/([^/]+)\//g)]
    .some(([, regex]) => new RegExp(regex).test(explorer.getTreeItem(entry).contextValue));
  assert.equal(menuShown(), true);
  const editor = explorer.spreadsheetCellEditor, api = editor.api, review = editor.review.show;
  const errors = [];
  let reviews = 0;
  editor.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
    showQuickPick: async choices => {
      assert.ok(!choices.some(item => item.choice === "cell" && item.label.includes("R3C1")));
      return choices.find(item => item.choice === "cell" && item.label.includes("R2C2"));
    },
    showInputBox: async () => "Причина & <контроль>",
    showInformationMessage: async () => {},
    showErrorMessage: async error => errors.push(error),
  } };
  editor.review.show = async (_title, detail) => {
    assert.match(detail, /R2C2 · ru[\s\S]*Причина & <контроль>/);
    assert.equal(await fs.readFile(body, "utf8"), before);
    return ++reviews === 2;
  };
  try {
    state.dataProcessorSpreadsheetCellEditing = false;
    assert.equal(menuShown(), !!importLimits);
    state.dataProcessorSpreadsheetTemplateImport = undefined;
    assert.equal(menuShown(), false);
    await vscode.commands.executeCommand("eska.explorer.editSpreadsheetCell", entry);
    assert.equal(reviews, 0);
    state.dataProcessorSpreadsheetCellEditing = true;
    await vscode.commands.executeCommand("eska.explorer.editSpreadsheetCell", entry);
    assert.equal(await fs.readFile(body, "utf8"), before);
    await vscode.commands.executeCommand("eska.explorer.editSpreadsheetCell", entry);
    assert.equal(await fs.readFile(body, "utf8"), expected);
  } finally { state.dataProcessorSpreadsheetCellEditing = true; state.dataProcessorSpreadsheetTemplateImport = importLimits; editor.api = api; editor.review.show = review; }
  assert.equal(reviews, 2);
  assert.deepEqual(errors, []);
  assert.equal(await fs.readFile(config, "utf8"), compact);
  for (const relative of [ownerDir + ".xml", ownerDir + "/Templates/МакетОтчета.xml", ownerDir + "/Forms/ФормаОтчета/Ext/Form/Module.bsl"])
    assert.deepEqual(await fs.readFile(path.join(source, relative)), await fs.readFile(path.join(fixture, relative)));
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, processorCell: true, editor: vscode.version }));
};
