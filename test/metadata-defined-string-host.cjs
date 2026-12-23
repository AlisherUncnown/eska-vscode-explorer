const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { frame, until } = require('./webview-host.cjs');
const { connectWorkbench } = require('./query-constructor-dom.cjs');

exports.run = async () => {
  const { source, root } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const mode = process.env.ESKA_CREATE_MODE ?? 'apply';
  const fieldName = process.env.ESKA_NAMED_FILL_MODE ? (process.env.ESKA_NAMED_FIELD ?? "НовыйКлиент") : "НовыйОбщийТекст";
  const isCatalog = process.env.ESKA_NAMED_TYPE_OWNER === 'catalog';
  const isRegister = process.env.ESKA_NAMED_RESOURCE === '1';
  const kind = isRegister ? 'information-register' : isCatalog ? 'catalog' : 'document';
  const name = isRegister ? 'F_DimensionProbe' : isCatalog ? 'Клиенты' : 'Заявка';
  const file = path.join(source, isRegister ? 'InformationRegisters' : isCatalog ? 'Catalogs' : 'Documents', name + '.xml');
  const namedType = process.env.ESKA_NAMED_DEFINITION ?? 'ПроверочныйТип';
  const definition = path.join(source, 'DefinedTypes', namedType + '.xml');
  const [original, shared] = await Promise.all([file, definition].map(name => fs.readFile(name, 'utf8')));
  const extension = vscode.extensions.all.find(value => value.packageJSON.name === 'eska-explorer');
  const explorer = await extension.activate();
  await vscode.commands.executeCommand('eska.explorer.connect');
  await until(() => explorer.connection.state.kind === 'ready' && !explorer.support.loading, 'ready metadata');
  if (mode !== 'before') assert.equal(explorer.connection.state.definedStringCreation, true);
  const config = (await explorer.getChildren()).find(entry => entry.node);
  const collection = (await explorer.getChildren(config)).find(entry => entry.node?.id.collection?.metadataKind === kind);
  const owner = (await explorer.getChildren(collection)).find(entry => entry.node?.id.objectId === kind + ':' + name);
  assert.ok(owner);
  const part = process.env.ESKA_NAMED_TYPE_TABLE;
  const children = await explorer.getChildren(owner);
  const group = children.find(entry => entry.node?.id.collection?.metadataKind === (isRegister ? 'resource' : part ? 'tabular-section' : 'attribute'));
  assert.ok(group);
  const attributes = part ? (await explorer.getChildren(group)).find(entry =>
    entry.node?.id.objectId === kind + ':' + name + '/tabular-section:' + part) : group;
  assert.ok(attributes);
  const client = await connectWorkbench(until);
  let review;
  let pending;
  const shot = name => {
    const folder = process.env.ESKA_SCREENSHOT_DIR;
    return folder && client.screenshot(path.join(folder, name + '.png'));
  };
  const title = () => client.evaluate("document.activeElement?.matches('.quick-input-widget input') && document.querySelector('.quick-input-title')?.textContent");
  try {
    await client.focus();
    await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
    await vscode.commands.executeCommand('eska.explorer.projects.focus');
    await explorer.view.reveal(attributes, { select: true, focus: true });
    pending = vscode.commands.executeCommand('eska.explorer.createObject', attributes);
    if (isRegister && mode !== 'before') {
      await until(() => client.evaluate("!![...document.querySelectorAll('.quick-input-widget .monaco-list-row')].find(row => /Ресурс с определяемым типом|Resource with a defined type/.test(row.innerText))"), 'resource mode');
      if (mode === 'regular') await client.key('ArrowDown', 'ArrowDown', 40);
      await client.key('Enter', 'Enter', 13);
    }
    await until(async () => /Имя|Name/.test(await title()), 'direct name prompt');
    if (mode === 'before' || mode === 'regular') {
      if (mode === 'before') await shot('before');
      await client.key('Escape', 'Escape', 27);
    } else {
      await client.submitInput(fieldName);
      await until(async () => /Тип|Type/.test(await title()), 'type prompt before file creation');
      assert.equal(await fs.readFile(file, 'utf8'), original);
      await client.typeText(namedType);
      if (mode === 'absent') {
        await until(() => client.evaluate("![...document.querySelectorAll('.quick-input-widget .monaco-list-row')].some(row => row.getClientRects().length)"), 'unsupported option absent');
        await shot('before');
        await client.key('Escape', 'Escape', 27);
      } else {
        if (isRegister) {
          await until(() => client.evaluate("!!document.querySelector('.quick-input-widget .monaco-list-row.focused')"), 'single resource type');
          await shot('after');
          await client.key('Enter', 'Enter', 13);
        } else {
          let pos;
          await until(async () => pos = await client.evaluate(`(() => {
            const item = [...document.querySelectorAll('.quick-input-widget .monaco-list-row')]
              .find(row => row.getClientRects().length && /(?:Определяемый тип|Defined Type):/.test(row.innerText)
                && row.innerText.includes(${JSON.stringify(namedType)}));
            if (!item) return;
            const check = item.querySelector('.monaco-checkbox,[role=checkbox]') || item;
            const r = check.getBoundingClientRect();
            return [r.left + Math.min(12, r.width / 2), r.top + r.height / 2];
          })()`), 'localized native named type option');
          await client.click(...pos);
          await until(() => client.evaluate("!!document.querySelector('.quick-input-widget .monaco-list-row [aria-checked=true],.quick-input-widget .monaco-list-row input:checked')"), 'named type checked');
          await shot('after');
          let ok;
          await until(async () => ok = await client.evaluate("(() => { const b = [...document.querySelectorAll('.quick-input-widget .monaco-button')].find(x => /^(OK|ОК)$/i.test(x.textContent.trim()) && x.getClientRects().length); if (!b) return; const r=b.getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]; })()"), 'type dialog confirmation');
          await client.click(...ok);
        }
        await until(async () => /Синоним|Synonym/.test(await title()), 'synonym');
        await client.key('Enter', 'Enter', 13);
        await until(async () => /Комментарий|Comment/.test(await title()), 'comment');
        await client.key('Enter', 'Enter', 13);
        review = await frame({ selector: '#source:not([hidden])', state: {} });
        assert.ok((await review.evaluate("document.getElementById('changes').textContent")).includes(namedType));
        assert.equal(await fs.readFile(file, 'utf8'), original);
        const action = mode === 'cancel' ? 'cancel' : 'accept';
        await review.evaluate("document.getElementById(" + JSON.stringify(action) + ").focus()");
        await review.key(' ', 'Space', 32);
      }
    }
    await pending;
    pending = undefined;
    const after = await fs.readFile(file, 'utf8');
    if (mode === 'apply') {
      assert.ok(after.includes('<Name>'+fieldName+'</Name>'));
      const element = after.substring(after.indexOf('<Name>'+fieldName+'</Name>')).split(isRegister ? '</Resource>' : '</Attribute>')[0];
      assert.ok(element.includes('<v8:TypeSet>cfg:DefinedType.' + namedType + '</v8:TypeSet>'));
      assert.ok(!element.includes('StringQualifiers') && !element.includes('NumberQualifiers'));
      if (isRegister) assert.match(element, /<Indexing>DontIndex<\/Indexing>/);
    } else assert.equal(after, original);
    if (mode === 'apply' && process.env.ESKA_NAMED_FILL_MODE) {
      assert.ok(kind==='document' || kind==='catalog');
      const baseline=process.env.ESKA_NAMED_FILL_MODE==='baseline';
      const id=kind+':'+name+(part?'/tabular-section:'+part:'')+'/attribute:'+fieldName;
      let entry;
      await until(async()=>{
        const children=await explorer.getChildren(attributes);
        entry=children.find(item=>item.node?.id.objectId===id);
        if (!entry && part) {
          const attrGroup=children.find(item=>item.node?.id.collection?.metadataKind==='attribute');
          if (attrGroup) entry=(await explorer.getChildren(attrGroup)).find(item=>item.node?.id.objectId===id);
        }
        return entry;
      },'created attribute in tree');
      await vscode.commands.executeCommand('eska.explorer.properties',entry);
      const tab=[...explorer.propertiesTabs.tabs.values()].find(tab=>tab.entry.node.id.objectId===id);
      await until(()=>tab?.panel.active && tab.state.status==='ready','created field property card');
      const ui=await frame(tab);
      try {
        await until(async()=>{
          if(tab.state.editing.unlocked) return true;
          await ui.evaluate('(()=>{const b=document.querySelector("#read-only"); if(b && !b.disabled && b.getAttribute("aria-pressed")!=="true") b.click();})()');
          return false;
        },'unlock field');
        const ru=vscode.env.language.startsWith('ru');
        const label=ru?'Проверка заполнения':'Fill check';
        const selector='select[aria-label='+JSON.stringify(label)+']';
        const control='document.querySelector('+JSON.stringify(selector)+')';
        await until(()=>ui.evaluate('document.querySelectorAll(".property").length>0'),'properties visible');
        assert.equal(await ui.evaluate('!!'+control),!baseline);
        const text=await ui.evaluate('document.body.innerText');
        assert.ok(text.includes(namedType)); assert.match(text,ru?/Определяемый тип/:/Defined Type/i);
        // Existing TypeSet is intentionally read-only; do not unlock live type mutations.
        assert.equal(await ui.evaluate('document.querySelectorAll(".property-type-trigger").length'),0);
        if(baseline) await ui.screenshot('fill-before');
        else {
          assert.equal(await ui.evaluate(control+'.value'),'DontCheck');
          const start=after.indexOf('<Name>'+fieldName+'</Name>');
          const end=after.indexOf('</Attribute>',start);
          const expected=after.slice(0,start)+after.slice(start,end).replace('<FillChecking>DontCheck</FillChecking>','<FillChecking>ShowError</FillChecking>')+after.slice(end);
          assert.notEqual(expected,after);
          async function choose(value,want) {
            await ui.evaluate('(()=>{const c='+control+';c.value='+JSON.stringify(value)+';c.dispatchEvent(new Event("change",{bubbles:true}));})()');
            await until(async()=>!tab.state.editing.busy && (await fs.readFile(file,'utf8'))===want,'exact owner XML');
          }
          await choose('ShowError',expected);
          await until(()=>ui.evaluate('!'+control+'.disabled'),'save finished');
          await ui.screenshot('fill-after');
          await choose('DontCheck',after);
        }
        assert.equal(await fs.readFile(file,'utf8'),after);
      } finally {ui.close();}
    }
    assert.equal(await fs.readFile(definition, 'utf8'), shared);
    const receipt = { passed: true, locale: vscode.env.language, mode };
    await fs.writeFile(path.join(root, 'host-result.json'), JSON.stringify(receipt));
    console.log(JSON.stringify(receipt));
  } finally { review?.close(); client.close(); }
};
