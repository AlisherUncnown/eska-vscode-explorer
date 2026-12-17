const assert=require("node:assert/strict"), fs=require("node:fs/promises"), p=require("node:path");
const objectId="document:Заявка", mainRole="role:ROLE0000_КонтрольноеДлинноеИмя";
const roleName=i=>i===0?mainRole.slice(5):"ROLE"+String(i).padStart(4,"0");
const targetName=i=>"Справочник"+String(i).padStart(3,"0");
const make=(kind,name,n)=>`<?xml version="1.0" encoding="UTF-8"?><MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" version="2.22"><${kind} uuid="00000000-0000-4000-8000-${String(n).padStart(12,"0")}"><Properties><Name>${name}</Name></Properties></${kind}></MetaDataObject>`;
const object=(kind,name,value,rls=false)=>`<object><name>${kind}.${name}</name><right><name>Read</name><value>${value}</value>${rls?"<restrictionByCondition><condition>ГДЕ ИСТИНА</condition></restrictionByCondition>":""}</right></object>`;
exports.prepare=async f=>{
 const donor=process.env.ESKA_ROLE_VIEWPORT_DONOR;
 if(!donor||!p.isAbsolute(donor))throw Error("Set ESKA_ROLE_VIEWPORT_DONOR to the isolated stock XML 2.22 demo.");
 await fs.rm(f.source,{recursive:true});
 await fs.cp(p.join(donor,"src"),f.source,{recursive:true});
 await fs.copyFile(p.join(donor,"eska.toml"),p.join(f.root,"eska.toml"));
 const config=p.join(f.source,"Configuration.xml");
 const names=Array.from({length:768},(_,i)=>roleName(i)), objects=Array.from({length:44},(_,i)=>targetName(i));
 const extend=xml=>xml.replace("</ChildObjects>",objects.map(n=>`<Catalog>${n}</Catalog>`).join("")+names.map(n=>`<Role>${n}</Role>`).join("")+"</ChildObjects>");
 await fs.writeFile(config,extend(await fs.readFile(config,"utf8")));
 for (const [i,name] of objects.entries()) await fs.writeFile(p.join(f.source,"Catalogs",name+".xml"),make("Catalog",name,999+i));
 for (let i=0;i<names.length;i+=48) await Promise.all(names.slice(i,i+48).map(async(name,j)=>{
  const n=i+j, base=p.join(f.source,"Roles",name);
  await fs.mkdir(p.join(base,"Ext"),{recursive:true});
  await fs.writeFile(base+".xml",make("Role",name,2000+n));
  // 384 linked roles, including explicit deny (0) and RLS (2); other roles have valid but unlinked files.
  const bits=n%2===0?object("Document","Заявка",n!==0,n===2):"";
  const linked=n===0||process.env.ESKA_ROLE_SELECTION&&n===4?objects.slice(0,40).map(name=>object("Catalog",name,true)).join("")
   :process.env.ESKA_ROLE_SELECTION&&n%2===0?object("Catalog",targetName(4),true):"";
  await fs.writeFile(p.join(base,"Ext","Rights.xml"),`<Rights xmlns="http://v8.1c.ru/8.2/roles" version="2.22"><setForNewObjects>false</setForNewObjects><setForAttributesByDefault>true</setForAttributesByDefault><independentRightsOfChildObjects>false</independentRightsOfChildObjects>${bits+linked}</Rights>`);
 }));
};
exports.run=async()=>{
 const v=require("vscode"), f=JSON.parse(process.env.ESKA_HOST_FIXTURE);
 const {frame,until}=require("./webview-host.cjs"), {connectWorkbench}=require("./query-constructor-dom.cjs"),
 {snapshot,find}=require("./external-spreadsheet-cell-host.cjs");
 const before=await snapshot(f.source), locale=v.env.language, isRu=locale.startsWith("ru");
 const variant=process.env.ESKA_ROLE_VIEWPORT_VARIANT??"new";
 const ex=await v.extensions.all.find(e=>e.packageJSON.name==="eska-explorer").activate();
 await v.commands.executeCommand("eska.explorer.connect");
 await until(()=>ex.connection.state.kind==="ready","ready workspace");
 const calls=[];
 const original=ex.connection.request.bind(ex.connection);
 let delayNext;
 ex.connection.request=async(...args)=>{
  if(args[1]?.startsWith("metadata/role"))calls.push([args[1],args[2]]);
  if(args[1]==="metadata/roleDirectRelations"&&delayNext){
   const delay=delayNext;delayNext=undefined;await delay;
  }
  return original(...args);
 };
 const entry=await find(ex,objectId);assert.ok(entry);
 await v.commands.executeCommand("eska.explorer.roleRights",entry);
 const view=[...ex.roleRightsEditor.views.values()][0];
 await until(()=>view.loaded&&!view.busy,"roles panel load");
 await v.commands.executeCommand("workbench.action.closeSidebar");
 await v.commands.executeCommand("workbench.action.closeAuxiliaryBar");
 const ui=await frame({selector:".workspace .matrix",state:{title:view.panel.title}});
 const work=await connectWorkbench(until);
 const width=Number(process.env.ESKA_ROLE_VIEWPORT_WIDTH??1543);
 await work.viewport(width,1025);
 const geometry=()=>ui.evaluate(`(() => {
  const box=document.querySelector('.table-scroll'), grid=document.querySelector('.workspace'), nav=document.querySelector('.navigator'),
   headers=box.querySelector('thead'), first=box.querySelector('tbody th'), label=first?.querySelector('button'),
   buttons=[...box.querySelectorAll('tbody [data-permission="Read"] .permission-mark')].map(e=>{const r=e.getBoundingClientRect();return [r.x,r.width,r.height];});
  const rect=e=>{const r=e?.getBoundingClientRect();return r&&{x:r.x,y:r.y,bottom:r.bottom,width:r.width,height:r.height};};
  return {innerWidth,innerHeight,grid:rect(grid),table:rect(box),head:rect(headers),nav:rect(nav),first:rect(first),label:rect(label),
   labelBorder:label&&getComputedStyle(label).borderLeftWidth, headPosition:getComputedStyle(headers).position,
   rows:box.querySelectorAll('tbody tr').length, checkboxX:[...new Set(buttons.map(b=>b[0]))], sizes:[...new Set(buttons.map(b=>b.slice(1).join('x'))) ],
   fitting:document.documentElement.scrollWidth<=innerWidth, tooltip:label?.title};
 })()`);
 const click=async selector=>until(()=>ui.evaluate(`(() => {const e=document.querySelector(${JSON.stringify(selector)});if(!e||e.disabled)return false;e.click();return true;})()`),selector);
 const refreshes=()=>calls.filter(([method])=>method==="metadata/roleDirectRelations");
 const state=async()=>{await until(async()=>{
   if(view.busy)return false;
   const box=await geometry();
   if(box.rows!==view.rows.length)return false;
   if(box.innerHeight<900)return false;
   if(variant!=="before"&&(view.pageSize<=8||box.rows<=8))return false;
   return box;
 },"stable viewport and populated matrix").catch(async e=>{throw new Error(JSON.stringify({message:e.message,size:view.pageSize,total:view.total,busy:view.busy,geometry:await geometry()}));}); return geometry(); };
 const shot=async suffix=>{if(isRu&&process.env.ESKA_ROLE_VIEWPORT_EVIDENCE)await work.screenshot(p.join(process.env.ESKA_ROLE_VIEWPORT_EVIDENCE,suffix+".png"));};
 const firstState=await state();
 if(variant==="before"){
   assert.equal(firstState.rows,8);assert.notEqual(firstState.labelBorder,"0px");
   await shot("viewport-before-ru");
 } else {
   assert.ok(firstState.innerHeight>=900&&firstState.innerHeight<=1025);
   assert.ok(firstState.grid.bottom>=firstState.innerHeight-22,JSON.stringify(firstState));
   assert.ok(firstState.rows<=32&&firstState.rows>8);
   assert.equal(firstState.headPosition,"sticky");
   assert.equal(firstState.labelBorder,"0px");
   assert.ok(firstState.label.width>=firstState.first.width-1);
   assert.ok(firstState.tooltip);
   assert.deepEqual(firstState.sizes,["14x14"]);
   assert.equal(firstState.checkboxX.length,1);
   assert.equal(firstState.fitting,true);
   const related=".related-filter input";
   if(variant==="old"){
     assert.equal(await ui.evaluate(`document.querySelector('${related}').disabled`),true);
     assert.equal(await ui.evaluate(`document.querySelector('${related}').checked`),false);
     assert.equal(refreshes().length,0);
   } else {
     assert.equal(await ui.evaluate(`document.querySelector('${related}').checked`),true);
     assert.equal(view.related,true);
     assert.equal(refreshes().length,1,"resizing reuses the already-selected relation set");
     assert.ok(view.total>=384&&view.total<600,JSON.stringify({total:view.total,status:view.relationStatus}));
     assert.ok(view.rows.some(row=>row.id===mainRole),"explicit false counts as linked");
     assert.ok(view.rows.every(row=>row.id!=="role:ROLE0001"));
     await shot("viewport-after-ru");
     await click(related);
     await until(()=>!view.busy&&!view.related&&view.total>=768,"all registered roles");
     assert.ok(view.rows.some(row=>row.id==="role:ROLE0001"));
     await click(related);
     await until(()=>!view.busy&&view.related&&view.total<600,"linked roles again");
     assert.equal(refreshes().length,1);
     await click(".pagination button:last-child");
     await until(()=>!view.busy&&view.offset>0,"next page");
     assert.equal(refreshes().length,1);
     await click(".pagination button:first-child");
     await until(()=>!view.busy&&view.offset===0,"return first page");
     await click(`[data-permission-row="${mainRole}"] th button`);
     await until(()=>view.focus===mainRole,"choose pivot role");
     await click(".segmented button:nth-child(2)");
     await until(()=>!view.busy&&view.mode==="role"&&view.anchor===mainRole,"role perspective");
     assert.equal(view.related,true);
     assert.equal(view.total,41);
     assert.deepEqual(refreshes()[1][1].roleId,mainRole);
     const roleGeometry=await state();assert.equal(roleGeometry.labelBorder,"0px");
     await click(".section-tab button:nth-child(2)");
     await until(()=>!view.busy&&view.configurationMode,"configuration-wide mode still available");
     assert.equal(await ui.evaluate(`document.querySelector('${related}')!==null`),false);
     const count=refreshes().length;
     await click(".section-tab button:first-child");
     await until(()=>!view.busy&&!view.configurationMode&&view.total===41,"configuration-wide returns to same related selection");
     assert.equal(refreshes().length,count);
   }
 }
 let loadingReceipt;
 if(variant==="new"&&process.env.ESKA_ROLE_VIEWPORT_LOADING){
   const baseline=process.env.ESKA_ROLE_VIEWPORT_LOADING==="baseline";
   await v.commands.executeCommand("eska.explorer.roleRights",entry);
   await until(()=>!view.busy&&view.mode==="object"&&view.anchor===objectId,"return to object perspective");
   const total=view.total;
   let release;
   delayNext=new Promise(resolve=>{release=resolve;});
   try{
     await click(".refresh-icon");
     const label=isRu?"Ищу связанные роли…":"Finding related roles…";
     const get=()=>ui.evaluate(`(() => {
       const el=document.querySelector(".relation-loading"), t=document.querySelector(".table-scroll"), s=el?.querySelector(".eska-progress-surface"), body=t.querySelector("tbody");
       return {text:el?.textContent?.trim(),role:el?.getAttribute("role"),busy:t.getAttribute("aria-busy"),hidden:body.hidden,
        spin:s&&getComputedStyle(s,"::before").animationName,empty:document.querySelector(".matrix").innerText.includes(${JSON.stringify(isRu?"Нет записей":"No entries")})};
     })()`);
     await until(async()=>view.busy&&(baseline||((await get()).text===label)),"visible pending relation query");
     const pending=await get();
     if(!baseline){
       assert.equal(pending.text,label);assert.equal(pending.role,"status");
       assert.equal(pending.busy,"true");assert.equal(pending.hidden,true);
       assert.equal(pending.empty,false);assert.equal(pending.spin,"eska-progress-travel");
     }else{
       assert.equal(pending.text,undefined);
     }
     await shot(baseline?"loading-before-ru":"loading-after-ru");
     loadingReceipt={baseline,pending};
   }finally{release();}
   await until(async()=>!view.busy&&view.total===total&&await ui.evaluate("document.querySelector('.relation-loading')===null"),"loading clears and rows return");
   assert.equal(view.relationStatus,"");
 }
 let selectionReceipt;
 if(variant==="new"&&process.env.ESKA_ROLE_SELECTION){
   const old=process.env.ESKA_ROLE_SELECTION==="baseline";
   await v.commands.executeCommand("eska.explorer.roleRights",entry);
   await until(()=>!view.busy&&view.mode==="object"&&view.anchor===objectId,"object pivot for selection");
   const sample=async(name)=>{
     await work.focus();
     await ui.evaluate(`(() => {
       const nav=document.querySelector('.nav-list'), row=[...nav.querySelectorAll('button')].find(el=>el.title.endsWith(${JSON.stringify(name)}));
       nav.scrollTop=52;
       row.scrollIntoView({block:"nearest"});
       row.dataset.selectionProbe="true";
       window.roleTest={nav,row,nodes:[...nav.children],batches:[]};
       const roleTest=window.roleTest;
       roleTest.observer=new MutationObserver(()=>roleTest.batches.push(document.querySelectorAll('tbody tr').length));
       roleTest.observer.observe(document.querySelector('tbody'),{childList:true});
       return true;
     })()`);
     const saved=await ui.evaluate("({offset:window.roleTest.nav.scrollTop})");
     await ui.pointer('[data-selection-probe="true"]',true);
     await until(async()=>view.busy&&await ui.evaluate("document.querySelector('.relation-loading')!==null"),"selection pending");
     const during=await ui.evaluate(`(() => {
       const {nav,row,nodes}=window.roleTest;
       return {same:nodes.every((el,i)=>nav.children[i]===el),disabled:[...nav.children].filter(el=>el.disabled).length,
         focused:document.activeElement===row,offset:nav.scrollTop};
     })()`);
     if(name===targetName(4)) await shot(old?"selection-before-ru":"selection-after-ru");
     return {saved,during};
   };
   const finish=()=>ui.evaluate(`(() => {
     const {nav,row,observer,batches}=window.roleTest; observer.disconnect(); delete row.dataset.selectionProbe;
     return {batches,finalRows:document.querySelectorAll('tbody tr').length,
       current:row.getAttribute('aria-current'),focused:document.activeElement===row,offset:nav.scrollTop};
   })()`);
   selectionReceipt=[];
   for(const pivot of ["object","role"]){
     if(pivot==="role"){
       await click(".segmented button:nth-child(2)");
       await until(()=>!view.busy&&view.mode==="role","role pivot for selection");
     }
     let unblock;
     delayNext=new Promise(resolve=>{unblock=resolve;});
     let result;
     try{ result=await sample(pivot==="object"?targetName(4):roleName(4)); }finally{unblock();}
     await until(async()=>!view.busy&&await ui.evaluate("window.roleTest.row.getAttribute('aria-current')==='true' && document.querySelector('.table-scroll').getAttribute('aria-busy')==='false'"),"selected row and rendered final matrix");
     const final=await finish();
     assert.equal(result.during.same,true);
     assert.equal(result.during.offset,result.saved.offset);
     assert.equal(final.offset,result.saved.offset);
     assert.equal(final.current,"true");
     if(old) {
       assert.ok(result.during.disabled>1);
       assert.equal(result.during.focused,false);
       assert.ok(final.batches.length>1,JSON.stringify(final));
     }
     else {
       assert.equal(result.during.disabled,0);
       assert.equal(result.during.focused,true,JSON.stringify({pivot,result,final}));
       assert.equal(final.focused,true,JSON.stringify({pivot,result,final}));
       assert.ok(final.batches.length<=1,JSON.stringify(final));
     }
     selectionReceipt.push({pivot,...result,final});
   }
 }
 assert.ok(calls.every(([method])=>method==="metadata/roleDirectRelations"||method==="metadata/roleRights"));
 assert.deepEqual(await snapshot(f.source),before);
 await fs.writeFile(p.join(f.root,"host-result.json"),JSON.stringify({passed:true,editor:v.version,variant,locale,firstState,relationReads:refreshes().length,byteExact:true,loadingReceipt,selectionReceipt}));
 work.close(); ui.close();
};
