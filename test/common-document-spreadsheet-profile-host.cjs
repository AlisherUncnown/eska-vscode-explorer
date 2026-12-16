const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { find, snapshot } = require("./external-spreadsheet-cell-host.cjs");

async function waitFor(get, description = "Spreadsheet metadata fixture") {
  for (let attempt = 0; attempt < 160; attempt++) {
    const value = await get();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail(description + " did not become ready");
}

exports.run = async function () {
  const { root, source } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const explorer = await vscode.extensions.getExtension("1c-tooling.eska-explorer").activate();
  const reconnect = async () => {
    await vscode.commands.executeCommand("eska.explorer.disconnect");
    await vscode.commands.executeCommand("eska.explorer.connect");
  };
  await vscode.commands.executeCommand("eska.explorer.connect");
  const document = "_ДемоСчетНаОплатуПокупателю";
  const scenarios = [
    { common: true, root: "CommonTemplates", name: "ОписаниеИзмененийСистемы", address: "R1C2", protected: /^R4C2\b/ },
    { common: false, root: path.join("Documents", document, "Templates"), name: "ПФ_MXL_ГарантийноеПисьмо", address: "R10C2", protected: /^R1[34]C2\b/ },
  ];
  for (const { common, root: folder, name, address, protected: protectedCell } of scenarios) {
    const ownerId = "document:" + document;
    const templateId = common ? "common-template:" + name : ownerId + "/template:" + name;
    const ownerPath = common ? "Configuration.xml" : path.join("Documents", document + ".xml");
    const payload = path.join(folder, name, "Ext", "Template.xml");
    const entry = () => waitFor(() => find(explorer, templateId), templateId);
    const baseline = await snapshot(source);
    const cell = explorer.spreadsheetCellEditor, cellApi = cell.api, cellReview = cell.review.show;
    const errors = [];
    let approved = false, picked = false, reviewed = 0;
    const run = async (command, element) => {
      await vscode.commands.executeCommand("eska.explorer." + command, element);
      assert.deepEqual(errors, [], command);
    };
    cell.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
      showQuickPick: async choices => {
        assert.ok(!choices.some(value => value.choice === "cell" && protectedCell.test(value.label)));
        const chosen = choices.find(value => value.choice === "cell" && value.label.startsWith(address + " "));
        picked = !!chosen;
        return chosen;
      },
      showInputBox: async () => "Контроль & <проба>",
      showInformationMessage: async () => {},
      showErrorMessage: async message => errors.push(message),
    } };
    cell.review.show = async (_title, detail) => {
      reviewed++;
      assert.ok(detail.includes(address) && detail.includes("Контроль & <проба>"));
      assert.deepEqual(await snapshot(source), baseline);
      return approved;
    };
    try {
      await run("editSpreadsheetCell", await entry());
      assert.ok(picked, address);
      assert.deepEqual(await snapshot(source), baseline);
      approved = true;
      await run("editSpreadsheetCell", await entry());
      assert.equal(reviewed, 2);
    } finally { cell.api = cellApi; cell.review.show = cellReview; }
    const edited = await snapshot(source);
    assert.notDeepEqual(edited[payload], baseline[payload]);
    assert.ok(edited[payload].toString().includes("Контроль &amp; &lt;проба&gt;"));
    assert.deepEqual(edited, { ...baseline, [payload]: edited[payload] });

    const importer = explorer.textTemplateEditor, api = importer.api, review = importer.review.show;
    const donor = path.join(path.dirname(root), "donor.xml");
    const newName = common ? "НовыйОбщий" : "НовыйВложенный";
    const descriptor = path.join(folder, newName + ".xml");
    const added = path.join(folder, newName, "Ext", "Template.xml");
    await fs.writeFile(donor, baseline[payload]);
    importer.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
      showOpenDialog: async () => [vscode.Uri.file(donor)],
      showInputBox: async () => newName,
      showInformationMessage: async () => {},
      showErrorMessage: async message => errors.push(message),
    } };
    try {
      await reconnect();
      importer.review.show = async () => {
        assert.deepEqual(await snapshot(source), edited);
        return true;
      };
      await run("replaceSpreadsheetTemplate", await entry());
      assert.deepEqual(await snapshot(source), baseline);
      await reconnect();
      importer.review.show = async (_title, detail) => {
        assert.ok(detail.includes(newName));
        assert.deepEqual(await snapshot(source), baseline);
        return true;
      };
      const sheet = await entry();
      const owner = await waitFor(() => find(explorer, common ? sheet.project.info.root.objectId : ownerId));
      await run(common ? "createSpreadsheetTemplate" : "createDocumentSpreadsheetTemplate", owner);
      const after = await snapshot(source);
      assert.match(after[descriptor].toString(), /version="2\.21"/);
      assert.match(after[descriptor].toString(), /<TemplateType>SpreadsheetDocument<\/TemplateType>/);
      assert.notDeepEqual(after[ownerPath], baseline[ownerPath]);
      assert.deepEqual(after, { ...baseline, [ownerPath]: after[ownerPath], [added]: baseline[payload], [descriptor]: after[descriptor] });
      await reconnect();
      await waitFor(() => find(explorer, common ? "common-template:" + newName : ownerId + "/template:" + newName));
    } finally { importer.api = api; importer.review.show = review; }
  }
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({
    passed: true, profile: "2.21", checks: "common/document cancel, edit, restore, create, reopen", editor: vscode.version,
  }));
};
