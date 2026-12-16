const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { snapshot } = require("./external-spreadsheet-cell-host.cjs");
const { until } = require("./webview-host.cjs");
const { connect, connectWorkbench } = require("./query-constructor-dom.cjs");

exports.run = async () => {
  const { root, styleComposition } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const first = styleComposition.members.first.source;
  const relative = "Styles/F_ReportStyle/Ext/Style.xml";
  const before = await snapshot(first);
  const baseBefore = await snapshot(styleComposition.members.base.source);
  const secondBefore = await snapshot(styleComposition.members.second.source);
  const source = before[relative].toString("utf8");
  const colorSpan = /(<Item name="StyleItem\.F_ProbeColor">\s*<Color>)#FF00FF(<\/Color>)/;
  assert.match(source, colorSpan);
  const expected = { ...before, [relative]: Buffer.from(source.replace(colorSpan, "$1#1379CA$2")) };
  const extension = vscode.extensions.all.find(item => item.packageJSON.name === "eska-explorer");
  await extension.activate();
  const ru = vscode.env.language.startsWith("ru");
  const t = (ruText, enText) => ru ? ruText : enText;
  const narrowLight = process.env.ESKA_STYLE_NARROW_LIGHT === "1";
  if (narrowLight) await vscode.workspace.getConfiguration("workbench").update("colorTheme", "Default Light Modern", vscode.ConfigurationTarget.Global);
  const descriptor = path.join(first, "Styles/F_ReportStyle.xml");
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(descriptor));
  await vscode.commands.executeCommand("eska.explorer.revealActiveFile");
  await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
  await vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar");
  await vscode.commands.executeCommand("workbench.action.closePanel");
  const workbench = await connectWorkbench(until);
  await workbench.focus();
  let ui;
  const captures = process.env.ESKA_STYLE_SCREENSHOTS;
  async function capture(name) {
    if (!captures) return;
    await fs.mkdir(captures, { recursive: true });
    await new Promise(resolve => setTimeout(resolve, 300));
    await workbench.screenshot(path.join(captures, name + ".png"));
  }
  async function position(selector, text) {
    let point;
    await until(async () => !!(point = await workbench.evaluate(`(() => {
      const row = Array.from(document.querySelectorAll(${JSON.stringify(selector)}))
        .find(el => el.getClientRects().length && el.textContent.trim() === ${JSON.stringify(text)});
      if (!row) return null;
      const r = row.getBoundingClientRect(), x = r.left + r.width / 2;
      for (let y = r.top + 2; y < r.bottom - 1; y += 3)
        if (row.contains(document.elementFromPoint(x, y))) return {x, y};
      row.scrollIntoView({ block: "center" }); return null;
    })()`)), "visible " + text);
    return point;
  }
  async function clickWorkbench(selector, text, button) {
    const { x, y } = await position(selector, text);
    await workbench.movePointer(x, y);
    await workbench.click(x, y, button);
  }
  const row = '.monaco-list-row[aria-label^="F_ReportStyle."] .label-name';
  const readText = selector => ui.evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent?.trim()`);
  const clickUi = selector => ui.evaluate(`document.querySelector(${JSON.stringify(selector)})?.click()`);
  async function openRgb() {
    await clickUi('.row-action[aria-label$="StyleItem.F_ProbeColor"]');
    await until(() => ui.evaluate('document.activeElement?.id === "style-hex"'), "HEX focused for keyboard");
    assert.equal(await ui.evaluate('document.getElementById("style-hex").value'), "#FF00FF");
    await workbench.typeText("#1379CA");
    await until(() => ui.evaluate('document.querySelector("#style-hex")?.value === "#1379CA"'), "draft received keyboard input");
    await until(() => ui.evaluate('document.querySelector(".actions button[type=submit]")?.disabled === false'), "valid draft");
  }
  try {
    await clickWorkbench(row, "F_ReportStyle");
    ui = await connect(until, ".style-pane");
    await until(() => ui.evaluate('document.querySelector(".style-pane")?.getAttribute("aria-busy") === "false"'), "styles loaded");
    assert.equal(await readText(".style-pane h1"), "F_ReportStyle");
    assert.equal(await ui.evaluate('document.querySelectorAll(".row-action").length'), 1, "only owned literal RGB can be edited");
    assert.equal(await ui.evaluate('Array.from(document.querySelectorAll(".row-button")).some(r=>r.textContent.includes("F_ProbeFont") && !r.classList.contains("row-action"))'), true);
    assert.ok(!vscode.window.visibleTextEditors.some(editor => editor.document.uri.fsPath === descriptor), "ordinary click must not reopen XML");
    await clickUi('.row-button[data-row="StyleItem.F_ProbeFont"]');
    await until(async () => await readText(".inspector h2") === "F_ProbeFont", "select and inspect a read-only item");
    assert.equal(await readText(".entry-status"), t("Только просмотр", "Read-only"));
    assert.equal(await ui.evaluate('!!document.querySelector(".draft")'), false);
    await capture("01-style-layout");
    await openRgb();
    if (narrowLight) {
      await until(() => ui.evaluate('document.body.classList.contains("vscode-light")'), "light theme applied");
      assert.deepEqual(await ui.evaluate(`(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect();
        const current = rect(".draft .swatch-large"), next = rect(".draft .color-pick");
        return [rect(".inspector").top >= rect(".elements").bottom,
          document.documentElement.scrollWidth <= window.innerWidth, current.width === next.width, current.height === next.height];
      })()`), [true, true, true, true], "narrow layout stacks, stays within bounds and has equal swatches");
    }
    await capture("02-style-draft");
    assert.deepEqual(await snapshot(first), before, "typing does not write");
    await clickUi(".actions .secondary");
    await until(() => ui.evaluate('!document.querySelector(".draft")'), "draft cancelled");
    assert.deepEqual(await snapshot(first), before, "cancel left XML byte identical");
    await openRgb();
    assert.equal(await readText(".actions .primary"), t("Применить", "Apply"));
    assert.deepEqual(await snapshot(first), before, "draft comparison left XML byte identical");
    await clickUi(".actions .primary");
    await until(async () => (await fs.readFile(path.join(first, relative))).equals(expected[relative]), "reviewed RGB is persisted");
    await until(async () => await readText(".notice") === t("Переопределение сохранено.", "Override saved."), "confirmed save");
    assert.deepEqual(await snapshot(first), expected);
    assert.deepEqual(await snapshot(styleComposition.members.base.source), baseBefore);
    assert.deepEqual(await snapshot(styleComposition.members.second.source), secondBefore);
    assert.ok(!vscode.window.visibleTextEditors.some(editor => editor.document.uri.fsPath === descriptor), "apply leaves the XML editor closed");

    await clickWorkbench(row, "F_ReportStyle", "right");
    const xmlCaption = t("Открыть XML", "Open XML");
    const xml = await position(".context-view .action-label", xmlCaption);
    await workbench.movePointer(xml.x, xml.y);
    await capture("04-style-context-xml");
    await workbench.key("Enter", "Enter", 13);
    await until(() => vscode.window.activeTextEditor?.document.uri.fsPath === descriptor, "explicit Open XML context action");
  } catch (error) {
    const visible = await workbench.evaluate(`Array.from(document.querySelectorAll('.monaco-list-row,.context-view .action-label'))
      .filter(el => el.getClientRects().length).slice(0,40).map(el => [el.innerText,el.getAttribute('aria-label')])`);
    const frame = ui ? await ui.evaluate("document.body.innerText").catch(() => undefined) : undefined;
    throw new Error(JSON.stringify({ problem: error.message, frame, visible }));
  } finally { ui?.close(); workbench.close(); }
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, suite: "style-color-override",
    profile: "own extension style RGB, XML 2.20; click opens UI, explicit context opens XML, draft/cancel/preview do not write, apply updates one RGB literal", vscode: vscode.version }));
};
