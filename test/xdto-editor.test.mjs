import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { XdtoEditor } from '../out/xdto-editor.js';

const hash = ch => ch.repeat(64);
const wire = value => ({ value, encoding: 'utf-8' });
const root = resolve('xdto-editor-test');
const payload = 'XDTOPackages/Requests/Ext/Package.bin';

function harness(options = {}) {
  const calls = [], errors = [], infos = [], reviews = [];
  let receive, close, dirty = options.dirty;
  const choose = [
    item => item.label === 'Request',
    item => item.label === 'Добавить элемент',
    item => item.label === 'string',
    item => item.value === true,
  ];
  const answers = ['Note', '0', '-1'];
  const api = {
    Uri: { file: fsPath => ({ fsPath, scheme: 'file' }) },
    workspace: { isTrusted: true, get textDocuments() {
      return dirty ? [{ uri: api.Uri.file(resolve(root, dirty)), isDirty: true }] : [];
    } },
    CancellationTokenSource: class {
      token = { isCancellationRequested: false };
      cancel() { this.token.isCancellationRequested = true; }
      dispose() {}
    },
    ViewColumn: { Active: 1 },
    window: {
      showQuickPick: async choices => choices.find(choose.shift()),
      showInputBox: async () => answers.shift(),
      showErrorMessage: async msg => errors.push(msg),
      showInformationMessage: async msg => infos.push(msg),
      createWebviewPanel: () => ({
        onDidDispose: fn => { close = fn; return { dispose() {} }; },
        dispose: () => close(),
        webview: {
          onDidReceiveMessage: fn => { receive = fn; queueMicrotask(() => receive({type:'ready'})); return { dispose() {} }; },
          postMessage: value => {
            reviews.push(value);
            dirty = options.dirtyDuringReview;
            queueMicrotask(() => receive({type: options.cancelReview ? 'cancel' : 'accept'}));
            return Promise.resolve(true);
          },
        },
      }),
    },
  };
  const entry = { project: { info: { sourcePath: wire(root) } },
    node: { id: { kind: 'object', objectId: 'xdto-package:Requests' }, metadataKind: 'xdto-package' } };
  const plan = { changed: true, outputSnapshot: hash('b'), replacements: [{ start: 5, end: 5, before: '', text: '<property name="Note"/>' }] };
  const tree = { async request(project, method, params) {
    calls.push([method, params]); assert.equal(project, entry.project);
    switch (method) {
      case 'metadata/xdtoTypes':
        return { snapshot: hash('a'), namespace: 'urn:requests', writable: true,
          paths: ['Configuration.xml', 'XDTOPackages/Requests.xml', options.badPath ?? payload].map(wire),
          availableBases: ['string'], types: [{ name: 'Request', kind: 'object', canAddElement: true, properties: [] }] };
      case 'metadata/previewXdtoEdit': return plan;
      case 'metadata/applyXdtoEdit': return plan;
      default: assert.fail(method);
    }
  } };
  const editor = new XdtoEditor(api, () => false);
  return { calls, errors, infos, reviews, run: () => editor.run(tree, entry, () => true, 'ru-RU') };
}

test('XDTO asks Rust to preview and applies the same typed intent only once', async () => {
  const h = harness();
  await h.run();
  assert.deepEqual(h.calls.map(([method]) => method), ['metadata/xdtoTypes', 'metadata/previewXdtoEdit', 'metadata/applyXdtoEdit']);
  const request = h.calls[1][1];
  assert.deepEqual(request.operation, { op: 'add-element', element: {
    owner: 'Request', name: 'Note', primitive: 'string', lowerBound: 0, upperBound: -1, nillable: true } });
  assert.deepEqual(h.calls[2][1], { ...request, outputSnapshot: hash('b') });
  assert.match(h.reviews[0].detail, /<property name="Note"\/>/);
  assert.equal(h.infos.length, 1);
  assert.deepEqual(h.errors, []);
});

for (const options of [{ cancelReview: true }, { dirtyDuringReview: payload }, { dirty: 'Configuration.xml' }, { badPath: '../outside' }]) {
  test(`XDTO never writes with ${JSON.stringify(options)}`, async () => {
    const h = harness(options);
    await h.run();
    assert.equal(h.calls.some(([method]) => method === 'metadata/applyXdtoEdit'), false);
    if (!options.cancelReview) assert.equal(h.errors.length, 1);
  });
}
