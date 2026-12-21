const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { frame, until } = require('./webview-host.cjs');

exports.run = async function () {
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const file = path.join(fixture.source, 'Documents/Заявка.xml');
  const form = path.join(fixture.source, 'Documents/Заявка/Forms/ФормаЗаявки/Ext/Form.xml');
  const original = await fs.readFile(file, 'utf8'), layout = await fs.readFile(form);
  const read = () => fs.readFile(file, 'utf8');
  const app = await vscode.extensions.getExtension('1c-tooling.eska-explorer').activate();
  await vscode.commands.executeCommand('eska.explorer.connect');
  const [root] = (await app.getChildren()).filter(entry => entry.node);
  async function find(entry, id) {
    const next = (await app.getChildren(entry)).find(item => item.node?.id.objectId === id);
    assert.ok(next, id);
    return next;
  }
  async function group(entry, kind) {
    const next = (await app.getChildren(entry)).find(item => item.node?.id.collection?.metadataKind === kind);
    assert.ok(next, kind);
    return next;
  }
  const docId='document:Заявка';
  const doc=await find(await group(root,'document'), docId);
  const header=await find(await group(doc,'attribute'), docId+'/attribute:Клиент');
  const section=await find(await group(doc,'tabular-section'), docId+'/tabular-section:Строки');
  const columnId=docId+'/tabular-section:Строки/attribute:Описание';
  const sectionChildren=await app.getChildren(section);
  const column=sectionChildren.find(entry=>entry.node?.id.objectId===columnId)
    ?? await find(await group(section,'attribute'), columnId);
  const ru=vscode.env.language.startsWith('ru');
  const caption=ru?'Проверка заполнения':'Fill check';
  const selector='select[aria-label='+JSON.stringify(caption)+']';
  async function set(entry, choice, want) {
    await vscode.commands.executeCommand('eska.explorer.properties',entry);
    const tab=[...app.propertiesTabs.tabs.values()].find(tab=>tab.entry.node.id.objectId===entry.node.id.objectId);
    await until(()=>tab?.panel.active && tab.state.status==='ready','the correct property tab is active');
    const ui=await frame(tab);
    try {
      const hasControl=()=>ui.evaluate('!!document.querySelector('+JSON.stringify(selector)+')');
      await until(async()=>{
        if (await hasControl()) return true;
        if (!tab.state.editing?.unlocked && tab.state.status==='ready') {
          await ui.evaluate('(()=>{const b=document.querySelector("#read-only"); if(b && !b.disabled && b.getAttribute("aria-pressed")!=="true") b.click();})()');
          await new Promise(resolve=>setTimeout(resolve,250));
        }
        return hasControl();
      }, 'property editor unlocked: '+tab.state.title);
      const before=await read();
      assert.equal(await ui.evaluate('(()=>{const c=document.querySelector('+JSON.stringify(selector)+'); c.focus(); return c.value;})()'),choice==='ShowError'?'DontCheck':'ShowError');
      assert.equal(await read(), before, 'opening and focusing the control makes no edits');
      await ui.evaluate('(()=>{const c=document.querySelector('+JSON.stringify(selector)+'); c.value='+JSON.stringify(choice)+'; c.dispatchEvent(new Event("change",{bubbles:true}));})()');
      await until(async()=>await read()===want,'only the selected XML value changed');
    } finally {ui.close();}
  }
  function change(input,name,from,to) {
    const index=input.indexOf('<Name>'+name+'</Name>');
    assert.ok(index>=0);
    const begin=input.indexOf('<FillChecking>',index);
    assert.ok(begin>=0);
    const text=input.slice(begin);
    assert.ok(text.startsWith('<FillChecking>'+from+'</FillChecking>'));
    return input.slice(0,begin)+text.replace('<FillChecking>'+from+'</FillChecking>','<FillChecking>'+to+'</FillChecking>');
  }
  await set(header,'ShowError',change(original,'Клиент','DontCheck','ShowError'));
  await set(header,'DontCheck',original);
  const sectionOnly=change(original,'Строки','DontCheck','ShowError');
  await set(section,'ShowError',sectionOnly);
  await set(column,'ShowError',change(sectionOnly,'Описание','DontCheck','ShowError'));
  await set(column,'DontCheck',sectionOnly);
  assert.deepEqual(await fs.readFile(form),layout);
  await fs.writeFile(path.join(fixture.root,'host-result.json'), JSON.stringify({passed:true,locale:vscode.env.language,targets:['Клиент','Строки','Описание']}));
};

