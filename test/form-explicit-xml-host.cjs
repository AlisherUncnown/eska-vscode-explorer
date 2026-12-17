const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { until, frame } = require("./webview-host.cjs");
const { showPropertyXmlMenu } = require("./form-xml-context-host.cjs");

exports.run = async () => {
  const { root, form } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const file = form.path;
  const before = await fs.readFile(file);
  const explorer = await vscode.extensions.all.find(ext => ext.packageJSON.name === "eska-explorer").activate();
  await vscode.commands.executeCommand("eska.explorer.connect");
  await vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar");
  await vscode.commands.executeCommand("eska.explorer.previewForm", vscode.Uri.file(file));
  const service = explorer.formPreview;
  let view;
  await until(() => (view = [...service.views.values()].find(item => item.phase === "ready" && item.frames.get("main")?.ready)), "visual form ready");
  const main = view.frames.get("main"), ui = await frame({ fixedFormArea: true, state: { title: main.panel.title } });
  const locale = vscode.env.language;
  const xmlTab = () => vscode.window.tabGroups.all.flatMap(group => group.tabs).some(tab => tab.input instanceof vscode.TabInputText && tab.input.uri.fsPath === file);
  const received = [], receive = service.receive.bind(service);
  service.receive = async (...args) => { received.push(args[2]); return receive(...args); };
  const locator = () => received.filter(message => message.type === "locate" || message.type === "source");
  const property = 'document.querySelector(".form-properties [data-property-namespace=\\"urn:vendor\\"][aria-keyshortcuts]")';
  const inspectErrors = async error => {
    const visible = await ui.evaluate("document.querySelector('.form-pane--properties')?.innerText").catch(() => undefined);
    const rows = await ui.evaluate("[...document.querySelectorAll('.form-properties tr')].map(e=>[e.getAttribute('aria-keyshortcuts'),e.dataset.propertyName,e.dataset.propertyNamespace,e.textContent]).slice(0,55)").catch(() => undefined);
    return new Error(JSON.stringify({ problem: error.message, visible, rows, received }));
  };
  try {
    assert.equal(xmlTab(), false, "direct form preview leaves XML closed");
    const input = view.snapshot.model.root.children.find(node => node.name === "Group").children.find(node => node.name === "Name");
    const key = `${input.identity.source}:current:${input.identity.key.value}`;
    await ui.evaluate(`document.getElementById(${JSON.stringify("form-row-" + key)}).click()`);
    await until(() => ui.evaluate(`!!(${property})`), "declared vendor property visible");
    await ui.evaluate(`(() => { const row = ${property}; row.focus();
      for (const key of ["Enter", "F12"]) row.dispatchEvent(new KeyboardEvent("keydown",{key,bubbles:true,cancelable:true}));
    })()`);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.deepEqual(locator(), []);
    assert.equal(xmlTab(), false);
    assert.ok(!await ui.evaluate("Array.from(document.querySelectorAll('.form-property-actions button')).some(el=>/XML/u.test(el.getAttribute('aria-label')||''))"));
    await ui.evaluate("document.querySelector('[data-edit-action=formMenu]').click()");
    assert.ok(!await ui.evaluate("document.querySelector('.form-action-menu [data-edit-action=source]')"));
    await ui.evaluate("document.querySelector('.form-action-menu').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");

    await showPropertyXmlMenu(ui, property, true);
    assert.deepEqual(locator(), []);
    assert.equal(xmlTab(), false);
    await ui.screenshot(`form-explicit-xml-context-${locale}.png`);
    await ui.evaluate("document.querySelector('.form-action-menu').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
    await showPropertyXmlMenu(ui, property);
    await ui.evaluate("document.querySelector('.form-action-menu [data-edit-action=locateProperty]').click()");
    await until(() => {
      const editor = vscode.window.activeTextEditor;
      return editor?.document.uri.fsPath === file && editor.document.getText(editor.selection) === '<Width xmlns="urn:vendor">false</Width>';
    }, "explicit action opens exactly the declared property span");
    assert.equal(locator().length, 1);
    main.panel.reveal();
    const handler = `(() => {
      const t = "NameChangedAfter";
      const link = Array.from(document.querySelectorAll(".form-handler")).find(el => el.textContent.trim() === t);
      if (link) return link;
      const field = Array.from(document.querySelectorAll(".form-properties input")).find(el => el.value === t);
      return field?.closest("td")?.querySelector("[data-edit-action=handler], .form-icon-button:not(.form-inline-reset)");
    })()`;
    await until(() => ui.evaluate(`!!(${handler})`), "BSL handler action remains available");
    await ui.evaluate(`(${handler}).click()`);
    await until(() => vscode.window.activeTextEditor?.document.uri.fsPath === form.module, "ordinary BSL handler link opens Module.bsl");
    assert.equal(locator().length, 1);
    assert.deepEqual(await fs.readFile(file), before, "navigation makes no writes");
  } catch (error) { throw await inspectErrors(error); }
  finally { service.receive = receive; ui.close(); }
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, suite: "form-explicit-xml",
    locale, noImplicitXml: true, exactProperty: true, explicitContextKeyboardAndMouse: true, bslShortcutPreserved: true }));
};
