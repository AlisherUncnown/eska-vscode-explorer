const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");

async function waitFor(get) {
  for (let attempt = 0; attempt < 160; attempt++) {
    const value = await get();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("Processor spreadsheet authoring test did not become ready");
}

async function find(explorer, objectId) {
  let queue = await explorer.getChildren();
  for (let depth = 0; depth < 8 && queue.length; depth++) {
    const entry = queue.find(item => item.node?.id.objectId === objectId);
    if (entry) return entry;
    queue = (await Promise.all(queue.map(item => explorer.getChildren(item)))).flat();
  }
}

async function treeBytes(root, relative = "") {
  const snapshot = {};
  for (const entry of await fs.readdir(path.join(root, relative), { withFileTypes: true })) {
    const child = path.join(relative, entry.name);
    if (entry.isDirectory()) Object.assign(snapshot, await treeBytes(root, child));
    else snapshot[child] = await fs.readFile(path.join(root, child));
  }
  return snapshot;
}

exports.run = async () => {
  const { root, source } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const fixture = process.env.ESKA_HOST_PROCESSOR_AUTHORING;
  assert.ok(fixture, "set ESKA_HOST_PROCESSOR_AUTHORING to the pinned Unica XML fixture");
  const ownerId = "data-processor:Обработка";
  const ownerFolder = "DataProcessors/Обработка";
  const existing = ownerFolder + "/Templates/Макет/Ext/Template.xml";
  const added = ownerFolder + "/Templates/НовыйМакет/Ext/Template.xml";
  const newDescriptor = ownerFolder + "/Templates/НовыйМакет.xml";
  const extension = vscode.extensions.all.find(e => e.packageJSON.name === "eska-explorer");
  const explorer = await extension.activate();
  const profile = process.env.ESKA_HOST_SPREADSHEET_XML ?? "2.22";
  const donor = process.env.ESKA_HOST_PROCESSOR_DONOR;
  const initial = await treeBytes(source);
  const selected = path.join(root, "donor.xml");
  const candidate = donor ? await fs.readFile(donor) : Buffer.concat([initial[existing], Buffer.from("\n")]);
  await fs.writeFile(selected, candidate);

  await vscode.commands.executeCommand("eska.explorer.connect");
  const state = await waitFor(() => explorer.connection.state.kind === "ready" && explorer.connection.state);
  const limits = state.dataProcessorSpreadsheetTemplateImport;
  assert.equal(limits?.maxBytes, 8_388_608);
  const owner = await waitFor(() => find(explorer, ownerId));
  const command = "eska.explorer.createDataProcessorSpreadsheetTemplate";
  const menu = extension.packageJSON.contributes.menus["view/item/context"].find(row => row.command === command);
  const menuShown = () => [...menu.when.matchAll(/=~ \/([^/]+)\//g)]
    .some(([, regex]) => new RegExp(regex).test(explorer.getTreeItem(owner).contextValue));
  assert.equal(menuShown(), true);

  const editor = explorer.textTemplateEditor;
  const api = editor.api, review = editor.review.show;
  const errors = [];
  const requests = [];
  const creationTree = explorer.tree;
  const originalRequest = creationTree.request;
  creationTree.request = async function (...args) {
    try { return await originalRequest.apply(this, args); }
    catch (error) {
      if (args[1].includes("SpreadsheetTemplate")) requests.push([args[1], error.code, error.domain, error.details]);
      throw error;
    }
  };
  let reviews = 0;
  let created;
  editor.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
    showInputBox: async () => "НовыйМакет",
    showOpenDialog: async () => [vscode.Uri.file(selected)],
    showInformationMessage: async () => {}, showErrorMessage: async message => errors.push(message),
  } };
  editor.review.show = async (_title, detail) => {
    reviews++;
    if (reviews <= 2) {
      assert.match(detail, /data-processor:Обработка \/ НовыйМакет/);
      assert.deepEqual(await treeBytes(source), initial);
      return reviews === 2;
    }
    assert.match(detail, /replaces the whole XML|Заменяется XML целиком/i);
    assert.deepEqual(await treeBytes(source), created);
    return reviews === 4;
  };
  try {
    state.dataProcessorSpreadsheetTemplateImport = undefined;
    assert.equal(menuShown(), false);
    await vscode.commands.executeCommand(command, owner);
    assert.equal(reviews, 0);
    state.dataProcessorSpreadsheetTemplateImport = limits;
    await vscode.commands.executeCommand(command, owner);
    assert.deepEqual(await treeBytes(source), initial);
    await vscode.commands.executeCommand(command, owner);
    assert.deepEqual(errors, [], `Create did not pass review; reviews=${reviews}; ${errors.join(", ")}; ${JSON.stringify(requests)}`);
    assert.equal(reviews, 2);
    created = await treeBytes(source);
    assert.deepEqual(created[added], candidate);
    const descriptor = created[newDescriptor].toString();
    assert.ok(descriptor.includes(`version="${profile}"`), descriptor);
    assert.match(descriptor, /<TemplateType>SpreadsheetDocument<\/TemplateType>/);
    const ownerXML = created[ownerFolder + ".xml"];
    const ownerAfter = ownerXML.toString().replace(/^[ \t]*<Template>НовыйМакет<\/Template>\r?\n/m, "");
    assert.equal(ownerAfter, initial[ownerFolder + ".xml"].toString());
    assert.deepEqual(created, { ...initial, [added]: candidate, [newDescriptor]: created[newDescriptor], [ownerFolder + ".xml"]: ownerXML });

    await vscode.commands.executeCommand("eska.explorer.disconnect");
    await vscode.commands.executeCommand("eska.explorer.connect");
    const sheet = await waitFor(() => find(explorer, ownerId + "/template:Макет"));
    await vscode.commands.executeCommand("eska.explorer.replaceSpreadsheetTemplate", sheet);
    assert.deepEqual(await treeBytes(source), created);
    await vscode.commands.executeCommand("eska.explorer.replaceSpreadsheetTemplate", sheet);
    assert.deepEqual(await treeBytes(source), { ...created, [existing]: candidate });
  } finally { creationTree.request = originalRequest; state.dataProcessorSpreadsheetTemplateImport = limits; editor.api = api; editor.review.show = review; }
  assert.equal(reviews, 4);
  assert.deepEqual(errors, []);
  if (donor) {
    await vscode.commands.executeCommand("eska.explorer.disconnect");
    await vscode.commands.executeCommand("eska.explorer.connect");
    const sheet = await waitFor(() => find(explorer, ownerId + "/template:Макет"));
    const cell = explorer.spreadsheetCellEditor, api = cell.api, review = cell.review.show;
    const before = await treeBytes(source);
    let reviewed = false;
    cell.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
      showQuickPick: async choices => {
        assert.ok(!choices.some(choice => choice.choice === "cell" && /R1C4|R4C3|R5C2/.test(choice.label)));
        return choices.find(choice => choice.choice === "cell" && choice.label.includes("R11C1"));
      },
      showInputBox: async () => "Контроль & <проба>",
      showInformationMessage: async () => {},
      showErrorMessage: async message => errors.push(message),
    } };
    cell.review.show = async (_title, detail) => {
      assert.match(detail, /R11C1 · ru[\s\S]*Примечание[\s\S]*Контроль & <проба>/);
      assert.deepEqual(await treeBytes(source), before);
      reviewed = true;
      return true;
    };
    try {
      await vscode.commands.executeCommand("eska.explorer.editSpreadsheetCell", sheet);
      assert.deepEqual(errors, []);
      assert.ok(reviewed, "cell edit reached review");
      const updated = candidate.toString("utf8").replace(">Примечание<", ">Контроль &amp; &lt;проба&gt;<");
      assert.notEqual(updated, candidate.toString("utf8"));
      assert.deepEqual(await treeBytes(source), { ...before, [existing]: Buffer.from(updated) });
    } finally { cell.api = api; cell.review.show = review; }
  }
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({
    passed: true, processorAuthoring: true, processorCell: !!donor, xmlProfile: profile, editor: vscode.version,
  }));
};
