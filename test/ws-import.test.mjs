import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WsImportEditor } from '../out/ws-import.js';
import { wsImportLimits } from '../out/ws-import-protocol.js';
import { Connection } from '../out/connection.js';
import { MetadataTree } from '../out/tree.js';
import { createTreeProject } from './fixture.mjs';
import { deferCleanup } from './cleanup.mjs';

const wire = value => ({ value, encoding: 'utf-8' });
const snapshot = 'a'.repeat(64);
const input = Buffer.from('\uFEFF<Шаблон>Проба</Шаблон>\r\n');
const digest = createHash('sha256').update(input).digest('hex');
const payload = 'WSReferences/Example/Ext/WSDefinition.xml';

function harness(root, selected, options = {}) {
  const calls = [], errors = [], infos = [], reviews = [], chunks = [];
  let receive, close, dirty = false;
  const uri = fsPath => ({ fsPath, scheme: 'file' });
  const api = {
    Uri: { file: uri },
    workspace: { isTrusted: true, get textDocuments() {
      return dirty ? [{ uri: uri(join(root, payload)), isDirty: true }] : [];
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
            const update = options.replaceFile ? writeFile(selected, 'changed') : Promise.resolve();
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
    node: { id: { kind: 'object', objectId: 'ws-reference:Example' }, metadataKind: 'ws-reference' } };
  const tree = { async request(project, method, params) {
    calls.push([method, params]); assert.equal(project, entry.project);
    if (options.tree) return options.tree.request(project, method, params);
    switch (method) {
      case 'metadata/wsReference':
        return { snapshot, writable: true, paths: ['Configuration.xml', 'WSReferences/Example.xml', payload].map(wire) };
      case 'metadata/wsImportBegin': return { uploadId: '1' };
      case 'metadata/wsImportChunk': {
        const part = Buffer.from(params.data, 'base64');
        chunks.push(part);
        return { received: params.offset + part.length };
      }
      case 'metadata/wsImportPreview': {
        const op = { service: 'S', port: 'P', operation: 'Echo' };
        return { snapshot, outputSnapshot: digest, changed: true,
          before: { namespace: null, ports: [] },
          after: { namespace: 'urn:test', ports: [{service:'S',port:'P',operations:['Echo']}] },
          addedOperations: [op], removedOperations: [] };
      }
      case 'metadata/wsImportApply': return { changed: true, outputSnapshot: digest };
      case 'metadata/wsImportClose': return {};
      default: assert.fail(method);
    }
  } };
  const editor = new WsImportEditor(api, () => false);
  return { calls, errors, infos, reviews, chunks, run: () => editor.run(tree, entry,
    options.limits ?? { maxBytes: options.maxBytes ?? 1024, chunkBytes: 9 }, () => true, 'ru-RU') };
}

test('WS import is version-gated and validates the advertised chunk bounds', () => {
  const hello = (minor, chunkBytes) => ({apiVersion:{major:1,minor},capabilities:{wsImport:{maxBytes:4_194_304,chunkBytes}}});
  assert.equal(wsImportLimits(hello(68, 131_072)), undefined);
  assert.equal(wsImportLimits(hello(69, 0)), undefined);
  assert.deepEqual(wsImportLimits(hello(69, 131_072)), {maxBytes:4_194_304,chunkBytes:131_072});
});

for (const options of [{}, { cancel: true }, { replaceFile: true }, { dirty: true }, { maxBytes: 5 }]) {
  test(`WS Explorer local review gate: ${JSON.stringify(options)}`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'eska-ws-ui-'));
    t.after(() => rm(root,{recursive:true,force:true}));
    const path = join(root, 'chosen.wsdl');
    await writeFile(path, input);
    const h = harness(root, path, options);
    await h.run();
    const named = name => h.calls.filter(([method]) => method === name);
    if (options.maxBytes) {
      assert.equal(named('metadata/wsImportBegin').length, 0);
      assert.equal(h.errors.length, 1);
      return;
    }
    assert.deepEqual(Buffer.concat(h.chunks), input);
    assert.deepEqual(named('metadata/wsImportBegin')[0][1], {
      objectId:'ws-reference:Example', bytes: input.length, digest, snapshot });
    assert.match(h.reviews[0].detail, /\+ S \/ P \/ Echo/);
    assert.equal(named('metadata/wsImportClose').length, 1);
    if (options.cancel || options.replaceFile || options.dirty) {
      assert.equal(named('metadata/wsImportApply').length, 0);
      assert.equal(h.errors.length, options.cancel ? 0 : 1);
    } else {
      assert.deepEqual(named('metadata/wsImportApply'), [['metadata/wsImportApply',{uploadId:'1',outputSnapshot:digest}]]);
      assert.equal(h.infos.length, 1);
    }
  });
}

const executable = process.env.ESKA_TEST_BINARY;
test('Explorer and real Rust create and replace a WS reference without changing its descriptor', {skip:!executable}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'eska-ws-real-'));
  deferCleanup(t, () => rm(root,{recursive:true,force:true}));
  const {source} = await createTreeProject(root);
  const connection = new Connection('test',()=>{},()=>{});
  deferCleanup(t,()=>connection.dispose());
  await connection.connect({executable,path:root,locale:'ru-RU',name:'ws-reference'});
  const state = connection.state;
  assert.equal(state.kind,'ready');
  assert.equal(state.wsImport.maxBytes,4_194_304);
  const tree = new MetadataTree(connection,state.session,()=>{},()=>{});
  deferCleanup(t,()=>tree.dispose());
  const project = tree.projects[0];
  const plan = await tree.request(project,'metadata/previewObject',{request:{ operation:'create',
    kind:'WSReference',name:'Example',parent:null,template:null,propertyValues:{},propertyReferences:{},propertyTypes:{} }});
  await tree.request(project,'metadata/applyObject',{prepared:plan.prepared});
  const owner = join(source,'WSReferences','Example.xml');
  const before = await readFile(owner);
  const file = join(root,'Документ.wsdl');
  const chosen = Buffer.from(
    "\uFEFF<?xml version='1.0' encoding='UTF-8'?><w:definitions xmlns:w='http://schemas.xmlsoap.org/wsdl/' xmlns:tns='urn:test' targetNamespace='urn:test'><w:documentation>Кириллица 😀</w:documentation><w:portType name='T'><w:operation name='Echo'/></w:portType><w:binding type='tns:T' name='B'><w:operation name='Echo'/></w:binding><w:service name='S'><w:port name='P' binding='tns:B'/></w:service></w:definitions>");
  await writeFile(file, chosen);
  const h = harness(source, file, { tree, project, limits: state.wsImport });
  await h.run();
  assert.deepEqual(h.errors,[]);
  assert.equal(h.infos.length,1);
  assert.match(h.reviews[0].detail,/\+ S \/ P \/ Echo/);
  assert.deepEqual(await readFile(join(source,payload)),chosen);
  assert.deepEqual(await readFile(owner),before);
});
