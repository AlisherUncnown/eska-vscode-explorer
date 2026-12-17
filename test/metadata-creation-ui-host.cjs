const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { frame, until } = require('./webview-host.cjs');
const { connectWorkbench } = require('./query-constructor-dom.cjs');

// Use an IDE backend with legacy creation, e.g. eska-project 0.47.2. The test only changes menu visibility.
exports.run = async () => {
  const f = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const mode = process.env.ESKA_CREATE_MODE ?? 'apply';
  const ru = vscode.env.language.startsWith('ru');
  const name = 'ПризнакПроверки';
  await fs.mkdir(path.join(f.source,'Ext'),{recursive:true});
  await fs.writeFile(path.join(f.source,'Ext','ParentConfigurations.bin'),'{6,0,0,0,0,0}');
  const original = (await fs.readFile(f.descriptor,'utf8')).replace('<ChildObjects>','\n<ChildObjects>');
  await fs.writeFile(f.descriptor,original);
  const extension = vscode.extensions.all.find(e=>e.packageJSON.name==='eska-explorer');
  const explorer = await extension.activate();
  await vscode.commands.executeCommand('eska.explorer.disconnect');
  await vscode.commands.executeCommand('eska.explorer.connect');
  await until(() => explorer.connection.state.kind==='ready' && !explorer.support.loading,'ready tree');
  const root = (await explorer.getChildren()).find(entry=>entry.node);
  const group = (await explorer.getChildren(root)).find(entry=>entry.node?.id.collection?.metadataKind==='catalog');
  const goods = (await explorer.getChildren(group)).find(entry=>entry.node?.label.text==='Товары');
  assert.match(explorer.getTreeItem(goods).contextValue,/Creatable/);
  const client = await connectWorkbench(until);
  let visual;
  const xml = () => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff;
  const expectedText = value => value.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n');
  async function snapshot() {
    await until(xml,'native XML diff');
    const {original:before,modified:after} = vscode.window.tabGroups.activeTabGroup.activeTab.input;
    const docs = await Promise.all([before,after].map(uri=>vscode.workspace.openTextDocument(uri)));
    assert.equal(before.scheme,'eska-metadata-creation');
    assert.equal(after.scheme,before.scheme);
    assert.equal(expectedText(docs[0].getText()),expectedText(original));
    assert.match(docs[1].getText(),new RegExp(`<Name>${name}</Name>`));
    return expectedText(docs[1].getText());
  }
  async function clickAt(selector, match, right=false) {
    let spot, old, stable=0;
    await until(async () => {
      spot = await client.evaluate(`(() => {
        const node=[...document.querySelectorAll(${JSON.stringify(selector)})].find(node=>node.getClientRects().length && new RegExp(${JSON.stringify(match)}).test(node.innerText));
        if(!node)return;
        const rect=node.getBoundingClientRect(), x=rect.left+Math.min(85,rect.width/2);
        for(let y=rect.top+3;y<rect.bottom-2;y+=3){
          if(node.contains(document.elementFromPoint(x,y)))return [x,y];
        }
        node.scrollIntoView({block:'center'});

      })()`);
      stable = spot && JSON.stringify(spot)===old ? stable+1 : 0;
      old=JSON.stringify(spot);
      return stable>=2;
    },match).catch(async error => { throw Error(error.message+' '+JSON.stringify(await client.evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].map(node=>[node.innerText,node.getAttribute('aria-label')])`))); });
    await client.click(...spot,right?'right':'left');
  }
  const quick = ".quick-input-widget:not([style*='display: none']) .quick-input-list .monaco-list-row";
  async function fill(text, title) {
    await until(() => client.evaluate(`document.activeElement?.matches('.quick-input-widget input') &&
      new RegExp(${JSON.stringify(title)},'i').test(document.querySelector('.quick-input-title')?.textContent)`),'native input: '+title);
    await client.submitInput(text);
  }
  try {
    await client.focus();
    await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
    await vscode.commands.executeCommand('workbench.action.closePanel');
    await vscode.commands.executeCommand('eska.explorer.projects.focus');
    await explorer.view.reveal(goods,{select:true,focus:true});
    // Real older backend does not expose role actions. Simulate only the compatibility menu gate.
    assert.equal(explorer.connection.state.roleRightsEditor,false);
    await vscode.commands.executeCommand('setContext','eska.explorer.metadataObjects',false);
    await clickAt('.monaco-list-row','Товары',true);
    await clickAt('.monaco-menu .action-label','Добавить реквизит или табличную часть|Add Attribute or Tabular Section');
    await clickAt(quick,'^(?:Реквизит|Attribute)');
    await fill(name, 'Имя|Name');
    await clickAt(quick,'Булево|Boolean');
    await client.key('Enter','Enter',13);
    await fill('Проверено разработчиком', 'Комментарий|Comment');
    visual=await frame({selector:'#source:not([hidden])',state:{}});
    await until(() => visual.evaluate(`document.getElementById('title').textContent.includes('${name}')`),'semantic review');
    assert.equal(xml(),false);
    assert.match(await visual.evaluate("document.getElementById('title').textContent"),ru?/^Реквизит:/i:/^Attribute:/i);
    assert.match(await visual.evaluate("document.getElementById('changes').textContent"),/Товары/);
    assert.match(await visual.evaluate("document.getElementById('changes').textContent"),ru?/Булево/i:/Boolean/i);
    assert.match(await visual.evaluate("document.getElementById('changes').textContent"),/Проверено разработчиком/);
    assert.equal(await fs.readFile(f.descriptor,'utf8'),original);
    if (process.env.ESKA_CREATE_NARROW==='1') {
      await client.viewport(520,600);
      await until(() => visual.evaluate("innerWidth<=540 && document.documentElement.scrollWidth===innerWidth"),'narrow natural width');
      assert.ok(await visual.evaluate("document.querySelector('#content').getBoundingClientRect().bottom<=document.querySelector('footer').getBoundingClientRect().top && document.querySelector('footer').getBoundingClientRect().bottom<=innerHeight"));
    }
    await vscode.commands.executeCommand('notifications.clearAll');
    if (process.env.ESKA_SCREENSHOT_DIR) await visual.screenshot('after.png');
    await visual.evaluate("document.getElementById('changes').focus()");
    await visual.key('Tab','Tab',9);
    assert.equal(await visual.evaluate("document.activeElement?.id"),'source');
    await visual.key(' ','Space',32);
    const captured = await snapshot();
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    visual.close(); visual=await frame({selector:'#source:not([hidden])',state:{}});
    await until(()=>visual.evaluate("!document.getElementById('accept').disabled"),'review continued after optional XML');
    if (mode==='close') await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    else {
      const sourceDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(f.descriptor));
      if (mode==='dirty') {
        const edit=new vscode.WorkspaceEdit();
        edit.insert(sourceDoc.uri,new vscode.Position(0,0),'<!-- dirty -->');
        assert.equal(await vscode.workspace.applyEdit(edit),true);
      }
      await visual.evaluate("document.getElementById('source').focus()");
      await visual.key('Tab','Tab',9);
      if(mode==='cancel') await visual.key('Tab','Tab',9);
      assert.equal(await visual.evaluate("document.activeElement?.id"),mode==='cancel'?'cancel':'accept');
      await visual.key(' ','Space',32);
      if(mode==='dirty') {
        await until(()=>client.evaluate(`[...document.querySelectorAll('.notification-toast-container')].some(item=>/unsaved|несохран/i.test(item.innerText))`),'dirty descriptor rejected');
        assert.equal(sourceDoc.isDirty,true);
        assert.match(sourceDoc.getText(),/^<!-- dirty -->/);
      }
    }
    await until(()=>!explorer.metadataCreation.active,'operation completes');
    if(mode==='apply') {
      const updated=await fs.readFile(f.descriptor,'utf8');
      assert.equal(expectedText(updated),captured);
      assert.ok(updated.startsWith('\uFEFF') && updated.includes('\r\n') && updated.includes('\n<ChildObjects>'));
      await until(()=>explorer.view.selection[0]?.node?.label?.text===name,'created attribute selected');
    } else assert.equal(await fs.readFile(f.descriptor,'utf8'),original);
    await fs.writeFile(path.join(f.root,'host-result.json'),JSON.stringify({passed:true,locale:vscode.env.language,mode,trueClick:true}));
  } finally { visual?.close(); client.close(); }
};
