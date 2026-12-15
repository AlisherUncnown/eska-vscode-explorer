const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");

async function until(check, label) {
  for (let attempt = 0; attempt < 180; attempt++) {
    const value = check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail(label);
}

exports.run = async function () {
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const ownerUri = vscode.Uri.file(fixture.module);
  const disk = await fs.readFile(ownerUri.fsPath);
  const extension = vscode.extensions.getExtension("1c-tooling.eska-explorer");
  const explorer = await extension.activate();
  await until(() => explorer.tree && explorer.connection.state.kind === "ready", "project not ready");
  const owner = await vscode.window.showTextDocument(ownerUri);
  const start = owner.document.positionAt(owner.document.getText().indexOf("SELECT ") + 3);
  owner.selection = new vscode.Selection(start, start);
  await vscode.commands.executeCommand("eska.explorer.editBslQuery");
  const draft = await until(() => vscode.window.activeTextEditor?.document.uri.scheme === "eska-query"
    && vscode.window.activeTextEditor.document, "query draft missing");
  assert.equal(draft.isDirty, false);
  const baseline = draft.getText();
  const reports = [];
  const explain = explorer.queries.explain.bind(explorer.queries);
  explorer.queries.explain = error => { reports.push(String(error)); explain(error); };
  let timer;
  try {
    await Promise.race([
      vscode.commands.executeCommand("eska.explorer.queryConstructor", draft.uri),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("constructor command did not return")), 12000); }),
    ]);
    assert.deepEqual(reports, []);
    const view = await until(() => explorer.queryDesigner.views.get(draft.uri.toString()), "constructor not opened");
    assert.equal(view.binding.core.model.text, baseline);
    await explorer.queryDesigner.receive(view, { revision: view.binding.core.model.revision, type: "cancel" });
    await until(() => vscode.window.activeTextEditor?.document.uri.toString() === draft.uri.toString(), "query draft not restored");
    assert.equal(vscode.window.activeTextEditor.document.getText(), baseline);
    assert.deepEqual(await fs.readFile(ownerUri.fsPath), disk, "opening and cancelling must not write the BSL file");
    await fs.writeFile(path.join(fixture.root, "host-result.json"), JSON.stringify({ passed: true, editor: vscode.version, constructor: "clean draft open/cancel; owner untouched" }));
  } finally {
    clearTimeout(timer);
    explorer.queries.explain = explain;
  }
};
