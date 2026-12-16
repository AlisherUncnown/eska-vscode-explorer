const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const { frame, until } = require('./webview-host.cjs');
const { connectWorkbench } = require('./query-constructor-dom.cjs');

/** Exercise input, review, navigation, confirmed publication and identity-preserving undo in VSCodium. */
exports.run = async function () {
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const codePath = path.join(fixture.source, 'Ext/SessionModule.bsl');
  const code = await fs.readFile(codePath, 'utf8');
  const original = await fs.readFile(fixture.descriptor, 'utf8');
  const extension = vscode.extensions.all.find(item => item.packageJSON.name === 'eska-explorer');
  const explorer = await extension.activate();
  await vscode.commands.executeCommand('eska.explorer.connect');
  let object;
  try { await until(async () => {
    if (explorer.support.loading) return false;
    const root = (await explorer.getChildren()).find(entry => entry.node);
    if (!root) return false;
    const catalogs = (await explorer.getChildren(root)).find(entry => entry.node?.id.collection?.metadataKind === 'catalog');
    return catalogs && (object = (await explorer.getChildren(catalogs)).find(entry => entry.node?.label.text === 'Товары'));
  }, 'catalog objects'); }
  catch (error) { throw new Error(`${error.message}: ${JSON.stringify({ connection: explorer.connection.state,
    roots: (await explorer.getChildren()).map(entry => ({ label: entry.label, node: entry.node?.id })), loading: explorer.support.loading })}`); }
  await vscode.commands.executeCommand('eska.explorer.properties', object);
  const [tab] = explorer.propertiesTabs.tabs.values();
  const captions = [], request = tab.tree.request.bind(tab.tree);
  let releaseCaptions;
  const blockedCaptions = new Promise(resolve => { releaseCaptions = resolve; });
  tab.tree.request = async (project, method, params, signal) => {
    if (method !== 'metadata/sourceLabels') return request(project, method, params, signal);
    const started = Date.now();
    const result = await request(project, method, params, signal);
    captions.push({ paths: params.paths.map(path => path.value), elapsed: Date.now() - started });
    await blockedCaptions;
    return result;
  };
  const actions = [], receive = tab.receive.bind(tab);
  tab.receive = async input => {
    actions.push({type:input?.type,revision:input?.revision,current:tab.revision,checkingExternal:tab.checkingExternal,refreshing:tab.refreshing,busy:tab.editor.busy});
    return receive(input);
  };
  async function history(predicate, label) {
    try { await until(predicate, label); }
    catch (error) {
      await fs.writeFile(path.join(fixture.root, 'host-result.json'), JSON.stringify({passed:false,error:String(error.stack??error),actions,
        editing:tab.state.editing,notice:tab.state.notice,revision:tab.revision,refreshing:tab.refreshing,checkingExternal:tab.checkingExternal,
        dirty:vscode.workspace.textDocuments.filter(document=>document.isDirty).map(document=>({uri:document.uri.toString(),version:document.version}))}));
      throw error;
    }
  }
  await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
  await vscode.commands.executeCommand('workbench.action.closePanel');
  let dom = await frame(tab), workbench;
  try {
    await dom.evaluate("document.getElementById('read-only').click()");
    await until(() => tab.state.editing.unlocked && tab.state.editing.schema.renameAvailable, 'rename unlock');
    await until(() => dom.evaluate("[...document.querySelectorAll('button')].some(button=>/^(Rename|Переименовать)$/.test(button.textContent) && !button.disabled)"), 'rename button rendered');
    const openPreview = async () => {
      await dom.evaluate("[...document.querySelectorAll('button')].find(button=>/^(Rename|Переименовать)$/.test(button.textContent)).click()");
      await until(() => dom.workbench("/^(Rename|Переименовать)$/.test(document.querySelector('.quick-input-title')?.textContent)"), 'rename input');
      await dom.workbench("(()=>{const input=document.querySelector('.quick-input-widget input[type=text]');input.value='Материалы';input.dispatchEvent(new Event('input',{bubbles:true}));})()");
      await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
      return frame({ state: { title: 'Товары → Материалы' } });
    };
    const preview = await openPreview();
    if (process.env.ESKA_RENAME_CANCEL_ONLY === '1') {
      try {
        await preview.evaluate("document.getElementById('cancel').focus()");
        await preview.key(' ', 'Space', 32);
      } finally { releaseCaptions(); preview.close(); }
      await until(() => !tab.state.editing.busy, 'cancel leaves the primary properties tab ready');
      assert.equal(await fs.readFile(fixture.descriptor, 'utf8'), original);
      assert.equal(await fs.readFile(codePath, 'utf8'), code);
      await assert.rejects(fs.access(path.join(fixture.source, 'Catalogs/Материалы.xml')), { code: 'ENOENT' });
      await fs.writeFile(path.join(fixture.root, 'host-result.json'), JSON.stringify({ passed: true, suite: 'metadata-rename-cancel', vscode: vscode.version }));
      return;
    }
    try {
      assert.equal(await preview.evaluate("document.getElementById('apply').disabled"), true);
      const ru = vscode.env.language.startsWith('ru');
      assert.equal(await preview.evaluate("document.getElementById('apply').textContent"), ru ? 'Применить' : 'Apply');
      assert.equal(await preview.evaluate("document.querySelector('#files h2').textContent"), ru ? 'Затронутые файлы' : 'Affected files');
      await until(() => captions.length > 0, 'caption request returned without delaying preview');
      const beforePath = 'Catalogs/Товары.xml', afterPath = 'Catalogs/Материалы.xml';
      assert.equal(captions.length, 1);
      assert.equal(new Set(captions[0].paths).size, captions[0].paths.length);
      assert.ok(captions[0].paths.includes(beforePath) && captions[0].paths.includes(afterPath));
      await assert.rejects(fs.access(path.join(fixture.source, afterPath)), { code: 'ENOENT' });
      const heading = file => `document.querySelector('[title="${file}"]')?.textContent`;
      assert.equal(await preview.evaluate(heading(beforePath)), beforePath);
      releaseCaptions();
      await until(() => preview.evaluate(heading(afterPath) + ' === ' + JSON.stringify(ru ? 'Справочник.Материалы.Свойства' : 'Catalog.Материалы.Properties')), 'unwritten destination classified by its own name');
      assert.equal(await preview.evaluate(heading(beforePath)), ru ? 'Справочник.Товары.Свойства' : 'Catalog.Товары.Properties');
      assert.equal(await preview.evaluate(heading('Ext/SessionModule.bsl')), ru ? 'Конфигурация.МодульСеанса' : 'Configuration.SessionModule');
      if (process.env.ESKA_RENAME_NARROW_HC === '1') {
        await vscode.workspace.getConfiguration('workbench').update('colorTheme', 'Default High Contrast', vscode.ConfigurationTarget.Global);
        workbench = await connectWorkbench(until);
        await workbench.viewport(760, 600);
        await until(() => preview.evaluate("document.body.classList.contains('vscode-high-contrast') && innerWidth <= 540"), 'narrow, high-contrast editor');
        const position = await preview.evaluate(`(() => {
          const content = document.querySelector('main'), footer = document.querySelector('footer');
          const initial = footer.getBoundingClientRect().top;
          content.scrollTop = content.scrollHeight;
          const result = { initial, after: footer.getBoundingClientRect().top, scrolled: content.scrollTop,
            last: document.querySelector('.change.manual').getBoundingClientRect().bottom,
            buttonBottom: document.getElementById('apply').getBoundingClientRect().bottom, viewport: innerHeight };
          content.scrollTop = 0;
          return result;
        })()`);
        assert.ok(position.scrolled > 0 && position.initial === position.after, 'footer stays still while content really scrolls');
        assert.ok(position.last <= position.after && position.buttonBottom <= position.viewport, 'footer does not obscure the last row');
      }
      assert.match(await preview.evaluate("document.getElementById('summary').textContent"), /(?:Confirmed replacements|Подтверждённых замен): 3.*(?:Moves|Перемещений): 2.*(?:review|проверки): 1/);
      assert.equal(await preview.evaluate("document.documentElement.scrollWidth > innerWidth"), false);
      const coordinates = await preview.evaluate(`[...document.querySelectorAll('.change:not(.manual)')].map(row =>
        ['.before','.direction','.after'].map(selector => row.querySelector(selector).getBoundingClientRect().x))`);
      assert.ok(coordinates.every(row => row.every((x, i) => x === coordinates[0][i])), 'XML and BSL before/after fields align');
      const xml = ".change[data-property-context]";
      const menu = '#property-source-menu [role="menuitem"]';
      const sourceFile = await preview.evaluate("document.querySelector('.change[data-property-context]') .closest('details').querySelector('.file-path').title");
      const expectedXml = path.join(fixture.source, sourceFile);
      const xmlVisible = () => vscode.window.visibleTextEditors.some(editor => editor.document.uri.fsPath === expectedXml);
      assert.equal(await preview.evaluate("document.querySelector('.change[data-property-context] button')"), null);
      await preview.pointer(xml, true);
      assert.equal(xmlVisible(), false, "clicking the review row does not open XML");
      await vscode.commands.executeCommand('notifications.clearAll');
      await until(async () => !(await preview.workbench("!!document.querySelector('.notifications-toasts .notification-toast-container')")), 'notifications clear before evidence');
      await preview.screenshot('rename-polished.png');
      await preview.pointer(xml, "right");
      await until(() => preview.evaluate("document.querySelector('#property-source-menu button')?.textContent === " +
        JSON.stringify(vscode.env.language.startsWith("ru") ? "Открыть XML" : "Open XML")), "right click offers explicit XML");
      assert.equal(await preview.evaluate("document.activeElement?.getAttribute('role')"), "menuitem");
      await preview.screenshot('rename-xml-context.png');
      await preview.key("Escape", "Escape", 27);
      await until(() => preview.evaluate("!document.querySelector('#property-source-menu') && document.activeElement?.matches('.change[data-property-context]')"),
        "Escape returns focus to the same review row");
      await preview.key("F10", "F10", 121, 8);
      await until(() => preview.evaluate("document.activeElement?.getAttribute('role') === 'menuitem'"), "Shift+F10 opens the same XML action");
      await preview.pointer(menu, true);
      await until(() => vscode.window.activeTextEditor?.document.uri.fsPath === expectedXml &&
        vscode.window.activeTextEditor.document.getText(vscode.window.activeTextEditor.selection).includes('Товары'), "checked XML source and exact selection");
      await preview.evaluate("document.querySelector('.uncertain').parentElement.querySelector('button').click()");
      await until(() => vscode.window.activeTextEditor?.document.uri.fsPath === codePath
        && vscode.window.activeTextEditor.document.getText(vscode.window.activeTextEditor.selection).includes('Товары'), 'uncertain source navigation and selection');
      await preview.screenshot('rename-review.png');
      await preview.pointer('#reviewed', true);
      await preview.evaluate("[...document.querySelectorAll('.change button')].at(-1).focus()");
      await preview.key('Tab', 'Tab', 9);
      assert.equal(await preview.evaluate("document.activeElement?.id"), 'apply');
      await preview.key('Tab', 'Tab', 9);
      assert.equal(await preview.evaluate("document.activeElement?.id"), 'cancel');
      await preview.key('Tab', 'Tab', 9, 8);
      assert.ok(await preview.evaluate("document.activeElement?.id === 'apply' && document.activeElement.matches(':focus-visible')"));
      await preview.key(' ', 'Space', 32);
    } finally { releaseCaptions(); preview.close(); }
    const renamedFile = path.join(fixture.source, 'Catalogs/Материалы.xml');
    await until(async () => !tab.state.editing.busy && (await fs.readFile(renamedFile, 'utf8').catch(() => '')) === original.replace('<Name>Товары</Name>', '<Name>Материалы</Name>'), 'rename autosave');
    assert.equal(tab.entry.node.id.objectId, 'catalog:Материалы');
    assert.equal(tab.state.title, 'Материалы');
    assert.equal(await fs.readFile(codePath, 'utf8'), code.replace('Catalogs.Товары', 'Catalogs.Материалы'));
    await until(() => vscode.workspace.textDocuments.some(document => document.uri.fsPath === codePath && !document.isDirty
      && document.getText() === code.replace(/^\ufeff/, '').replace('Catalogs.Товары', 'Catalogs.Материалы')), 'open code document reloaded');
    await vscode.commands.executeCommand('eska.explorer.properties', tab.entry);
    assert.equal(explorer.propertiesTabs.tabs.size, 1);
    dom.close(); dom = await frame(tab);
    await dom.screenshot('renamed-properties.png');
    await dom.rendered();
    await until(() => dom.evaluate("!document.getElementById('undo').disabled"), 'rename undo rendered');
    await dom.evaluate("document.getElementById('undo').click()");
    await history(async () => !tab.state.editing.busy && (await fs.readFile(fixture.descriptor, 'utf8').catch(() => '')) === original, 'rename undo');
    assert.equal(tab.entry.node.id.objectId, 'catalog:Товары');
    assert.equal(await fs.readFile(codePath, 'utf8'), code);
    await until(() => !tab.state.editing.busy, 'undo reread');
    await dom.rendered();
    await until(() => dom.evaluate("!document.getElementById('redo').disabled"), 'rename redo rendered');
    await dom.evaluate("document.getElementById('redo').click()");
    await history(async () => !tab.state.editing.busy && (await fs.readFile(renamedFile, 'utf8').catch(() => '')) === original.replace('<Name>Товары</Name>', '<Name>Материалы</Name>'), 'rename redo');
    await fs.writeFile(path.join(fixture.root, 'host-result.json'), JSON.stringify({ passed: true, suite: 'metadata-rename', vscode: vscode.version, captionBatches: captions.map(({ paths, elapsed }) => ({ paths: paths.length, elapsed })) }));
  } catch (error) {
    await fs.writeFile(path.join(fixture.root, 'host-result.json'), JSON.stringify({ passed: false,
      error: String(error.stack ?? error), details: error, actions, revision: tab.revision,
      editing: tab.state.editing, notice: tab.state.notice }));
    throw error;
  } finally { workbench?.close(); dom.close(); }
};
