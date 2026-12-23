const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { frame, until } = require('./webview-host.cjs');

exports.run = async function () {
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const descriptor = path.join(fixture.source,'Documents/Заявка.xml');
  const before = await fs.readFile(descriptor);
  const app = await vscode.extensions.getExtension('1c-tooling.eska-explorer').activate();
  await vscode.commands.executeCommand('eska.explorer.connect');
  const [root] = (await app.getChildren()).filter(entry => entry.node);
  async function find(entry,id) {
    const next = (await app.getChildren(entry)).find(item=>item.node?.id.objectId === id);
    assert.ok(next,id); return next;
  }
  async function group(entry,kind) {
    const next = (await app.getChildren(entry)).find(item=>item.node?.id.collection?.metadataKind===kind);
    assert.ok(next,kind); return next;
  }
  const doc = await find(await group(root,'document'),'document:Заявка');
  const part = await find(await group(doc,'tabular-section'),'document:Заявка/tabular-section:Строки');
  const ru = vscode.env.language.startsWith('ru');
  const baseline = process.env.ESKA_REF_MODE === 'before';
  const compact = str => str.replace(/[\u2068\u2069]/g, '');
  async function open(fieldName) {
    const id = 'document:Заявка/tabular-section:Строки/attribute:'+fieldName;
    const entry = (await app.getChildren(part)).find(item=>item.node?.id.objectId===id)
      ?? await find(await group(part,'attribute'),id);
    await vscode.commands.executeCommand('eska.explorer.properties',entry);
    const tab = [...app.propertiesTabs.tabs.values()].find(tab=>tab.entry.node.id.objectId===id);
    await until(()=>tab?.panel.active && tab.state.status==='ready','field loaded');
    const ui = await frame(tab);
    await until(async()=>{
      if(tab.state.editing.unlocked) return true;
      await ui.evaluate('(()=>{const b=document.querySelector("#read-only"); if(b && !b.disabled && b.getAttribute("aria-pressed")!=="true") b.click();})()');
      return false;
    },'unlock field');
    await until(()=>ui.evaluate('document.querySelectorAll(".property-type-trigger").length > 0'),'type controls visible');
    return {ui,tab};
  }
  const ref = await open('СвязаннаяЗаявка');
  try {
    const buttons = await ref.ui.evaluate('[...document.querySelectorAll(".property-type-trigger")].map(b=>b.textContent)');
    assert.equal(buttons.length,baseline?2:1,JSON.stringify(buttons));
    if(baseline) assert.ok(buttons.every(x=>x.includes('DocumentRef.Заявка')));
    else assert.match(compact(buttons[0]),ru?/Документ · ссылка: Заявка/:/Document · reference: Заявка/);
    await ref.ui.screenshot(baseline?'before':'after');
    if (!baseline) {
      await ref.ui.evaluate('document.querySelector(".property-type-trigger").click()');
      await until(()=>ref.ui.evaluate('!!document.querySelector("#property-type-picker .property-type-option")'),'type choices loaded');
      await ref.ui.evaluate('(()=>{const p=document.querySelector("#property-type-picker input[type=search]"); p.value="Заявка"; p.dispatchEvent(new Event("input",{bubbles:true}));})()');
      await until(()=>ref.ui.evaluate('[...document.querySelectorAll(".property-type-option input[type=checkbox]")].some(b=>b.checked)'),'existing selected document type visible');
      await ref.ui.evaluate('document.querySelector("#property-type-picker input[type=search]").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');
      await until(()=>ref.ui.evaluate('!document.querySelector("#property-type-picker")'),'Escape closes picker');
    }
    assert.deepEqual(await fs.readFile(descriptor),before);
  } finally { ref.ui.close(); }
  if (!baseline) {
    const str = await open('Описание');
    try {
      assert.equal(await str.ui.evaluate('document.querySelectorAll(".property-type-trigger").length'),1);
      const idx = str.tab.state.editing.schema.fields.findIndex(f=>f.path.at(-1).key.name==='Length' && f.path[0].key.name==='Type');
      assert.ok(idx>=0,'string length exposed');
      assert.ok(await str.ui.evaluate('!!document.getElementById("edit-'+idx+'")'),'length qualifier remains visible');
    } finally { str.ui.close(); }
  }
  assert.deepEqual(await fs.readFile(descriptor),before);
  await fs.writeFile(path.join(fixture.root,'host-result.json'),JSON.stringify({passed:true,locale:vscode.env.language,baseline,descriptorUnchanged:true}));
};
