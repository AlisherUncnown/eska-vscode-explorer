const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { find, snapshot } = require("./external-spreadsheet-cell-host.cjs");
const { until, frame } = require("./webview-host.cjs");
const { connectWorkbench } = require("./query-constructor-dom.cjs");

exports.run = async () => {
  const { root, styleComposition } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const source = styleComposition.members.first.source;
  const ownFile = "StyleItems/F_ProbeFont.xml";
  const xmlPath = path.join(source, ownFile);
  const before = await snapshot(source);
  const expected = { ...before, [ownFile]: Buffer.from(before[ownFile].toString().replace('height="16"', 'height="18.5"')) };
  assert.notDeepEqual(before[ownFile], expected[ownFile]);
  const extension = vscode.extensions.all.find(item => item.packageJSON.name === "eska-explorer");
  const explorer = await extension.activate();
  assert.ok(explorer, "run in the installed Extension Test Host");
  let entry;
  await until(async () => (entry = await find(explorer, "style-item:F_ProbeFont")), "style item in real fixture");
  const open = explorer.getTreeItem(entry).command;
  assert.ok(open);
  await vscode.commands.executeCommand(open.command, ...open.arguments);
  await vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar");
  await vscode.commands.executeCommand("workbench.action.closePanel");
  const workbench = await connectWorkbench(until);
  await workbench.focus();
  const ru = vscode.env.language.startsWith("ru");
  let ui;
  try {
    ui = await frame({ selector: "#items .property h2" });
    const q = '[data-style-font-height]';
    const click = selector => ui.evaluate(`document.querySelector(${JSON.stringify(selector)})?.click()`);
    const value = () => ui.evaluate(`document.querySelector(${JSON.stringify(q)})?.value`);
    const edit = async text => {
      await ui.evaluate(`(() => {const input=document.querySelector(${JSON.stringify(q)});input.focus();input.select()})()`);
      await workbench.typeText(text);
      await until(async () => await value() === text, "font height draft entered");
    };
    assert.ok(!vscode.window.visibleTextEditors.some(editor => editor.document.uri.fsPath === xmlPath), "ordinary click opened Properties, not XML");
    await until(() => ui.evaluate('!document.querySelector("#read-only").disabled'), "property card ready");
    await click("#read-only");
    await until(async () => await value() === "16", "own font descriptor advertises its height");
    assert.equal(await ui.evaluate(`document.querySelector("${q}").closest(".property").querySelector("h2").textContent`), ru ? "Размер шрифта" : "Font size");
    assert.equal(await ui.evaluate(`document.querySelector("${q}").inputMode`), "decimal");
    assert.match(await ui.evaluate(`document.querySelector("${q}").closest(".property").querySelector(".property-constraint").textContent`), ru ? /пт/ : /pt/);

    const draft = ru ? "18,5" : "18.5";
    await edit(draft);
    await ui.evaluate(`document.querySelector("${q}").blur()`);
    assert.deepEqual(await snapshot(source), before, "typing and blur do not write");
    await ui.evaluate(`document.querySelector("${q}").dataset.beforeCancel = "yes"`);
    await click(".font-height-cancel");
    await until(async () => await value() === "16" && await ui.evaluate(`!document.querySelector("${q}").hasAttribute("data-before-cancel")`),
      "cancel resets the value and re-renders from the host");
    assert.deepEqual(await snapshot(source), before, "cancel did not write");
    await edit(draft);
    if (process.env.ESKA_STYLE_FONT_SCREENSHOT) {
      await workbench.screenshot(process.env.ESKA_STYLE_FONT_SCREENSHOT);
    }
    await click(".style-font-height-row .draft-save:not(.font-height-cancel)");
    await until(async () => (await fs.readFile(xmlPath)).equals(expected[ownFile]), "canonical decimal saved in source");
    assert.deepEqual(await snapshot(source), expected, "only the single font height changed");
    await until(() => ui.evaluate('!document.getElementById("undo").disabled'), "undo available");
    await click("#undo");
    await until(async () => (await fs.readFile(xmlPath)).equals(before[ownFile]), "undo restores descriptor");
    await until(async () => await value() === "16", "undo shows restored height");
    assert.deepEqual(await snapshot(source), before, "undo is byte exact");
    assert.ok(!vscode.window.visibleTextEditors.some(editor => editor.document.uri.fsPath === xmlPath), "apply/undo kept XML closed");

    await ui.evaluate(`(() => {const row = document.querySelector("${q}").closest(".property"); const p = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent("contextmenu", {bubbles:true,cancelable:true,clientX:p.left+20,clientY:p.top+20}));})()`);
    const xmlAction = ru ? "Открыть XML" : "Open XML";
    await until(async () => await ui.evaluate('document.querySelector("[role=menuitem]")?.textContent') === xmlAction, "explicit XML action available");
    await click('[role="menuitem"]');
    await until(() => vscode.window.activeTextEditor?.document.uri.fsPath === xmlPath, "explicit context action opens XML");
  } catch (error) {
    if (process.env.ESKA_STYLE_FONT_SCREENSHOT) await workbench.screenshot(process.env.ESKA_STYLE_FONT_SCREENSHOT + ".failure.png");
    const rows = await workbench.evaluate(`Array.from(document.querySelectorAll(".monaco-list-row"))
      .filter(el => el.getClientRects().length).slice(0, 60).map(el => [el.innerText, el.getAttribute("aria-label")])`);
    const content = ui ? await ui.evaluate("document.body.innerText") : "";
    throw new Error(JSON.stringify({ problem: error.message, rows, content }));
  } finally { ui?.close(); workbench.close(); }
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, suite: "style-font-height",
    profile: "own extension style font descriptor, XML 2.20: decimal input, explicit apply, byte-exact cancel and undo, XML only by deliberate action" }));
};
