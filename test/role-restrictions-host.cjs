const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");


const objectId = "document:Заявка";
const roles = ["Absence", "DeleteRead", "ExplicitFalse", "InteractiveDeleteBase", "Restricted", "DefaultOn"];

exports.prepare = async fixture => {
  const donor = process.env.ESKA_RLS_DONOR;
  if (!donor || !path.isAbsolute(donor)) throw new Error("Provide the native synthetic XML 2.20 RLS stand in ESKA_RLS_DONOR.");
  await fs.rm(fixture.source, { recursive: true });
  await fs.cp(path.join(donor,"authored-two-fields","src"), fixture.source, { recursive: true });
  await fs.copyFile(path.join(donor,"authored-two-fields","eska.toml"),path.join(fixture.root,"eska.toml"));
  const configuration = path.join(fixture.source,"Configuration.xml");
  const xml = await fs.readFile(configuration,"utf8");
  await fs.writeFile(configuration,xml.replace(/^[\t ]*<Role>([^<]+)<\/Role>\r?\n/gm,(line,name)=>roles.includes(name)?line:""));
  const roleFiles = path.join(fixture.source,"Roles");
  for (const entry of await fs.readdir(roleFiles,{withFileTypes:true})) {
    if (!roles.includes(path.parse(entry.name).name)) await fs.rm(path.join(roleFiles,entry.name),{recursive:entry.isDirectory()});
  }
  await fs.copyFile(path.join(donor,"missing-call-export","Roles","Absence","Ext","Rights.xml"),
    path.join(roleFiles,"Absence","Ext","Rights.xml"));
  // Add a duplicate to the disposable copy only. No native interpretation of this ambiguous input is implied.
  const ambiguous = path.join(roleFiles,"InteractiveDeleteBase","Ext","Rights.xml");
  const known = await fs.readFile(ambiguous,"utf8");
  const block = known.match(/<restrictionTemplate>[\s\S]*?<\/restrictionTemplate>/);
  assert.ok(block);
  const target = path.join(roleFiles,"DeleteRead","Ext","Rights.xml");
  await fs.writeFile(target,known.replace("</Rights>",block[0]+"</Rights>"));
};

exports.run = async () => {
  const vscode = require("vscode");
  const { frame, until } = require("./webview-host.cjs");
  const { connectWorkbench } = require("./query-constructor-dom.cjs");
  const { snapshot, find } = require("./external-spreadsheet-cell-host.cjs");
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const before = await snapshot(fixture.source);
  const russian = vscode.env.language.startsWith("ru");
  const layout = process.env.ESKA_RLS_CHECK ?? "read";
  const explorer = await vscode.extensions.all.find(e=>e.packageJSON.name==="eska-explorer").activate();
  await vscode.commands.executeCommand("eska.explorer.connect");
  await until(()=>explorer.connection.state.kind==="ready","ready session");
  const requests = [];
  const original = explorer.connection.request.bind(explorer.connection);
  explorer.connection.request = (...args) => {
    if (args[1]?.startsWith("metadata/roleRights")) requests.push([args[1],args[2]]);
    return original(...args);
  };
  const entry = await find(explorer, objectId);
  assert.ok(entry,"document tree route");
  const menu=vscode.extensions.all.find(e=>e.packageJSON.name==="eska-explorer").packageJSON.contributes.menus["view/item/context"].find(row=>row.command==="eska.explorer.roleRights");
  assert.ok([...menu.when.matchAll(/=~ \/([^/]+)\//g)].some(([,regex])=>new RegExp(regex).test(explorer.getTreeItem(entry).contextValue)));
  await vscode.commands.executeCommand("eska.explorer.roleRights",entry);
  const editor = explorer.roleRightsEditor;
  const view = [...editor.views.values()][0];
  await until(()=>view.loaded&&!view.busy,"role rights visible");
  await vscode.commands.executeCommand("workbench.action.closeSidebar");
  await vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar");
  const ui=await frame({selector:".workspace .inspector",state:{title:view.panel.title}});
  const reads=()=>requests.filter(([,a])=>a?.includeRestrictions===true);
  const expression = selector => JSON.stringify(selector);
  const click=async selector=>until(()=>ui.evaluate(`(() => {const e=document.querySelector(${expression(selector)});if(!e||e.disabled)return false;e.click();return true;})()`),selector);
  // Include absent and inherited-only cases that the default direct-relations filter hides.
  if (await ui.evaluate("document.querySelector('.related-filter input:checked') !== null")) {
    await click(".related-filter input");
    await until(() => !view.related && !view.busy, "full permissions matrix");
  }
  const roleRow = name => `[data-permission-row="role:${name}"]`;
  const focus = async name=>{
    await click(roleRow(name)+" th button");
    await until(()=>view.focus==="role:"+name,"selected "+name);
    await until(()=>ui.evaluate(`!!document.querySelector(${JSON.stringify(roleRow(name)+".focused")}) && !document.querySelector('.restriction-toggle[aria-expanded=true]')`),"selection rendered "+name);
  };
  const text = expected => until(()=>ui.evaluate(`document.querySelector("#role-restrictions")?.textContent.includes(${JSON.stringify(expected)})`),expected);
  const capture = async slug => {
    if (!russian || !process.env.ESKA_RLS_EVIDENCE) return;
    const native=await connectWorkbench(until);
    try { await native.screenshot(path.join(process.env.ESKA_RLS_EVIDENCE,slug+".png")); }
    finally { native.close(); }
  };
  try {
    await focus("ExplicitFalse");
    await click(roleRow("ExplicitFalse")+' [data-permission="Read"]');
    assert.equal(reads().length,0,"selecting a pair, cell or expanding the tab never requests RLS");
    const geometry=()=>ui.evaluate(`(() => {
      const expected = [...document.querySelectorAll('tr [data-permission="Read"]')].map(e=>{ const r=e.querySelector('.permission-mark').getBoundingClientRect();return [r.x,r.width,r.height]; });
      return expected;
    })()`);
    const checkGeometry=async()=>{
      const rows=await geometry();
      assert.ok(rows.length>=1);
      assert.ok(rows.every(([x,w,h])=>Math.abs(x-rows[0][0])<0.01&&w===14&&h===14));
    };
    await checkGeometry();
    if (layout !== "read") {
      assert.equal(await ui.evaluate("document.querySelector('.restriction-toggle')!==null"),false);
      await capture("before-ru");
    } else {
      await click('.restriction-toggle[aria-expanded="false"]');
      try { await text(russian?"Явно выключено":"Explicitly disabled"); }
      catch (problem) { throw new Error(JSON.stringify({restriction:view.restrictions,focus:view.focus,rights:view.rows.find(row=>row.id===view.focus)?.rights,requests:reads(),html:await ui.evaluate("document.querySelector('.restrictions')?.innerText")}),{cause:problem}); }
      await text(russian?"Поля: Number, Ref":"Fields: Number, Ref");
      await text("ГДЕ ИСТИНА");
      assert.deepEqual(reads().map(([,a])=>[a.objectId,a.roleId]),[[objectId,"role:ExplicitFalse"]]);
      assert.equal(await ui.evaluate("document.querySelector('.restriction-toggle').getAttribute('aria-expanded')"),"true");
      assert.equal(await ui.evaluate("document.querySelectorAll('#role-restrictions input, #role-restrictions textarea, #role-restrictions [contenteditable]').length"),0);
      await checkGeometry();
      await capture("after-ru");
      await focus("Absence");
      assert.equal(await ui.evaluate("document.querySelector('#role-restrictions').hidden"),true);
      assert.equal(reads().length,1);
      await click('.restriction-toggle[aria-expanded="false"]');
      await text(russian?"Нет объявления в этой роли":"Not declared in this role");
      await focus("DeleteRead");
      await click('.restriction-toggle[aria-expanded="false"]');
      try { await text(russian?"Неоднозначное объявление в этой роли":"Ambiguous declaration in this role"); }
      catch (problem) { throw new Error(JSON.stringify({restriction:view.restrictions,focus:view.focus,requests:reads(),html:await ui.evaluate("document.querySelector('.restrictions')?.innerText")}),{cause:problem}); }
      await focus("InteractiveDeleteBase");
      await click('.restriction-toggle[aria-expanded="false"]');
      await text(russian?"Объявлен в этой роли":"Declared in this role");
      await text("ProbeRule");
      await focus("DefaultOn");
      await click('.restriction-toggle[aria-expanded="false"]');
      await text(russian?"Просмотр недоступен для этой пары или профиля.":"Details are unavailable for this pair or profile.");
      await focus("Restricted");
      await click('.restriction-toggle[aria-expanded="false"]');
      await text(russian?"Для пары нет записей":"No restriction declarations");
      await click(".segmented button:nth-child(2)");
      await until(()=>view.mode==="role"&&!view.busy,"role pivot");
      assert.equal(await ui.evaluate("document.querySelector('#role-restrictions').hidden"),true);
      assert.equal(reads().length,6,"none of the focus or pivot transitions request data");
      await checkGeometry();
      await click('.restriction-toggle[aria-expanded="false"]');
      await text(russian?"Для пары нет записей":"No restriction declarations");
      assert.equal(reads().length,7);
    }
    assert.ok(requests.every(([method])=>method==="metadata/roleRights"),"no preview, apply or other writes");
    assert.deepEqual(await snapshot(fixture.source),before,"all fixture source stays byte-exact");
    await fs.writeFile(path.join(fixture.root,"host-result.json"),JSON.stringify({passed:true,editor:vscode.version,variant:layout,lazyReads:reads().length}));
  } finally {ui.close();}
};
