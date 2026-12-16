const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { frame, until } = require('./webview-host.cjs');
const dom = (ui, fn, ...args) => ui.evaluate('(' + fn.toString() + ')(...' + JSON.stringify(args) + ')');
const click = (ui, selector) => dom(ui, selector => { const button = document.querySelector(selector); if (!button || button.disabled) return false; button.click(); return true; }, selector);

exports.run = async () => {
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE), root = process.env.ESKA_PERF_PROJECT;
  assert.ok(root && path.basename(root).startsWith('attribute-rename-'), 'only a dedicated test project is permitted');
  const file = path.join(root, 'Documents/ВыдачаЗайма/Forms/ФормаДокумента/Ext/Form.xml');
  const original = await fs.readFile(file, 'utf8');
  const initial = original.replace('</Attributes>', '<Attribute name="RenameProbe" id="190001"><Type><v8:Type xmlns:xs="http://www.w3.org/2001/XMLSchema">xs:string</v8:Type></Type></Attribute></Attributes>')
    .replace('<ChildItems>', '<ChildItems><InputField name="RenameProbeField" id="190001"><DataPath>RenameProbe</DataPath></InputField>');
  assert.notEqual(initial, original);
  await fs.writeFile(file, initial);
  const modulePath = path.join(path.dirname(file), 'Form/Module.bsl'), moduleBefore = await fs.readFile(modulePath);
  const extension = vscode.extensions.all.find(item => item.packageJSON.name === 'eska-explorer');
  const explorer = await extension.activate();
  await vscode.commands.executeCommand('eska.explorer.connect');
  await vscode.commands.executeCommand('workbench.action.closeSidebar');
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(file)), { preview: false });
  await vscode.commands.executeCommand('eska.explorer.previewForm');
  let view;
  await until(() => { view = [...explorer.formPreview.views.values()].find(item => item.path === file); return !!view?.editor?.schema?.writable; }, 'real loan form editable');
  const main = view.frames.get('main');
  const ui = await frame({ state: { title: main.panel.title } });
  const results = [];
  async function begin(name, next) {
    main.panel.reveal();
    await until(() => view.phase === 'ready' && explorer.formPreview.canEdit(view), 'form edit ready');
    await until(() => dom(ui, () => !!document.querySelector('[data-edit-action=addDefinition]')), 'authoring state published');
    await until(() => dom(ui, name => {
      const row = document.querySelector('[data-form-data-path="' + name + '"]');
      if (!row) return false;
      const box = row.getBoundingClientRect(); row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: box.x + 10, clientY: box.y + 10 })); return true;
    }, name), 'attribute row ' + name);
    await until(() => click(ui, '[data-edit-action=renameAttribute]'), 'rename context action');
    await until(() => dom(ui, next => {
      const input = document.querySelector('dialog input[type=text]'); if (!input) return false;
      input.value = next; input.dispatchEvent(new Event('input', { bubbles: true })); return true;
    }, next), 'rename draft name');
    assert.ok(await click(ui, 'dialog button[type=submit]'));
  }
  const review = () => frame({ selector: '#source:not([hidden])', state: {} });
  async function confirm(panel) {
    await until(() => click(panel, '#accept'), 'explicit rename confirmation');
    panel.close();
  }
  try {
    await begin('RenameProbe', 'RenameProbeChanged');
    let panel = await review();
    assert.ok(!vscode.window.tabGroups.all.some(group => group.tabs.some(tab => tab.input instanceof vscode.TabInputTextDiff)));
    await until(() => click(panel, '#source'), 'explicit XML comparison');
    await until(() => vscode.window.tabGroups.all.some(group => group.tabs.some(tab => tab.input instanceof vscode.TabInputTextDiff)), 'exact XML diff visible');
    assert.equal(await fs.readFile(file, 'utf8'), initial);
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    panel.close();
    await confirm(await review());
    await until(async () => (await fs.readFile(file, 'utf8')).includes('<DataPath>RenameProbeChanged</DataPath>'), 'DataPath saved');
    await view.editor.pending;
    const changed = await fs.readFile(file, 'utf8');
    if (process.env.ESKA_RENAME_SAVED_XML) await fs.writeFile(process.env.ESKA_RENAME_SAVED_XML, changed);
    assert.equal(changed, initial.replace('name="RenameProbe"', 'name="RenameProbeChanged"').replace('<DataPath>RenameProbe</DataPath>', '<DataPath>RenameProbeChanged</DataPath>'));
    main.panel.reveal();
    await until(() => dom(ui, () => !document.querySelector('dialog[open]')), 'rename dialog completed');
    await until(() => click(ui, '[data-edit-action=undo]'), 'Undo action');
    await until(async () => await fs.readFile(file, 'utf8') === initial, 'Undo restores exact bytes');
    await view.editor.pending;
    results.push({ scenario: 'rename-preview-apply-undo', passed: true });
    await begin('СостояниеДокумента', 'СостояниеДокументаНовое');
    await until(() => dom(ui, () => !!document.querySelector('dialog [role=alert] p')), 'BSL usage blocks rename');
    assert.equal(await fs.readFile(file, 'utf8'), initial);
    assert.ok(await dom(ui, () => document.querySelector('dialog [role=alert] ul')?.textContent.includes('Module.bsl')));
    await dom(ui, () => [...document.querySelectorAll('dialog button')].at(-1).click());
    results.push({ scenario: 'real-bsl-reference-block', passed: true });
    await until(() => dom(ui, () => !document.querySelector('dialog[open]')), 'reference dialog closed');
    await begin('RenameProbe', 'RenameProbeConflict');
    panel = await review();
    await until(() => panel.evaluate("!document.getElementById('accept').disabled"), 'review pending');
    const external = initial + '<!-- external rename test -->';
    await fs.writeFile(file, external);
    await confirm(panel);
    await until(() => dom(ui, () => !!document.querySelector('dialog [role=alert] p')), 'conflict reported');
    assert.equal(await fs.readFile(file, 'utf8'), external);
    assert.deepEqual(await fs.readFile(modulePath), moduleBefore);
    results.push({ scenario: 'external-change-conflict', passed: true });
    await fs.writeFile(path.join(fixture.root, 'host-result.json'), JSON.stringify({ passed: true, locale: vscode.env.language, results }));
  } catch (error) {
    await fs.writeFile(path.join(fixture.root, 'host-result.json'), JSON.stringify({ passed: false, error: String(error.stack), status: view.editor.status, results }));
    throw error;
  } finally { ui.close(); main.panel.dispose(); await fs.writeFile(file, original); }
};
