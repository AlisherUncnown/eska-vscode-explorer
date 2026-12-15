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
  const launched = Number(process.env.ESKA_HOST_LAUNCHED_MS);
  const suiteStarted = Date.now();
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const ownerUri = vscode.Uri.file(fixture.module);
  const disk = await fs.readFile(ownerUri.fsPath);
  const extension = vscode.extensions.getExtension("1c-tooling.eska-explorer");
  const explorer = await extension.activate();
  await until(() => explorer.tree && explorer.connection.state.kind === "ready", "project not ready");
  const startup = { toSuiteMs: suiteStarted - launched, toProjectMs: Date.now() - launched };
  const samples = [];
  const rounds = process.env.ESKA_EDITOR_PERF === "1" ? 9 : 1;
  for (let round = 0; round < rounds; round++) {
    const sourceStarted = performance.now();
    const owner = await vscode.window.showTextDocument(ownerUri);
    const start = owner.document.positionAt(owner.document.getText().indexOf("SELECT ") + 3);
    owner.selection = new vscode.Selection(start, start);
    await vscode.commands.executeCommand("eska.explorer.editBslQuery");
    const draft = await until(() => vscode.window.activeTextEditor?.document.uri.scheme === "eska-query"
      && vscode.window.activeTextEditor.document, "query draft missing");
    const draftReady = performance.now();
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
      const constructorReady = performance.now();
      await explorer.queryDesigner.receive(view, { revision: view.binding.core.model.revision, type: "cancel" });
      await until(() => vscode.window.activeTextEditor?.document.uri.toString() === draft.uri.toString(), "query draft not restored");
      assert.equal(vscode.window.activeTextEditor.document.getText(), baseline);
      assert.deepEqual(await fs.readFile(ownerUri.fsPath), disk, "opening and cancelling must not write the BSL file");
      samples.push({ sourceToDraftMs: draftReady - sourceStarted, constructorMs: constructorReady - draftReady, cancelMs: performance.now() - constructorReady });
      if (round + 1 < rounds) {
        const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
        assert.ok(tab?.input instanceof vscode.TabInputText && tab.input.uri.toString() === draft.uri.toString());
        assert.equal(tab.isDirty, false);
        assert.equal(await vscode.window.tabGroups.close(tab, true), true);
      }
    } finally {
      clearTimeout(timer);
      explorer.queries.explain = explain;
    }
  }
  await fs.writeFile(path.join(fixture.root, "host-result.json"), JSON.stringify({
    passed: true, editor: vscode.version, constructor: "clean draft open/cancel; owner untouched",
    startup, samples, extensionHostRssMiB: process.memoryUsage.rss() / 1048576,
  }));
};
