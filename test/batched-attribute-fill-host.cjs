const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { frame, until } = require('./webview-host.cjs');

exports.run = async () => {
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const baseline = process.env.ESKA_BATCH_FILL_MODE === 'baseline';
  const app = await vscode.extensions.getExtension('1c-tooling.eska-explorer').activate();
  await vscode.commands.executeCommand('eska.explorer.connect');
  await until(() => app.connection.state.kind === 'ready','metadata ready');
  const group = async (entry,kind) => {
    const node = (await app.getChildren(entry)).find(e=>e.node?.id.collection?.metadataKind===kind);
    assert.ok(node, kind); return node;
  };
  const find = async (entry,id) => {
    const node = (await app.getChildren(entry)).find(e=>e.node?.id.objectId===id);
    assert.ok(node,id);return node;
  };
  const caption = vscode.env.language.startsWith('ru')?'Проверка заполнения':'Fill check';
  const selector='select[aria-label='+JSON.stringify(caption)+']';
  const query='document.querySelector('+JSON.stringify(selector)+')';
  const owners=[
    ['catalog','Клиенты','К',null,'Catalogs'],
    ['catalog','Клиенты','КТ','Связи','Catalogs'],
    ['document','Заявка','Д',null,'Documents'],
    ['document','Заявка','ДТ','Строки','Documents'],
  ];
  const enumProfile = process.env.ESKA_BATCH_FILL_PROFILE === 'enum';
  const types = enumProfile
    ? ['Состояние','СтрокаИлиСостояние','КлиентИлиСостояние']
    : ['ФиксСтрока','ТипСтрока','ТипЧисло','ТипЧислоБезЗнака','ДвеСсылки','СтрокаИлиСсылка'];
  const representativeType = enumProfile ? 'КлиентИлиСостояние' : 'ДвеСсылки';
  const snapshot = async () => {
    const objects = new Map();
    for (const relative of await fs.readdir(fixture.source,{recursive:true})) {
      const file = path.join(fixture.source,relative);
      if ((await fs.stat(file)).isFile()) objects.set(relative,await fs.readFile(file));
    }
    return objects;
  };
  const originals = await snapshot();
  const checked=[];
  for (const [kind,obj,suffix,part,folder] of owners) {
    const owner=kind+':'+obj;
    for (const type of types) {
      if (baseline && suffix !== 'Д') continue;
      const [currentRoot]=(await app.getChildren()).filter(entry=>entry.node);
      const entity=await find(await group(currentRoot,kind),owner);
      const parent=part?await find(await group(entity,'tabular-section'),owner+'/tabular-section:'+part):entity;
      const name=type+suffix;
      const id=owner+(part?'/tabular-section:'+part:'')+'/attribute:'+name;
      const direct=(await app.getChildren(parent)).find(e=>e.node?.id.objectId===id);
      const entry=direct??await find(await group(parent,'attribute'),id);
      const file=path.join(fixture.source,folder,obj+'.xml');
      const original=await fs.readFile(file,'utf8');
      await vscode.commands.executeCommand('eska.explorer.properties',entry);
      const tab=[...app.propertiesTabs.tabs.values()].find(tab=>tab.entry.node.id.objectId===id);
      await until(()=>tab?.panel.active && tab.state.status==='ready','property tab '+id);
      const ui=await frame(tab);
      try {
        await until(async()=>{
          if(tab.state.editing.unlocked) return true;
          await ui.evaluate('(()=>{const b=document.querySelector("#read-only"); if(b && !b.disabled && b.getAttribute("aria-pressed")!=="true") b.click();})()');
          return false;
        },'unlock field '+id);
        await until(()=>ui.evaluate('document.querySelectorAll(".property").length>0'),'card visible');
        assert.equal(await ui.evaluate('!!'+query),!baseline,id);
        const representative = suffix==='Д' && type===representativeType;
        if (baseline) {
          if(representative) await ui.screenshot('fill-before');
          continue;
        }
        assert.equal(await ui.evaluate(query+'.value'),'DontCheck',id);
        const start=original.indexOf('<Name>'+name+'</Name>'), end=original.indexOf('</Attribute>',start);
        assert.ok(start>=0&&end>start,id);
        const snippet=original.slice(start,end);
        assert.ok(snippet.includes('<FillChecking>DontCheck</FillChecking>'),id);
        const expected=original.slice(0,start)+snippet.replace('<FillChecking>DontCheck</FillChecking>','<FillChecking>ShowError</FillChecking>')+original.slice(end);
        async function choose(value,want) {
          await ui.evaluate('(()=>{const c='+query+';c.value='+JSON.stringify(value)+';c.dispatchEvent(new Event("change",{bubbles:true}));})()');
          await until(async()=>!tab.state.editing.busy && (await fs.readFile(file,'utf8'))===want,'exact owner XML '+id);
        }
        await choose('ShowError',expected);
        if(representative) {
          await until(()=>ui.evaluate('!'+query+'.disabled'),'save finished');
          // Keep the new property within the captured viewport.
          await ui.evaluate(query+'.scrollIntoView({block:"center"})');
          await ui.screenshot('fill-after');
        }
        await choose('DontCheck',original);
        checked.push(id);
      } finally {ui.close();tab.panel.dispose();
        await until(()=>![...app.propertiesTabs.tabs.values()].includes(tab),'card disposed');
        await new Promise(resolve=>setTimeout(resolve,150));
      }
    }
  }
  assert.deepEqual(await snapshot(),originals,'all original XML and forms restored exactly');
  await fs.writeFile(path.join(fixture.root,'host-result.json'),JSON.stringify({passed:true,locale:vscode.env.language,baseline,checked:checked.length}));
};
