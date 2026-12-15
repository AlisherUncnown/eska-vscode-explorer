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
  throw new Error("External spreadsheet fixture not ready");
}

async function find(explorer, objectId) {
  let queue = await explorer.getChildren();
  for (let depth = 0; depth < 8 && queue.length; depth++) {
    const entry = queue.find(item => item.node?.id.objectId === objectId);
    if (entry) return entry;
    queue = (await Promise.all(queue.map(item => explorer.getChildren(item)))).flat();
  }
}

async function snapshot(root, dir = "") {
  const paths = {};
  for (const entry of await fs.readdir(path.join(root, dir), { withFileTypes: true })) {
    const relative = path.join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(paths, await snapshot(root, relative));
    else paths[relative] = await fs.readFile(path.join(root, relative));
  }
  return paths;
}

async function externalFixture() {
  const { root } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const kind = process.env.ESKA_HOST_EXTERNAL_SPREADSHEET_KIND;
  const fixture = process.env.ESKA_HOST_EXTERNAL_SPREADSHEET;
  const profile = JSON.parse(await fs.readFile(path.join(fixture, "manifest.json"), "utf8")).formatVersion;
  const ref = process.env.ESKA_HOST_EXTERNAL_REFERENCE;
  assert.ok(fixture && ref && ["epf", "erf"].includes(kind), "set pinned fixture, reference and EPF/ERF kind");
  const [type, tag, owner] = kind === "epf"
    ? ["processing", "data-processor", "SyntheticProcessor"]
    : ["report", "report", "SyntheticReport"];
  const objectId = `${tag}:${owner}/template:Layout`;
  const relative = path.join(owner, "Templates/Layout/Ext/Template.xml");
  const source = path.join(root, "external-src");
  const reference = path.join(path.dirname(root), "reference");
  const extension = vscode.extensions.all.find(e => e.packageJSON.name === "eska-explorer");
  const explorer = await extension.activate();
  await vscode.commands.executeCommand("eska.explorer.disconnect");
  await fs.cp(path.join(fixture, kind), source, { recursive: true });
  await fs.cp(ref, reference, { recursive: true });
  await fs.writeFile(path.join(root, "eska.toml"), `[project]\ntype="${type}"\nsource="external-src"\n[analysis.configuration]\nsource="../reference"\n`);
  const original = await snapshot(source);
  const originalRef = await snapshot(reference);
  await vscode.commands.executeCommand("eska.explorer.connect");
  const { entry, state } = await waitFor(async () => {
    const tree = explorer.tree;
    if (!tree || explorer.connection.state.kind !== "ready") return;
    const entry = await find(explorer, objectId);
    const state = explorer.connection.state;
    if (entry && explorer.tree === tree && state.kind === "ready" && tree.projects.includes(entry.project)) return { entry, state };
  });
  assert.equal(state.externalSpreadsheetCellEditing, true);
  assert.equal(entry.project.info.type, type);
  const menu = extension.packageJSON.contributes.menus["view/item/context"].find(row => row.command === "eska.explorer.templateContents");
  const menuShown = () => [...menu.when.matchAll(/=~ \/([^/]+)\//g)]
    .some(([, regex]) => new RegExp(regex).test(explorer.getTreeItem(entry).contextValue));
  assert.equal(menuShown(), true);

  return { root, kind, profile, source, reference, relative, original, originalRef, explorer, entry, state, menuShown };
}

exports.externalFixture = externalFixture;
exports.find = find;
exports.snapshot = snapshot;

exports.run = async () => {
  const { root, kind, profile, source, reference, relative, original, originalRef, explorer, entry, state, menuShown } = await externalFixture();
  const before = original[relative].toString();
  const after = before.replace(">Примечание<", ">Проба &amp; &lt;1&gt;<");
  assert.notEqual(after, before);
  const editor = explorer.spreadsheetCellEditor, api = editor.api, review = editor.review.show;
  const errors = [];
  let reviews = 0;
  const otherResources = {
    externalSpreadsheetTemplateImport: state.externalSpreadsheetTemplateImport,
    externalTextTemplateImport: state.externalTextTemplateImport,
    externalBinaryTemplateImport: state.externalBinaryTemplateImport,
    externalHtmlTemplateImport: state.externalHtmlTemplateImport,
  };
  editor.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
    showQuickPick: async choices => {
      assert.ok(!choices.some(item => item.choice === "cell" && item.cell.row === 0 && item.cell.column === 3));
      return choices.find(item => item.choice === "cell" && item.cell.row === 10 && item.cell.column === 0);
    },
    showInputBox: async () => "Проба & <1>",
    showInformationMessage: async () => {},
    showErrorMessage: async error => errors.push(error),
  } };
  editor.review.show = async (_title, detail) => {
    assert.match(detail, /R11C1 · ru[\s\S]*Проба & <1>/);
    assert.deepEqual(await snapshot(source), original);
    return ++reviews === 2;
  };
  try {
    state.externalSpreadsheetCellEditing = false;
    // The shared contents menu can remain visible for other external formats;
    // type-specific choices are resolved only after opening that menu.
    assert.equal(menuShown(), Object.entries(otherResources).some(([key, limits]) =>
      !!limits && (key !== "externalHtmlTemplateImport" || kind === "epf")));
    for (const key of Object.keys(otherResources)) state[key] = undefined;
    assert.equal(menuShown(), false);
    await vscode.commands.executeCommand("eska.explorer.editSpreadsheetCell", entry);
    assert.equal(reviews, 0);
    state.externalSpreadsheetCellEditing = true;
    await vscode.commands.executeCommand("eska.explorer.editSpreadsheetCell", entry);
    assert.deepEqual(await snapshot(source), original);
    await vscode.commands.executeCommand("eska.explorer.editSpreadsheetCell", entry);
    assert.deepEqual(errors, []);
    assert.deepEqual(await snapshot(source), { ...original, [relative]: Buffer.from(after) });
    assert.deepEqual(await snapshot(reference), originalRef);
  } finally {
    state.externalSpreadsheetCellEditing = true;
    Object.assign(state, otherResources);
    editor.api = api;
    editor.review.show = review;
  }
  assert.equal(reviews, 2);
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, externalSpreadsheetCell: kind, xmlProfile: profile, editor: vscode.version }));
};
