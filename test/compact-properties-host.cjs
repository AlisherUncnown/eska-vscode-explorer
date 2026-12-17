const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { until, frame } = require("./webview-host.cjs");
const { connectWorkbench } = require("./query-constructor-dom.cjs");

exports.run = async () => {
  const {root, source} = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const descriptor = path.join(source,"Catalogs","Покупатели.xml");
  const original = await fs.readFile(descriptor, "utf8"), previous = "😀 Кириллица";
  const ru = vscode.env.language.startsWith("ru"), baseline = process.env.ESKA_COMPACT_BASELINE === "1";
  const t = (a,b) => ru ? a : b;
  const capture = process.env.ESKA_COMPACT_PROPERTIES_CAPTURES;
  const extension = vscode.extensions.getExtension("1c-tooling.eska-explorer");
  const explorer = await extension.activate();
  await vscode.commands.executeCommand("eska.explorer.connect");
  const [project] = (await explorer.getChildren()).filter(entry => entry.node);
  const collection = (await explorer.getChildren(project)).find(entry => entry.node?.id.collection?.metadataKind === "catalog");
  const catalog = (await explorer.getChildren(collection)).find(entry => entry.node?.label.text === "Покупатели");
  assert.ok(catalog, "catalog in Explorer tree");
  await vscode.commands.executeCommand("eska.explorer.properties", catalog);
  await vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar");
  const workbench = await connectWorkbench(until);
  await workbench.focus();
  let ui;
  const input = 'textarea.property-input';
  const save = '.comment-actions button:first-child';
  const cancel = '.comment-actions button:last-child';
  const read = () => fs.readFile(descriptor, "utf8");
  try {
    ui = await frame({ selector: "#items" });
    await until(() => ui.evaluate('document.querySelector("#title")?.textContent === "Покупатели" && document.querySelectorAll(".property").length >= 2'), "catalog properties visible");
    assert.equal(await ui.evaluate('!!document.querySelector(".property-input")'), false, "locked card has no edit controls");
    if (!baseline) {
      assert.equal(await ui.evaluate(`(() => {
        const refresh = document.querySelector("#refresh"), icon = getComputedStyle(refresh, "::before");
        return !refresh.textContent.trim() && refresh.title === refresh.getAttribute("aria-label") && refresh.title.length > 0 && icon.clipPath.startsWith("path(")
          && icon.backgroundColor === getComputedStyle(refresh).color && icon.width === "14px"
          && document.querySelector("#undo").hidden && document.querySelector("#redo").hidden;
      })()`), true, "Refresh has a theme-aware icon; locked history stays invisible");
    }
    assert.equal(vscode.window.visibleTextEditors.some(editor => editor.document.uri.fsPath === descriptor), false, "Properties command opens its card, not XML");
    await ui.evaluate('document.querySelector("#read-only").click()');
    await until(() => ui.evaluate(`!!document.querySelector(${JSON.stringify(input)})`), "comment input advertised");
    if (!baseline) {
      assert.equal(await ui.evaluate(`(() => {
        const undo=document.querySelector("#undo"), redo=document.querySelector("#redo");
        const l=getComputedStyle(undo,"::before"), r=getComputedStyle(redo,"::before"), refresh=getComputedStyle(document.querySelector("#refresh"),"::before");
        return undo.disabled && redo.disabled && !undo.hidden && !redo.hidden
          && [undo,redo].every(b=>!b.textContent.trim() && b.title === b.getAttribute("aria-label") && b.title.length > 0 && b.offsetWidth >= 28)
          && l.width===refresh.width && l.height===refresh.height && l.verticalAlign===refresh.verticalAlign
          && l.clipPath===r.clipPath && l.clipPath!==refresh.clipPath && r.transform!==l.transform;
      })()`), true, "localized disabled Undo/Redo share optical size and mirror directions");
    }
    const text = t("Удобное примечание", "Clear note");
    async function draft() {
      await ui.evaluate(`(() => {const e=document.querySelector('${input}');e.focus();e.select()})()`);
      await ui.typeText(text);
      await until(() => ui.evaluate(`document.querySelector('${input}').value === ${JSON.stringify(text)}`), "typed draft");
    }
    await draft();
    if (capture) {
      await fs.mkdir(capture,{recursive:true});
      await new Promise(resolve=>setTimeout(resolve,300));
      await workbench.screenshot(path.join(capture, baseline ? "properties-before.png" : "properties-after.png"));
    }
    if (!baseline) {
      assert.equal(await ui.evaluate(`(() => {
        const input=document.querySelector('${input}'), actions=document.querySelector('.comment-actions');
        const i=input.getBoundingClientRect(), a=actions.getBoundingClientRect(), tool=document.querySelector('.toolbar').getBoundingClientRect();
        return a.top>=i.bottom && Math.abs((a.left+a.right-i.left-i.right)/2)<2 && tool.bottom<=i.top
          && document.documentElement.scrollWidth <= innerWidth;
      })()`),true,"visible actions are centred under the comment without clip/scroll collision");
      assert.equal(await ui.evaluate(`document.querySelector('${save}').textContent`), t("Применить","Apply"));
      await workbench.key("Tab","Tab",9);
      assert.equal(await ui.evaluate(`document.activeElement===document.querySelector('${save}')`),true,"Tab reaches Apply without writing");
      assert.equal(await read(),original,"focus change doesn't write");
      await ui.evaluate(`globalThis.cancelledControl=document.querySelector('${input}');document.querySelector('${cancel}').click()`);
      await until(() => ui.evaluate(`document.querySelector('${input}') !== globalThis.cancelledControl && document.querySelector('${input}').value === ${JSON.stringify(previous)} && document.querySelector('${save}').hidden`), "cancel resets only draft");
      assert.equal(await read(),original,"Cancel byte-exact");
      await draft();
      await ui.evaluate(`globalThis.cancelledControl=document.querySelector('${input}')`);
      await workbench.key("Escape","Escape",27);
      await until(() => ui.evaluate(`document.querySelector('${input}') !== globalThis.cancelledControl && document.querySelector('${input}').value === ${JSON.stringify(previous)}`), "Escape resets draft");
      assert.equal(await read(), original, "Escape byte-exact");
      await draft();
      await ui.evaluate(`document.querySelector('${save}').click()`);
      await until(async () => await read() === original.replace(previous,text), "Apply edits exact comment only");
      await until(() => ui.evaluate('!document.querySelector("#undo").disabled'), "Undo enabled after Apply");
      await ui.evaluate('document.querySelector("#undo").click()');
      await until(async () => await read() === original, "Undo byte-exact");
      await until(() => ui.evaluate('!document.querySelector("#redo").disabled'), "Redo enabled after Undo");
      if (capture) await workbench.screenshot(path.join(capture, "properties-history.png"));
      await ui.evaluate('document.querySelector("#redo").click()');
      await until(async () => await read() === original.replace(previous,text), "Redo restores exact comment edit");
      await until(() => ui.evaluate('!document.querySelector("#undo").disabled'), "Undo enabled after Redo");
      await ui.evaluate('document.querySelector("#undo").click()');
      await until(async () => await read() === original, "second Undo byte-exact");
    }
    await fs.writeFile(path.join(root,"host-result.json"), JSON.stringify({passed:true,suite:"compact-properties",baseline,locale:vscode.env.language,vscode:vscode.version}));
  } finally {ui?.close();workbench.close();}
};
