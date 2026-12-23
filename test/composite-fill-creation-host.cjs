const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { frame, until } = require('./webview-host.cjs');
const { connectWorkbench } = require('./query-constructor-dom.cjs');

/** Create two reference types from the real tree, review and immediately edit FillChecking. */
exports.run = async () => {
  const {source,root}=JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const large = process.env.ESKA_BATCH_FILL_FILTER === '1';
  const enumProfile = large || process.env.ESKA_BATCH_FILL_PROFILE === 'enum';
  const referenceName = enumProfile ? 'СостоянияПроверки' : 'Заявка';
  const referenceType = enumProfile ? 'EnumRef' : 'DocumentRef';
  const catalog=process.env.ESKA_BATCH_FILL_OWNER?.startsWith('catalog') === true;
  const column=process.env.ESKA_BATCH_FILL_OWNER?.endsWith('-column') === true;
  const ownerKind=catalog?'catalog':'document', ownerName=catalog?'Клиенты':'Заявка';
  const ownerId=ownerKind+':'+ownerName;
  const rootId=ownerId+(column?'/tabular-section:'+(catalog?'Связи':'Строки'):'');
  const name='НоваяСвязь', file=path.join(source,catalog?'Catalogs':'Documents',ownerName+'.xml');
  const original=await fs.readFile(file,'utf8');
  if (enumProfile) {
    const configuration=await fs.readFile(path.join(source,'Configuration.xml'),'utf8');
    assert.doesNotMatch(configuration,/<DefinedType>/u,'fixture has no defined types');
  }
  const app=await vscode.extensions.getExtension('1c-tooling.eska-explorer').activate();
  await vscode.commands.executeCommand('eska.explorer.connect');
  await until(()=>app.connection.state.kind==='ready','connected');
  const { version, metadataCreation, definedStringCreation, definedResourceCreation } = app.connection.state;
  const legacyFill = process.env.ESKA_SMOKE_EXPECT_OLD === '1';
  if (legacyFill) {
    assert.match(version,/^0\.(53|54)\.0$/u,'compatibility contract for the published backends');
    assert.equal(metadataCreation,true);
    if (version === '0.53.0') {
      assert.equal(definedStringCreation,false);
      assert.equal(definedResourceCreation,false);
    }
  }
  const id=rootId+'/attribute:'+name;
  const createdTab=()=>[...app.propertiesTabs.tabs.values()].find(t=>t.entry.node.id.objectId===id);
  assert.equal(createdTab(),undefined);
  const [project]=(await app.getChildren()).filter(e=>e.node);
  const group=(await app.getChildren(project)).find(e=>e.node?.id.collection?.metadataKind===ownerKind);
  const object=(await app.getChildren(group)).find(e=>e.node?.id.objectId===ownerId);
  let parent=object;
  if (column) {
    const parts=(await app.getChildren(object)).find(e=>e.node?.id.collection?.metadataKind==='tabular-section');
    parent=(await app.getChildren(parts)).find(e=>e.node?.id.objectId===rootId);
  }
  assert.ok(parent);
  const attributes=(await app.getChildren(parent)).find(e=>e.node?.id.collection?.metadataKind==='attribute')??parent;
  assert.ok(attributes);
  const client=await connectWorkbench(until);
  let review, pending;
  try {
    await client.focus();
    await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
    await vscode.commands.executeCommand('eska.explorer.projects.focus');
    await app.view.reveal(attributes,{select:true,focus:true});
    pending=vscode.commands.executeCommand('eska.explorer.createObject',attributes);
    const title=()=>client.evaluate("document.activeElement?.matches('.quick-input-widget input') && document.querySelector('.quick-input-title')?.textContent");
    await until(async()=>/Имя|Name/.test(await title()),'name prompt');
    await client.typeText(name);
    await until(()=>client.evaluate(`document.querySelector('.quick-input-widget input')?.value === ${JSON.stringify(name)}`),'name entered');
    await client.key('Enter','Enter',13);
    if (process.env.ESKA_BATCH_FILL_MODE === 'baseline-wizard') {
      // The former generic creation path immediately writes its default type.
      // This run is confined to the disposable test source.
      await pending;pending=undefined;
      const after=await fs.readFile(file,'utf8');
      assert.notEqual(after,original);
      const fragment=after.slice(after.indexOf('<Name>'+name+'</Name>')).split('</Attribute>')[0];
      assert.match(fragment,/<v8:Type>xs:string<\/v8:Type>/);
      await until(async()=>(await app.getChildren(attributes)).some(e=>e.node?.id.objectId===id),'default field appears');
      await until(()=>createdTab()?.panel.active&&createdTab().state.status==='ready','default field property card');
      const tab=createdTab();
      const ui=await frame(tab);
      try { await ui.screenshot('wizard-before'); } finally {ui.close();}
      await fs.writeFile(path.join(root,'host-result.json'),JSON.stringify({passed:true,locale:vscode.env.language,baselineDefaultString:true}));
      return;
    }
    await until(async()=>/Тип|Type/.test(await title()),'multiple type prompt');
    const selection = large ? ['ProbeCatalog0399','ProbeEnum0399'] : ['Клиенты',referenceName];
    const filter = async value => {
      await client.evaluate("document.querySelector('.quick-input-widget input').focus()");
      await client.key('a','KeyA',65,2);
      if (value) await client.typeText(value); else await client.key('Backspace','Backspace',8);
      await until(()=>client.evaluate(`document.querySelector('.quick-input-widget input')?.value===${JSON.stringify(value)}`),'filter '+value);
    };
    if (large && process.env.ESKA_SCREENSHOT_DIR) {
      // The visible list cannot show the thousands of choices at the same time.
      await client.screenshot(path.join(process.env.ESKA_SCREENSHOT_DIR,'large-picker.png'));
    }
    for (const reference of selection) {
      if(large) await filter(reference);
      let position;
      await until(async()=>position=await client.evaluate(`(() => {
        const item=[...document.querySelectorAll('.quick-input-widget .monaco-list-row')].find(row=>row.getClientRects().length && row.innerText.includes(${JSON.stringify(reference)}) && !/Defined Type|Определяемый тип/.test(row.innerText));
        if(!item)return;
        const box=item.querySelector('.monaco-checkbox,[role=checkbox]')||item;
        const r=box.getBoundingClientRect();return [r.left+Math.min(12,r.width/2),r.top+r.height/2];
      })()`),'reference option '+reference);
      if(large) assert.equal(await client.evaluate(`[...document.querySelectorAll('.quick-input-widget .monaco-list-row')].filter(row=>row.getClientRects().length&&row.innerText.includes(${JSON.stringify(reference)})).length`),1);
      await client.click(...position);
      await until(()=>client.evaluate(`[...document.querySelectorAll('.quick-input-widget .monaco-list-row')].some(row=>row.innerText.includes(${JSON.stringify(reference)}) && !!row.querySelector('[aria-checked=true],input:checked'))`),'reference selected '+reference);
      assert.equal(await fs.readFile(file,'utf8'),original);
      if(process.env.ESKA_CREATE_MODE==='escape-type') {
        await client.key('Escape','Escape',27);await pending;pending=undefined;
        assert.equal(await fs.readFile(file,'utf8'),original);
        assert.equal(createdTab(),undefined,'Escape does not open a card');
        await fs.writeFile(path.join(root,'host-result.json'),JSON.stringify({passed:true,locale:vscode.env.language,escapedType:true}));
        return;
      }
    }
    if(large) {
      await filter('');
      // Re-filter the first selection, ensuring two filtered sections retain state.
      await filter(selection[0]);
      await until(()=>client.evaluate(`[...document.querySelectorAll('.quick-input-widget .monaco-list-row')].some(row=>row.innerText.includes(${JSON.stringify(selection[0])}) && !!row.querySelector('[aria-checked=true],input:checked'))`),'first reference survives filter');
      await filter(selection[1]);
      await until(()=>client.evaluate(`[...document.querySelectorAll('.quick-input-widget .monaco-list-row')].some(row=>row.innerText.includes(${JSON.stringify(selection[1])}) && !!row.querySelector('[aria-checked=true],input:checked'))`),'second reference survives filter');
      await filter('');
    }
    if (enumProfile && process.env.ESKA_SCREENSHOT_DIR) await client.screenshot(path.join(process.env.ESKA_SCREENSHOT_DIR,'wizard-type-picker.png'));
    let ok;
    await until(async()=>ok=await client.evaluate("(()=>{const b=[...document.querySelectorAll('.quick-input-widget .monaco-button')].find(x=>/^(OK|ОК)$/i.test(x.textContent.trim()) && x.getClientRects().length);if(!b)return;const r=b.getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()"),'confirm types');
    await client.click(...ok);
    await until(async()=>/Синоним|Synonym/.test(await title()),'synonym');
    await client.key('Enter','Enter',13);
    await until(async()=>/Комментарий|Comment/.test(await title()),'comment');
    await client.key('Enter','Enter',13);
    review=await frame({selector:'#source:not([hidden])',state:{}});
    const text=await review.evaluate("document.getElementById('changes').textContent");
    assert.ok(selection.every(name=>text.includes(name)),text);
    assert.equal(await fs.readFile(file,'utf8'),original);
    const cancel=process.env.ESKA_CREATE_MODE==='cancel';
    await review.evaluate("document.getElementById("+JSON.stringify(cancel?'cancel':'accept')+").focus()");
    await review.key(' ','Space',32);await pending;pending=undefined;
    if (cancel) {
      assert.equal(await fs.readFile(file,'utf8'),original);
      assert.equal(createdTab(),undefined,'cancelling review does not open a card');
      await fs.writeFile(path.join(root,'host-result.json'),JSON.stringify({passed:true,locale:vscode.env.language,owner:rootId,cancelled:true}));
      return;
    }
    const after=await fs.readFile(file,'utf8');
    const fragment=after.slice(after.indexOf('<Name>'+name+'</Name>')).split('</Attribute>')[0];
    assert.ok(fragment.includes('<v8:Type>cfg:CatalogRef.'+selection[0]+'</v8:Type>'));
    assert.ok(fragment.includes('<v8:Type>cfg:'+referenceType+'.'+selection[1]+'</v8:Type>'));
    assert.equal((fragment.match(/<v8:Type>/gu)||[]).length,2,'exactly the two selected type identities');
    await until(async()=>(await app.getChildren(attributes)).some(e=>e.node?.id.objectId===id),'created field appears');
    await until(()=>createdTab()?.panel.active&&createdTab().state.status==='ready','created field property card opens automatically');
    const tab=createdTab();
    if (legacyFill) {
      assert.doesNotMatch(fragment,/<FillChecking>/u);
      await fs.writeFile(path.join(root,'host-result.json'),JSON.stringify({passed:true,locale:vscode.env.language,composite:true,legacyFill:true,version,owner:rootId}));
      return;
    }
    assert.match(fragment,/<FillChecking>DontCheck<\/FillChecking>/);
    const ui=await frame(tab);
    try {
      await until(async()=>{
        if(tab.state.editing.unlocked)return true;
        await ui.evaluate('(()=>{const b=document.querySelector("#read-only");if(b&&!b.disabled&&b.getAttribute("aria-pressed")!=="true")b.click()})()');
        return false;
      },'unlock field');
      const label=vscode.env.language.startsWith('ru')?'Проверка заполнения':'Fill check';
      const query='document.querySelector('+JSON.stringify('select[aria-label='+JSON.stringify(label)+']')+')';
      assert.equal(await ui.evaluate(query+'.value'),'DontCheck');
      const expected=after.replace(fragment,fragment.replace('<FillChecking>DontCheck</FillChecking>','<FillChecking>ShowError</FillChecking>'));
      const scroll = await ui.evaluate('(()=>{const c='+query+';c.scrollIntoView({block:"center"});c.focus({preventScroll:true});const y=scrollY;c.value="ShowError";c.dispatchEvent(new Event("change",{bubbles:true}));return y})()');
      await until(async()=>!tab.state.editing.busy&&(await fs.readFile(file,'utf8'))===expected,'exact new field mandatory');
      await ui.rendered();
      assert.equal(await ui.evaluate('document.activeElement === '+query),true,'saved control retains focus');
      assert.equal(await ui.evaluate('scrollY'),scroll,'saved card retains scroll position');
      if(enumProfile) await ui.screenshot('wizard-after');
      await ui.evaluate('(()=>{const c='+query+';c.value="DontCheck";c.dispatchEvent(new Event("change",{bubbles:true}))})()');
      await until(async()=>!tab.state.editing.busy&&(await fs.readFile(file,'utf8'))===after,'exact restore');
    } finally {ui.close();}
    await fs.writeFile(path.join(root,'host-result.json'),JSON.stringify({passed:true,locale:vscode.env.language,composite:true,owner:rootId,filteredSelection:large}));
  } finally {review?.close();client.close();}
};
