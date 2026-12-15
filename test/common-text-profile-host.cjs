const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { find, snapshot } = require("./external-spreadsheet-cell-host.cjs");

async function waitFor(get) {
  for (let attempt = 0; attempt < 160; attempt++) {
    const value = await get();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail("TextDocument fixture not ready");
}

exports.run = async function () {
  const { root, source, profile, textDonor } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  assert.equal(profile, "2.21");
  const explorer = await vscode.extensions.getExtension("1c-tooling.eska-explorer").activate();
  await vscode.commands.executeCommand("eska.explorer.connect");
  const neighbor = await waitFor(() => find(explorer, "common-template:Probe"));
  const configuration = await find(explorer, neighbor.project.info.root.objectId);
  assert.ok(configuration);
  assert.equal(explorer.connection.state.textTemplateImport?.maxBytes, 4_194_304);
  const original = await snapshot(source);
  const initial = await fs.readFile(textDonor);
  const replacement = Buffer.from("\uFEFFДо\r\nПосле\nБез перевода в конце");
  const name = "ТекстПример";
  const configPath = "Configuration.xml";
  const descriptorPath = path.join("CommonTemplates", name + ".xml");
  const payloadPath = path.join("CommonTemplates", name, "Ext", "Template.txt");
  const editor = explorer.textTemplateEditor;
  const api = editor.api, review = editor.review.show;
  const errors = [];
  editor.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
    showInputBox: async () => name,
    showOpenDialog: async () => [vscode.Uri.file(textDonor)],
    showInformationMessage: async () => {},
    showErrorMessage: async message => errors.push(message),
  } };
  try {
    let approve = false;
    editor.review.show = async (_title, detail) => {
      assert.deepEqual(await snapshot(source), original);
      for (const relative of [configPath, descriptorPath, payloadPath]) assert.ok(detail.includes(relative), relative);
      return approve;
    };
    const create = () => vscode.commands.executeCommand("eska.explorer.createTextTemplate", configuration);
    await create();
    assert.deepEqual(errors, []);
    assert.deepEqual(await snapshot(source), original);
    approve = true;
    await create();
    assert.deepEqual(errors, []);
    const created = await snapshot(source);
    assert.deepEqual(created, {
      ...original, [configPath]: created[configPath], [descriptorPath]: created[descriptorPath], [payloadPath]: initial,
    });
    assert.match(created[configPath].toString("utf8"), /<CommonTemplate>ТекстПример<\/CommonTemplate>/);
    assert.match(created[descriptorPath].toString("utf8"), /version="2\.21"/);
    assert.match(created[descriptorPath].toString("utf8"), /<TemplateType>TextDocument<\/TemplateType>/);
    const item = await waitFor(() => find(explorer, "common-template:" + name));
    await fs.writeFile(textDonor, replacement);
    editor.review.show = async () => {
      assert.deepEqual(await snapshot(source), created);
      return true;
    };
    await vscode.commands.executeCommand("eska.explorer.replaceTextTemplate", item);
    assert.deepEqual(errors, []);
    const replaced = { ...created, [payloadPath]: replacement };
    assert.deepEqual(await snapshot(source), replaced);
    editor.review.show = async () => {
      assert.deepEqual(await snapshot(source), replaced);
      return true;
    };
    const currentItem = await waitFor(() => find(explorer, "common-template:" + name));
    await vscode.commands.executeCommand("eska.explorer.restoreTextTemplate", currentItem);
    assert.deepEqual(errors, []);
    assert.deepEqual(await snapshot(source), created);
  } finally {
    editor.api = api;
    editor.review.show = review;
  }
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({
    passed: true, profile, editor: vscode.version, checks: "create/cancel/reopen/replace/restore",
  }));
};
