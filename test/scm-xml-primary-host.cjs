const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const vscode = require("vscode");
const { attachScm } = require("./scm-view-host.cjs");
const { until } = require("./webview-host.cjs");
const { connectWorkbench } = require("./query-constructor-dom.cjs");

exports.run = async () => {
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const source = fixture.descriptor;
  const original = await fs.readFile(source, "utf8");
  const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(key)));
  const git = (...args) => execFileSync("git", args, { cwd: fixture.root, env: gitEnv });
  const staged = original.replace("😀 Кириллица", "Staged metadata");
  const working = original.replace("😀 Кириллица", "Working-tree metadata");
  assert.notEqual(staged, original);
  await fs.writeFile(path.join(fixture.root, ".gitignore"), ".eska/\n.vscode/\nhost-result.json\n");
  git("init");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "Metadata");
  await fs.writeFile(source, staged);
  git("add", "--", source);
  await fs.writeFile(source, working);
  const index = git("show", ":" + path.relative(fixture.root, source).split(path.sep).join("/"));
  const command = (name, ...args) => vscode.commands.executeCommand(name, ...args);
  const config = vscode.workspace.getConfiguration("eska.explorer.scm");
  await config.update("mode", "vscode", vscode.ConfigurationTarget.Workspace);
  await vscode.workspace.getConfiguration("breadcrumbs").update("enabled", false, vscode.ConfigurationTarget.Workspace);
  const gitExtension = await vscode.extensions.getExtension("vscode.git").activate();
  await gitExtension.getAPI(1).openRepository(vscode.Uri.file(fixture.root));
  await vscode.extensions.all.find(item => item.packageJSON.name === "eska-explorer").activate();
  await command("eska.explorer.connect");
  await command("workbench.view.scm");
  await command("eska.explorer.scm.focus");
  await command("workbench.action.closeAuxiliaryBar");
  const ui = await attachScm();
  const workbench = await connectWorkbench(until);
  await ui.workbench(`(() => {
    for (const panel of document.querySelectorAll('.pane-header[aria-expanded=true]')) {
      const name = panel.querySelector('.title')?.textContent ?? "";
      if (name && !name.includes("ESKA")) panel.click();
    }
  })()`);
  const diff = () => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff
    ? vscode.window.tabGroups.activeTabGroup.activeTab.input : undefined;
  const sourceText = async uri => (await vscode.workspace.openTextDocument(uri)).getText().replace(/\r\n/g, "\n").replace(/^\uFEFF/, "");
  const mark = async group => {
    await until(() => ui.webview(`(() => {
      const row = [...document.querySelectorAll(".scm-row")].find(row => {
        const ctx = JSON.parse(row.dataset.vscodeContext);
        return ctx.eskaScmGroup === ${JSON.stringify(group)} && row.querySelector(".scm-row-target").title.includes("Товары");
      });
      if (!row) return false;
      row.querySelector(".scm-row-target").id = "test-" + ${JSON.stringify(group)};
      return true;
    })()`), "descriptor row " + group);
    return "#test-" + group;
  };
  const capture = async filename => {
    if (!process.env.ESKA_XML_SCREENSHOT_DIR) return;
    await fs.mkdir(process.env.ESKA_XML_SCREENSHOT_DIR, { recursive:true });
    await new Promise(resolve => setTimeout(resolve, 350));
    await workbench.screenshot(path.join(process.env.ESKA_XML_SCREENSHOT_DIR, filename));
  };
  try {
    const stagedTarget = await mark("index");
    await ui.webview(`document.querySelector(${JSON.stringify(stagedTarget)})?.click()`);
    const baseline = process.env.ESKA_XML_BASELINE === "1";
    if (baseline) {
      await until(diff, "ordinary XML diff before fix");
      assert.match(await sourceText(diff().modified), /Staged metadata/);
      await capture("before-xml.png");
    } else {
      const ru = vscode.env.language.startsWith("ru");
      const notice = ru ? "XML доступен в меню строки" : "XML is in the row menu";
      await until(() => ui.workbench(`[...document.querySelectorAll(".notification-list-item-message")].some(item => item.textContent.includes(${JSON.stringify(notice)}))`), "explanation instead of raw XML");
      assert.equal(diff(), undefined);
      assert.ok(!vscode.window.visibleTextEditors.some(editor => editor.document.uri.fsPath === source));
      await ui.workbench(`[...document.querySelectorAll(".notification-list-item")].find(item =>
        item.textContent.includes(${JSON.stringify(notice)}))?.querySelector(".codicon-chevron-down")?.click()`);
      await capture("after-xml.png");
      const ctx = await ui.webview("JSON.parse(document.querySelector('#test-index').closest('.scm-row').dataset.vscodeContext)");
      await command("eska.explorer.scm.diff", { ...ctx, webview: "eska.explorer.scm" });
      await until(diff, "explicit indexed XML");
      assert.match(await sourceText(diff().original), /Кириллица/);
      assert.match(await sourceText(diff().modified), /Staged metadata/);
      await command("workbench.action.closeActiveEditor");
      await command("notifications.clearAll");
      const work = await mark("working");
      await ui.webview(`document.querySelector(${JSON.stringify(work)})?.dispatchEvent(
        new KeyboardEvent("keydown", {key:"Enter", bubbles:true, cancelable:true}))`);
      await until(() => ui.workbench(`[...document.querySelectorAll(".notification-list-item-message")].some(item => item.textContent.includes(${JSON.stringify(notice)}))`), "keyboard XML guard");
      assert.equal(diff(), undefined);
      const target = await mark("working");
      await until(() => ui.webview(`document.querySelector(${JSON.stringify(target)})?.getAttribute("aria-disabled") !== "true"`), "working row ready");
      const workCtx = await ui.webview(`JSON.parse(document.querySelector(${JSON.stringify(target)}).closest('.scm-row').dataset.vscodeContext)`);
      await command("eska.explorer.scm.diff", { ...workCtx, webview: "eska.explorer.scm" });
      await until(diff, "explicit working XML");
      assert.match(await sourceText(diff().original), /Staged metadata/);
      assert.match(await sourceText(diff().modified), /Working-tree metadata/);
    }
    assert.equal(await fs.readFile(source, "utf8"), working);
    assert.deepEqual(git("show", ":" + path.relative(fixture.root, source).split(path.sep).join("/")), index);
    await fs.writeFile(path.join(fixture.root, "host-result.json"), JSON.stringify({ passed:true, baseline, vscode:vscode.version }));
  } finally { ui.close(); workbench.close(); }
};
