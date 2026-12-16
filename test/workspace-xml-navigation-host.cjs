const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { until } = require('./webview-host.cjs');

exports.prepare = async fixture => {
  const sources = fixture.source;
  const { createFormSource } = await import('./form-fixture.mjs');
  const form = await createFormSource(fixture);
  const atRoot = file => path.join(fixture.root, path.relative(sources, file));
  for (const name of await fs.readdir(sources)) await fs.rename(path.join(sources, name), path.join(fixture.root, name));
  await fs.rmdir(sources);
  fixture.form = { path: atRoot(form.path) };
  fixture.descriptor = atRoot(fixture.descriptor);
  fixture.module = atRoot(fixture.module);
  fixture.source = fixture.root;
  fixture.unknown = path.join(fixture.root, 'ProjectNotes.XML');
  await fs.writeFile(fixture.unknown, '<notes>Not a 1C source</notes>');
  await fs.appendFile(path.join(fixture.root, 'eska.toml'), 'source = "."\n');
};

exports.run = async () => {
  const vscode = require('vscode');
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const extension = vscode.extensions.getExtension('1c-tooling.eska-explorer');
  const explorer = await extension.activate();
  await vscode.commands.executeCommand('eska.explorer.connect');
  await until(() => explorer.connection.state.kind === 'ready' && !explorer.support.loading, 'ready project');
  assert.equal(explorer.tree.projects[0].info.sourcePath.value, fixture.root, 'root is the actual 1C export');

  const ru = vscode.env.language.toLowerCase().startsWith('ru');
  const caption = command => typeof command.title === 'string' ? command.title : command.title.value;
  const openXml = extension.packageJSON.contributes.commands.find(action => action.command === 'eska.explorer.openXml');
  assert.equal(caption(openXml), ru ? 'Открыть XML' : 'Open XML');
  const allTabs = () => vscode.window.tabGroups.all.flatMap(group => group.tabs);
  const editorTab = file => allTabs().find(tab => tab.input instanceof vscode.TabInputText
    && tab.input.uri.fsPath === file);
  const click = async file => {
    const row = await explorer.files.reveal(file);
    assert.ok(row, 'physical ESKA Files row exists: ' + file);
    const item = explorer.getTreeItem(row);
    await vscode.commands.executeCommand(item.command.command, ...item.command.arguments);
    return { row, item };
  };

  const configuration = path.join(fixture.root, 'Configuration.xml');
  const { item } = await click(configuration);
  assert.equal(item.contextValue, 'eskaFilesXmlFile');
  assert.equal(item.command.title, ru ? 'Открыть метаданные' : 'Open metadata');
  await until(() => allTabs().some(tab => tab.label === 'Тест · ' + (ru ? 'Свойства' : 'Properties')), 'configuration properties tab');
  assert.equal(editorTab(configuration), undefined, 'configuration click is not raw XML');
  const catalog = await click(fixture.descriptor);
  await until(() => allTabs().some(tab => tab.label === 'Товары · ' + (ru ? 'Свойства' : 'Properties')), 'catalog properties tab');
  assert.equal(editorTab(fixture.descriptor), undefined);
  await vscode.commands.executeCommand('eska.explorer.openInNewTab', catalog.row);
  assert.equal(editorTab(fixture.descriptor), undefined, 'pin is not raw XML');

  await click(fixture.form.path);
  await until(() => [...explorer.formPreview.views.values()].some(view => view.path === fixture.form.path && view.phase === 'ready'), 'ready form preview');
  assert.equal(editorTab(fixture.form.path), undefined, 'form payload click is not raw XML');

  const before = allTabs().length;
  const unknown = await click(fixture.unknown);
  assert.equal(unknown.item.contextValue, 'eskaFilesXmlFile');
  await vscode.commands.executeCommand('eska.explorer.openInNewTab', unknown.row);
  assert.equal(editorTab(fixture.unknown), undefined, 'unrecognized XML must not fall through');
  assert.equal(allTabs().length, before, 'unrecognized XML only reports unavailability');
  await vscode.commands.executeCommand('eska.explorer.openXml', unknown.row);
  await until(() => editorTab(fixture.unknown), 'explicit raw XML access');
  await vscode.commands.executeCommand('eska.explorer.openXml', catalog.row);
  await until(() => editorTab(fixture.descriptor), 'explicit raw catalog XML access');

  const module = await click(fixture.module);
  assert.equal(module.item.contextValue, 'eskaFilesFile');
  await until(() => editorTab(fixture.module), 'ordinary BSL navigation remains intact');
  await fs.writeFile(path.join(fixture.root, 'host-result.json'), JSON.stringify({ passed: true, suite: 'workspace-xml-navigation',
    locale: vscode.env.language, configurationProperties: true, catalogProperties: true, formPreview: true,
    unknownWithoutRaw: true, explicitXml: true, unchangedBsl: true }));
};
