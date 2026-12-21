import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { objectCapability, objectSchema, objectPlan } from '../out/metadata-object-protocol.js';
import { MetadataObjects } from '../out/metadata-objects.js';
import { verifyCommittedSource, verifyObjectSources } from '../out/metadata-object-review.js';
import { resolveSourcePath } from '../out/source.js';
import { MetadataTree } from '../out/tree.js';
import { Connection } from '../out/connection.js';
import { ExplorerError } from '../out/protocol.js';
import { revealHit, revealNode } from '../out/search.js';
import { createTreeProject, descriptor as metadataDescriptor } from './fixture.mjs';
import { editingSchema } from '../out/property-editing.js';
import { propertyChoices } from '../out/properties.js';
import { deferCleanup } from './cleanup.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const wire = value => ({ encoding: 'utf-8', value });
const original = '<Original/>\r\n';
const request = { operation: 'copy', source: 'original', name: 'Twin', parent: null, propertyValues: {}, propertyReferences: {}, propertyTypes: {} };
const schema = { schemaVersion: 1, parent: null, kinds: ['Catalog', 'CommonForm'], operations: ['create','copy','delete'],
  requiredProperties: {}, referenceProperties: {}, typeProperties: {}, uniqueProperties: {}, propertyCaptions: {},
  kindOptions: [{ key: 'catalog', value: 'Catalog', caption: { 'ru-RU': 'Справочник', 'en-US': 'Catalog' } },
    { key: 'common-form', value: 'CommonForm', caption: { 'ru-RU': 'Общая форма', 'en-US': 'Common form' } }] };
function planFor(request, referenced = false) {
  const deleted = request.operation === 'delete';
  return { schemaVersion: 1, valid: true, changed: true, operation: request.operation, objectId: deleted ? 'original' : 'twin',
    prepared: { request, sourceSnapshot: hash('inputs'), identities: deleted ? {} : { old: '11111111-1111-4111-8111-111111111111' }, expectedOutputSnapshot: hash('outputs') },
    files: [{ path: wire('owner.xml'), action: deleted ? 'delete' : 'update', before: { bytes: Buffer.byteLength(original), snapshot: hash(original) }, after: deleted ? null : { bytes: 10, snapshot: hash('outputs') } }],
    directories: [], inputs: [wire('owner.xml'), wire('module.bsl')], references: referenced ? [{ path: wire('module.bsl'), range: { start: 0, end: 4 }, reason: 'bsl_reference', confirmed: true }] : [] };
}

for (const locale of ['ru-RU','en-US']) test(`object schema retains backend captions and negotiates optional API 1.49: ${locale}`, () => {
  assert.equal(objectCapability({ capabilities: {} }), false);
  assert.equal(objectCapability({ apiVersion: { major: 1, minor: 49 }, capabilities: { metadataObjects: { schemaVersion: 1, enabled: true, preparedPlans: true } } }), true);
  assert.throws(() => objectCapability({ apiVersion: { major: 1, minor: 48 }, capabilities: { metadataObjects: { schemaVersion: 1, enabled: true, preparedPlans: true } } }), { code: 'protocolInvalid' });
  assert.equal(objectSchema(schema, null).kindOptions[0].caption[locale], locale === 'ru-RU' ? 'Справочник' : 'Catalog');
  assert.throws(() => objectSchema({ ...schema, parent: 'different' }, null), { code: 'protocolInvalid' });
});

test('kind-specific object discovery validates typed choices and their requested scope',()=>{
  const selected={...schema,selectedKind:'Catalog',initialFields:[{property:'Type',kind:'types',multiple:true,
    options:[{key:{namespace:'http://www.w3.org/2001/XMLSchema',name:'string'},caption:{'ru-RU':'Строка','en-US':'String'}}]}]};
  assert.equal(objectSchema(selected,null,'Catalog').initialFields.length,1);
  assert.throws(()=>objectSchema(selected,null,'CommonForm'),{code:'protocolInvalid'});
  for(const alter of [value=>value.initialFields[0].multiple=false,value=>value.initialFields[0].options[0].key.namespace=4,
    value=>delete value.initialFields[0].options[0].caption['ru-RU'],value=>delete value.initialFields]) {
    const value=structuredClone(selected);alter(value);assert.throws(()=>objectSchema(value,null,'Catalog'),{code:'protocolInvalid'});
  }
});

test('object plans reject malformed snapshots and all paths remain contained', () => {
  assert.equal(objectPlan(planFor(request)).operation, 'copy');
  for (const mutate of [value => value.prepared.sourceSnapshot = 'wrong', value => value.files[0].before.bytes = -1,
    value => value.inputs = [{ value: '../outside' }], value => value.prepared.request.propertyReferences = { Use: 'wrong' },
    value => value.references = [{ path: wire('file'), range: { start: 10, end: 1 }, reason: 'reference', confirmed: true }]]) {
    const value = structuredClone(planFor(request)); mutate(value); assert.throws(() => objectPlan(value), { code: 'protocolInvalid' });
  }
  const root = wire(resolve('.'));
  for (const path of ['../outside','./file','folder//file',resolve('/tmp/outside')]) assert.throws(() => resolveSourcePath(root, wire(path)), { code: 'protocolInvalid' });
  assert.equal(resolveSourcePath(root, wire('Catalogs/New.xml')), resolve('Catalogs/New.xml'));
});

async function fixture(t) {
  const root = await mkdtemp(join(process.env.ESKA_TEST_ROOT ?? resolve('../eska-playground'), 'explorer-objects-'));
  deferCleanup(t, () => rm(root, { recursive: true, force: true }));
  await writeFile(join(root,'owner.xml'),original); await writeFile(join(root,'module.bsl'),'// module');
  return root;
}
function harness(root, options = {}) {
  const calls = [], requests = [], messages = [], inputDefaults = [], inputTitles = [], inputValidations = [], schemaCalls = [], picks = [], progress = [], reviews = [];
  let dirty = options.dirty === 'before', current, ui, attempts = 0, inProgress=false;
  class Uri { constructor(scheme,path) { this.scheme=scheme;this.fsPath=path; } static file(path) { return new Uri('file',path); } }
  class CancellationTokenSource { token={isCancellationRequested:false};cancel(){this.token.isCancellationRequested=true;}dispose(){} }
  const api = { Uri, CancellationTokenSource, ViewColumn: { Active: 1 }, ProgressLocation: { Notification: 15 }, workspace: { isTrusted: true,
    textDocuments: [{ uri: Uri.file(join(root,'module.bsl')), get isDirty(){return dirty;} }] },
    window: {
      async withProgress(settings,task){
        assert.equal(inProgress,false);progress.push(settings);inProgress=true;
        if(options.dirty==='write-progress'&&progress.length===2)dirty=true;
        if(options.stale==='write-progress'&&progress.length===2){current=undefined;ui.stale();}
        try{return await task();}finally{inProgress=false;}
      },
      createWebviewPanel() {
        let receive, closed; let disposed=false;
        const panel={webview:{html:'', async postMessage(value){reviews.push(value); if(options.dirty==='review')dirty=true;
          if(options.changed)await writeFile(join(root,'owner.xml'),'changed'); if(options.stale===true){current=undefined;ui.stale();return;}
          if(value.accept===null) { receive({type:'accept'}); receive({type:'cancel'}); return; }
          receive({type:options.cancel?'cancel':'accept'});},onDidReceiveMessage(callback){receive=callback;queueMicrotask(()=>receive({type:'ready'}));return{dispose(){}};}},
          onDidDispose(callback){closed=callback;return{dispose(){}};},dispose(){if(disposed)return;disposed=true;closed?.();}};
        return panel;
      },
      async showInputBox(value){assert.equal(inProgress,false);inputDefaults.push(value.value);inputTitles.push(value.title);inputValidations.push(value.validateInput?.(""));if(options.checkInput)options.checkInput(value);return options.cancelInput===inputDefaults.length?undefined:options.inputs?.shift()??'Twin';},
      async showQuickPick(items,settings){assert.equal(inProgress,false);picks.push({items,settings});return options.pick?options.pick(items,settings):settings?.canPickMany?items:items.find(item=>item.object===options.template)??items[0];},
      async showInformationMessage(value){messages.push(value);},
      async showErrorMessage(value,...items){assert.equal(inProgress,false);messages.push(value);return options.retry?items[0]:undefined;},
    } };
  const project=options.entry?.project??{info:{root:{kind:'object',objectId:'root'},type:'configuration',sourcePath:wire(root)}};
  const entry=options.entry??{project,node:{id:{kind:'object',objectId:options.operation==='create'?'root':'original'},metadataKind:options.metadataKind??options.schema?.kindOptions[0]?.key??'catalog',parent:options.operation==='create'?null:{kind:'collection',owner:'root',collection:{kind:'metadata',metadataKind:options.schema?.kindOptions[0]?.key??'catalog'}},label:{kind:'name',text:'Original'}}};
  const tree={ async children(owner){if(options.tree)return options.tree.children(owner);return options.template&&owner.node.id.objectId===(options.entry?.node.id.objectId??'root')?[{project,node:{id:{kind:'object',objectId:options.template},metadataKind:options.schema.kindOptions[0].key,label:{kind:'name',text:'Original'}}}]:[];}, async request(_project,method,params){calls.push(method);assert.equal(inProgress,method==='metadata/previewObject'||method==='metadata/applyObject');
    if(options.tree){if(method==='metadata/previewObject')requests.push(structuredClone(params.request));return options.tree.request(_project,method,params);}
    if(method==='metadata/objectSchema'){schemaCalls.push(structuredClone(params));return {...options.schema??schema,...params.kind?{selectedKind:params.kind,initialFields:options.initialFields??[]}:{} };}
    if(method==='metadata/previewObject'){requests.push(structuredClone(params.request));if(options.retry&&attempts++<(options.failures??1))throw new ExplorerError('requestFailed',options.retryDomain??'creation_collision',options.retryDetails);return planFor(params.request,options.referenced);}
    assert.equal(method,'metadata/applyObject');if(options.uncertain)throw new ExplorerError('connectionLost');
    return{schemaVersion:1,changed:true,objectId:params.prepared.request.operation==='delete'?'original':'twin',snapshot:params.prepared.expectedOutputSnapshot};
  } };
  current=tree;ui=new MetadataObjects(api,()=>options.readOnly===true);
  return{ui,calls,requests,messages,inputDefaults,inputTitles,inputValidations,schemaCalls,picks,progress,reviews,run:async()=>(await ui.run(tree,entry,options.operation??'copy',()=>current,options.locale??'ru-RU'))?.node};
}

for(const scenario of [{name:'dirty original input',dirty:'before'},{name:'dirty input during review',dirty:'review'},{name:'disk conflict',changed:true},
  {name:'cancelled review',cancel:true},{name:'readonly file',readOnly:true},{name:'replaced backend',stale:true},{name:'dirty input on entering write progress',dirty:'write-progress'},{name:'replaced backend on entering write progress',stale:'write-progress'}]) test(`object operation never writes after ${scenario.name}`,async t=>{
  const root=await fixture(t),value=harness(root,scenario);deferCleanup(t,()=>value.ui.dispose());
  assert.equal(await value.run(),undefined);assert.equal(value.calls.filter(call=>call==='metadata/applyObject').length,0);
});
for(const locale of ['ru-RU','en-US'])test(`object copy applies exactly once after a localized complete review: ${locale}`,async t=>{
  const root=await fixture(t),value=harness(root,{locale});deferCleanup(t,()=>value.ui.dispose());
  assert.deepEqual(await value.run(),{kind:'object',objectId:'twin'});assert.equal(value.calls.filter(call=>call==='metadata/applyObject').length,1);
  assert.ok(value.reviews[0].detail.includes('owner.xml'));assert.ok(value.reviews[0].detail.includes('11111111-1111-4111-8111-111111111111'));
  assert.deepEqual(value.progress.map(item=>[item.location,item.cancellable]),[[15,false],[15,false]]);
  assert.match(value.progress[0].title,locale==='ru-RU'?/Расчёт/:/Calculating/);
  assert.match(value.progress[1].title,locale==='ru-RU'?/Запись/:/Writing/);
});
test('deletion force follows explicit reference review and a second checked preview',async t=>{
  const root=await fixture(t),value=harness(root,{operation:'delete',referenced:true});deferCleanup(t,()=>value.ui.dispose());
  await value.run();assert.equal(value.requests.length,2);assert.equal(value.requests[0].force,false);assert.equal(value.requests[1].force,true);
  assert.ok(value.reviews[0].detail.includes('module.bsl'));assert.equal(value.calls.filter(call=>call==='metadata/applyObject').length,1);
});
test('predefined deletion with a dependency offers no apply or force, even on a forged accept',async t=>{
  const root=await fixture(t),value=harness(root,{operation:'delete',metadataKind:'predefined-item',referenced:true});
  deferCleanup(t,()=>value.ui.dispose());
  await value.run();
  assert.equal(value.reviews[0].accept,null);
  assert.match(value.reviews[0].detail,/Удаление заблокировано/);
  assert.match(value.reviews[0].detail,/module\.bsl/);
  assert.deepEqual(value.requests.map(request=>request.force),[false]);
  assert.ok(!value.calls.includes('metadata/applyObject'));
});
test('predefined deletion without dependencies shows the source-only warning',async t=>{
  const root=await fixture(t),value=harness(root,{operation:'delete',metadataKind:'predefined-item'});
  deferCleanup(t,()=>value.ui.dispose());
  await value.run();
  assert.match(value.reviews[0].detail,/информационной базе 1С и других расширениях не проверены/);
  assert.deepEqual(value.requests.map(request=>request.force),[false]);
  assert.equal(value.calls.filter(call=>call==='metadata/applyObject').length,1);
});
test('validation failure keeps the entered name for correction',async t=>{
  const root=await fixture(t),value=harness(root,{retry:true,inputs:['Duplicate','Corrected']});deferCleanup(t,()=>value.ui.dispose());
  assert.deepEqual(await value.run(),{kind:'object',objectId:'twin'});assert.equal(value.inputDefaults[1],'Duplicate');assert.equal(value.requests[1].name,'Corrected');
});
test('invalid required values can be corrected without losing the name or entered fields',async t=>{
  const root=await fixture(t),value=harness(root,{operation:'create',retry:true,retryDomain:'object_invalid',
    schema:{...schema,kinds:['ScheduledJob'],kindOptions:[{key:'scheduled-job',value:'ScheduledJob',caption:{'ru-RU':'Регламентное задание','en-US':'Scheduled job'}}],
      requiredProperties:{'scheduled-job':['MethodName']},propertyCaptions:{MethodName:{'ru-RU':'Имя метода','en-US':'Method name'}}},
    inputs:['NewJob','Bad.Value','CommonModule.Tasks.Run']});deferCleanup(t,()=>value.ui.dispose());
  assert.deepEqual(await value.run(),{kind:'object',objectId:'twin'});assert.deepEqual(value.inputDefaults,['','','Bad.Value']);
  assert.equal(value.requests[1].name,'NewJob');assert.equal(value.requests[1].propertyValues.MethodName,'CommonModule.Tasks.Run');
});
for (const [kind,key,property,caption] of [['HTTPService','http-service','RootURL','Корневой URL'],['WebService','web-service','DescriptorFileName','Имя файла дескриптора']]) {
  for (const operation of ['copy','create']) test(`${kind} ${operation} corrects unique properties while preserving the name and prior input`,async t=>{
    const root=await fixture(t),value=harness(root,{operation,retry:true,failures:2,retryDomain:'object_property_conflict',
      retryDetails:{property,value:'original',objectId:'original'},template:operation==='create'?'original':undefined,
      schema:{...schema,kinds:[kind],kindOptions:[{key,value:kind,caption:{'ru-RU':kind,'en-US':kind}}],
        propertyCaptions:{[property]:{'ru-RU':caption,'en-US':property}}},
      inputs:['NewService','stillTaken','available']});deferCleanup(t,()=>value.ui.dispose());
    assert.deepEqual(await value.run(),{kind:'object',objectId:'twin'});
    assert.deepEqual(value.inputDefaults,[operation==='copy'?'OriginalКопия':'','original','stillTaken']);
    assert.deepEqual(value.inputTitles,['Имя',caption,caption]);
    assert.deepEqual(value.requests.map(request=>request.name),['NewService','NewService','NewService']);
    assert.deepEqual(value.requests[2].propertyValues,{[property]:'available'});
    assert.equal(value.requests[2][operation==='copy'?'source':'template'],operation==='copy'?'original':null);
    assert.equal(value.calls.filter(call=>call==='metadata/applyObject').length,1);
    assert.ok(value.messages[0].includes(caption));
  });
}

for(const operation of ['copy','create'])for(const field of [
  {kind:'Method',key:'method',property:'HTTPMethod',before:'GET',after:'POST',caption:'HTTP-метод',
    choices:[{property:'HTTPMethod',kind:'values',multiple:false,options:[{value:'GET',caption:{'ru-RU':'GET','en-US':'GET'}},{value:'POST',caption:{'ru-RU':'POST','en-US':'POST'}}]}]},
  {kind:'URLTemplate',key:'url-template',property:'Template',before:'/original',after:'',caption:'Шаблон',choices:[]},
])test(`${operation} corrects scoped ${field.property} from the shared schema`,async t=>{
  const root=await fixture(t),parent='opaque-owner',source='opaque-source';
  const project={info:{root:{kind:'object',objectId:'root'},type:'configuration',sourcePath:wire(root)}};
  const entry={project,node:{id:{kind:'object',objectId:operation==='copy'?source:parent},metadataKind:operation==='copy'?field.key:field.key==='method'?'url-template':'http-service',
    parent:{kind:'collection',owner:operation==='copy'?parent:'root',collection:{kind:'metadata',metadataKind:field.key}},label:{kind:'name',text:'Original'}}};
  const value=harness(root,{operation,entry,retry:true,retryDomain:'object_property_conflict',retryDetails:{property:field.property,value:field.before},
    template:operation==='create'?source:undefined,initialFields:field.choices,
    schema:{...schema,parent,kinds:[field.kind],kindOptions:[{key:field.key,value:field.kind,caption:{'ru-RU':field.kind,'en-US':field.kind}}],
      uniqueProperties:{[field.key]:[field.property]},propertyCaptions:{[field.property]:{'ru-RU':field.caption,'en-US':field.property}}},
    inputs:field.choices.length?['Twin']:['Twin',''],pick(items){return items.find(item=>item.object===source || item.value===field.after)??items[0];}});
  deferCleanup(t,()=>value.ui.dispose());assert.deepEqual(await value.run(),{kind:'object',objectId:'twin'});
  assert.deepEqual(value.requests.map(request=>request.name),['Twin','Twin']);
  assert.deepEqual(value.requests[1].propertyValues,{[field.property]:field.after});
  assert.equal(value.requests[1][operation==='copy'?'source':'template'],operation==='copy'?source:null);
  assert.ok(value.schemaCalls.every(call=>call.parent===parent));
  assert.equal(value.schemaCalls.at(-1).kind,field.kind);
  if(field.choices.length){
    assert.equal(value.inputDefaults.length,1);const picked=value.picks.at(-1);
    assert.equal(picked.settings.title,field.caption);assert.equal(picked.items[0].picked,true);
  }else{
    assert.equal(value.inputTitles[1],field.caption);assert.equal(value.inputValidations[1],undefined);
  }
});

test('cancelling a unique property correction never publishes the incomplete copy',async t=>{
  const root=await fixture(t),value=harness(root,{retry:true,retryDomain:'object_property_conflict',
    retryDetails:{property:'RootURL',value:'original'},cancelInput:2});deferCleanup(t,()=>value.ui.dispose());
  assert.equal(await value.run(),undefined);
  assert.equal(value.calls.filter(call=>call==='metadata/applyObject').length,0);
});

for (const field of [
  {property:'Source',kind:'types',multiple:true,options:[{key:{namespace:'http://v8.1c.ru/8.1/data/enterprise/current-config',name:'DocumentObject.Loan'},caption:{'ru-RU':'ДокументОбъект. Выдача займа','en-US':'Document object. Loan'}}]},
  {property:'Documents',kind:'references',multiple:true,options:[{value:'Document.Loan',caption:{'ru-RU':'Выдача займа','en-US':'Loan'}}]},
  {property:'Task',kind:'references',multiple:false,options:[{value:'Task.Initial',caption:{'ru-RU':'Первая','en-US':'Initial'}},{value:'Task.Followup',caption:{'ru-RU':'Следующая','en-US':'Followup'}}]},
  {property:'Group',kind:'values',multiple:false,options:[{value:'ActionsPanelTools',caption:{'ru-RU':'Сервис','en-US':'Tools'}},{value:'FormCommandBarImportant',caption:{'ru-RU':'Важное','en-US':'Important'}}]},
]) test(`initial ${field.kind}/${field.property} choices preserve checked identities and input on retry`,async t=>{
  const root=await fixture(t);
  let selections=0;
  const value=harness(root,{operation:'create',retry:true,retryDomain:'object_invalid',initialFields:[field],
    schema:{...schema,kinds:['EventSubscription'],
      kindOptions:[{key:'event-subscription',value:'EventSubscription',caption:{'ru-RU':'Подписка на событие','en-US':'Event subscription'}}],
      requiredProperties:{'event-subscription':[field.property]},
      typeProperties:field.kind==='types'?{'event-subscription':[field.property]}:{},
      referenceProperties:field.kind==='references'&&field.multiple?{'event-subscription':[field.property]}:{}},
    inputs:['NewObject'],pick(items,settings){
      assert.equal(settings.matchOnDescription,true);
      if(selections++===0) assert.equal(items.every(item=>!item.picked),true);
      else assert.equal(items[0].picked,true);
      return field.multiple?items:selections===1?items.at(-1):items[0];
    }});deferCleanup(t,()=>value.ui.dispose());
  assert.deepEqual(await value.run(),{kind:'object',objectId:'twin'});assert.equal(selections,2);
  assert.deepEqual(value.inputDefaults,['']);
  const request=value.requests[1];
  assert.equal(request.name,'NewObject');
  if(field.kind==='types')assert.deepEqual(request.propertyTypes,{Source:field.options.map(option=>option.key)});
  else if(field.multiple)assert.deepEqual(request.propertyReferences,{[field.property]:field.options.map(option=>option.value)});
  else assert.deepEqual(request.propertyValues,{[field.property]:field.options.at(-1).value});
});

test('missing initial choices explain the dependency and never fall back to manual XML names',async t=>{
  const root=await fixture(t),value=harness(root,{operation:'create',initialFields:[{property:'Task',kind:'references',multiple:false,options:[]}],
    schema:{...schema,kinds:['BusinessProcess'],kindOptions:[{key:'business-process',value:'BusinessProcess',caption:{'ru-RU':'Бизнес-процесс','en-US':'Business process'}}],
      requiredProperties:{'business-process':['Task']}}});deferCleanup(t,()=>value.ui.dispose());
  assert.equal(await value.run(),undefined);assert.equal(value.requests.length,0);
  assert.equal(value.inputDefaults.length,1);assert.ok(value.messages.some(message=>message.includes('подходящих объектов')));
});

test('a source buffer made dirty during asynchronous hashing blocks publication',async t=>{
  const root=await fixture(t);let dirty=false,checks=0;
  const api={Uri:{file:fsPath=>({scheme:'file',fsPath})},workspace:{textDocuments:[{uri:{scheme:'file',fsPath:join(root,'module.bsl')},get isDirty(){return dirty;}}]}};
  await assert.rejects(verifyObjectSources(api,wire(root),planFor(request),()=>false,()=>{if(++checks===2)dirty=true;}),{domain:'creation_dirty_source'});
});

test('lost object acknowledgement reports uncertainty and never retries',async t=>{
  const root=await fixture(t),value=harness(root,{uncertain:true});deferCleanup(t,()=>value.ui.dispose());
  assert.equal(await value.run(),undefined);assert.equal(value.calls.filter(call=>call==='metadata/applyObject').length,1);assert.ok(value.messages.some(text=>text.includes('не подтверждён')));
});

for(const method of ['metadata/applyObject','metadata/applyFormEdit','metadata/applyXdtoEdit','metadata/wsImportApply','metadata/pictureImportApply']) test(`${method} is never retried after a stale generation`,async()=>{
  let calls=0;const project={info:{projectId:'project',generation:'1',eventSequence:'1'}};
  const tree=Object.assign(Object.create(MetadataTree.prototype),{session:{sessionId:'session'},scopes:new Map(),async drainInputs(){},
    connection:{async request(){calls++;throw new ExplorerError('requestFailed','stale_generation');}}});
  await assert.rejects(tree.request(project,method));assert.equal(calls,1);
});

const executable=process.env.ESKA_TEST_BINARY;
for(const locale of ['ru-RU','en-US'])test(`real Rust object/form creation, copying, removal and reveal: ${locale}`,{skip:!executable},async t=>{
  const root=await fixture(t),fixtureSource=await createTreeProject(root);
  await mkdir(join(fixtureSource.source,'Ext'),{recursive:true});await writeFile(join(fixtureSource.source,'Ext','ParentConfigurations.bin'),'{6,0,0,0,0,0}');
  const connection=new Connection('test',()=>{},()=>{});deferCleanup(t,()=>connection.dispose());await connection.connect({executable,path:root,locale,name:'objects'});
  const state=connection.state;assert.equal(state.kind,'ready');assert.equal(state.metadataObjects,true);
  const tree=new MetadataTree(connection,state.session,()=>{},()=>{});deferCleanup(t,()=>tree.dispose());const project=tree.projects[0];
  const discovery=objectSchema(await tree.request(project,'metadata/objectSchema',{parent:null}),null);
  assert.ok(discovery.kindOptions.find(option=>option.key==='common-form').caption[locale]);
  assert.deepEqual(discovery.uniqueProperties['http-service'],['RootURL']);
  assert.deepEqual(discovery.uniqueProperties['web-service'],['DescriptorFileName']);
  for(const [kind,property,choiceKind] of [['EventSubscription','Source','types'],['FunctionalOptionsParameter','Use','references'],['CommonCommand','Group','values']]) {
    const selected=objectSchema(await tree.request(project,'metadata/objectSchema',{parent:null,kind}),null,kind);
    const field=selected.initialFields.find(field=>field.property===property);assert.equal(field.kind,choiceKind);
    assert.ok(field.options.length);assert.ok(field.options.every(option=>typeof option.caption[locale]==='string'));
    if(choiceKind==='types')assert.ok(field.options.some(option=>option.key.name==='CatalogObject.Товары'));
    if(choiceKind==='references')assert.ok(field.options.some(option=>option.value==='Catalog.Товары'));
  }
  const input={operation:'create',kind:'CommonForm',name:'FormThroughExplorer',parent:null,template:null,propertyValues:{},propertyReferences:{},propertyTypes:{}};
  const plan=objectPlan(await tree.request(project,'metadata/previewObject',{request:input}));assert.deepEqual(plan.prepared.request,input);assert.ok(plan.inputs.length);
  const result=await tree.request(project,'metadata/applyObject',{prepared:plan.prepared});
  const created=await revealHit(tree,project,{objectId:result.objectId,node:{kind:'object',objectId:result.objectId}});assert.equal(created.node.label.text,input.name);
  const formSchema=await tree.request(project,'metadata/formEditSchema',{form:result.objectId});assert.equal(formSchema.writable,true);
  const copy=objectPlan(await tree.request(project,'metadata/previewObject',{request:{operation:'copy',source:result.objectId,name:'FormTwin',parent:null,propertyValues:{},propertyReferences:{},propertyTypes:{}}}));
  assert.notEqual(Object.values(copy.prepared.identities)[0],Object.values(plan.prepared.identities)[0]);
  const copied=await tree.request(project,'metadata/applyObject',{prepared:copy.prepared});
  assert.deepEqual(await readFile(join(fixtureSource.source,'CommonForms',input.name,'Ext','Form.xml')),await readFile(join(fixtureSource.source,'CommonForms','FormTwin','Ext','Form.xml')));
  const deletion=objectPlan(await tree.request(project,'metadata/previewObject',{request:{operation:'delete',object:copied.objectId,force:false}}));
  await tree.request(project,'metadata/applyObject',{prepared:deletion.prepared});
  await assert.rejects(readFile(join(fixtureSource.source,'CommonForms','FormTwin.xml')),error=>error.code==='ENOENT');
  assert.ok(await readFile(join(fixtureSource.source,'CommonForms',input.name+'.xml')));

  for (const [kind,property,folder] of [['HTTPService','RootURL','HTTPServices'],['WebService','DescriptorFileName','WebServices']]) {
    const originalName=`Original${kind}`;
    const creating=objectPlan(await tree.request(project,'metadata/previewObject',{request:{...input,kind,name:originalName}}));
    const original=await tree.request(project,'metadata/applyObject',{prepared:creating.prepared});
    const sourcePath=join(fixtureSource.source,folder,originalName+'.xml');
    const before=await readFile(sourcePath,'utf8');
    for(const operation of ['copy','create']) {
      const request=operation==='copy'
        ? {operation,source:original.objectId,name:`Copied${kind}`,parent:null,propertyValues:{},propertyReferences:{},propertyTypes:{}}
        : {...structuredClone(input),kind,name:`Templated${kind}`,template:original.objectId};
      let conflict;
      await assert.rejects(tree.request(project,'metadata/previewObject',{request}),error=>{
        assert.equal(error.domain,'object_property_conflict');assert.equal(error.details.property,property);
        assert.equal(typeof error.details.value,'string');conflict=error.details;return true;
      });
      request.propertyValues[property]=`${operation}-${conflict.value}`;
      const retry=objectPlan(await tree.request(project,'metadata/previewObject',{request}));
      await tree.request(project,'metadata/applyObject',{prepared:retry.prepared});
      const copy=await readFile(join(fixtureSource.source,folder,request.name+'.xml'),'utf8');
      assert.ok(copy.includes(`<${property}>${request.propertyValues[property]}</${property}>`));
      assert.equal(await readFile(sourcePath,'utf8'),before);
    }
  }

  // Exercise the same structured changes used by the host's native multi-select dialogs.
  for (const [kind,name,property,changeKind] of [['Constant','TypedSetting','Type','types'],['Subsystem','ObjectSelection','Content','references']]) {
    const creating = objectPlan(await tree.request(project,'metadata/previewObject',{
      request:{...input,kind,name}
    }));
    const object = await tree.request(project,'metadata/applyObject',{prepared:creating.prepared});
    const editing = editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId:object.objectId}));
    const field = editing.fields.find(field=>field.path.at(-1).key.name===property && field.schema.kind===changeKind);
    assert.ok(field,`${kind}.${property} has a writable structured schema`);
    const choices = await tree.request(project,changeKind==='types'?'metadata/propertyTypeChoices':'metadata/propertyReferenceChoices',{
      objectId:object.objectId,path:field.path
    });
    const selected = choices.choices.filter(choice=>changeKind==='types'
      ? choice.key.namespace==='http://www.w3.org/2001/XMLSchema' && ['string','boolean'].includes(choice.key.name)
      : ['Catalog.Товары','Catalog.Покупатели'].includes(choice.value));
    assert.equal(selected.length,2);
    const change = changeKind==='types' ? {kind:changeKind,keys:selected.map(choice=>choice.key)}
      : {kind:changeKind,values:selected.map(choice=>choice.value)};
    const updated = await tree.request(project,'metadata/updateProperty',{
      objectId:object.objectId,snapshot:editing.snapshot,path:field.path,change,
      ...(field.linked ? {contextSnapshot:editing.contextSnapshot} : {})
    });
    const current = editingSchema(updated.editing).fields.find(item=>JSON.stringify(item.path)===JSON.stringify(field.path));
    assert.deepEqual(changeKind==='types'?current.schema.keys:current.schema.values,changeKind==='types'?change.keys:change.values);
    const xml = await readFile(join(fixtureSource.source,kind==='Constant'?'Constants':'Subsystems',name+'.xml'),'utf8');
    for (const value of changeKind==='types'?[':string</',':boolean</']:change.values) assert.ok(xml.includes(value),`${kind}.${property} persists ${value}`);
  }
});

for(const locale of ['ru-RU','en-US'])test(`real object wizard fills required child properties in the selected owner: ${locale}`,{skip:!executable},async t=>{
  const root=await fixture(t),source=await createTreeProject(root);
  await mkdir(join(source.source,'Ext'),{recursive:true});await writeFile(join(source.source,'Ext','ParentConfigurations.bin'),'{6,0,0,0,0,0}');
  const connection=new Connection('test',()=>{},()=>{});deferCleanup(t,()=>connection.dispose());await connection.connect({executable,path:root,locale,name:'child-objects'});
  const state=connection.state;assert.equal(state.kind,'ready');
  const tree=new MetadataTree(connection,state.session,()=>{},()=>{});deferCleanup(t,()=>tree.dispose());const project=tree.projects[0];
  async function seed(kind,name,parent=null,propertyReferences={},propertyValues={}) {
    const request={operation:'create',kind,name,parent,template:null,propertyValues,propertyReferences,propertyTypes:{}};
    const plan=objectPlan(await tree.request(project,'metadata/previewObject',{request}));
    const result=await tree.request(project,'metadata/applyObject',{prepared:plan.prepared});
    return revealHit(tree,project,{objectId:result.objectId,node:{kind:'object',objectId:result.objectId}});
  }
  async function create(owner,kind,name,property,answer) {
    const parent=owner.node.id.objectId;
    const schema=objectSchema(await tree.request(project,'metadata/objectSchema',{parent,kind}),parent,kind);
    const expected=property?schema.propertyCaptions[property][locale]:undefined;
    const where=(await tree.children(owner)).find(item=>item.node.id.kind==='collection'
      && item.node.id.collection.kind==='metadata' && item.node.id.collection.metadataKind.toLowerCase()===kind.toLowerCase())??owner;
    const value=harness(root,{operation:'create',tree,entry:where,locale,
      inputs:property&&!Array.isArray(answer)?[name,answer]:[name],
      pick(items,settings){
        if(settings.canPickMany) return items.filter(item=>answer.includes(item.value));
        return items.find(item=>item.metadata?.value===kind)??items[0];
      }});deferCleanup(t,()=>value.ui.dispose());
    const object=await value.run();assert.ok(object,JSON.stringify(value.messages));
    assert.equal(value.requests.length,1);assert.equal(value.requests[0].parent,parent);
    assert.equal(value.requests[0].name,name);assert.equal(value.reviews.length,0);
    if(property){
      if(Array.isArray(answer)) {
        assert.deepEqual(value.requests[0].propertyReferences,{[property]:answer});
        assert.ok(value.picks.some(pick=>pick.settings.title===expected && pick.settings.canPickMany));
      }else{
        assert.deepEqual(value.requests[0].propertyValues,{[property]:answer});assert.equal(value.inputTitles[1],expected);
      }
      if(locale==='ru-RU')assert.notEqual(expected,property);
    }
    return revealHit(tree,project,{objectId:object.objectId,node:object});
  }
  const http=await seed('HTTPService','Http');
  const template=await seed('URLTemplate','Route',http.node.id.objectId,{}, {Template:'/source'});
  const method=await create(template,'Method','Read','Handler','HandleRequest');
  async function correct(source,owner,kind,operation,name,property,answer,enumeration) {
    const value=harness(root,{operation,tree,entry:operation==='copy'?source:owner,locale,retry:true,
      inputs:enumeration?(operation==='create'?[name,'HandleRequest']:[name]):[name,answer],pick(items){
        return items.find(item=>item.metadata?.value===kind || item.object===source.node.id.objectId || item.value===answer)??items[0];
      }});deferCleanup(t,()=>value.ui.dispose());
    const object=await value.run();assert.ok(object,JSON.stringify(value.messages));
    assert.deepEqual(value.requests.map(request=>request.name),[name,name]);
    assert.deepEqual(value.requests[1].propertyValues,{...(operation==='create'&&enumeration?{Handler:'HandleRequest'}:{}),[property]:answer});
    if(enumeration) {
      assert.equal(value.inputDefaults.length,operation==='create'?2:1);
      assert.ok(value.picks.at(-1).items.some(item=>item.value==='GET'));
      assert.ok(value.picks.at(-1).items.some(item=>item.value==='POST'));
    } else assert.equal(value.inputValidations[1],undefined);
    const result=await revealHit(tree,project,{objectId:object.objectId,node:object});
    assert.equal(result.node.parent.kind==='object'?result.node.parent.objectId:result.node.parent.owner,owner.node.id.objectId);
  }
  await correct(method,template,'Method','copy','Post','HTTPMethod','POST',true);
  await correct(method,template,'Method','create','Patch','HTTPMethod','PATCH',true);
  await correct(template,http,'URLTemplate','copy','EmptyRoute','Template','',false);
  await seed('URLTemplate','DefaultRoute',http.node.id.objectId,{}, {Template:'/*'});
  await correct(template,http,'URLTemplate','create','OtherRoute','Template','/another',false);
  const blank=harness(root,{operation:'create',tree,entry:template,locale,retry:true,inputs:['Delete','HandleDelete'],
    pick(items){return items.find(item=>item.metadata?.value==='Method' || item.object===null || item.value==='DELETE')??items[0];}});
  deferCleanup(t,()=>blank.ui.dispose());assert.ok(await blank.run(),JSON.stringify(blank.messages));
  assert.deepEqual(blank.requests.map(request=>request.name),['Delete','Delete']);
  assert.deepEqual(blank.requests[1].propertyValues,{Handler:'HandleDelete',HTTPMethod:'DELETE'});
  const web=await seed('WebService','Web');
  const operation=await create(web,'Operation','Execute','ProcedureName','ExecuteOperation');
  await create(operation,'Parameter','Argument');
  const webXml=await readFile(join(source.source,'WebServices','Web.xml'),'utf8');
  assert.match(webXml,/<XDTOValueType>xs:string<\/XDTOValueType>/);
  const document=await seed('Document','Posted');
  await seed('Attribute','Amount',document.node.id.objectId);
  const journal=await seed('DocumentJournal','Journal',null,{RegisteredDocuments:['Document.Posted']});
  await create(journal,'Column','Amount','References',['Document.Posted.Attribute.Amount']);
  const xml=await readFile(join(source.source,'DocumentJournals','Journal.xml'),'utf8');
  assert.ok(xml.includes('Document.Posted.Attribute.Amount'));
});

for(const locale of ['ru-RU','en-US'])test(`collection Add fixes the kind and owner, and module roles are exhausted: ${locale}`,{skip:!executable},async t=>{
  const root=await fixture(t),source=await createTreeProject(root);
  await mkdir(join(source.source,'Ext'),{recursive:true});await writeFile(join(source.source,'Ext','ParentConfigurations.bin'),'{6,0,0,0,0,0}');
  const connection=new Connection('test',()=>{},()=>{});deferCleanup(t,()=>connection.dispose());await connection.connect({executable,path:root,locale,name:'context-creation'});
  const state=connection.state;assert.equal(state.kind,'ready');
  const tree=new MetadataTree(connection,state.session,()=>{},()=>{});deferCleanup(t,()=>tree.dispose());const project=tree.projects[0];
  async function collection(owner,kind){return (await tree.children(owner)).find(entry=>entry.node.id.kind==='collection'&&entry.node.id.collection.metadataKind===kind);}
  async function add(entry,name,expectedKind,expectedParent){
    assert.ok(entry);
    const value=harness(root,{operation:'create',tree,entry,locale,inputs:[name],pick(){throw Error('selected collection must not ask for kind or template');}});
    deferCleanup(t,()=>value.ui.dispose());const node=await value.run();assert.ok(node,JSON.stringify(value.messages));
    assert.equal(value.requests[0].kind,expectedKind);assert.equal(value.requests[0].parent,expectedParent);assert.equal(value.requests[0].template,null);
    assert.equal(value.reviews.length,0);assert.equal(value.inputDefaults.length,1);assert.equal(value.calls.filter(call=>call==='metadata/applyObject').length,1);
    return revealHit(tree,project,{objectId:node.objectId,node});
  }
  const catalog=await add(await collection(await tree.root(project),'catalog'),'ContextCatalog','Catalog',null);
  const owner=catalog.node.id.objectId;
  const field=await add(await collection(catalog,'attribute'),'Value','Attribute',owner);
  await add(field,'AnotherValue','Attribute',owner);
  const table=await add(await collection(catalog,'tabular-section'),'Lines','TabularSection',owner);
  await add(table,'Item','Attribute',table.node.id.objectId);
  await add(await collection(catalog,'form'),'Card','Form',owner);
  const noGeneric=harness(root,{operation:'create',tree,entry:catalog,locale});
  deferCleanup(t,()=>noGeneric.ui.dispose());assert.equal(await noGeneric.run(),undefined);assert.deepEqual(noGeneric.calls,[]);
  const modules=async()=> (await tree.children(catalog)).find(entry=>entry.node.id.kind==='collection'&&entry.node.id.collection.kind==='modules');
  assert.equal((await modules()).node.state,'empty');
  assert.equal((await modules()).node.objectCreation,true);
  for(const role of ['object','manager']){
    const value=harness(root,{operation:'create',tree,entry:await modules(),locale,pick(items,settings){
      assert.equal(role,'object');assert.deepEqual(items.map(item=>item.role).sort(),['manager','object']);
      assert.equal(settings.title,locale==='ru-RU'?'Какой модуль создать?':'Which module to create?');
      assert.ok(items.every(item=>item.description===undefined));return items.find(item=>item.role===role);
    }});
    deferCleanup(t,()=>value.ui.dispose());const node=await value.run();assert.deepEqual(node,{kind:'module',owner,role},JSON.stringify(value.messages));
    assert.equal(value.inputDefaults.length,0);assert.deepEqual(value.requests,[{operation:'create-module',owner,role}]);
    const module=await revealNode(tree,project,node);assert.equal(module.node.id.role,role);
  }
  const group=(await tree.children(catalog)).find(entry=>entry.node.id.kind==='collection'&&entry.node.id.collection.kind==='modules');
  assert.ok(group);
  assert.equal(group.node.objectCreation,false);
  const exhausted=harness(root,{operation:'create',tree,entry:group,locale});deferCleanup(t,()=>exhausted.ui.dispose());
  assert.equal(await exhausted.run(),undefined);assert.equal(exhausted.requests.length,0);assert.equal(exhausted.inputDefaults.length,0);
  assert.equal((await tree.children(group)).length,2);
});

test('object review detects dirty dependencies opened through a symlink or junction', async t => {
  const root = await fixture(t);
  const alias = join(root, 'alias');
  await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const api = { Uri: { file: fsPath => ({ scheme: 'file', fsPath }) }, workspace: {
    textDocuments: [{ uri: { scheme: 'file', fsPath: join(alias, 'module.bsl') }, isDirty: true }],
  } };
  await assert.rejects(verifyObjectSources(api, wire(root), planFor(request), () => false, () => {}),
    { domain: 'creation_dirty_source' });
  api.workspace.textDocuments[0].isDirty = false;
  await verifyObjectSources(api, wire(root), planFor(request), () => false, () => {});
});


for (const operation of ["create", "copy", "delete"]) test(`standard attributes reject direct ${operation} commands before any prompts or requests`, async t => {
  const root = await fixture(t);
  for (const id of [
    { kind: "standardAttribute", owner: "catalog:Goods", name: "Code" },
    { kind: "collection", owner: "catalog:Goods", collection: { kind: "standardAttributes" } },
  ]) {
    const value = harness(root, { operation, entry: { project: { info: { root: { kind: "object", objectId: "root" }, type: "configuration", sourcePath: wire(root) } }, node: { id } } });
    deferCleanup(t, () => value.ui.dispose());
    assert.equal(await value.run(), undefined);
    assert.deepEqual(value.calls, []);
    assert.deepEqual(value.inputTitles, []);
    assert.deepEqual(value.picks, []);
  }
});

test('committed navigation refuses a different ID or changed bytes at the same logical ID',async t=>{
  const root=await fixture(t), path=wire('owner.xml'), id={kind:'object',objectId:'created'};
  const node={node:{id},project:{info:{sourcePath:wire(root)}}};
  const files=[{path,action:'create',before:null,after:{bytes:Buffer.byteLength(original),snapshot:hash(original)}}];
  const tree={async request(project,method,params){assert.equal(project,node.project);assert.equal(method,'metadata/source');
    assert.deepEqual(params.node,id);return {sources:[{role:{kind:'descriptor'},path}]};}};
  const receipt={node:id,files};
  await verifyCommittedSource(tree,node,receipt,()=>{});
  await assert.rejects(verifyCommittedSource(tree,{...node,node:{id:{kind:'object',objectId:'other'}}},receipt,()=>{}),{code:'protocolInvalid'});
  await writeFile(join(root,'owner.xml'),original.replace('Original','Replaced'));
  await assert.rejects(verifyCommittedSource(tree,node,receipt,()=>{}),{code:'sourceChanged'});
});

test('extension root seeds and validates the backend name prefix', async t => {
  const root = await fixture(t);
  const project = { info: { root: { kind: 'object', objectId: 'extension-root' }, type: 'extension', sourcePath: wire(root) } };
  const entry = { project, node: { id: { kind: 'object', objectId: 'extension-root' }, metadataKind: 'configuration', parent: null, label: { kind: 'name', text: 'Extension' } } };
  const value = harness(root, { entry, operation: 'create', schema: { ...schema, namePrefix: 'Own_', operations: ['create'] }, inputs: ['Own_Catalog'], checkInput({validateInput}) { assert.match(validateInput('NotPrefixed'), /префикса Own_/); assert.equal(validateInput('Own_Catalog'), undefined); } });
  deferCleanup(t, () => value.ui.dispose());
  await value.run();
  assert.equal(value.inputDefaults[0], 'Own_');
  assert.equal(value.schemaCalls[0].parent, null);
  assert.equal(value.requests[0].name, 'Own_Catalog');
});

test('predefined folder creation uses optional fields and typed choices from Rust', async t => {
  const root = await fixture(t), parent = 'opaque-catalog';
  const project = { info: { root: { kind: 'object', objectId: 'root' }, type: 'configuration', sourcePath: wire(root) } };
  const entry = { project, node: { id: { kind: 'collection', owner: parent, collection: { kind: 'metadata', metadataKind: 'predefined-item' } }, parent: { kind: 'object', objectId: parent }, label: { kind: 'name', text: 'Предопределённые' } } };
  const caption = text => ({'ru-RU':text,'en-US':text});
  const value = harness(root, {
    entry, operation: 'create', inputs: ['Folder', 'Наименование', ''],
    schema: { ...schema, parent, kinds: ['PredefinedItem'], kindOptions: [{ key: 'predefined-item', value: 'PredefinedItem', caption: caption('Предопределённый элемент') }],
      optionalProperties: {'predefined-item':['IsFolder','Description','Code']}, propertyCaptions: { IsFolder:caption('Это группа'), Description:caption('Наименование'), Code:caption('Код') } },
    initialFields: [{ property: 'IsFolder', kind: 'values', multiple: false, options: [{value:'false',caption:caption('Элемент')},{value:'true',caption:caption('Группа')}] }],
    pick(items) {return items.find(item => item.value === 'true') ?? items[0];},
  });
  deferCleanup(t, () => value.ui.dispose());
  await value.run();
  assert.deepEqual(value.requests[0].propertyValues, {IsFolder:'true',Description:'Наименование',Code:''});
  assert.equal(value.inputValidations.at(-1), undefined);
  assert.deepEqual(value.schemaCalls, [{parent},{parent,kind:'PredefinedItem'}]);
});

test('Explorer wizard and real Rust backend create and edit a predefined record', {skip:!executable}, async t => {
  const root = await fixture(t);
  const source = await createTreeProject(root);
  const connection = new Connection('test', () => {}, () => {});
  deferCleanup(t, () => connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'predefined'});
  assert.equal(connection.state.kind, 'ready');
  const tree = new MetadataTree(connection,connection.state.session,() => {},() => {});
  deferCleanup(t, () => tree.dispose());
  const project = tree.projects[0], parent = 'catalog:Товары';
  const create = objectSchema(await tree.request(project,'metadata/objectSchema',{parent,kind:'PredefinedItem'}),parent,'PredefinedItem');
  assert.deepEqual(create.optionalProperties['predefined-item'], ['Description','Code']);
  assert.equal(create.propertyCaptions.Description['ru-RU'], 'Наименование');
  const entry = { project, node: { id: {kind:'collection',owner:parent,collection:{kind:'metadata',metadataKind:'predefined-item'}}, parent:{kind:'object',objectId:parent},label:{kind:'name',text:'Предопределённые'} } };
  const desk = harness(root,{ tree, entry, operation:'create', inputs:['Основной','Основной склад','91'] });
  deferCleanup(t, () => desk.ui.dispose());
  const node = await desk.run();
  assert.equal(node?.objectId, parent+'/predefined-item:Основной');
  const objectId = node.objectId;
  const editing = editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId}));
  const field = editing.fields.find(item => item.path[0].key.name === 'Description');
  assert.equal(field.value, 'Основной склад');
  const result = await tree.request(project,'metadata/updateProperty',{objectId,snapshot:editing.snapshot,path:field.path,change:{kind:'text',value:'Склад & магазин'}});
  assert.equal(editingSchema(result.editing).fields.find(item => item.path[0].key.name === 'Description').value,'Склад & магазин');
  assert.match(await readFile(join(source.source,'Catalogs','Товары','Ext','Predefined.xml'),'utf8'), /<Description>Склад &amp; магазин<\/Description>/);
});

test('Explorer receives predefined rename preview, new identity and exact undo from ESKA', {skip:!executable}, async t => {
  const root = await fixture(t);
  const source = await createTreeProject(root);
  const path = join(source.source,'Catalogs','Товары','Ext','Predefined.xml');
  await mkdir(join(path,'..'),{recursive:true});
  const original = "\uFEFF<PredefinedData xmlns='http://v8.1c.ru/8.3/xcf/predef' version='2.20'>\r\n<Item id='11111111-1111-4111-8111-111111111111'><Name>Основной</Name><Description>Основной</Description><IsFolder>false</IsFolder></Item>\r\n</PredefinedData>";
  await writeFile(path,original);
  const connection = new Connection('test', () => {}, () => {});
  deferCleanup(t, () => connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'predefined-rename'});
  assert.equal(connection.state.kind,'ready');
  const tree = new MetadataTree(connection,connection.state.session,() => {},() => {});
  deferCleanup(t, () => tree.dispose());
  const project = tree.projects[0], objectId = 'catalog:Товары/predefined-item:Основной', newName = 'Главный';
  const nextId = 'catalog:Товары/predefined-item:Главный';
  const inspected = await tree.request(project,'metadata/propertyEditing',{objectId});
  assert.equal(editingSchema(inspected).renameAvailable,true);
  const properties = await tree.request(project,'metadata/properties',{objectId});
  assert.equal(propertyChoices(properties,'ru-RU').find(row => row.key.name === 'Name')?.value.text,'Основной');
  const blocked = await tree.request(project,'metadata/renamePreview',{objectId,newName});
  assert.equal(blocked.applyAvailable,false);
  assert.ok(blocked.plan.issues.some(issue => issue.reason === 'opaque_code_or_form'));
  await rm(join(path,'..','ManagerModule.bin'));
  const {plan,applyAvailable} = await tree.request(project,'metadata/renamePreview',{objectId,newName});
  assert.equal(applyAvailable,true);
  assert.deepEqual(plan.moves,[]);
  assert.equal(plan.uuid,'11111111-1111-4111-8111-111111111111');
  assert.equal(await readFile(path,'utf8'),original);
  const result = await tree.request(project,'metadata/renameApply',{objectId,newName,snapshot:plan.snapshot,reviewedUncertain:true});
  assert.deepEqual(result.renamed,{from:objectId,to:nextId,descendantFrom:objectId+'/',descendantTo:nextId+'/'});
  assert.equal(editingSchema(result.editing).undoRename,true);
  assert.equal(await readFile(path,'utf8'),original.replace('<Name>Основной</Name>','<Name>Главный</Name>'));
  const undone = await tree.request(project,'metadata/undoProperty',{objectId:nextId,snapshot:editingSchema(result.editing).snapshot,direction:'undo'});
  assert.equal(editingSchema(undone.editing).redoRename,true);
  assert.equal(await readFile(path,'utf8'),original);
});

test('Explorer and real Rust backend add an own catalog without changing the adopted one', {skip:!executable}, async t => {
  const root = await fixture(t);
  const source = await createTreeProject(root,'extension'), descriptor = join(source.source,'Configuration.xml');
  await writeFile(descriptor,(await readFile(descriptor,'utf8')).replace('>Patch<','>Customization<').replace('</ConfigurationExtensionPurpose>','</ConfigurationExtensionPurpose><NamePrefix>Own_</NamePrefix><ObjectBelonging>Adopted</ObjectBelonging>'));
  const protectedObject = join(source.source,'Catalogs','Товары.xml');
  const adopted = (await readFile(protectedObject,'utf8')).replace('<Properties>','<Properties><ObjectBelonging>Adopted</ObjectBelonging>');
  await writeFile(protectedObject,adopted);
  const connection = new Connection('test', () => {}, () => {});
  deferCleanup(t, () => connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'own-extension'});
  assert.equal(connection.state.kind,'ready');
  const tree = new MetadataTree(connection,connection.state.session,() => {},() => {});
  deferCleanup(t, () => tree.dispose());
  const project = tree.projects[0], parent = 'catalog:Товары';
  const unavailable = objectSchema(await tree.request(project,'metadata/objectSchema',{parent}),parent);
  assert.deepEqual(unavailable.operations,[]);
  const entry = { project, node: {id:project.info.root,metadataKind:'configuration',parent:null,label:{kind:'name',text:'Расширение'}} };
  const desk = harness(root,{ tree, entry, operation:'create', inputs:['Own_Справочник'] });
  deferCleanup(t, () => desk.ui.dispose());
  assert.equal((await desk.run())?.objectId,'catalog:Own_Справочник');
  assert.equal(desk.inputDefaults[0],'Own_');
  assert.match(await readFile(join(source.source,'Catalogs','Own_Справочник.xml'),'utf8'), /<Name>Own_Справочник<\/Name>/);
  assert.equal(await readFile(protectedObject,'utf8'),adopted);
});

test('Explorer uses backend account kinds and boolean controls for predefined accounts', {skip:!executable}, async t => {
  const root = await fixture(t), source = await createTreeProject(root);
  const connection = new Connection('test', () => {}, () => {});
  deferCleanup(t, () => connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'predefined-account'});
  assert.equal(connection.state.kind,'ready');
  const tree = new MetadataTree(connection,connection.state.session,() => {},() => {});
  deferCleanup(t, () => tree.dispose());
  const project = tree.projects[0], parent = 'chart-of-accounts:Ledger';
  const spec = {operation:'create',kind:'ChartOfAccounts',name:'Ledger',parent:null,template:null,propertyValues:{},propertyReferences:{},propertyTypes:{}};
  const chart = objectPlan(await tree.request(project,'metadata/previewObject',{request:spec}));
  await tree.request(project,'metadata/applyObject',{prepared:chart.prepared});

  const entry = { project, node: { id: {kind:'collection',owner:parent,collection:{kind:'metadata',metadataKind:'predefined-item'}}, parent:{kind:'object',objectId:parent},label:{kind:'name',text:'Предопределённые'} } };
  const desk = harness(root,{ tree, entry, operation:'create', inputs:['Основной','Счёт','001'],
    pick(items) {return items.find(item=>item.value==='Active'||item.value==='true')??items[0];} });
  deferCleanup(t, () => desk.ui.dispose());
  const node = await desk.run();
  assert.equal(node?.objectId,parent+'/predefined-item:Основной');
  assert.deepEqual(desk.requests[0].propertyValues,{Description:'Счёт',Code:'001',AccountType:'Active',OffBalance:'true'});
  const objectId = node.objectId;
  const editing = editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId}));
  const field = editing.fields.find(item=>item.path[0].key.name==='OffBalance');
  assert.equal(field.schema.kind,'boolean');
  await tree.request(project,'metadata/updateProperty',{objectId,snapshot:editing.snapshot,path:field.path,change:{kind:'text',value:'false'}});
  const xml = await readFile(join(source.source,'ChartsOfAccounts','Ledger','Ext','Predefined.xml'),'utf8');
  assert.match(xml, /xsi:type="ChartOfAccountsPredefinedItems"/);
  assert.match(xml, /<AccountType>Active<\/AccountType><OffBalance>false<\/OffBalance>/);
});

test('Explorer creates an external table and inline field and edits them through Rust RPC', {skip:!executable}, async t => {
  const root = await fixture(t), source = await createTreeProject(root);
  const connection = new Connection('test', () => {}, () => {});
  deferCleanup(t, () => connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'external-data'});
  assert.equal(connection.state.kind,'ready');
  const tree = new MetadataTree(connection,connection.state.session,() => {},() => {});
  deferCleanup(t, () => tree.dispose());
  const project = tree.projects[0], parent = 'external-data-source:Remote';
  const spec = {operation:'create',kind:'ExternalDataSource',name:'Remote',parent:null,template:null,propertyValues:{},propertyReferences:{},propertyTypes:{}};
  const sourcePlan = objectPlan(await tree.request(project,'metadata/previewObject',{request:spec}));
  await tree.request(project,'metadata/applyObject',{prepared:sourcePlan.prepared});

  const create = async (owner, kind, name, physicalName) => {
    const entry = { project, node: { id: {kind:'collection',owner,collection:{kind:'metadata',metadataKind:kind}}, parent:{kind:'object',objectId:owner},label:{kind:'name',text:kind} } };
    const desk = harness(root,{ tree, entry, operation:'create', inputs:[name,physicalName] });
    deferCleanup(t, () => desk.ui.dispose());
    const node = await desk.run();
    assert.equal(node?.objectId, owner + '/' + kind + ':' + name);
    return node.objectId;
  };
  const table = await create(parent,'external-data-table','Orders','public.orders');
  const field = await create(table,'external-data-field','Title','display_name');
  const editing = editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId:field}));
  const physical = editing.fields.find(item=>item.path[0].key.name==='NameInDataSource');
  const nullable = editing.fields.find(item=>item.path[0].key.name==='AllowNull');
  assert.equal(physical.value,'display_name');
  assert.equal(nullable.schema.kind,'boolean');
  const result = await tree.request(project,'metadata/updateProperty',{objectId:field,snapshot:editing.snapshot,path:nullable.path,change:{kind:'text',value:'true'}});
  assert.equal(editingSchema(result.editing).fields.find(item=>item.path[0].key.name==='AllowNull').value,'true');
  const otherTable = await create(parent,'external-data-table','Other','public.other');
  await create(otherTable,'external-data-field','Title','other_title');
  const tableEditing = editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId:table}));
  const keys = tableEditing.fields.find(item=>item.path[0].key.name==='KeyFields');
  assert.equal(keys.schema.kind,'references');
  const fieldRef = 'ExternalDataSource.Remote.Table.Orders.Field.Title';
  const choices = await tree.request(project,'metadata/propertyReferenceChoices',{objectId:table,path:keys.path});
  assert.deepEqual(choices.choices.map(item=>item.value),[fieldRef]);
  const keyEdit = values => tree.request(project,'metadata/updateProperty',{
    objectId:table,snapshot:tableEditing.snapshot,path:keys.path,change:{kind:'references',values},
  });
  await assert.rejects(keyEdit(['ExternalDataSource.Remote.Table.Other.Field.Title']));
  const keyed = await keyEdit([fieldRef]);
  assert.deepEqual(editingSchema(keyed.editing).fields.find(item=>item.path[0].key.name==='KeyFields').schema.values,[fieldRef]);
  const xml = await readFile(join(source.source,'ExternalDataSources','Remote','Tables','Orders.xml'),'utf8');
  assert.match(xml, /<xr:Field>ExternalDataSource\.Remote\.Table\.Orders\.Field\.Title<\/xr:Field>/);
  assert.match(xml, /ExternalDataSourceTableManager\.Remote\.Orders/);
  assert.match(xml, /<NameInDataSource>display_name<\/NameInDataSource>\s*<ReadOnly>false<\/ReadOnly>\s*<AllowNull>true<\/AllowNull>/);
});

test('Explorer discovers external cube and dimension-table creation from Rust', {skip:!executable}, async t => {
  const root = await fixture(t), source = await createTreeProject(root);
  const connection = new Connection('test', () => {}, () => {});
  deferCleanup(t, () => connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'external-olap'});
  assert.equal(connection.state.kind,'ready');
  const tree = new MetadataTree(connection,connection.state.session,() => {},() => {});
  deferCleanup(t, () => tree.dispose());
  const project = tree.projects[0], parent = 'external-data-source:Remote';
  const spec = {operation:'create',kind:'ExternalDataSource',name:'Remote',parent:null,template:null,propertyValues:{},propertyReferences:{},propertyTypes:{}};
  const sourcePlan = objectPlan(await tree.request(project,'metadata/previewObject',{request:spec}));
  await tree.request(project,'metadata/applyObject',{prepared:sourcePlan.prepared});

  const create = async (owner, kind, name, physicalName) => {
    const entry = { project, node: { id: {kind:'collection',owner,collection:{kind:'metadata',metadataKind:kind}}, parent:{kind:'object',objectId:owner},label:{kind:'name',text:kind} } };
    const desk = harness(root,{ tree, entry, operation:'create', inputs:[name,physicalName] });
    deferCleanup(t, () => desk.ui.dispose());
    const node = await desk.run();
    assert.equal(node?.objectId, owner + '/' + kind + ':' + name);
    return node.objectId;
  };
  const cube = await create(parent,'external-data-cube','Sales','WarehouseSales');
  const dimension = await create(cube,'external-dimension-table','Markets','market');
  const editing = editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId:dimension}));
  const physical = editing.fields.find(item=>item.path[0].key.name==='NameInDataSource');
  assert.equal(physical.value,'market');
  await tree.request(project,'metadata/updateProperty',{objectId:dimension,snapshot:editing.snapshot,path:physical.path,change:{kind:'text',value:'market_label'}});
  const form = await create(dimension,'form','Viewer','');
  assert.equal(form, dimension+'/form:Viewer');
  const reopened = editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId:dimension}));
  const defaultForm = reopened.fields.find(item=>item.path[0].key.name==='DefaultObjectForm');
  const choices = await tree.request(project,'metadata/propertyReferenceChoices',{objectId:dimension,path:defaultForm.path});
  const nativeForm = 'ExternalDataSource.Remote.Cube.Sales.DimensionTable.Markets.Form.Viewer';
  assert.deepEqual(choices.choices.map(item=>item.value),[nativeForm]);
  await tree.request(project,'metadata/updateProperty',{objectId:dimension,snapshot:reopened.snapshot,path:defaultForm.path,change:{kind:'text',value:nativeForm}});
  const xml = await readFile(join(source.source,'ExternalDataSources','Remote','Cubes','Sales','DimensionTables','Markets.xml'),'utf8');
  assert.match(xml, /ExternalDataSourceCubeDimensionTableRef\.Remote\.Sales\.Markets/);
  assert.match(xml, /<NameInDataSource>market_label<\/NameInDataSource>/);
});

test('Explorer gets scoped OLAP type choices; Rust rejects foreign tables and incompatible primitive types', {skip:!executable}, async t => {
  const root = await fixture(t), source = await createTreeProject(root);
  const connection = new Connection('test', () => {}, () => {});
  deferCleanup(t, () => connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'external-olap-types'});
  assert.equal(connection.state.kind,'ready');
  const tree = new MetadataTree(connection,connection.state.session,() => {},() => {});
  deferCleanup(t, () => tree.dispose());
  const project = tree.projects[0], pg='external-data-source:Remote';
  const cube=pg+'/external-data-cube:Sales', other=pg+'/external-data-cube:Returns';
  const cfg='http://v8.1c.ru/8.1/data/enterprise/current-config';
  const xs='http://www.w3.org/2001/XMLSchema';
  const ref = name => ({namespace:cfg,name:'ExternalDataSourceCubeDimensionTableRef.Remote.'+name+'.Markets'});
  const create = async (kind,name,parent,types=[],propertyValues={}) => {
    const request = {operation:'create',kind,name,parent,template:null,propertyValues,propertyReferences:{},propertyTypes:types.length?{Type:types}:{}};
    const plan = objectPlan(await tree.request(project,'metadata/previewObject',{request}));
    return tree.request(project,'metadata/applyObject',{prepared:plan.prepared});
  };
  await create('ExternalDataSource','Remote',null);
  await create('ExternalDataCube','Sales',pg);
  await create('ExternalDataCube','Returns',pg);
  await create('ExternalDimensionTable','Markets',cube);
  await create('ExternalDimensionTable','Markets',other);
  const schema=objectSchema(await tree.request(project,'metadata/objectSchema',{parent:cube,kind:'Dimension'}),cube,'Dimension');
  assert.deepEqual(schema.requiredProperties.dimension,['Type']);
  assert.deepEqual(schema.initialFields[0].options.map(x=>x.key),[ref('Sales')]);
  await assert.rejects(create('Dimension','Missing',cube));
  await assert.rejects(create('Dimension','Foreign',cube,[ref('Returns')]));
  await create('Dimension','Market',cube,[ref('Sales')]);
  await assert.rejects(create('Resource','Invalid',cube,[{namespace:xs,name:'boolean'}]));
  await assert.rejects(create('Resource','MissingName',cube,[{namespace:xs,name:'decimal'}]));
  await create('Resource','Amount',cube,[{namespace:xs,name:'decimal'}],{NameInDataSource:'actual_amount'});
  await create('ExternalDataField','Active',cube+'/external-dimension-table:Markets',[{namespace:xs,name:'boolean'}]);
  const objectId=cube+'/dimension:Market';
  const editing=editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId}));
  const field=editing.fields.find(item=>item.path[0].key.name==='Type');
  assert.deepEqual(field.schema.keys,[ref('Sales')]);
  await assert.rejects(tree.request(project,'metadata/updateProperty',{objectId,snapshot:editing.snapshot,path:field.path,change:{kind:'types',keys:[ref('Returns')]}}));
  const xml=await readFile(join(source.source,'ExternalDataSources','Remote','Cubes','Sales.xml'),'utf8');
  assert.match(xml,/ExternalDataSourceCubeDimensionTableRef\.Remote\.Sales\.Markets/);
  assert.match(xml,/<NameInDataSource>actual_amount<\/NameInDataSource>/);
  const measure=editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId:cube+'/resource:Amount'}));
  assert.deepEqual(measure.fields.find(item=>item.path[0].key.name==='Type').schema.keys,[{namespace:xs,name:'decimal'}]);
});

test('Explorer edits scalar functions and procedures without splitting return flag from result type', {skip:!executable}, async t => {
  const root=await fixture(t), source=await createTreeProject(root);
  const connection=new Connection('test',()=>{},()=>{});
  deferCleanup(t,()=>connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'external-functions'});
  assert.equal(connection.state.kind,'ready');
  const tree=new MetadataTree(connection,connection.state.session,()=>{},()=>{});
  deferCleanup(t,()=>tree.dispose());
  const project=tree.projects[0], parent='external-data-source:Remote';
  const create = async request => {
    const plan=objectPlan(await tree.request(project,'metadata/previewObject',{request}));
    return tree.request(project,'metadata/applyObject',{prepared:plan.prepared});
  };
  const blank={operation:'create',parent:null,template:null,propertyValues:{},propertyReferences:{},propertyTypes:{}};
  await create({...blank,kind:'ExternalDataSource',name:'Remote'});
  const schema=objectSchema(await tree.request(project,'metadata/objectSchema',{parent,kind:'ExternalDataFunction'}),parent,'ExternalDataFunction');
  assert.deepEqual(schema.requiredProperties['external-data-function'],['ExpressionInDataSource']);
  assert.deepEqual(schema.optionalProperties['external-data-function'],['Type']);
  const xs='http://www.w3.org/2001/XMLSchema', decimal={namespace:xs,name:'decimal'};
  const spec={...blank,kind:'ExternalDataFunction',parent,name:'Total',propertyValues:{ExpressionInDataSource:'public.total(&1{, &2}, &3[])'},propertyTypes:{Type:[decimal]}};
  await assert.rejects(create({...spec,name:'Blank',propertyValues:{ExpressionInDataSource:'  '}}));
  await assert.rejects(create({...spec,name:'Bad',propertyValues:{ExpressionInDataSource:'public.run()',ReturnValue:'false'}}));
  await create(spec);
  const entry={project,node:{id:{kind:'collection',owner:parent,collection:{kind:'metadata',metadataKind:'external-data-function'}},parent:{kind:'object',objectId:parent},label:{kind:'name',text:'Функции'}}};
  const desk=harness(root,{tree,entry,operation:'create',inputs:['Sync','public.sync(&1)'],pick:(items,settings)=>settings?.canPickMany?[]:items[0]});
  deferCleanup(t,()=>desk.ui.dispose());
  assert.equal((await desk.run())?.objectId,parent+'/external-data-function:Sync');
  const file=join(source.source,'ExternalDataSources','Remote.xml');
  const initial=await readFile(file,'utf8');
  assert.match(initial,/<ReturnValue>true<\/ReturnValue>[\s\S]*public\.total\(&amp;1\{, &amp;2\}, &amp;3\[\]\)/);
  assert.match(initial,/<Name>Sync<\/Name>[\s\S]*<ReturnValue>false<\/ReturnValue>[\s\S]*<Type\/>/);
  const objectId=parent+'/external-data-function:Total';
  const editing=editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId}));
  assert.equal(editing.fields.some(item=>item.path[0].key.name==='ReturnValue'),false);
  const type=editing.fields.find(item=>item.path[0].key.name==='Type');
  assert.deepEqual(type.schema.keys,[decimal]);
  const converted=await tree.request(project,'metadata/updateProperty',{objectId,snapshot:editing.snapshot,path:type.path,change:{kind:'types',keys:[]}});
  const changed=await readFile(file,'utf8');
  assert.match(changed,/<Name>Total<\/Name>[\s\S]*<ReturnValue>false<\/ReturnValue>[\s\S]*<Type><\/Type>/);
  assert.equal(changed.slice(changed.lastIndexOf('<Function ')), initial.slice(initial.lastIndexOf('<Function ')));
  await tree.request(project,'metadata/undoProperty',{objectId,snapshot:editingSchema(converted.editing).snapshot,direction:'undo'});
  assert.equal(await readFile(file,'utf8'),initial);
});

test('Explorer chooses the external table binding from the ESKA creation variant and preserves mode on edit', {skip:!executable}, async t => {
  const root=await fixture(t), source=await createTreeProject(root);
  const connection=new Connection('test',()=>{},()=>{});
  deferCleanup(t,()=>connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'external-expressions'});
  assert.equal(connection.state.kind,'ready');
  const tree=new MetadataTree(connection,connection.state.session,()=>{},()=>{});
  deferCleanup(t,()=>tree.dispose());
  const project=tree.projects[0], parent='external-data-source:Remote';
  const create = async request => {
    const plan=objectPlan(await tree.request(project,'metadata/previewObject',{request}));
    return tree.request(project,'metadata/applyObject',{prepared:plan.prepared});
  };
  const blank={operation:'create',parent:null,template:null,propertyValues:{},propertyReferences:{},propertyTypes:{}};
  await create({...blank,kind:'ExternalDataSource',name:'Remote'});
  const selected=await tree.request(project,'metadata/objectSchema',{parent,kind:'ExternalDataTable'});
  const schema=objectSchema(selected,parent,'ExternalDataTable');
  assert.deepEqual(schema.requiredProperties['external-data-table'],['NameInDataSource']); // older clients
  assert.deepEqual(schema.creationVariant.options.map(({value,binding})=>[value,binding]),
    [['Table','NameInDataSource'],['Expression','ExpressionInDataSource']]);
  assert.throws(()=>objectSchema({...selected,creationVariant:{...schema.creationVariant,options:[schema.creationVariant.options[0],schema.creationVariant.options[0]]}},parent,'ExternalDataTable'),{code:'protocolInvalid'});
  const entry={project,node:{id:{kind:'collection',owner:parent,collection:{kind:'metadata',metadataKind:'external-data-table'}},parent:{kind:'object',objectId:parent},label:{kind:'name',text:'Таблицы'}}};
  const select=value=>items=>items.find(item=>item.value===value)??items[0];
  const expression='public.items(&1)';
  const desk=harness(root,{tree,entry,operation:'create',inputs:['ByParent',expression],pick:select('Expression')});
  deferCleanup(t,()=>desk.ui.dispose());
  const objectId=parent+'/external-data-table:ByParent';
  assert.equal((await desk.run())?.objectId,objectId);
  assert.deepEqual(desk.requests[0].propertyValues,{TableType:'Expression',ExpressionInDataSource:expression});
  const physical=harness(root,{tree,entry,operation:'create',inputs:['Orders','public.orders'],pick:items=>select('NonobjectData')(items)});
  deferCleanup(t,()=>physical.ui.dispose());
  assert.equal((await physical.run())?.objectId,parent+'/external-data-table:Orders');
  assert.deepEqual(physical.requests[0].propertyValues,{TableType:'Table',TableDataType:'NonobjectData',NameInDataSource:'public.orders'});
  assert.match(await readFile(join(source.source,'ExternalDataSources','Remote','Tables','Orders.xml'),'utf8'),/<TableDataType>NonobjectData<\/TableDataType>/);
  const aborted=harness(root,{tree,entry,operation:'create',inputs:['Aborted'],pick:items=>items.some(item=>item.value==='Expression')?undefined:items[0]});
  deferCleanup(t,()=>aborted.ui.dispose());
  assert.equal(await aborted.run(),undefined);
  assert.deepEqual(aborted.requests,[]);
  const abortedMode=harness(root,{tree,entry,operation:'create',inputs:['AbortedMode'],pick:items=>items.some(item=>item.value==='NonobjectData')?undefined:items[0]});
  deferCleanup(t,()=>abortedMode.ui.dispose());
  assert.equal(await abortedMode.run(),undefined);
  assert.deepEqual(abortedMode.requests,[]);

  const file=join(source.source,'ExternalDataSources','Remote','Tables','ByParent.xml');
  await create({...blank,kind:'ExternalDataField',parent:objectId,name:'Result',propertyValues:{NameInDataSource:'result_id'},
    propertyTypes:{Type:[{namespace:'http://www.w3.org/2001/XMLSchema',name:'decimal'}]}});
  const initial=await readFile(file,'utf8');
  assert.match(initial,/<TableType>Expression<\/TableType><NameInDataSource\/><ExpressionInDataSource>public\.items\(&amp;1\)<\/ExpressionInDataSource><TableDataType>NonobjectData<\/TableDataType>/);
  const resultField=editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId:objectId+'/external-data-field:Result'}));
  assert.deepEqual(resultField.fields.find(item=>item.path[0].key.name==='Type').schema.keys,
    [{namespace:'http://www.w3.org/2001/XMLSchema',name:'decimal'}]);
  const editing=editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId}));
  assert.equal(editing.fields.some(item=>['TableType','TableDataType','NameInDataSource'].includes(item.path[0].key.name)),false);
  const field=editing.fields.find(item=>item.path[0].key.name==='ExpressionInDataSource');
  const next="public.next(&1, '<tag>')";
  const updated=await tree.request(project,'metadata/updateProperty',{objectId,snapshot:editing.snapshot,path:field.path,change:{kind:'text',value:next}});
  const changed=await readFile(file,'utf8');
  assert.equal(changed,initial.replace('public.items(&amp;1)',"public.next(&amp;1, '&lt;tag&gt;')"));
  await assert.rejects(tree.request(project,'metadata/updateProperty',{objectId,snapshot:editing.snapshot,path:field.path,change:{kind:'text',value:'stale()'}}));
  await tree.request(project,'metadata/undoProperty',{objectId,snapshot:editingSchema(updated.editing).snapshot,direction:'undo'});
  assert.equal(await readFile(file,'utf8'),initial);
});

test('Explorer edits presentation, version and ordered search bindings within an external table', {skip:!executable}, async t => {
  const root=await fixture(t), source=await createTreeProject(root);
  const connection=new Connection('test',()=>{},()=>{});
  deferCleanup(t,()=>connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'external-bindings'});
  assert.equal(connection.state.kind,'ready');
  const tree=new MetadataTree(connection,connection.state.session,()=>{},()=>{});
  deferCleanup(t,()=>tree.dispose());
  const project=tree.projects[0], parent='external-data-source:Remote';
  const create = async (kind,name,parent,propertyValues={}) => {
    const request={operation:'create',kind,name,parent,template:null,propertyValues,propertyReferences:{},propertyTypes:{}};
    const plan=objectPlan(await tree.request(project,'metadata/previewObject',{request}));
    return (await tree.request(project,'metadata/applyObject',{prepared:plan.prepared})).objectId;
  };
  await create('ExternalDataSource','Remote',null);
  const objectId=await create('ExternalDataTable','Orders',parent,{NameInDataSource:'orders'});
  const foreign=await create('ExternalDataTable','Other',parent,{NameInDataSource:'other'});
  const expression=await create('ExternalDataTable','Calculated',parent,{TableType:'Expression',ExpressionInDataSource:'public.calculate()'});
  const calculated=editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId:expression}));
  assert.equal(calculated.fields.some(item=>['PresentationField','DataVersionField','InputByString'].includes(item.path[0].key.name)),false);
  assert.equal(calculated.fields.find(item=>item.path[0].key.name==='ReadOnly').value,'true');
  for (const [owner,name] of [[objectId,'Title'],[objectId,'Token'],[foreign,'Title']]) {
    await create('ExternalDataField',name,owner,{NameInDataSource:name.toLowerCase()});
  }
  const file=join(source.source,'ExternalDataSources','Remote','Tables','Orders.xml');
  const foreignFile=join(source.source,'ExternalDataSources','Remote','Tables','Other.xml');
  const untouched=await readFile(foreignFile);
  const read=async()=>await readFile(file,'utf8');
  const schema=async()=>editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId}));
  const slot=(schema,key)=>schema.fields.find(item=>item.path[0].key.name===key);
  const title='ExternalDataSource.Remote.Table.Orders.Field.Title';
  const token='ExternalDataSource.Remote.Table.Orders.Field.Token';
  const alien='ExternalDataSource.Remote.Table.Other.Field.Title';
  const single=value=>({kind:'text',value});
  const edit=(key,observed,change)=>tree.request(project,'metadata/updateProperty',{objectId,snapshot:observed.snapshot,path:slot(observed,key).path,change});
  const data=await schema();
  for(const key of ['PresentationField','DataVersionField','InputByString']) {
    const choices=await tree.request(project,'metadata/propertyReferenceChoices',{objectId,path:slot(data,key).path});
    assert.deepEqual(choices.choices.map(item=>item.value),[title,token]);
    const bad=key==='InputByString'?{kind:'references',values:[alien]}:single(alien);
    await assert.rejects(edit(key,data,bad));
  }
  const baseline=await read();
  await edit('PresentationField',data,single(title));
  await edit('InputByString',await schema(),{kind:'references',values:[token,title]});
  const before=await read();
  const version=await edit('DataVersionField',await schema(),single(token));
  const bound=await read();
  assert.equal(bound.replace('<DataVersionField>'+token+'</DataVersionField>',''),before);
  const cleared=await edit('DataVersionField',editingSchema(version.editing),single(''));
  assert.equal(slot(editingSchema(cleared.editing),'DataVersionField').value,'');
  const afterClear=await read();
  assert.equal(afterClear.replace('<DataVersionField></DataVersionField>',''),before);
  await tree.request(project,'metadata/undoProperty',{objectId,snapshot:editingSchema(cleared.editing).snapshot,direction:'undo'});
  assert.equal(await read(),bound);
  assert.deepEqual(slot(await schema(),'InputByString').schema.values,[token,title]);
  assert.match(bound,/<PresentationField>ExternalDataSource\.Remote\.Table\.Orders\.Field\.Title<\/PresentationField>/);
  assert.match(baseline,/<ReadOnly>false<\/ReadOnly>/);
  const guarded=await schema();
  await edit('ReadOnly',guarded,single('true'));
  const readOnly=await schema();
  assert.equal(slot(readOnly,'DataVersionField'),undefined);
  assert.ok(slot(readOnly,'PresentationField'));
  await tree.request(project,'metadata/undoProperty',{objectId,snapshot:readOnly.snapshot,direction:'undo'});
  assert.equal(await read(),bound);
  assert.deepEqual(await readFile(foreignFile),untouched);
});

test('Explorer edits relational column types without accepting foreign or nonobject table references', {skip:!executable}, async t => {
  const root=await fixture(t), source=await createTreeProject(root);
  const connection=new Connection('test',()=>{},()=>{});
  deferCleanup(t,()=>connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'external-column-types'});
  assert.equal(connection.state.kind,'ready');
  const tree=new MetadataTree(connection,connection.state.session,()=>{},()=>{});
  deferCleanup(t,()=>tree.dispose());
  const project=tree.projects[0], parent='external-data-source:Remote';
  const create = async (kind,name,parent,propertyValues={},keys=[]) => {
    const request={operation:'create',kind,name,parent,template:null,propertyValues,propertyReferences:{},propertyTypes:keys.length?{Type:keys}:{}};
    const plan=objectPlan(await tree.request(project,'metadata/previewObject',{request}));
    return (await tree.request(project,'metadata/applyObject',{prepared:plan.prepared})).objectId;
  };
  await create('ExternalDataSource','Remote',null);
  const foreign=await create('ExternalDataSource','Foreign',null);
  const table=await create('ExternalDataTable','Orders',parent,{NameInDataSource:'orders'});
  await create('ExternalDataTable','Customers',parent,{NameInDataSource:'customers'});
  await create('ExternalDataTable','Customers',foreign,{NameInDataSource:'customers'});
  await create('ExternalDataTable','Calculated',parent,{TableType:'Expression',ExpressionInDataSource:'public.calculate()'});
  const xs='http://www.w3.org/2001/XMLSchema', core='http://v8.1c.ru/8.1/data/core';
  const cfg='http://v8.1c.ru/8.1/data/enterprise/current-config';
  const scalar=(name,namespace=xs)=>({namespace,name});
  const ref=(source,table)=>scalar('ExternalDataSourceTableRef.'+source+'.'+table,cfg);
  await assert.rejects(create('ExternalDataField','Invalid',table,{NameInDataSource:'other_id'},[ref('Foreign','Customers')]));
  const objectId=await create('ExternalDataField','Parent',table,{NameInDataSource:'parent_id'},[ref('Remote','Orders')]);
  const binary=await create('ExternalDataField','Data',table,{NameInDataSource:'payload'},[scalar('base64Binary')]);
  const fieldFor=(schema,key)=>schema.fields.find(item=>item.path[0].key.name===key&&item.path.length===1);
  const schema=async id=>editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId:id??objectId}));
  const current=await schema();
  const field=fieldFor(current,'Type');
  assert.equal(field.schema.domain,'externalTableColumn');
  assert.deepEqual(field.schema.keys,[ref('Remote','Orders')]);
  const choices=(await tree.request(project,'metadata/propertyTypeChoices',{objectId,path:field.path})).choices;
  assert.deepEqual(choices.filter(item=>item.metadataKind).map(item=>item.key),[ref('Remote','Customers'),ref('Remote','Orders')]);
  assert.ok(choices.some(item=>item.key.name==='UUID' && item.key.namespace===core));
  assert.ok(choices.some(item=>item.key.name==='base64Binary' && item.key.namespace===xs));
  const file=join(source.source,'ExternalDataSources','Remote','Tables','Orders.xml');
  const before=await readFile(file,'utf8');
  assert.match(before,/<v8:BinaryDataQualifiers>[\s\S]*?<v8:Length>0<\/v8:Length>[\s\S]*?<v8:AllowedLength>Variable<\/v8:AllowedLength>/);
  assert.deepEqual(fieldFor(await schema(binary),'Type').schema.keys,[scalar('base64Binary')]);
  const retype=(observed,keys)=>tree.request(project,'metadata/updateProperty',{objectId,snapshot:observed.snapshot,path:field.path,change:{kind:'types',keys}});
  for(const incompatible of [[ref('Foreign','Customers')],[ref('Remote','Calculated')],[ref('Remote','Absent')],[ref('Remote','Customers'),scalar('string')],[scalar('UUID',core),scalar('decimal')],[scalar('base64Binary'),scalar('string')],[scalar('CatalogRef.Missing',cfg)],[]]) {
    await assert.rejects(retype(current,incompatible));
  }
  assert.equal(await readFile(file,'utf8'),before);
  await retype(current,[ref('Remote','Customers')]);
  let observed=await schema();
  assert.deepEqual(fieldFor(observed,'Type').schema.keys,[ref('Remote','Customers')]);
  const refBytes=await readFile(file,'utf8');
  const updated=await retype(observed,[scalar('boolean'),scalar('dateTime')]);
  assert.deepEqual(fieldFor(editingSchema(updated.editing),'Type').schema.keys,[scalar('boolean'),scalar('dateTime')]);
  await tree.request(project,'metadata/undoProperty',{objectId,snapshot:editingSchema(updated.editing).snapshot,direction:'undo'});
  assert.equal(await readFile(file,'utf8'),refBytes);
  assert.equal(refBytes.split('<Name>Data</Name>')[1],before.split('<Name>Data</Name>')[1]);
});

test('Explorer separates no external hierarchy, NULL roots and typed zero roots', {skip:!executable}, async t => {
  const root=await fixture(t), source=await createTreeProject(root);
  const connection=new Connection('test',()=>{},()=>{});
  deferCleanup(t,()=>connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'external-hierarchy'});
  const tree=new MetadataTree(connection,connection.state.session,()=>{},()=>{});
  deferCleanup(t,()=>tree.dispose());
  const project=tree.projects[0], parent='external-data-source:Remote';
  const create = async (kind,name,parent,propertyValues={},keys=[]) => {
    const request={operation:'create',kind,name,parent,template:null,propertyValues,propertyReferences:{},propertyTypes:keys.length?{Type:keys}:{}};
    const plan=objectPlan(await tree.request(project,'metadata/previewObject',{request}));
    return (await tree.request(project,'metadata/applyObject',{prepared:plan.prepared})).objectId;
  };
  await create('ExternalDataSource','Remote',null);
  const table=await create('ExternalDataTable','Orders',parent,{NameInDataSource:'orders'});
  await create('ExternalDataTable','Other',parent,{NameInDataSource:'other'});
  const xs='http://www.w3.org/2001/XMLSchema', cfg='http://v8.1c.ru/8.1/data/enterprise/current-config';
  const decimal={namespace:xs,name:'decimal'}, string={namespace:xs,name:'string'};
  const ref=name=>({namespace:cfg,name:'ExternalDataSourceTableRef.Remote.'+name});
  const field=await create('ExternalDataField','Parent',table,{NameInDataSource:'parent_id'},[ref('Orders')]);
  const keyId=await create('ExternalDataField','Id',table,{NameInDataSource:'id'},[decimal]);
  await create('ExternalDataField','Foreign',table,{NameInDataSource:'foreign_id'},[ref('Other')]);
  const addr=name=>'ExternalDataSource.Remote.Table.Orders.Field.'+name;
  const schema=async(objectId=table)=>editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId}));
  const slot=(schema,key)=>schema.fields.find(item=>item.path[0].key.name===key&&item.path.length===1);
  const edit=(key,observed,change,objectId=table)=>tree.request(project,'metadata/updateProperty',{objectId,snapshot:observed.snapshot,path:slot(observed,key).path,change});
  const undo=observed=>tree.request(project,'metadata/undoProperty',{objectId:table,snapshot:observed.snapshot,direction:'undo'});
  const fieldChoices=await tree.request(project,'metadata/propertyReferenceChoices',{objectId:table,path:slot(await schema(),'ParentField').path});
  assert.deepEqual(fieldChoices.choices.map(item=>item.value),[addr('Parent')]);
  await edit('KeyFields',await schema(),{kind:'references',values:[addr('Id')]});
  const file=join(source.source,'ExternalDataSources','Remote','Tables','Orders.xml');
  const read=()=>readFile(file,'utf8');
  const before=await read(), flat=await schema();
  assert.equal(slot(flat,'UnfilledParentValue'),undefined);
  await assert.rejects(edit('ParentField',flat,{kind:'text',value:addr('Foreign')}));
  const bound=editingSchema((await edit('ParentField',flat,{kind:'text',value:addr('Parent')})).editing);
  const nil=slot(bound,'UnfilledParentValue');
  assert.equal(nil.schema.key,null);
  assert.equal(nil.caption['ru-RU'],'NULL');
  assert.deepEqual(nil.schema.types.map(type=>type.key),[decimal]);
  const boundBytes=await read();
  assert.match(boundBytes,/<md:UnfilledParentValue[^>]* xsi:nil="true"\/>/);
  await undo(bound);
  assert.equal(await read(),before); // both XML nodes were added by one command
  await edit('ParentField',await schema(),{kind:'text',value:addr('Parent')});
  await assert.rejects(edit('UnfilledParentValue',await schema(),{kind:'value',key:string,value:'0'}));
  const zero=editingSchema((await edit('UnfilledParentValue',await schema(),{kind:'value',key:decimal,value:'0'})).editing);
  assert.equal(slot(zero,'UnfilledParentValue').value,'0');
  assert.deepEqual(slot(zero,'UnfilledParentValue').schema.key,decimal);
  const zeroBytes=await read();
  await assert.rejects(edit('KeyFields',await schema(),{kind:'references',values:[]}));
  await assert.rejects(edit('Type',await schema(keyId),{kind:'types',keys:[string]},keyId));
  await assert.rejects(edit('Type',await schema(field),{kind:'types',keys:[ref('Other')]},field));
  assert.equal(await read(),zeroBytes);
  const restoredNull=editingSchema((await edit('UnfilledParentValue',zero,{kind:'value',key:null,value:''})).editing);
  assert.equal(slot(restoredNull,'UnfilledParentValue').schema.key,null);
  await undo(restoredNull);
  assert.equal(await read(),zeroBytes);
  const disabled=editingSchema((await edit('ParentField',await schema(),{kind:'text',value:''})).editing);
  assert.equal(slot(disabled,'ParentField').value,'');
  assert.equal(slot(disabled,'UnfilledParentValue'),undefined);
  assert.match(await read(),/UnfilledParentValue[^>]*xsi:type="[^"]+:decimal"[^>]*>0</);
  await undo(disabled);
  assert.equal(await read(),zeroBytes);
});

test('Explorer edits only valid subkonto from the selected characteristic plan and undoes exact bytes', {skip:!executable}, async t => {
  const root = await fixture(t), {source} = await createTreeProject(root);
  const namespace = 'http://v8.1c.ru/8.3/xcf/predef';
  const configuration = join(source,'Configuration.xml');
  await writeFile(configuration,(await readFile(configuration,'utf8')).replace('</ChildObjects>', '<ChartOfAccounts>Бух</ChartOfAccounts><ChartOfCharacteristicTypes>Аналитика</ChartOfCharacteristicTypes></ChildObjects>'));
  const acctDir = join(source,'ChartsOfAccounts'), chartDir = join(source,'ChartsOfCharacteristicTypes');
  await mkdir(join(acctDir,'Бух','Ext'),{recursive:true});
  await mkdir(join(chartDir,'Аналитика','Ext'),{recursive:true});
  await writeFile(join(acctDir,'Бух.xml'),metadataDescriptor('ChartOfAccounts','Бух','','<ExtDimensionTypes>ChartOfCharacteristicTypes.Аналитика</ExtDimensionTypes><MaxExtDimensionCount>1</MaxExtDimensionCount>'));
  await writeFile(join(chartDir,'Аналитика.xml'),metadataDescriptor('ChartOfCharacteristicTypes','Аналитика'));
  await writeFile(join(chartDir,'Аналитика','Ext','Predefined.xml'),`<PredefinedData xmlns="${namespace}"><Item id="aaaaaaaa-1000-4000-8000-000000000001"><Name>Группа</Name><IsFolder>true</IsFolder><ChildItems><Item id="aaaaaaaa-1000-4000-8000-000000000002"><Name>Склад</Name><IsFolder>false</IsFolder></Item></ChildItems></Item></PredefinedData>`);
  const file = join(acctDir,'Бух','Ext','Predefined.xml');
  const original = `\uFEFF<PredefinedData xmlns="${namespace}">\r\n<Item id="aaaaaaaa-1000-4000-8000-000000000008"><Name>Основной</Name><ExtDimensionTypes/></Item>\r\n</PredefinedData>`;
  await writeFile(file,original);
  const connection = new Connection('test', () => {}, () => {});
  deferCleanup(t, () => connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'subkonto-membership'});
  assert.equal(connection.state.kind,'ready');
  const tree = new MetadataTree(connection,connection.state.session,() => {},() => {});
  deferCleanup(t, () => tree.dispose());
  const project = tree.projects[0], objectId = 'chart-of-accounts:Бух/predefined-item:Основной';
  const editing = editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId}));
  const field = editing.fields.find(item => item.schema.domain === 'PredefinedAccountDimensions');
  const {choices} = await tree.request(project,'metadata/propertyReferenceChoices',{objectId,path:field.path});
  assert.deepEqual(choices.map(choice=>choice.value),['ChartOfCharacteristicTypes.Аналитика.Склад']);
  const applied = await tree.request(project,'metadata/updateProperty',{objectId,snapshot:editing.snapshot,contextSnapshot:editing.contextSnapshot,path:field.path,change:{kind:'references',values:choices.map(choice=>choice.value)}});
  assert.match(await readFile(file,'utf8'), /name="ChartOfCharacteristicTypes.Аналитика.Склад"><Turnover>false/);
  const current = editingSchema(applied.editing);
  assert.deepEqual(current.fields.find(item=>item.schema.domain==='PredefinedAccountDimensions').schema.values,choices.map(choice=>choice.value));
  await tree.request(project,'metadata/undoProperty',{objectId,snapshot:current.snapshot,direction:'undo'});
  assert.equal(await readFile(file,'utf8'),original);
});

test('Explorer and real Rust backend narrow types of a predefined characteristic and undo from exact snapshots', {skip:!executable}, async t => {
  const root = await fixture(t), {source} = await createTreeProject(root);
  const file = join(source,'Configuration.xml'), chart = join(source,'ChartsOfCharacteristicTypes');
  await writeFile(file,(await readFile(file,'utf8')).replace('</ChildObjects>', '<ChartOfCharacteristicTypes>Свойства</ChartOfCharacteristicTypes></ChildObjects>'));
  await mkdir(join(chart,'Свойства','Ext'),{recursive:true});
  const predef = 'http://v8.1c.ru/8.3/xcf/predef', xmltypes = 'http://www.w3.org/2001/XMLSchema', core = 'http://v8.1c.ru/8.1/data/core';
  const type = `<Type xmlns:v8="${core}" xmlns:xs="${xmltypes}"><v8:Type>xs:string</v8:Type><v8:Type>xs:boolean</v8:Type><v8:StringQualifiers><v8:Length>60</v8:Length><v8:AllowedLength>Variable</v8:AllowedLength></v8:StringQualifiers></Type>`;
  await writeFile(join(chart,'Свойства.xml'),metadataDescriptor('ChartOfCharacteristicTypes','Свойства','',type));
  const path = join(chart,'Свойства','Ext','Predefined.xml');
  const original = `\uFEFF<PredefinedData xmlns="${predef}" version="2.20">\r\n<Item id="aaaaaaaa-1000-4000-8000-000000000008"><Name>Значение</Name>${type}<IsFolder>false</IsFolder></Item>\r\n</PredefinedData>`;
  await writeFile(path,original);
  const connection = new Connection('test', () => {}, () => {});
  deferCleanup(t, () => connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'characteristic-types'});
  assert.equal(connection.state.kind,'ready');
  const tree = new MetadataTree(connection,connection.state.session,() => {},() => {});
  deferCleanup(t, () => tree.dispose());
  const project = tree.projects[0], objectId = 'chart-of-characteristic-types:Свойства/predefined-item:Значение';
  const editing = editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId}));
  const field = editing.fields.find(item=>item.schema.domain==='predefinedCharacteristic');
  const {choices} = await tree.request(project,'metadata/propertyTypeChoices',{objectId,path:field.path});
  assert.deepEqual(choices.map(choice=>choice.key.name),['string','boolean']);
  const request = {objectId,snapshot:editing.snapshot,contextSnapshot:editing.contextSnapshot,path:field.path,change:{kind:'types',keys:[choices[1].key]}};
  const proposed = await tree.request(project,'metadata/previewProperty',request);
  assert.deepEqual(proposed.impact.removed.map(item=>item.name),['string']);
  assert.equal(proposed.impact.existingValuesChecked,false);
  assert.equal(await readFile(path,'utf8'),original);
  const written = await tree.request(project,'metadata/updateProperty',request);
  assert.equal(await readFile(path,'utf8'),original.replace('<v8:Type>xs:string</v8:Type>','').replace(/<v8:StringQualifiers>.*?<\/v8:StringQualifiers>/,''));
  await tree.request(project,'metadata/undoProperty',{objectId,snapshot:editingSchema(written.editing).snapshot,direction:'undo'});
  assert.equal(await readFile(path,'utf8'),original);
});

test('Explorer moves a predefined item through the real backend and Undo restores exact XML', {skip:!executable}, async t => {
  const root = await fixture(t), {source,descriptor} = await createTreeProject(root);
  await writeFile(descriptor,(await readFile(descriptor,'utf8')).replace('</Properties>', '<Hierarchical>true</Hierarchical></Properties>'));
  const predefined = join(source,'Catalogs','Товары','Ext','Predefined.xml');
  const body = "<Item id='aaaaaaaa-1000-4000-8000-000000000002'><Name>Часть</Name><Code>01</Code><IsFolder>false</IsFolder></Item>";
  const original = `\uFEFF<PredefinedData xmlns="http://v8.1c.ru/8.3/xcf/predef" version="2.20">\r\n<Item id='aaaaaaaa-1000-4000-8000-000000000001'><Name>Исходная</Name><IsFolder>true</IsFolder><ChildItems>${body}</ChildItems></Item><Item id='aaaaaaaa-1000-4000-8000-000000000003'><Name>Цель</Name><IsFolder>true</IsFolder></Item>\r\n</PredefinedData>`;
  await writeFile(predefined,original);
  const connection = new Connection('test', () => {}, () => {});
  deferCleanup(t, () => connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'predefined-move'});
  assert.equal(connection.state.kind,'ready');
  const tree = new MetadataTree(connection,connection.state.session,() => {},() => {});
  deferCleanup(t, () => tree.dispose());
  const project = tree.projects[0], owner='catalog:Товары', objectId=owner+'/predefined-item:Исходная/predefined-item:Часть', parent=owner+'/predefined-item:Цель';
  const schema=editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId}));
  assert.equal(schema.predefinedMoveAvailable,true);
  const {targets}=await tree.request(project,'metadata/predefinedMoveTargets',{objectId});
  assert.deepEqual(targets,[{id:owner,path:[]},{id:parent,path:['Цель']}]);
  const preview=await tree.request(project,'metadata/predefinedMovePreview',{objectId,parent});
  assert.equal(preview.applyAvailable,true);
  assert.equal(await readFile(predefined,'utf8'),original);
  const applied=await tree.request(project,'metadata/predefinedMoveApply',{objectId,parent,token:preview.token});
  const next=parent+'/predefined-item:Часть';
  assert.equal(applied.renamed.to,next);
  assert.equal(await readFile(predefined,'utf8'),original.replace(body,'').replace('<Name>Цель</Name><IsFolder>true</IsFolder></Item>',`<Name>Цель</Name><IsFolder>true</IsFolder><ChildItems>${body}</ChildItems></Item>`));
  const undone=await tree.request(project,'metadata/undoProperty',{objectId:next,snapshot:editingSchema(applied.editing).snapshot,direction:'undo'});
  assert.equal(undone.renamed.to,objectId);
  assert.equal(await readFile(predefined,'utf8'),original);
});

test('Explorer real backend blocks a referenced predefined entry and removes only an unused one', {skip:!executable}, async t => {
  const root = await fixture(t), {source} = await createTreeProject(root);
  const path = join(source,'Catalogs','Товары','Ext','Predefined.xml');
  await mkdir(join(path,'..'),{recursive:true});
  await mkdir(join(source,'Ext'),{recursive:true});
  const unused = "<Item id='aaaaaaaa-1000-4000-8000-000000000002'><Name>Свободный</Name><IsFolder>false</IsFolder></Item>";
  const original = `\uFEFF<PredefinedData xmlns="http://v8.1c.ru/8.3/xcf/predef" version="2.20">\r\n<Item id='aaaaaaaa-1000-4000-8000-000000000001'><Name>Занятый</Name><IsFolder>false</IsFolder></Item>${unused}\r\n</PredefinedData>`;
  await writeFile(path,original);
  const module = join(source,'Ext','ManagedApplicationModule.bsl'), code = 'Procedure Run()\r\n    A = Catalogs.Товары.Занятый;\r\nEndProcedure\r\n';
  await writeFile(module,code);
  const connection = new Connection('test', () => {}, () => {});
  deferCleanup(t, () => connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'predefined-delete'});
  assert.equal(connection.state.kind,'ready');
  const tree = new MetadataTree(connection,connection.state.session,() => {},() => {});
  deferCleanup(t, () => tree.dispose());
  const project = tree.projects[0], owner = 'catalog:Товары';
  const review = name => harness(root,{ tree, operation:'delete', entry:{ project, node:{
    id:{kind:'object',objectId:`${owner}/predefined-item:${name}`}, metadataKind:'predefined-item',
    label:{kind:'name',text:name},
  } }});
  const linked = review('Занятый');
  deferCleanup(t, () => linked.ui.dispose());
  await linked.run();
  assert.equal(linked.reviews[0]?.accept,null,linked.messages.join('\n'));
  assert.ok(linked.reviews[0].detail.includes('ManagedApplicationModule.bsl'));
  assert.ok(!linked.calls.includes('metadata/applyObject'));
  assert.equal(await readFile(path,'utf8'),original);
  assert.ok(linked.reviews[0].detail.includes('ManagerModule.bin'));
  await rm(join(source,'Catalogs','Товары','Ext','ManagerModule.bin'));
  const free = review('Свободный');
  deferCleanup(t, () => free.ui.dispose());
  await free.run();
  assert.equal(free.calls.filter(method=>method==='metadata/applyObject').length,1,JSON.stringify({messages:free.messages,reviews:free.reviews,calls:free.calls}));
  assert.equal(await readFile(path,'utf8'),original.replace(unused,''));
  assert.equal(await readFile(module,'utf8'),code);
});

test('Explorer reviews calculation links, renames consistently, and undoes exact bytes', {skip:!executable}, async t => {
  const root=await fixture(t), {source}=await createTreeProject(root);
  const configuration=join(source,'Configuration.xml');
  await writeFile(configuration,(await readFile(configuration,'utf8')).replace('</ChildObjects>',
    '<ChartOfCalculationTypes>Начисления</ChartOfCalculationTypes></ChildObjects>'));
  const directory=join(source,'ChartsOfCalculationTypes','Начисления','Ext');
  await mkdir(directory,{recursive:true});
  await writeFile(join(source,'ChartsOfCalculationTypes','Начисления.xml'),metadataDescriptor('ChartOfCalculationTypes','Начисления'));
  await rm(join(source,'Catalogs','Товары','Ext','ManagerModule.bin'));
  const path=join(directory,'Predefined.xml'), old='Оклад', newName='ОкладНовый';
  const ref = `<CalculationType>ChartOfCalculationTypes.Начисления.${old}</CalculationType>`;
  const original=`\uFEFF<PredefinedData xmlns="http://v8.1c.ru/8.3/xcf/predef" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="CalculationTypePredefinedItems" version="2.20">\r\n<Item id="aaaaaaaa-1000-4000-8000-000000000001"><Name>${old}</Name></Item><Item id="aaaaaaaa-1000-4000-8000-000000000002"><Name>Премия</Name><Base>${ref}</Base><Leading>${ref}</Leading></Item>\r\n</PredefinedData>`;
  await writeFile(path,original);
  const connection=new Connection('test',()=>{},()=>{});
  deferCleanup(t,()=>connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'calculation-links'});
  assert.equal(connection.state.kind,'ready');
  const tree=new MetadataTree(connection,connection.state.session,()=>{},()=>{});
  deferCleanup(t,()=>tree.dispose());
  const project=tree.projects[0], parent='chart-of-calculation-types:Начисления', objectId=`${parent}/predefined-item:${old}`;
  const entry={project,node:{id:{kind:'object',objectId},metadataKind:'predefined-item',label:{kind:'name',text:old}}};
  const review=harness(root,{tree,entry,operation:'delete'});
  deferCleanup(t,()=>review.ui.dispose());
  await review.run();
  assert.equal(review.reviews[0]?.accept,null,review.messages.join('\n'));
  assert.ok(review.reviews[0].detail.includes('Причины блокировки: 2'));
  assert.equal(await readFile(path,'utf8'),original);
  const preview=await tree.request(project,'metadata/renamePreview',{objectId,newName});
  assert.equal(preview.applyAvailable,true);
  assert.equal(preview.plan.files[0].replacements.length,3);
  const applied=await tree.request(project,'metadata/renameApply',{objectId,newName,snapshot:preview.plan.snapshot,reviewedUncertain:false});
  assert.equal(await readFile(path,'utf8'),original.replaceAll(old,newName));
  const next=`${parent}/predefined-item:${newName}`;
  await tree.request(project,'metadata/undoProperty',{objectId:next,snapshot:editingSchema(applied.editing).snapshot,direction:'undo'});
  assert.equal(await readFile(path,'utf8'),original);
});

test('Explorer real backend changes only the declared base and restores XML through Undo', {skip:!executable}, async t => {
  const root=await fixture(t), {source}=await createTreeProject(root);
  const configuration=join(source,'Configuration.xml');
  await writeFile(configuration,(await readFile(configuration,'utf8')).replace('</ChildObjects>',
    '<ChartOfCalculationTypes>Начисления</ChartOfCalculationTypes></ChildObjects>'));
  const directory=join(source,'ChartsOfCalculationTypes','Начисления','Ext');
  await mkdir(directory,{recursive:true});
  const owner='<DependenceOnCalculationTypes>OnActionPeriod</DependenceOnCalculationTypes><BaseCalculationTypes><xr:Item xmlns:xr="http://v8.1c.ru/8.3/xcf/readable" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="xr:MDObjectRef">ChartOfCalculationTypes.Начисления</xr:Item></BaseCalculationTypes>';
  await writeFile(join(source,'ChartsOfCalculationTypes','Начисления.xml'),metadataDescriptor('ChartOfCalculationTypes','Начисления','',owner));
  const path=join(directory,'Predefined.xml'), value='ChartOfCalculationTypes.Начисления.Оклад';
  const ns='http://v8.1c.ru/8.3/xcf/predef';
  const original=`\ufeff<PredefinedData xmlns="${ns}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="CalculationTypePredefinedItems" version="2.20">\r\n<Item id="aaaaaaaa-1000-4000-8000-000000000001"><Name>Оклад</Name></Item><Item id="aaaaaaaa-1000-4000-8000-000000000002"><Name>Премия</Name><Leading><CalculationType>${value}</CalculationType></Leading></Item>\r\n</PredefinedData>`;
  await writeFile(path,original);
  const connection=new Connection('test',()=>{},()=>{});
  deferCleanup(t,()=>connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'calculation-base'});
  assert.equal(connection.state.kind,'ready');
  const tree=new MetadataTree(connection,connection.state.session,()=>{},()=>{});
  deferCleanup(t,()=>tree.dispose());
  const project=tree.projects[0], objectId='chart-of-calculation-types:Начисления/predefined-item:Премия';
  const schema=editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId}));
  const field=schema.fields.find(item=>item.schema.domain==='PredefinedCalculationBase');
  assert.ok(field);
  const {choices}=await tree.request(project,'metadata/propertyReferenceChoices',{objectId,path:field.path});
  assert.deepEqual(choices.map(choice=>choice.value),[value]);
  const result=await tree.request(project,'metadata/updateProperty',{objectId,path:field.path,snapshot:schema.snapshot,
    contextSnapshot:schema.contextSnapshot,change:{kind:'references',values:[value]}});
  const applied=editingSchema(result.editing);
  assert.equal(await readFile(path,'utf8'),original.replace('<Leading>',`<Base xmlns="${ns}"><CalculationType xmlns="${ns}">${value}</CalculationType></Base><Leading>`));
  await tree.request(project,'metadata/undoProperty',{objectId,snapshot:applied.snapshot,direction:'undo'});
  assert.equal(await readFile(path,'utf8'),original);
});

test('Explorer real backend edits leading across plans and displacement within the selected plan', {skip:!executable}, async t => {
  const root=await fixture(t), {source}=await createTreeProject(root);
  const configuration=join(source,'Configuration.xml');
  await writeFile(configuration,(await readFile(configuration,'utf8')).replace('</ChildObjects>',
    '<ChartOfCalculationTypes>Основные</ChartOfCalculationTypes><ChartOfCalculationTypes>Дополнительные</ChartOfCalculationTypes></ChildObjects>'));
  const ns='http://v8.1c.ru/8.3/xcf/predef';
  const header=`\ufeff<PredefinedData xmlns="${ns}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="CalculationTypePredefinedItems" version="2.22">\r\n`;
  const item=(id,name)=>`<Item id="aaaaaaaa-1000-4000-8000-00000000000${id}"><Name>${name}</Name></Item>`;
  const original=header+item(1,'Оклад')+item(2,'Отпуск')+'</PredefinedData>';
  for (const [name,text,props] of [
    ['Основные',original,'<DependenceOnCalculationTypes>DontUse</DependenceOnCalculationTypes><ActionPeriodUse>true</ActionPeriodUse>'],
    ['Дополнительные',header+item(3,'Больничный')+'</PredefinedData>',''],
  ]) {
    const directory=join(source,'ChartsOfCalculationTypes',name,'Ext');
    await mkdir(directory,{recursive:true});
    await writeFile(join(directory,'Predefined.xml'),text);
    await writeFile(join(source,'ChartsOfCalculationTypes',name+'.xml'),metadataDescriptor('ChartOfCalculationTypes',name,'',props).replace('version="2.20"','version="2.22"'));
  }
  const connection=new Connection('test',()=>{},()=>{});
  deferCleanup(t,()=>connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'calculation-linked-membership'});
  assert.equal(connection.state.kind,'ready');
  const tree=new MetadataTree(connection,connection.state.session,()=>{},()=>{});
  deferCleanup(t,()=>tree.dispose());
  const project=tree.projects[0], objectId='chart-of-calculation-types:Основные/predefined-item:Оклад';
  const path=join(source,'ChartsOfCalculationTypes','Основные','Ext','Predefined.xml');
  const related=join(source,'ChartsOfCalculationTypes','Дополнительные','Ext','Predefined.xml');
  const remote='ChartOfCalculationTypes.Дополнительные.Больничный', local='ChartOfCalculationTypes.Основные.Отпуск';
  for (const [tag,domain,values,selected] of [
    ['Leading','PredefinedCalculationLeading',[remote,local],remote],
    ['Displaced','PredefinedCalculationDisplaced',[local],local],
  ]) {
    const schema=editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId}));
    assert.ok(!schema.fields.some(item=>item.schema.domain==='PredefinedCalculationBase'));
    const field=schema.fields.find(item=>item.schema.domain===domain);
    assert.ok(field);
    const {choices}=await tree.request(project,'metadata/propertyReferenceChoices',{objectId,path:field.path});
    assert.deepEqual(choices.map(choice=>choice.value),values);
    const result=await tree.request(project,'metadata/updateProperty',{objectId,path:field.path,snapshot:schema.snapshot,
      contextSnapshot:schema.contextSnapshot,change:{kind:'references',values:[selected]}});
    const after=editingSchema(result.editing);
    assert.equal(await readFile(path,'utf8'),original.replace('</Item>',`<${tag} xmlns="${ns}"><CalculationType xmlns="${ns}">${selected}</CalculationType></${tag}></Item>`));
    assert.equal(await readFile(related,'utf8'),header+item(3,'Больничный')+'</PredefinedData>');
    await tree.request(project,'metadata/undoProperty',{objectId,snapshot:after.snapshot,direction:'undo'});
    assert.equal(await readFile(path,'utf8'),original);
  }
});


test('Explorer creates an XDTO descriptor and package together and refuses a namespace-only edit', {skip:!executable}, async t => {
  const root=await fixture(t), source=await createTreeProject(root);
  const configuration=join(source.source,'Configuration.xml');
  await writeFile(configuration,(await readFile(configuration,'utf8')).replace('2.20','2.22'));
  const connection=new Connection('test',()=>{},()=>{});
  deferCleanup(t,()=>connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'xdto-package'});
  assert.equal(connection.state.kind,'ready');
  const tree=new MetadataTree(connection,connection.state.session,()=>{},()=>{});
  deferCleanup(t,()=>tree.dispose());
  const project=tree.projects[0], owner=project.info.root.objectId;
  const entry={project,node:{id:{kind:'collection',owner,collection:{kind:'metadata',metadataKind:'xdto-package'}},
    parent:{kind:'object',objectId:owner},label:{kind:'name',text:'Пакеты XDTO'}}};
  const discover=objectSchema(await tree.request(project,'metadata/objectSchema',{parent:null,kind:'XDTOPackage'}),null,'XDTOPackage');
  assert.deepEqual(discover.optionalProperties['xdto-package'],['Namespace']);
  assert.ok(discover.propertyCaptions.Namespace['ru-RU']);
  const namespace='https://example.org/xdto?version=1&draft=1';
  const create=(name,value)=>harness(root,{tree,entry,operation:'create',inputs:[name,value]});
  const first=create('Requests',namespace), second=create('Default','');
  deferCleanup(t,()=>{first.ui.dispose();second.ui.dispose();});
  const objectId=(await first.run())?.objectId;
  assert.equal(objectId,'xdto-package:Requests');
  assert.equal((await second.run())?.objectId,'xdto-package:Default');
  const descriptor=join(source.source,'XDTOPackages','Requests.xml');
  const payload=join(source.source,'XDTOPackages','Requests','Ext','Package.bin');
  const original=await readFile(descriptor,'utf8'), body=await readFile(payload,'utf8');
  assert.match(original,/version="2.22"/);
  assert.ok(original.includes('<Namespace>https://example.org/xdto?version=1&amp;draft=1</Namespace>'));
  assert.ok(body.startsWith('\uFEFF<package '));
  assert.ok(body.includes('targetNamespace="https://example.org/xdto?version=1&amp;draft=1"'));
  assert.match(await readFile(join(source.source,'XDTOPackages','Default','Ext','Package.bin'),'utf8'),/targetNamespace="urn:eska:Default"/);
  const editing=editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId}));
  assert.equal(editing.fields.some(field=>field.path[0]?.key.name==='Namespace'),false);
  const comment=editing.fields.find(field=>field.path[0]?.key.name==='Comment');
  assert.ok(comment);
  const write={objectId,snapshot:editing.snapshot,change:{kind:'text',value:'Тест'}};
  const path=comment.path.map(step=>({...step,key:{...step.key,name:'Namespace'}}));
  await assert.rejects(tree.request(project,'metadata/updateProperty',{...write,path}));
  assert.equal(await readFile(descriptor,'utf8'),original);
  const changed=await tree.request(project,'metadata/updateProperty',{...write,path:comment.path});
  assert.ok((await readFile(descriptor,'utf8')).includes('<Comment>Тест</Comment>'));
  await tree.request(project,'metadata/undoProperty',{objectId,snapshot:editingSchema(changed.editing).snapshot,direction:'undo'});
  assert.equal(await readFile(descriptor,'utf8'),original);
  assert.equal(await readFile(payload,'utf8'),body);
});

test('Explorer creates and edits a palette color through Rust with exact Undo', {skip:!executable}, async t => {
  const root = await fixture(t), {source} = await createTreeProject(root);
  const configuration = join(source,'Configuration.xml');
  await writeFile(configuration,(await readFile(configuration,'utf8')).replace('2.20','2.22'));
  const connection = new Connection('test',()=>{},()=>{});
  deferCleanup(t,()=>connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'palette-color'});
  assert.equal(connection.state.kind,'ready');
  const tree = new MetadataTree(connection,connection.state.session,()=>{},()=>{});
  deferCleanup(t,()=>tree.dispose());
  const project = tree.projects[0], owner = project.info.root.objectId;
  const entry = {project,node:{id:{kind:'object',objectId:owner},metadataKind:'configuration',label:{kind:'name',text:'Тест'}}};
  const discover = objectSchema(await tree.request(project,'metadata/objectSchema',{parent:null,kind:'PaletteColor'}),null,'PaletteColor');
  assert.deepEqual(discover.optionalProperties['palette-color'],['Color']);
  assert.equal(discover.propertyCaptions.Color['ru-RU'],'Цвет');
  assert.equal(discover.kindOptions.find(option=>option.key==='palette-color').caption['ru-RU'],'Цвет палитры');
  const h = harness(root,{tree,entry,operation:'create',inputs:['Акцент','#2360B6'],
    pick(items){return items.find(item=>item.metadata?.key==='palette-color') ?? items[0];}});
  deferCleanup(t,()=>h.ui.dispose());
  const objectId = (await h.run())?.objectId;
  assert.equal(objectId,'palette-color:Акцент');
  const path = join(source,'PaletteColors','Акцент.xml');
  const before = await readFile(path,'utf8'), ownerBefore = await readFile(configuration,'utf8');
  assert.match(before,/<Color>#2360B6<\/Color>/);
  const editing = editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId}));
  assert.equal(editing.renameAvailable,false);
  const field = editing.fields.find(field=>field.path[0]?.key.name==='Color');
  assert.equal(field.schema.domain,'paletteRgb');
  const request = {objectId,snapshot:editing.snapshot,path:field.path,change:{kind:'text',value:'#C45A2A'}};
  await assert.rejects(tree.request(project,'metadata/previewProperty',{...request,change:{kind:'text',value:'style:Red'}}));
  await tree.request(project,'metadata/previewProperty',request);
  assert.equal(await readFile(path,'utf8'),before);
  const changed = await tree.request(project,'metadata/updateProperty',request);
  assert.equal(await readFile(path,'utf8'),before.replace('#2360B6','#C45A2A'));
  assert.equal(await readFile(configuration,'utf8'),ownerBefore);
  await tree.request(project,'metadata/undoProperty',{objectId,snapshot:editingSchema(changed.editing).snapshot,direction:'undo'});
  assert.equal(await readFile(path,'utf8'),before);
});

test('Explorer creates a 2.22 queue and both child kinds, then edits and undoes a queue flag', {skip:!executable}, async t => {
  const root = await fixture(t), {source} = await createTreeProject(root);
  const cfg = join(source,'Configuration.xml');
  await writeFile(cfg,(await readFile(cfg,'utf8')).replace('2.20','2.22'));
  const conn = new Connection('test',()=>{},()=>{});
  deferCleanup(t,()=>conn.dispose());
  await conn.connect({executable,path:root,locale:'ru-RU',name:'queue'});
  assert.equal(conn.state.kind,'ready');
  const tree = new MetadataTree(conn,conn.state.session,()=>{},()=>{});
  deferCleanup(t,()=>tree.dispose());
  const project = tree.projects[0], owner = project.info.root.objectId;
  const rootEntry = {project,node:{id:{kind:'object',objectId:owner},metadataKind:'configuration',label:{kind:'name',text:'Тест'}}};
  const discover = objectSchema(await tree.request(project,'metadata/objectSchema',{parent:null,kind:'Queue'}),null,'Queue');
  assert.equal(discover.kindOptions.find(item=>item.key==='queue').caption['ru-RU'],'Очередь');
  async function make(entry,key,name) {
    const run = harness(root,{tree,entry,operation:'create',inputs:[name],
      pick(items){return items.find(item=>item.metadata?.key===key) ?? items[0];}});
    deferCleanup(t,()=>run.ui.dispose());
    return (await run.run())?.objectId;
  }
  const objectId = await make(rootEntry,'queue','Уведомления');
  assert.equal(objectId,'queue:Уведомления');
  const schema = objectSchema(await tree.request(project,'metadata/objectSchema',{parent:objectId}),objectId);
  assert.deepEqual(schema.kindOptions.map(kind=>kind.key),['dimension','attribute']);
  for (const [key,name] of [['dimension','Поток'],['attribute','Письмо']]) {
    const collection = {project,node:{id:{kind:'collection',owner:objectId,collection:{kind:'metadata',metadataKind:key}},
      parent:{kind:'object',objectId},label:{kind:'name',text:key}}};
    assert.equal(await make(collection,key,name),objectId+'/'+key+':'+name);
  }
  const path=join(source,'Queues','Уведомления.xml'), before=await readFile(path,'utf8');
  assert.match(before,/QueueMessage\.Уведомления/);
  assert.match(before,/QueueManager\.Уведомления/);
  const editing=editingSchema(await tree.request(project,'metadata/propertyEditing',{objectId}));
  const flag=editing.fields.find(field=>field.path[0]?.key.name==='AutoProcessing');
  assert.equal(flag.schema.kind,'boolean');
  const request={objectId,snapshot:editing.snapshot,path:flag.path,change:{kind:'text',value:'false'}};
  await tree.request(project,'metadata/previewProperty',request);
  assert.equal(await readFile(path,'utf8'),before);
  const result=await tree.request(project,'metadata/updateProperty',request);
  assert.equal(await readFile(path,'utf8'),before.replace('<AutoProcessing>true','<AutoProcessing>false'));
  await tree.request(project,'metadata/undoProperty',{objectId,snapshot:editingSchema(result.editing).snapshot,direction:'undo'});
  assert.equal(await readFile(path,'utf8'),before);
});
