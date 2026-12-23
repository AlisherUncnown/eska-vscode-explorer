const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { frame, until } = require('./webview-host.cjs');

/** Actual form inspector artwork must resolve and decode in each native theme. */
exports.run = async () => {
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const bytes = await fs.readFile(fixture.form.path);
  const explorer = await vscode.extensions.all.find(ext => ext.packageJSON.name === 'eska-explorer').activate();
  await vscode.commands.executeCommand('eska.explorer.connect');
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(fixture.form.path));
  await vscode.commands.executeCommand('eska.explorer.previewForm');
  const service = explorer.formPreview;
  await until(() => [...service.views.values()][0]?.phase === 'ready', 'form ready');
  const view = [...service.views.values()][0];
  const ui = await frame({ state: { title: view.frames.get('main').panel.title } });
  const conf = vscode.workspace.getConfiguration('workbench'), original = conf.get('colorTheme');
  try {
    await until(() => ui.evaluate('!!document.querySelector("[data-form-artwork=field]")'), 'form field icon ready');
    const urls = [];
    for (const [name,theme,folder] of [
      ['Default Dark Modern','dark','dark'],
      ['Default Light Modern','light','dark'],
      ['Default High Contrast','high-contrast','contrast'],
      ['Default High Contrast Light','high-contrast-light','contrast-light'],
    ]) {
      await conf.update('colorTheme',name,vscode.ConfigurationTarget.Global);
      await until(() => ui.evaluate(`document.body.classList.contains('vscode-${theme}')`), theme);
      const artwork = await ui.evaluate(`(async () => {
        const node = document.querySelector("[data-form-artwork=field]");
        const css = getComputedStyle(node).backgroundImage;
        if (!css.startsWith('url(')) throw new Error(css);
        const uri = css.slice(4,-1).replace(/^["']|["']$/g,'');
        const img = new Image(); img.src = uri;
        try { await img.decode(); } catch(error) { throw new Error(uri + ': ' + error.message); }
        return [uri,img.naturalWidth,img.naturalHeight];
      })()`);
      assert.match(artwork[0], new RegExp('/resources/icons/' + folder + '/attribute.svg$'));
      assert.deepEqual(artwork.slice(1),[24,24]);
      urls.push(artwork[0]);
      if (process.env.ESKA_SCREENSHOT_DIR) await ui.screenshot('form-icon-'+theme+'.png');
    }
    assert.equal(urls[0],urls[1]);
  } finally { await conf.update('colorTheme',original,vscode.ConfigurationTarget.Global); ui.close(); }
  assert.deepEqual(await fs.readFile(fixture.form.path),bytes);
  await fs.writeFile(path.join(fixture.root,'host-result.json'),JSON.stringify({passed:true,suite:'form-icon-themes',themes:4}));
};
