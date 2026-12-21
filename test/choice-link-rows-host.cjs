const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const { frame, until } = require('./webview-host.cjs');

const profiles = {
  document: { title: 'ВыдачаЗайма', folder: 'Documents', tag: 'Document' },
  catalog: { title: 'Товары', folder: 'Catalogs', tag: 'Catalog' },
  'catalog-tabular': { title: 'Товары', folder: 'Catalogs', tag: 'Catalog', table: 'Строки' },
  tabular: { title: 'ВыдачаЗайма', folder: 'Documents', tag: 'Document', table: 'Строки' },
};
const kind = process.env.ESKA_HOST_CHOICE_LINK_KIND ?? 'document';
const profile = profiles[kind];
assert.ok(profile, 'supported choice-link fixture');

const fixed = '<ChoiceParameters><app:item name="Отбор.Группа"><app:value xsi:type="xs:string">A</app:value></app:item></ChoiceParameters>';

exports.prepare = async function (fixture) {
  const { addDocumentModules, descriptor } = await import('./fixture.mjs');
  if (profile.tag === 'Document') await addDocumentModules(fixture);
  const file = path.join(fixture.source, profile.folder, profile.title + '.xml');
  const namespaces = 'xmlns:xr="http://v8.1c.ru/8.3/xcf/readable" xmlns:app="http://v8.1c.ru/8.2/managed-application/core" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"';
  const attribute = (id, name, properties = '') => '<Attribute uuid="' + id + '"><Properties><Name>' + name + '</Name>' + properties + '</Properties></Attribute>';
  const attributes = attribute('22222222-2222-4222-8222-222222222222', 'Клиент', '<ChoiceParameterLinks/>' + fixed)
    + attribute('33333333-3333-4333-8333-333333333333', 'Группа');
  const fields = profile.table
    ? attribute('44444444-4444-4444-8444-444444444444', 'ЛишнийИсточник')
      + '<TabularSection uuid="55555555-5555-4555-8555-555555555555"><Properties><Name>' + profile.table + '</Name></Properties><ChildObjects>' + attributes + '</ChildObjects></TabularSection>'
    : attributes;
  const xml = descriptor(profile.tag, profile.title, fields).replace('<MetaDataObject ', '<MetaDataObject ' + namespaces + ' ');
  await fs.writeFile(file, xml);
  await fs.mkdir(path.join(fixture.source, 'Ext'), { recursive: true });
  await fs.writeFile(path.join(fixture.source, 'Ext/ParentConfigurations.bin'), '{6,0,0,0,0,0}');
  fixture.choiceLinkFile = file;
};

exports.run = async function () {
  const vscode = require('vscode');
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const file = fixture.choiceLinkFile;
  const original = await fs.readFile(file, 'utf8');
  const ru = vscode.env.language.startsWith('ru');
  const explorer = await vscode.extensions.all.find(item => item.packageJSON.name === 'eska-explorer').activate();
  await vscode.commands.executeCommand('eska.explorer.connect');
  const [root] = (await explorer.getChildren()).filter(entry => entry.node);
  const collection = (await explorer.getChildren(root)).find(entry => entry.node?.id.collection?.metadataKind === profile.tag.toLowerCase());
  assert.ok(collection, 'fixture collection');
  const owner = (await explorer.getChildren(collection)).find(entry => entry.node?.label.text === profile.title);
  assert.ok(owner, 'fixture owner');
  let fieldOwner = owner;
  if (profile.table) {
    const sections = (await explorer.getChildren(owner)).find(entry => entry.node?.id.collection?.metadataKind === 'tabular-section');
    assert.ok(sections, 'fixture tabular section collection');
    fieldOwner = (await explorer.getChildren(sections)).find(entry => entry.node?.label.text === profile.table);
    assert.ok(fieldOwner, 'fixture tabular section');
  }
  const children = await explorer.getChildren(fieldOwner);
  const attrs = children.find(entry => entry.node?.id.collection?.metadataKind === 'attribute');
  const columns = profile.table ? children : await explorer.getChildren(attrs);
  const target = columns.find(entry => entry.node?.label.text === 'Клиент');
  assert.ok(target, 'fixture target attribute');
  await vscode.commands.executeCommand('eska.explorer.properties', target);
  const [tab] = explorer.propertiesTabs.tabs.values();
  const dom = await frame(tab);
  const visible = (id) => dom.evaluate('!!document.getElementById(' + JSON.stringify(id) + ')');
  const quick = () => dom.workbench("document.querySelector('.quick-input-widget:not([style*=\"display: none\"]) input') !== null");
  try {
    await until(() => dom.evaluate("!document.getElementById('read-only').disabled"), 'tab ready');
    assert.equal(await visible('addChoiceLink'), false, 'locked tab');
    await dom.evaluate("document.getElementById('read-only').click()");
    await until(() => tab.state.editing.unlocked, 'tab unlocked');
    const query = ru ? 'связи параметров выбора' : 'choice parameter links';
    await dom.evaluate("(()=>{const input=document.getElementById('search');input.value=" + JSON.stringify(query) + ";input.dispatchEvent(new Event('input',{bubbles:true}));})()");
    if (process.env.ESKA_HOST_OLD_CHOICE_LINKS === '1') {
      assert.equal(tab.state.editing.schema.choiceLinkList ?? null, null);
      assert.equal(await visible('addChoiceLink'), false);
      assert.equal(await visible('removeChoiceLink'), false);
      assert.equal(await fs.readFile(file, 'utf8'), original);
      await dom.screenshot('choice-link-before.png');
    } else {
      await until(() => visible('addChoiceLink'), 'Add action for empty list');
      assert.equal(await visible('removeChoiceLink'), false);
      assert.match(await dom.evaluate("document.getElementById('addChoiceLink').textContent"), ru ? /Добавить связь/ : /Add link/);
      await dom.screenshot('choice-link-empty.png');
      async function openAdd() {
        await dom.evaluate("document.getElementById('addChoiceLink').click()");
        await until(quick, 'choice link source picker');
        await until(() => dom.workbench("Array.from(document.querySelectorAll('.quick-input-list .monaco-list-row')).some(row=>row.textContent.includes('Группа'))"), 'scoped source');
        assert.equal(await dom.workbench("Array.from(document.querySelectorAll('.quick-input-list .monaco-list-row')).some(row=>row.textContent.includes('ЛишнийИсточник'))"), false);
        await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
        await until(() => dom.workbench("document.querySelector('.quick-input-title')?.textContent.includes('Группа')"), 'name input after source');
      }
      await openAdd();
      await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
      await until(async () => !await quick() && !tab.choiceLinkPicking, 'cancelled first draft');
      assert.equal(await fs.readFile(file, 'utf8'), original);

      await openAdd();
      await dom.workbench("(()=>{const input=document.querySelector('.quick-input-widget input[type=text]');input.focus();input.value='Отбор.Группа';input.dispatchEvent(new Event('input',{bubbles:true}));})()");
      await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
      const row = '<ChoiceParameterLinks><xr:Link><xr:Name>Отбор.Группа</xr:Name><xr:DataPath xsi:type="xs:string">' + profile.tag + '.' + profile.title + (profile.table ? '.TabularSection.' + profile.table : '') + '.Attribute.Группа</xr:DataPath><xr:ValueChange>DontChange</xr:ValueChange></xr:Link></ChoiceParameterLinks>';
      const added = original.replace('<ChoiceParameterLinks/>', row);
      await until(async () => !tab.state.editing.busy && await fs.readFile(file, 'utf8') === added, 'only first link added');
      await until(() => visible('removeChoiceLink'), 'Remove action after addition');
      await until(async () => !await quick(), 'name picker closed');
      await dom.screenshot('choice-link-added.png');

      if (profile.table) {
        const mode = tab.state.editing.schema.fields.findIndex(field => field.schema.domain === 'LinkedValueChangeMode');
        assert.ok(mode >= 0, 'row choice link exposes its change mode');
        const control = `document.getElementById('edit-${mode}')`;
        await until(() => dom.evaluate(`${control}?.value === 'DontChange'`), 'mode initially retains value');
        assert.equal(await dom.evaluate(`${control}.querySelector('option[value="Clear"]').textContent`), ru ? 'Очищать' : 'Clear');
        await dom.evaluate(`(() => { const select = ${control}; select.value = 'Clear'; select.dispatchEvent(new Event('change', {bubbles:true})); })()`);
        const cleared = added.replace('>DontChange</xr:ValueChange>', '>Clear</xr:ValueChange>');
        await until(async () => !tab.state.editing.busy && await fs.readFile(file, 'utf8') === cleared, 'only row change mode saved');
        await dom.evaluate("document.getElementById('undo').click()");
        await until(async () => !tab.state.editing.busy && await fs.readFile(file, 'utf8') === added, 'undo restores original mode exactly');
      }

      // Let the file watcher's own-save notification settle before opening the next native picker.
      await new Promise(resolve => setTimeout(resolve, 500));
      await until(() => !tab.choiceLinkPicking && !tab.state.editing.busy && !tab.refreshing && !tab.checkingExternal, 'add workflow complete');
      await dom.evaluate("document.getElementById('removeChoiceLink').click()");
      await until(() => dom.workbench("!!document.querySelector('.quick-input-title')?.textContent.includes('Отбор.Группа') && !!document.querySelector('.quick-input-widget .monaco-list-row.focused')"), 'remove confirmation ready');
      assert.equal(await fs.readFile(file, 'utf8'), added, 'confirmation has not written');
      await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
      await until(async () => !tab.choiceLinkPicking && !tab.state.editing.busy && await fs.readFile(file, 'utf8') === original, 'remove workflow complete');
      assert.equal(await fs.readFile(file, 'utf8'), original, 'last link removed only; editor notice: ' + tab.state.notice);
      await until(async () => await visible('addChoiceLink') && !await visible('removeChoiceLink'), 'empty actions restored');
      await dom.evaluate("document.getElementById('undo').click()");
      await until(async () => !tab.state.editing.busy && await fs.readFile(file, 'utf8') === added, 'one Undo restores exact row');
      await until(() => visible('removeChoiceLink'), 'remove reappears after Undo');
      await dom.screenshot('choice-link-undo.png');
    }
    await fs.writeFile(path.join(fixture.root, 'host-result.json'), JSON.stringify({ passed: true, suite: 'choice-link-rows', kind, vscode: vscode.version, locale: vscode.env.language, old: process.env.ESKA_HOST_OLD_CHOICE_LINKS === '1' }));
  } finally { dom.close(); }
};
