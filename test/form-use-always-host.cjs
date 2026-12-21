const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { frame, until } = require('./webview-host.cjs');

exports.run = async () => {
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const catalog = process.env.ESKA_USE_ALWAYS_CATALOG === '1';
  const column = process.env.ESKA_USE_ALWAYS_COLUMN === '1';
  const list = process.env.ESKA_USE_ALWAYS_LIST === '1';
  const manual = process.env.ESKA_USE_ALWAYS_MANUAL_LIST === '1';
  const win854 = process.env.ESKA_USE_ALWAYS_WIN854 === '1';
  const attribute = win854 && !catalog && !column ? 'CustomerName' : manual
    ? (catalog ? 'СкрытоеОписаниеКлиента' : 'СкрытаяСсылкаНаКлиента')
    : (column || (catalog && list)) ? 'Описание' : catalog ? 'КодПроверки' : 'Клиент';
  const field = list ? 'Список.' + attribute : column ? 'Объект.Строки.' + attribute : 'Объект.' + attribute;
  const file = path.join(fixture.source, win854 && !catalog && !column ? 'Documents/Order/Forms/ExtraView/Ext/Form.xml' : catalog
    ? (list ? 'Catalogs/Клиенты/Forms/СписокКлиентов/Ext/Form.xml'
      : 'Catalogs/Клиенты/Forms/ПроверкаКлиента/Ext/Form.xml')
    : list ? 'Documents/Заявка/Forms/СписокЗаявок/Ext/Form.xml'
      : 'Documents/Заявка/Forms/ФормаЗаявки/Ext/Form.xml');
  const caption = vscode.env.language.startsWith('ru') ? 'Использовать всегда' : 'Always use';
  const before = await fs.readFile(file, 'utf8');
  assert.ok(!before.includes('<Field>' + field + '</Field>'));
  const app = await vscode.extensions.all.find(e => e.packageJSON.name === 'eska-explorer').activate();
  await vscode.commands.executeCommand('eska.explorer.connect');
  await vscode.commands.executeCommand('workbench.action.closeSidebar');
  await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
  await vscode.commands.executeCommand('eska.explorer.previewForm', vscode.Uri.file(file));
  let view;
  await until(() => view = [...app.formPreview.views.values()].find(item => item.path === file && item.editor?.schema?.writable),
    'native form and writable editor');
  const host = view.frames.get('main');
  const ui = await frame({state:{title:host.panel.title}});
  const old = process.env.ESKA_USE_ALWAYS_BEFORE === '1';
  const click = selector => ui.evaluate('(() => {const el = document.querySelector(' + JSON.stringify(selector) + ');if (!el || el.disabled) return false;el.click();return true;})()');
  const row = '[data-form-data-path=' + JSON.stringify(field) + ']';
  const root = '[data-form-data-path=' + JSON.stringify(list ? 'Список' : 'Объект') + ']';
  const control = '[data-use-always=' + JSON.stringify(field) + ']';
  const checked = () => ui.evaluate('document.querySelector(' + JSON.stringify(control + ' input') + ')?.checked');
  try {
    await until(() => ui.evaluate('!!document.querySelector(' + JSON.stringify(root) + ')'), 'form main data row');
    if (await ui.evaluate('document.querySelector(' + JSON.stringify(root) + ')?.getAttribute("aria-expanded")==="false"'))
      assert.ok(await click(root + ' .form-tree-expander'));
    if (column) {
      const section = '[data-form-data-path="Объект.Строки"]';
      await until(() => ui.evaluate('!!document.querySelector(' + JSON.stringify(section) + ')'), 'tabular section data row');
      if (await ui.evaluate('document.querySelector(' + JSON.stringify(section) + ')?.getAttribute("aria-expanded")==="false"'))
        assert.ok(await click(section + ' .form-tree-expander'));
    }
    if (manual && old) {
      assert.equal(await ui.evaluate('!!document.querySelector(' + JSON.stringify(row) + ')'), false);
      if (process.env.ESKA_USE_ALWAYS_SCREENSHOT) await ui.screenshot(process.env.ESKA_USE_ALWAYS_SCREENSHOT);
      assert.equal(await fs.readFile(file, 'utf8'), before);
      const receipt = {passed:true, old, addDefault:false, locale:vscode.env.language, path:field};
      await fs.writeFile(path.join(fixture.root, "host-result.json"), JSON.stringify(receipt));
      console.log(JSON.stringify(receipt));
      return;
    }
    await until(() => click(row), 'open unbound custom attribute');
    await ui.evaluate('document.querySelector(' + JSON.stringify(row) + ')?.scrollIntoView({block: "nearest"})');
    await until(() => ui.evaluate('document.querySelector(".form-property-context h3")?.textContent.includes(' + JSON.stringify(attribute) + ')'), 'selected custom attribute');
    const addDefault = process.env.ESKA_USE_ALWAYS_DEFAULT === '1';
    if (addDefault) {
      await until(async () => await checked() === true, 'unbound field uses the native default');
      const open = () => ui.evaluate('(() => { const el = document.querySelector(' + JSON.stringify(row) +
        '); if (!el) return false; const r = el.getBoundingClientRect();' +
        'el.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true,clientX:r.x+10,clientY:r.y+10})); return true; })()');
      await until(open, 'open data field context');
      await until(() => click('[data-edit-action=placeAttribute]'), 'add field from data');
      await until(() => click('dialog footer button[type=submit]'), 'apply form field addition');
      await until(async () => {
        const bytes = await fs.readFile(file, 'utf8');
        return bytes.includes('<DataPath>' + field + '</DataPath>') && !bytes.includes('<Field>' + field + '</Field>');
      }, 'first binding preserves native Always use default');
      await until(() => ui.evaluate("!document.querySelector('dialog[open]')"), "form field dialog closed");
      await until(() => click(row), 'reselect newly added data field');
      await until(async () => await checked() === true, 'flag is on automatically');
    } else if (old) {
      assert.equal(await ui.evaluate('!!document.querySelector(' + JSON.stringify(control) + ')'), false);
    } else {
      await until(async () => await checked() === !list, 'flag uses the native default');
      assert.equal((await ui.evaluate('document.querySelector(' + JSON.stringify(control + ' label') + ').textContent')).trim(), caption);
      if ((column || list) && process.env.ESKA_USE_ALWAYS_SCREENSHOT) await ui.screenshot(process.env.ESKA_USE_ALWAYS_SCREENSHOT);
      assert.ok(await click(control + ' input'));
      assert.equal(await checked(), list);
      assert.equal(await fs.readFile(file, 'utf8'), before, 'draft is local');
      assert.ok(await click(control + ' [data-action=cancel]'));
      assert.equal(await checked(), !list);
      assert.equal(await fs.readFile(file, 'utf8'), before);
      assert.ok(await click(control + ' input'));
      assert.ok(await click(control + ' [data-action=apply]'));
      const excluded = '<UseAlways><Field>' + field + '</Field></UseAlways>';
      await until(async () => (await fs.readFile(file, 'utf8')).includes(excluded), 'native membership persisted');
      assert.equal((await fs.readFile(file, 'utf8')).replace(excluded, ''), before);
      await until(async () => await checked() === list && await ui.evaluate('document.querySelector(' + JSON.stringify(control + ' input') + ')?.disabled === false'), 'toggled flag remains interactive after refresh');
      if ((manual || (win854 && !column)) && process.env.ESKA_USE_ALWAYS_SCREENSHOT) await ui.screenshot(process.env.ESKA_USE_ALWAYS_SCREENSHOT);
    }
    if (manual && !catalog) {
      assert.ok(await click(row + ' button.form-tree-expander'), 'request fields of the referenced catalog');
      const child = '[data-form-data-path=' + JSON.stringify(field + '.Description') + ']';
      await until(() => ui.evaluate('!!document.querySelector(' + JSON.stringify(child) + ')'), 'catalog description below projected alias');
      assert.ok(await click(row + ' button.form-tree-expander'), 'collapse referenced fields');
    }
    assert.ok(!(vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff));
    if (((!column && !list) || old) && process.env.ESKA_USE_ALWAYS_SCREENSHOT) await ui.screenshot(process.env.ESKA_USE_ALWAYS_SCREENSHOT);
    if (addDefault) {
      await until(() => click('[data-edit-action=undo]'), 'Undo atomic addition');
      await until(async () => await fs.readFile(file, 'utf8') === before, 'undo restores both element and flag');
    } else if (!old) {
      await until(() => click(control + ' input'), 'restore native enabled default');
      assert.ok(await click(control + ' [data-action=apply]'));
      await until(async () => await fs.readFile(file, 'utf8') === before, 'clearing restores exact bytes');
      await until(async () => await checked() === !list, 'default after refresh');
      await until(() => click('[data-edit-action=undo]'), 'Undo via form toolbar');
      await until(async () => (await fs.readFile(file, 'utf8')).includes('<Field>' + field + '</Field>'), 'Undo restores membership');
    }
    const receipt = {passed:true, old, addDefault, locale:vscode.env.language, path:field};
    await fs.writeFile(path.join(fixture.root, "host-result.json"), JSON.stringify(receipt));
    console.log(JSON.stringify(receipt));
  } finally { ui.close(); }
};

