const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { frame, until } = require('./webview-host.cjs');
const { connectWorkbench } = require('./query-constructor-dom.cjs');
exports.run = async () => {
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE), file = fixture.form.path;
  const oldName = 'НомерЗаявки', newName = 'ВходящийНомер';
  const base = (await fs.readFile(file,'utf8')).replace('name="Name" id="1"', `name="${oldName}" id="1"`).replace('<DataPath>Name</DataPath>',`<DataPath>${oldName}</DataPath>`);
  const changed = base.replace('name="'+oldName+'" id="1"', 'name="'+newName+'" id="1"').replace(`<DataPath>${oldName}</DataPath>`,`<DataPath>${newName}</DataPath>`);
  const expectedText = value => value.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n');
  await fs.writeFile(file,base);
  const explorer = await vscode.extensions.all.find(e=>e.packageJSON.name==='eska-explorer').activate();
  await vscode.commands.executeCommand('eska.explorer.connect');
  await vscode.commands.executeCommand('workbench.action.closeSidebar');
  await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
  await vscode.commands.executeCommand('eska.explorer.previewForm', vscode.Uri.file(file));
  const view = await untilValue(() => [...explorer.formPreview.views.values()].find(item=>item.path===file && item.editor?.schema?.writable),'synthetic form supports editing');
  const host = view.frames.get('main');
  let ui = await frame({state:{title:host.panel.title}});
  let review, workbench;
  const click = (target, selector) => target.evaluate(`(() => {const button=document.querySelector(${JSON.stringify(selector)});if(!button || button.disabled)return false;button.click();return true;})()`);
  const explicitXml = () => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff;
  async function checkXml() {
    await until(explicitXml,'XML technical comparison');
    const { original, modified } = vscode.window.tabGroups.activeTabGroup.activeTab.input;
    const docs = await Promise.all([original,modified].map(uri=>vscode.workspace.openTextDocument(uri)));
    assert.deepEqual(docs.map(doc=>expectedText(doc.getText())),[base,changed].map(expectedText));
  }
  async function submit() {
    await until(() => ui.evaluate(`(() => {
      const row=document.querySelector('[data-form-data-path="${oldName}"]');
      if(!row)return false;
      const rect=row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:rect.x+10,clientY:rect.y+10}));
      return true;
    })()`),'attribute row matches its known identity');
    await until(() => click(ui,'[data-edit-action=renameAttribute]'),'context action Rename attribute');
    await until(() => ui.evaluate(`(() => {
      const input=document.querySelector('dialog input[type=text]');
      if(!input)return false;
      input.value=${JSON.stringify(newName)};
      input.dispatchEvent(new Event('input',{bubbles:true}));
      return true;
    })()`),'set new name');
    await click(ui,'dialog button[type=submit]');
  }
  await submit();
  const ru = vscode.env.language.startsWith('ru');
  try {
    review = await frame({selector:'footer #source',state:{}});
    await until(() => review.evaluate("document.getElementById('title').textContent.includes('ВходящийНомер')"),'semantic review');
    assert.equal(explicitXml(),false,'ordinary rename review does not open XML');
    assert.equal(await review.evaluate("document.getElementById('title').textContent"),`${oldName} → ${newName}`);
    assert.match(await review.evaluate("document.getElementById('changes').textContent"),new RegExp(`Name: ${oldName} → ${newName}`));
    assert.equal(await review.evaluate("document.getElementById('source').textContent"),ru?'Сравнить XML':'Compare XML');
    assert.equal(await review.evaluate("document.getElementById('accept').textContent"),ru?'Применить':'Apply');
    assert.equal(await fs.readFile(file,'utf8'),base);
    if (process.env.ESKA_ATTR_NARROW === '1') {
      workbench=await connectWorkbench(until);
      await workbench.viewport(520,600);
      await until(() => review.evaluate("innerWidth<=540 && document.documentElement.scrollWidth===innerWidth"),'narrow natural width');
      const rect=await review.evaluate(`(() => {
        const content=document.querySelector('#content').getBoundingClientRect(), footer=document.querySelector('footer').getBoundingClientRect();
        return [content.bottom,footer.top,footer.bottom,innerHeight];
      })()`);
      assert.ok(rect[0] <= rect[1] && rect[2] <= rect[3], 'footer never overlaps content or falls outside editor');
    }
    await vscode.commands.executeCommand('notifications.clearAll');
    await review.screenshot('after.png');
    await review.evaluate("document.getElementById('changes').focus()");
    await review.key('Tab','Tab',9);
    assert.equal(await review.evaluate("document.activeElement?.id"),'source');
    await review.key(' ','Space',32);
    await checkXml();
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    review.close(); review = await frame({selector:'footer #source',state:{}});
    await until(() => review.evaluate("!document.getElementById('accept').disabled"),'review ready after returning from XML');
    const finalButton = process.env.ESKA_ATTR_CANCEL === '1' ? 'cancel' : 'accept';
    await review.evaluate("document.getElementById('source').focus()");
    await review.key('Tab','Tab',9);
    assert.equal(await review.evaluate("document.activeElement?.id"),'accept');
    if(finalButton==='cancel') await review.key('Tab','Tab',9);
    assert.equal(await review.evaluate("document.activeElement?.id"),finalButton,'keyboard reaches footer action');
    await review.key(' ','Space',32);
    if (finalButton==='accept') {
      await until(async()=>await fs.readFile(file,'utf8')===changed,'confirmed DataPath and attribute updated together');
      await view.editor.pending;
      host.panel.reveal();
      ui.close(); ui = await frame({state:{title:host.panel.title}});
      await until(() => click(ui,'[data-edit-action=undo]'),'built-in button Undo');
      await until(async()=>await fs.readFile(file,'utf8')===base,'Undo restores bytes');
    } else {
      await view.editor.pending;
      assert.equal(await fs.readFile(file,'utf8'),base);
    }
    await fs.writeFile(path.join(fixture.root,'host-result.json'),JSON.stringify({passed:true,locale:vscode.env.language,mode:process.env.ESKA_ATTR_CANCEL==='1'?'cancel':'apply-undo',narrow:process.env.ESKA_ATTR_NARROW==='1'}));
  } finally { review?.close();ui.close();workbench?.close(); }
};
async function untilValue(get,label) {
  let result;
  await until(async () => result=await get(),label);
  return result;
}
