const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');

/** Check native tree icon resources on hosts without programmable theme-change support. */
exports.run = async () => {
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const extension = vscode.extensions.all.find(e => e.packageJSON.name === 'eska-explorer');
  const explorer = await extension.activate();
  await vscode.commands.executeCommand('eska.explorer.connect');
  await vscode.commands.executeCommand('eska.explorer.projects.focus');
  const [root] = (await explorer.getChildren()).filter(e => e.node);
  const group = (await explorer.getChildren(root)).find(e => e.node?.id.collection?.metadataKind === 'catalog');
  const entries = await explorer.getChildren(group);
  const item = explorer.getTreeItem(entries[0]);
  const kind = vscode.window.activeColorTheme.kind;
  const folder = kind === vscode.ColorThemeKind.HighContrast ? 'contrast'
    : kind === vscode.ColorThemeKind.HighContrastLight ? 'contrast-light' : 'dark';
  assert.equal(item.iconPath.fsPath,path.join(extension.extensionPath,'resources','icons',folder,'catalog.svg'));
  assert.match(await fs.readFile(item.iconPath.fsPath,'utf8'), /viewBox="0 0 24 24"/);
  assert.equal(explorer.getTreeItem(entries[0]).iconPath,item.iconPath);
  await explorer.view.reveal(root,{expand:true,focus:true,select:false});
  await explorer.view.reveal(group,{expand:true,focus:true,select:false});
  await fs.writeFile(path.join(fixture.root,'host-result.json'),JSON.stringify({passed:true,suite:'icons-current-theme',vscode:vscode.version,kind,folder}));
};
