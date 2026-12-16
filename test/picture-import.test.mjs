import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PictureImportEditor, pictureImportTarget } from '../out/picture-import.js';
import { pictureImportLimits } from '../out/ws-import-protocol.js';
import { Connection } from '../out/connection.js';
import { MetadataTree } from '../out/tree.js';
import { createTreeProject } from './fixture.mjs';
import { deferCleanup } from './cleanup.mjs';

const A = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAG0lEQVR4nGO4IK/9nxTMgA5GDRg1YJgYMAoYAGugLiDhQUo8AAAAAElFTkSuQmCC';
const B = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGklEQVR4nGNgGAUYQLQn4T8peNSAUQOGiQEAJCMgEOHR2kkAAAAASUVORK5CYII=';
const payload = 'CommonPictures/Logo/Ext/Picture/Picture.png';
const wrapper = 'CommonPictures/Logo/Ext/Picture.xml';
const wire = value => ({ value, encoding: 'utf-8' });
const snapshot = 'a'.repeat(64), output = 'b'.repeat(64);
const photo = { width: 16, height: 16 };

function uiFixture(root, selected, options = {}) {
  const calls = [], errors = [], infos = [], reviews = [];
  let receive, close, dirty = false;
  const uri = fsPath => ({ fsPath, scheme: 'file' });
  const api = {
    Uri: { file: uri },
    workspace: { isTrusted: true, get textDocuments() {
      return dirty ? [{ uri: uri(join(root, wrapper)), isDirty: true }] : [];
    } },
    ViewColumn: { Active: 1 },
    window: {
      showOpenDialog: async () => [uri(selected)],
      showErrorMessage: async msg => errors.push(msg),
      showInformationMessage: async msg => infos.push(msg),
      createWebviewPanel: () => ({
        onDidDispose: fn => { close = fn; return { dispose() {} }; },
        dispose: () => close(),
        webview: {
          onDidReceiveMessage: fn => { receive = fn; queueMicrotask(() => receive({type:'ready'})); return { dispose() {} }; },
          postMessage: value => {
            reviews.push(value);
            dirty = options.dirty;
            const update = options.replaceFile ? writeFile(selected, Buffer.from(A, 'base64')) : Promise.resolve();
            return update.then(() => {
              queueMicrotask(() => receive({type: options.cancel ? 'cancel' : 'accept'}));
              return true;
            });
          },
        },
      }),
    },
  };
  const entry = { project: options.project ?? { info: { sourcePath: wire(root) } },
    node: { id: { kind: 'object', objectId: 'common-picture:Logo' }, metadataKind: 'common-picture' } };
  const tree = { async request(project, method, params) {
    calls.push([method, params]); assert.equal(project, entry.project);
    if (options.tree) return options.tree.request(project, method, params);
    switch (method) {
      case 'metadata/commonPicture': return { snapshot, writable: true, png: A, image: photo,
        paths: ['Configuration.xml', 'CommonPictures/Logo.xml', wrapper, payload].map(wire) };
      case 'metadata/pictureImportBegin': return { uploadId: '1' };
      case 'metadata/pictureImportChunk': return { received: params.offset + Buffer.from(params.data,'base64').length };
      case 'metadata/pictureImportPreview': return { snapshot, outputSnapshot: output, changed: true, before: photo, after: photo };
      case 'metadata/pictureImportApply': return { changed: true, outputSnapshot: output };
      case 'metadata/pictureImportClose': return {};
      default: assert.fail(method);
    }
  } };
  const editor = new PictureImportEditor(api, () => false);
  return { calls, errors, infos, reviews, run: () => editor.run(tree, entry,
    options.limits ?? { maxBytes: 1024, chunkBytes: 11 }, () => true, 'ru-RU') };
}

test('PNG replacement only appears on a compatible backend', () => {
  const hello = minor => ({apiVersion:{major:1,minor},capabilities:{pictureImport:{maxBytes:4_194_304,chunkBytes:131_072}}});
  assert.equal(pictureImportLimits(hello(69)), undefined);
  assert.deepEqual(pictureImportLimits(hello(70)), {maxBytes:4_194_304,chunkBytes:131_072});
  assert.deepEqual(pictureImportLimits(hello(111)), {maxBytes:4_194_304,chunkBytes:131_072});
  assert.deepEqual(pictureImportLimits(hello(112)), {maxBytes:4_194_304,chunkBytes:131_072,extension:true});
});

for (const options of [{}, { cancel: true }, { replaceFile: true }, { dirty: true }]) {
  test(`PNG review preserves both exact previews and guards publication: ${JSON.stringify(options)}`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'eska-png-ui-'));
    deferCleanup(t, () => rm(root,{recursive:true,force:true}));
    const path = join(root, 'chosen.png');
    await writeFile(path, Buffer.from(B,'base64'));
    const h = uiFixture(root, path, options);
    await h.run();
    const named = name => h.calls.filter(([method]) => method === name);
    assert.deepEqual(h.reviews[0].images.map(image=>image.png),[A,B]);
    assert.match(h.reviews[0].images[0].label,/16 × 16/);
    assert.equal(named('metadata/pictureImportClose').length,1);
    if (options.cancel || options.replaceFile || options.dirty) {
      assert.equal(named('metadata/pictureImportApply').length,0);
      assert.equal(h.errors.length, options.cancel ? 0 : 1);
    } else {
      assert.deepEqual(named('metadata/pictureImportApply'),[['metadata/pictureImportApply',{uploadId:'1',outputSnapshot:output}]]);
      assert.equal(h.infos.length,1);
    }
  });
}

test('PNG menu and command share the project and object gate', () => {
  const entry = (type, kind = "object", metadataKind = "common-picture") =>
    ({project:{info:{type}},node:{id:{kind},metadataKind}});
  const legacy = {maxBytes:4_194_304,chunkBytes:131_072};
  const current = {...legacy,extension:true};
  assert.equal(pictureImportTarget(entry("configuration"),legacy),true);
  assert.equal(pictureImportTarget(entry("extension"),legacy),false);
  assert.equal(pictureImportTarget(entry("extension"),current),true);
  assert.equal(pictureImportTarget(entry("processing"),current),false);
  assert.equal(pictureImportTarget(entry("extension","collection"),current),false);
  assert.equal(pictureImportTarget(entry("extension","object","catalog"),current),false);
});

const executable = process.env.ESKA_TEST_BINARY;
test('Explorer and real Rust add then replace PNG while retaining owner and wrapper bytes', {skip:!executable}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'eska-png-real-'));
  deferCleanup(t, () => rm(root,{recursive:true,force:true}));
  const {source} = await createTreeProject(root);
  const connection = new Connection('test',()=>{},()=>{});
  deferCleanup(t,()=>connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'common-picture'});
  const state = connection.state;
  assert.equal(state.kind,'ready');
  assert.equal(state.pictureImport.maxBytes,4_194_304);
  const tree = new MetadataTree(connection,state.session,()=>{},()=>{});
  deferCleanup(t,()=>tree.dispose());
  const project = tree.projects[0];
  const plan = await tree.request(project,'metadata/previewObject',{request:{ operation:'create',
    kind:'CommonPicture',name:'Logo',parent:null,template:null,propertyValues:{},propertyReferences:{},propertyTypes:{} }});
  await tree.request(project,'metadata/applyObject',{prepared:plan.prepared});
  const owner = join(source,'CommonPictures','Logo.xml');
  const before = await readFile(owner);
  const file = join(root,'Картинка.png');
  let originalWrapper;
  for (const [image,previous] of [[A,null],[B,A]]) {
    await writeFile(file, Buffer.from(image,'base64'));
    const h = uiFixture(source, file, { tree, project, limits: state.pictureImport });
    await h.run();
    assert.deepEqual(h.errors,[]);
    assert.equal(h.infos.length,1);
    assert.deepEqual(h.reviews[0].images.map(image => image.png),[previous,image]);
    assert.deepEqual(await readFile(join(source,payload)),Buffer.from(image,'base64'));
    assert.deepEqual(await readFile(owner),before);
    const currentWrapper = await readFile(join(source,wrapper));
    if (originalWrapper) assert.deepEqual(currentWrapper,originalWrapper);
    originalWrapper = currentWrapper;
  }
});
