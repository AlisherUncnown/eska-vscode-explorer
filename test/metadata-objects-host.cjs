const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { frame, until } = require('./webview-host.cjs');

/** Change an unrelated descriptor after the committed object's first real lookup. */
async function createAcrossInvalidation(explorer, forms, unrelated) {
  const tree = explorer.tree, project = forms.project, request = tree.request.bind(tree);
  let committedId, applies = 0, invalidated = false;
  tree.request = async (...args) => {
    if (args[1] === 'metadata/applyObject') applies++;
    const result = await request(...args);
    if (args[1] === 'metadata/applyObject') committedId = result.objectId;
    if (committedId && !invalidated && args[1] === 'metadata/reveal' && args[2]?.objectId === committedId) {
      invalidated = true;
      const old = await fs.readFile(unrelated, 'utf8');
      const updated = old.replace('<Comment/>', '<Comment>External edit</Comment>');
      assert.notEqual(updated, old);
      await fs.writeFile(unrelated, updated);
      await tree.refresh(project);
      assert.notEqual(project.info.generation, result.generation);
    }
    return result;
  };
  try {
    await vscode.commands.executeCommand('eska.explorer.createObject', forms);
    assert.ok(invalidated);
    assert.equal(applies, 1);
    await until(() => explorer.view.selection[0]?.node?.id?.objectId === committedId, 'exact object selected across invalidation');
  } finally { tree.request = request; }
}

/** Public commands, native review webviews and real metadata publication use an isolated host. */
exports.run = async function () {
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  await fs.mkdir(path.join(fixture.source, 'Ext'), { recursive: true });
  await fs.writeFile(path.join(fixture.source, 'Ext', 'ParentConfigurations.bin'), '{6,0,0,0,0,0}');
  const extension = vscode.extensions.all.find(value => value.packageJSON.name === 'eska-explorer');
  assert.ok(extension);
  const explorer = await extension.activate();
  await vscode.commands.executeCommand('eska.explorer.disconnect');
  await vscode.commands.executeCommand('eska.explorer.connect');
  await until(() => explorer.connection.state.kind === 'ready' && !explorer.support.loading, 'ready metadata tree');
  assert.equal(explorer.connection.state.metadataObjects, true);
  const roots = await explorer.getChildren();
  assert.ok(roots.every(value => !("runtimeKind" in value)));
  assert.equal((await explorer.runDebug.getChildren()).length, 6);
  const root = roots.find(value => value.node);
  await vscode.commands.executeCommand("eska.explorer.showEmptyGroups", root);
  const rootChildren = await explorer.getChildren(root);
  const common = rootChildren.find(value => value.node?.id.collection?.kind === 'common');
  const forms = (await explorer.getChildren(common)).find(value => value.node?.id.collection?.metadataKind === 'common-form');
  assert.ok(forms);
  assert.equal(explorer.getTreeItem(forms).contextValue, 'eskaMetadataGroup');
  const service = explorer.metadataObjects, originalApi = service.api, originalReview = service.review.show.bind(service.review);
  const inputs = [], errors = [], reviews = [];
  let kind = 'CommonForm', cancel = false, duringReview;
  service.api = { Uri: vscode.Uri, ProgressLocation: vscode.ProgressLocation, CancellationTokenSource: vscode.CancellationTokenSource, workspace: vscode.workspace, window: {
    withProgress(options,task) { return vscode.window.withProgress(options,task); },
    async showQuickPick(items) { return items.find(item => item.metadata?.value === kind) ?? items[0]; },
    async showInputBox(options) {
      const value = inputs.shift(); assert.notEqual(value, undefined, options.title);
      assert.equal(options.validateInput?.(value), undefined); return value;
    },
    async showErrorMessage(message) { errors.push(message); },
    async showInformationMessage() {},
  } };
  service.review.show = async (title, detail, accept, dismiss) => {
    const result = originalReview(title, detail, accept, dismiss);
    const dom = await frame({ state: { title } });
    try {
      const rendered = await dom.evaluate(`({detail:document.getElementById('changes').textContent,accept:document.getElementById('accept').textContent})`);
      assert.equal(rendered.detail, detail); assert.equal(rendered.accept, accept); reviews.push(rendered);
      await duringReview?.();
      // Acknowledge CDP evaluation before the click destroys its webview context.
      await dom.evaluate(`setTimeout(() => document.getElementById(${JSON.stringify(cancel ? 'cancel' : 'accept')}).click(), 50); true`);
      return await result;
    } finally { dom.close(); }
  };
  const descriptor = name => path.join(fixture.source, 'CommonForms', `${name}.xml`);
  try {
    for (const locale of ['en-US', 'ru-RU']) {
      await vscode.workspace.getConfiguration('eska.explorer').update('treeLanguage', locale, vscode.ConfigurationTarget.Workspace);
      await until(() => explorer.treeLanguage === locale, 'tree locale changed');
      inputs.push(locale === 'en-US' ? 'NativeForm' : 'РусскаяФорма');
      if (locale === 'ru-RU') await createAcrossInvalidation(explorer, forms, descriptor('NativeForm'));
      else await vscode.commands.executeCommand('eska.explorer.createObject', forms);
      assert.deepEqual(errors, []);
      const name = locale === 'en-US' ? 'NativeForm' : 'РусскаяФорма';
      await until(() => explorer.view.selection[0]?.node?.label?.text === name, 'created form selected');
      assert.ok(await fs.readFile(descriptor(name)));
    }
    const original = explorer.view.selection[0];
    assert.equal(original.node.label.text, 'РусскаяФорма');
    assert.equal(explorer.getTreeItem(original).contextValue, 'eskaFormParent');
    const originalXml = await fs.readFile(descriptor('РусскаяФорма'), 'utf8');
    inputs.push('ФормаДвойник');
    await vscode.commands.executeCommand('eska.explorer.copyObject', original);
    assert.deepEqual(errors, []);
    await until(() => explorer.view.selection[0]?.node?.label?.text === 'ФормаДвойник', 'copy selected');
    const twin = explorer.view.selection[0];
    const copiedXml = await fs.readFile(descriptor('ФормаДвойник'), 'utf8');
    assert.notEqual(/<CommonForm uuid="([^"]+)"/.exec(copiedXml)[1], /<CommonForm uuid="([^"]+)"/.exec(originalXml)[1]);
    const formPath = name => path.join(fixture.source, 'CommonForms', name, 'Ext', 'Form.xml');
    assert.deepEqual(await fs.readFile(formPath('РусскаяФорма')), await fs.readFile(formPath('ФормаДвойник')));

    cancel = true;
    await vscode.commands.executeCommand('eska.explorer.deleteObject', twin);
    assert.deepEqual(await fs.readFile(descriptor('ФормаДвойник'), 'utf8'), copiedXml);
    cancel = false;
    await vscode.commands.executeCommand('eska.explorer.deleteObject', twin);
    assert.deepEqual(errors, []);
    await assert.rejects(fs.readFile(descriptor('ФормаДвойник')), error => error.code === 'ENOENT');
    assert.equal(await fs.readFile(descriptor('РусскаяФорма'), 'utf8'), originalXml);

    // Unsaved input created while the native review is open must not be copied or saved.
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(formPath('РусскаяФорма')));
    duringReview = async () => {
      const edit = new vscode.WorkspaceEdit(); edit.insert(document.uri, new vscode.Position(0, 0), '<!-- unsaved -->');
      assert.equal(await vscode.workspace.applyEdit(edit), true); assert.equal(document.isDirty, true);
    };
    inputs.push('НеЗаписывать');
    await vscode.commands.executeCommand('eska.explorer.copyObject', original);
    assert.equal(errors.length, 1); assert.match(errors[0], /несохран|unsaved/i);
    assert.equal(document.isDirty, true);
    await assert.rejects(fs.readFile(descriptor('НеЗаписывать')), error => error.code === 'ENOENT');
    duringReview = undefined;
    await vscode.window.showTextDocument(document);
    await vscode.commands.executeCommand('workbench.action.files.revert');
    assert.equal(document.isDirty, false);

    const modules = async () => {
      const group = (await explorer.getChildren(original)).find(item => item.node?.id.collection?.kind === "modules");
      assert.ok(group, "Modules collection");
      return group;
    };
    await vscode.commands.executeCommand('eska.explorer.createObject', await modules());
    const modulePath = path.join(fixture.source, 'CommonForms', 'РусскаяФорма', 'Ext', 'Form', 'Module.bsl');
    assert.equal((await fs.readFile(modulePath)).length, 0);
    await until(() => vscode.window.activeTextEditor?.document.uri.fsPath === modulePath, 'created form module opens in editor');
    const formBefore = await fs.readFile(descriptor('РусскаяФорма'));
    await vscode.commands.executeCommand('eska.explorer.createObject', await modules());
    assert.deepEqual(await fs.readFile(descriptor('РусскаяФорма')), formBefore);
    assert.equal(inputs.length, 0, 'module creation never asks for an arbitrary name');
  } finally { service.api = originalApi; service.review.show = originalReview; }
  await fs.writeFile(path.join(fixture.root, 'host-result.json'), JSON.stringify({ passed: true, suite: 'metadata-objects',
    treeLanguages: ['en-US', 'ru-RU'], nativeReviews: reviews.length,
    checked: ['no runtime branch in Explorer', 'six actions in Run and Debug', 'collection-scoped Add', 'public create/copy/delete commands', 'real review DOM', 'form reveal', 'fresh UUID', 'payload bytes', 'cancel delete', 'dirty copy source', 'form module opens in editor', 'duplicate module cannot be created'] }));
};
