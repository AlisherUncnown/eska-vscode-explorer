const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { frame, until } = require('./webview-host.cjs');

exports.run = async () => {
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const catalog = process.env.ESKA_FORM_CHOICE_LINK_CATALOG === '1';
  const file = path.join(fixture.source, catalog
    ? 'Catalogs/Проверки/Forms/Карточка/Ext/Form.xml'
    : 'Documents/Заявка/Forms/ФормаЗаявки/Ext/Form.xml');
  const first = catalog ? 'Объект.ВтораяГруппа' : 'Объект.ПерваяГруппа';
  const second = catalog ? 'Объект.ПерваяГруппа' : 'Объект.ВтораяГруппа';
  const old = process.env.ESKA_FORM_CHOICE_LINK_OLD === '1';
  const before = await fs.readFile(file, 'utf8');
  const app = await vscode.extensions.all.find(e => e.packageJSON.name === 'eska-explorer').activate();
  await vscode.commands.executeCommand('eska.explorer.connect');
  await vscode.commands.executeCommand('workbench.action.closeSidebar');
  await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
  await vscode.commands.executeCommand('eska.explorer.previewForm', vscode.Uri.file(file));
  let view;
  await until(() => view = [...app.formPreview.views.values()].find(item => item.path === file && item.editor?.schema?.writable), 'owned form preview');
  const host = view.frames.get('main');
  const ui = await frame({state:{title:host.panel.title}});
  const select = '[data-form-choice-link] select';
  const get = expression => ui.evaluate(expression);
  const choose = value => get('(() => {const el = document.querySelector(' + JSON.stringify(select) +
    '); if (!el || el.disabled) return false; el.value = ' + JSON.stringify(value) +
    '; el.dispatchEvent(new Event("change",{bubbles:true})); return true;})()');
  const click = selector => get('(() => {const el = document.querySelector(' + JSON.stringify(selector) +
    '); if (!el || el.disabled) return false; el.click(); return true;})()');
  try {
    await until(() => get(`(() => {const row=[...document.querySelectorAll('[data-form-tree-node]')].find(row=>row.textContent.trim()==='Клиент'); if (!row) return false; row.click(); return true;})()`), 'choose Client input');
    await until(() => get('document.querySelector(".form-property-context h3")?.textContent.includes("Клиент")'), 'Client property pane');
    if (old) {
      assert.equal(await get('!!document.querySelector("[data-form-choice-link]")'), false);
    } else if (process.env.ESKA_FORM_CHOICE_LINK_ADD === '1') {
      const selected = () => get('document.querySelector(' + JSON.stringify(select) + ')?.value');
      await until(async () => await selected() === '', 'empty source before creating');
      const caption = vscode.env.language.startsWith('ru') ? 'Добавить связь параметра выбора' : 'Add choice parameter link';
      assert.equal(await get('document.querySelector("[data-form-choice-link] strong")?.textContent'), caption);
      if (process.env.ESKA_FORM_CHOICE_LINK_CLEAR === '1') {
        const hint = vscode.env.language.startsWith('ru') ? 'При изменении источника поле очищается.' : 'Changing the source clears this field.';
        assert.equal(await get('document.querySelector("[data-form-choice-clear]")?.textContent'), hint);
      }
      if (process.env.ESKA_FORM_CHOICE_LINK_STANDARD_OWNER === '1') {
        assert.equal(await get('document.querySelector("[data-form-choice-link]")?.dataset.formChoiceLink'), 'Отбор.Владелец');
      }
      const selectSource = 'Объект.ВтораяГруппа';
      assert.ok(await choose(selectSource));
      assert.equal(await fs.readFile(file, 'utf8'), before);
      assert.ok(await click('[data-form-choice-link] [data-action=cancel]'));
      await until(async () => await selected() === '', 'cancel resets new link draft');
      assert.equal(await fs.readFile(file, 'utf8'), before);
      assert.ok(await choose(selectSource));
      if (process.env.ESKA_FORM_CHOICE_LINK_SCREENSHOT) {
        await get('document.querySelector("[data-form-choice-link] [data-action=apply]")?.scrollIntoView({block:"nearest"})');
        await ui.screenshot(process.env.ESKA_FORM_CHOICE_LINK_SCREENSHOT);
      }
      assert.ok(await click('[data-form-choice-link] [data-action=apply]'));
      await until(async () => (await fs.readFile(file,'utf8')).includes(selectSource + '</xr:DataPath>'), 'new link applied');
      await until(async () => await selected() === selectSource, 'saved link appears');
      await until(() => click('[data-edit-action=undo]'), 'undo creation');
      await until(async () => await fs.readFile(file, 'utf8') === before, 'exact creation undo');
      await until(async () => await selected() === '', 'creation available again after undo');
    } else {
      await until(() => get('document.querySelector(' + JSON.stringify(select) + ')?.value === ' + JSON.stringify(first)), 'first source');
      const label = vscode.env.language.startsWith('ru') ? 'Источник' : 'Source';
      assert.ok((await get('document.querySelector("[data-form-choice-link] label").textContent')).includes(label));
      assert.ok(await choose(second));
      assert.equal(await fs.readFile(file, 'utf8'), before);
      assert.ok(await click('[data-form-choice-link] [data-action=cancel]'));
      assert.equal(await fs.readFile(file, 'utf8'), before);
      assert.ok(await choose(second));
      assert.ok(await click('[data-form-choice-link] [data-action=apply]'));
      const expected = before.replace(`${first}</xr:DataPath>`, `${second}</xr:DataPath>`);
      await until(async () => await fs.readFile(file, 'utf8') === expected, 'only source value changed');
      await until(() => get('document.querySelector(' + JSON.stringify(select) + ')?.value === ' + JSON.stringify(second) + ' && !document.querySelector(' + JSON.stringify(select) + ')?.disabled'), 'source refreshed');
    }
    if (process.env.ESKA_FORM_CHOICE_LINK_SCREENSHOT && !process.env.ESKA_FORM_CHOICE_LINK_REMOVE && (old || !process.env.ESKA_FORM_CHOICE_LINK_ADD)) await ui.screenshot(process.env.ESKA_FORM_CHOICE_LINK_SCREENSHOT);
    if (!old && !process.env.ESKA_FORM_CHOICE_LINK_ADD) {
      await until(() => click('[data-edit-action=undo]'), 'Undo');
      await until(async () => await fs.readFile(file, 'utf8') === before, 'exact undo');
    }
    if (process.env.ESKA_FORM_CHOICE_LINK_REMOVE === '1') {
      const removalOption = `!!document.querySelector('[data-form-choice-link] select option[value=""]')`;
      await until(() => get(removalOption), 'removable form-only link');
      if (process.env.ESKA_FORM_CHOICE_LINK_SCREENSHOT) await ui.screenshot('before.png');
      await until(() => choose(''), 'select field link removal');
      const label = vscode.env.language.startsWith('ru') ? 'Убрать связь с поля' : 'Remove the field link';
      assert.equal(await get(`document.querySelector('[data-form-choice-link] select option[value=""]')?.textContent`), label);
      assert.equal(await fs.readFile(file, 'utf8'), before);
      assert.ok(await click('[data-form-choice-link] [data-action=cancel]'));
      assert.equal(await fs.readFile(file, 'utf8'), before);
      await until(() => choose(''), 'reselect field link removal');
      if (process.env.ESKA_FORM_CHOICE_LINK_SCREENSHOT) await ui.screenshot(process.env.ESKA_FORM_CHOICE_LINK_SCREENSHOT);
      assert.ok(await click('[data-form-choice-link] [data-action=apply]'));
      const removed = before.replace(/<ChoiceParameterLinks>[\s\S]*?<\/ChoiceParameterLinks>/, '');
      assert.notEqual(removed, before);
      await until(async () => await fs.readFile(file, 'utf8') === removed, 'only field link removed');
      await until(() => get('!document.querySelector("[data-form-choice-link]")'), 'removed link is no longer displayed');
      await until(() => click('[data-edit-action=undo]'), 'Undo removal');
      await until(async () => await fs.readFile(file, 'utf8') === before, 'exact removal undo');
    }
    const result = {passed:true, old, locale:vscode.env.language};
    await fs.writeFile(path.join(fixture.root, 'host-result.json'), JSON.stringify(result));
    console.log(JSON.stringify(result));
  } finally { ui.close(); }
};
