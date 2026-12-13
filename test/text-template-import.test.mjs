import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Connection } from '../out/connection.js';
import { ExplorerError } from '../out/protocol.js';
import { MetadataTree } from '../out/tree.js';
import { TextTemplateEditor } from '../out/text-template-import.js';
import { textTemplateImportLimits } from '../out/ws-import-protocol.js';
import { createTreeProject } from './fixture.mjs';
import { deferCleanup } from './cleanup.mjs';

const original = Buffer.from('\ufeffСтрока\r\nВторая\nТретья');
const withoutBom = original.subarray(3);
const withFinal = Buffer.concat([withoutBom, Buffer.from('\n')]);

test('text-template menu requires the new backend capability', () => {
  const hello = minor => ({apiVersion:{major:1,minor}, capabilities:{textTemplateImport:{maxBytes:4_194_304,chunkBytes:131_072}}});
  assert.equal(textTemplateImportLimits(hello(70)), undefined);
  assert.deepEqual(textTemplateImportLimits(hello(71)),{maxBytes:4_194_304,chunkBytes:131_072});
});

test("tree sends only one text-template apply even if an invalidation was observed", async () => {
  const path = value => ({value,encoding:'utf-8'});
  const info = {projectId:'p',scope:{kind:'standalone'},type:'configuration',rootPath:path('/project'),
    sourcePath:path('/project/src'),root:{kind:'object',objectId:'root'},generation:'0',
    eventSequence:'0',requiresRefresh:false,requiresReopen:false};
  let notify;
  const attempts = [];
  const connection = {
    onNotification(fn) { notify = fn; return {dispose(){}}; },
    async request(_session, method, params) {
      assert.equal(method,'metadata/textTemplateImportApply');
      attempts.push(params.generation);
      notify('metadata/changed',{sessionId:'s',projectId:'p',generation:'1',
        eventSequence:'1',affected:null,requiresRefresh:false,requiresReopen:false});
      throw new ExplorerError('requestFailed','stale_generation');
    },
  };
  const tree = new MetadataTree(connection,{sessionId:'s',projects:[info]},()=>{},()=>{});
  try {
    await assert.rejects(tree.request(tree.projects[0],'metadata/textTemplateImportApply',{uploadId:'1',outputSnapshot:'a'.repeat(64)}),
      error => error instanceof ExplorerError && error.domain === 'stale_generation');
    assert.deepEqual(attempts,['0']);
  } finally { tree.dispose(); }
});

function host(tree, project, selected, limits, mode, options = {}) {
  const calls = [], reviews = [], errors = [], infos = [];
  let inputDialogs = 0;
  let receive, close, reviewed = false;
  const uri = fsPath => ({fsPath,scheme:'file'});
  const api = {
    Uri: {file:uri},
    workspace: {isTrusted:true, get textDocuments() {
      const current = options.dirtyAfterReview && reviewed ? [options.dirtyAfterReview] : [];
      return [...current, ...options.unrelated ? [options.unrelated] : []].map(path => ({uri:uri(path),isDirty:true}));
    }},
    ViewColumn: {Active:1},
    window: {
      showInputBox: async () => 'Памятка',
      showOpenDialog: async () => { inputDialogs++; return [uri(selected)]; },
      showErrorMessage: async msg => errors.push(msg),
      showInformationMessage: async msg => infos.push(msg),
      createWebviewPanel: () => ({
        onDidDispose: fn => {close=fn; return {dispose(){}};},
        dispose: () => close(),
        webview: {
          onDidReceiveMessage: fn => {receive=fn; queueMicrotask(() => receive({type:'ready'})); return {dispose(){}};},
          postMessage: async value => {
            reviews.push(value);
            reviewed = true;
            if (options.changeFile) await writeFile(selected, Buffer.from('Другое содержимое'));
            if (options.afterReview) await options.afterReview();
            queueMicrotask(() => receive({type: options.cancel ? 'cancel' : 'accept'}));
            return true;
          },
        },
      }),
    },
  };
  const editor = new TextTemplateEditor(api,()=>false);
  const entry = {
    project,
    node: mode === 'create' ? {id:{kind:'object',objectId:'configuration:Тест'},parent:null,metadataKind:'configuration'}
      : {id:{kind:'object',objectId:'common-template:Памятка'},parent:{kind:'object',objectId:'configuration:Тест'},metadataKind:'common-template'},
  };
  const observe = {request: async (p, method, args) => {
    calls.push(method);
    const result = await tree.request(p,method,args);
    if (options.loseReply && method.endsWith('Apply')) throw new ExplorerError('timeout');
    return result;
  }};
  return {calls,reviews,errors,infos, get inputDialogs() { return inputDialogs; },
    stale: () => editor.stale(), run:(kind = mode) => {
      reviewed = false;
      return editor.run(observe,entry,kind,limits,()=>true,'ru-RU');
    }};
}

const executable = process.env.ESKA_TEST_BINARY;
for (const version of ['2.20','2.22']) {
  test('Explorer creates and replaces text via the real Rust backend on ' + version,{skip:!executable},async t => {
    const root = await mkdtemp(join(tmpdir(),'eska-text-template-'));
    deferCleanup(t,()=>rm(root,{recursive:true,force:true}));
    const {source,module} = await createTreeProject(root);
    const configuration = join(source,'Configuration.xml');
    await writeFile(configuration,(await readFile(configuration,'utf8')).replace('version="2.20"','version="'+version+'"'));
    const connection = new Connection('test',()=>{},()=>{});
    deferCleanup(t,()=>connection.dispose());
    await connection.connect({executable,path:root,locale:'ru-RU',name:'text-template'});
    const state = connection.state;
    assert.equal(state.kind,'ready');
    const limits = state.textTemplateImport;
    assert.equal(limits.maxBytes,4_194_304);
    const tree = new MetadataTree(connection,state.session,()=>{},()=>{});
    deferCleanup(t,()=>tree.dispose());
    const project = tree.projects[0], selected = join(root,'Текст.txt');
    const descriptor = join(source,'CommonTemplates','Памятка.xml');
    const body = join(source,'CommonTemplates','Памятка','Ext','Template.txt');
    const originalModule = await readFile(module);

    await writeFile(selected,original);
    const created = host(tree,project,selected,limits,'create',{unrelated:module});
    await created.run();
    assert.deepEqual(created.errors,[]);
    assert.equal(created.infos.length,1);
    assert.match(created.reviews[0].detail,/Configuration\.xml/);
    assert.match(created.reviews[0].detail,/BOM: есть/);
    assert.ok((await readFile(descriptor,'utf8')).includes('version="'+version+'"'));
    assert.deepEqual(await readFile(body),original);
    const owner = await readFile(descriptor), registered = await readFile(configuration);

    for (const options of [{cancel:true},{changeFile:true},{dirtyAfterReview:body}]) {
      await writeFile(selected,withoutBom);
      const rejected = host(tree,project,selected,limits,'replace',options);
      await rejected.run();
      assert.equal(rejected.calls.filter(m=>m.endsWith('Apply')).length,0);
      assert.equal(rejected.errors.length, options.cancel ? 0 : 1);
      assert.deepEqual(await readFile(body),original);
    }

    for (const [candidate, expectedSummary] of [[withoutBom,/BOM: есть[\s\S]+BOM: нет/],
      [withFinal,/Перевод строки в конце: нет[\s\S]+Перевод строки в конце: LF/], [original,/BOM: нет[\s\S]+BOM: есть/]]) {
      await writeFile(selected,candidate);
      const h = host(tree,project,selected,limits,'replace',{unrelated:module});
      await h.run();
      assert.deepEqual(h.errors,[]);
      assert.equal(h.infos.length,1);
      assert.equal(h.calls.filter(m=>m.endsWith('Apply')).length,1);
      assert.match(h.reviews[0].detail,expectedSummary);
      assert.deepEqual(await readFile(body),candidate);
      assert.deepEqual(await readFile(descriptor),owner);
      assert.deepEqual(await readFile(configuration),registered);
      assert.deepEqual(await readFile(module),originalModule);
    }
    const identical = host(tree,project,selected,limits,'replace');
    await identical.run();
    assert.equal(identical.reviews.length,0);
    assert.equal(identical.calls.filter(m=>m.endsWith('Apply')).length,0);
    assert.match(identical.infos[0],/уже совпадают/);

    const options = {unrelated: module};
    const restore = host(tree,project,selected,limits,'replace',options);
    const applies = () => restore.calls.filter(method => method.endsWith('Apply')).length;
    await writeFile(selected,withFinal);
    await restore.run();
    assert.deepEqual(await readFile(body),withFinal);
    assert.equal(applies(),1);
    options.cancel = true;
    await restore.run('restore');
    assert.equal(applies(),1);
    assert.deepEqual(await readFile(body),withFinal);
    options.cancel = false;
    options.dirtyAfterReview = body;
    await restore.run('restore');
    assert.equal(applies(),1);
    assert.match(restore.errors.at(-1),/Сохрани исходники/);
    delete options.dirtyAfterReview;
    await restore.run('restore');
    assert.equal(applies(),2);
    assert.equal(restore.inputDialogs,1);
    assert.match(restore.reviews.at(-1).detail,/BOM: нет[\s\S]+BOM: есть/);
    assert.equal(restore.reviews.at(-1).accept,'Восстановить');
    assert.match(restore.infos.at(-1),/восстановлено/);
    assert.deepEqual(await readFile(body),original);
    assert.deepEqual(await readFile(module),originalModule);
    assert.deepEqual(await readFile(descriptor),owner);
    assert.deepEqual(await readFile(configuration),registered);
    await restore.run('restore');
    assert.equal(applies(),2);
    assert.match(restore.infos.at(-1),/нет сохранённой замены/);

    // An external source change before Restore must not be overwritten.
    await restore.run();
    const external = Buffer.from('Чужая правка');
    await writeFile(body,external);
    await restore.run('restore');
    assert.equal(applies(),3);
    assert.match(restore.errors.at(-1),/изменились после замены/);
    assert.deepEqual(await readFile(body),external);
    await restore.run('restore');
    assert.match(restore.infos.at(-1),/нет сохранённой замены/);

    // An edit to the descriptor after Restore preview must be caught by Rust.
    await restore.run();
    const changedOwner = Buffer.concat([owner,Buffer.from('\n')]);
    options.afterReview = () => writeFile(descriptor,changedOwner);
    await restore.run('restore');
    assert.equal(applies(),5);
    assert.match(restore.errors.at(-1),/изменился/);
    assert.deepEqual(await readFile(body),withFinal);
    assert.deepEqual(await readFile(descriptor),changedOwner);
    delete options.afterReview;
    await restore.run('restore');
    assert.equal(applies(),5);
    assert.match(restore.infos.at(-1),/нет сохранённой замены/);

    await writeFile(selected,original);
    await restore.run();
    assert.equal(applies(),6);
    restore.stale();
    await restore.run('restore');
    assert.equal(applies(),6);
    assert.match(restore.infos.at(-1),/нет сохранённой замены/);
    assert.deepEqual(await readFile(body),original);

    // The backend committed Restore, but Explorer never received confirmation.
    await writeFile(selected,withFinal);
    await restore.run();
    options.loseReply = true;
    await restore.run('restore');
    assert.equal(applies(),8);
    assert.deepEqual(await readFile(body),original);
    assert.match(restore.errors.at(-1),/Запись не подтверждена/);
    delete options.loseReply;
    await restore.run('restore');
    assert.equal(applies(),8);
    assert.match(restore.infos.at(-1),/нет сохранённой замены/);
  });
}
