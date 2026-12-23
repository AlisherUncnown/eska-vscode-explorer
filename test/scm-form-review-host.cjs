const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const vscode = require('vscode');
const { frame, until } = require('./webview-host.cjs');
const { attachScm } = require('./scm-view-host.cjs');

exports.run = async () => {
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const source = fixture.form.path;
  const original = (await fs.readFile(source, 'utf8')).replaceAll('><', '>\n<');
  const renamed = path.join(source, '..', '..', '..', 'Renamed', 'Ext', 'Form.xml');
  const git = (...args) => execFileSync('git', args, { cwd: fixture.root });
  await fs.writeFile(source, original);
  git('add', '--', source, fixture.form.second);
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'form');
  await fs.mkdir(path.dirname(renamed), { recursive: true });
  git('mv', source, renamed);
  const edited = process.env.ESKA_ACCEPT_EDITED_RENAME === '1';
  const staged = edited ? original.replace('First page', 'RC staged title') : original;
  if (edited) {
    assert.notEqual(staged, original);
    await fs.writeFile(renamed, staged);
    git('add', '--', renamed);
    assert.match(git('diff', '--cached', '--name-status', '-M').toString(), /^R0[0-9]{2}\t/m);
  }
  const workingBefore = edited ? 'RC staged title' : 'Other page';
  const work = staged.replace(workingBefore, 'RC work title');
  assert.notEqual(work, staged);
  await fs.writeFile(renamed, work);
  // A plain working-tree modification: move one existing label between pages.
  const second = await fs.readFile(fixture.form.second, 'utf8');
  const label = '<LabelDecoration name="Label" id="6"><Title>First page</Title></LabelDecoration>';
  assert.ok(second.includes(label));
  const moved = second.replace(label, '').replace('<LabelDecoration name="SecondLabel"', label + '<LabelDecoration name="SecondLabel"');
  await fs.writeFile(fixture.form.second, moved);
  const indexPath = path.join(fixture.root, '.git', 'index');
  let index = await fs.readFile(indexPath);

  await vscode.extensions.all.find(e => e.packageJSON.name === 'eska-explorer').activate();
  await vscode.commands.executeCommand('eska.explorer.connect');
  await vscode.commands.executeCommand('eska.explorer.scm.focus');
  const scm = await attachScm();
  async function open(group, expectXml) {
    let context;
    await until(async () => {
      context = await scm.webview(`[...document.querySelectorAll('.scm-row')]
        .filter(row => row.querySelector('.scm-row-target')?.title.includes('Renamed'))
        .map(row => JSON.parse(row.dataset.vscodeContext))
        .find(row => row.eskaScmGroup === ${JSON.stringify(group)})`);
      return context;
    }, 'renamed form in ' + group);
    const pending = vscode.commands.executeCommand('eska.explorer.scm.diff', { ...context, webview: 'eska.explorer.scm' });
    if (expectXml) {
      const text = vscode.env.language.startsWith('ru') ? 'Сравнить XML' : 'Compare XML';
      const action = `[...document.querySelectorAll('.notification-list-item .monaco-button')]
        .find(button => button.textContent.trim() === ${JSON.stringify(text)})`;
      await until(() => scm.workbench(`!!${action}`), 'explicit comparison consent');
      assert.equal(xmlOpened(),false);
      await scm.workbench(`${action}.click()`);
    }
    await pending;
  }
  const xmlOpened = () => vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff;
  let verifiedModes;
  try {
    for (const group of ['working', 'index']) {
      await open(group, process.env.ESKA_ACCEPT_XML_ONLY === '1');
      if (process.env.ESKA_ACCEPT_XML_ONLY === '1') {
        await until(xmlOpened, 'XML fallback for a backend without form snapshots');
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
        continue;
      }
      const ui = await frame({ selector: '.scm-form-diff', state: {} });
      try {
        if (group === 'index' && !edited) {
          const identical = vscode.env.language.startsWith('ru') ? 'Содержимое XML совпадает.' : 'XML contents are identical.';
          await until(() => ui.evaluate(`document.querySelector('.scm-form-diff aside').textContent.includes(${JSON.stringify(identical)})`), 'identical XML notice');
        } else {
          await ui.pointer('.scm-form-diff aside button', true);
          const expected = group === 'index' ? ['First page', 'RC staged title'] : [workingBefore, 'RC work title'];
          await until(() => ui.evaluate(`${JSON.stringify(expected)}.every(value =>
            document.querySelector('.scm-form-diff tbody').textContent.includes(value))`), group + ' property values');
        }
        if (group === 'index') {
          const third = staged.replace('First page','Third index title').replace('RC staged title','Third index title');
          assert.notEqual(third,staged);
          await fs.writeFile(renamed,third);
          git('add','--',renamed);
          await fs.writeFile(renamed,work);
          index = await fs.readFile(indexPath);
        }
        await ui.pointer('.scm-form-diff nav button:last-child', true);
        await until(xmlOpened, 'XML action');
        const diff = vscode.window.tabGroups.activeTabGroup.activeTab.input;
        const left = await vscode.workspace.openTextDocument(diff.original), right = await vscode.workspace.openTextDocument(diff.modified);
        const normalized = value => value.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n');
        assert.equal(normalized(left.getText()),normalized(group === 'index' ? original : staged));
        assert.equal(normalized(right.getText()),normalized(group === 'index' ? staged : work));
      } finally {
        ui.close();
      }
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    }
    assert.equal(await fs.readFile(renamed, 'utf8'), work);
    await fs.writeFile(renamed, '<broken');
    await open('working',true);
    await until(xmlOpened, 'XML fallback');
    assert.equal(await fs.readFile(renamed, 'utf8'), '<broken');
    assert.deepEqual(await fs.readFile(indexPath), index);
    if (process.env.ESKA_ACCEPT_XML_ONLY !== '1') {
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
      await vscode.commands.executeCommand('eska.explorer.scm.focus');
      const target = '.scm-row-target[title*="Second"]';
      await until(() => scm.webview(`!!document.querySelector(${JSON.stringify(target)})`), 'modified form in SCM');
      const context = await scm.webview(`JSON.parse(document.querySelector(${JSON.stringify(target)}).closest('.scm-row').dataset.vscodeContext)`);
      await vscode.commands.executeCommand('eska.explorer.scm.diff', { ...context, webview: 'eska.explorer.scm' });
      const ui = await frame({ selector: '.scm-form-diff', state: {} });
      try {
        verifiedModes = await exerciseMove(ui);
        await exerciseNativeWindow(ui);
      } finally { ui.close(); }
      assert.equal(await fs.readFile(fixture.form.second, 'utf8'), moved);
      assert.deepEqual(await fs.readFile(indexPath), index);
    }
  } finally {
    scm.close();
  }
  await fs.writeFile(path.join(fixture.root, 'host-result.json'), JSON.stringify({ passed: true, verifiedModes }));
};

async function exerciseMove(ui) {
  const panel = '.scm-form-diff', row = panel + ' aside button';
  assert.equal(await ui.evaluate("document.querySelectorAll('.scm-form-diff aside button').length"), 1);
  const expectedMove = vscode.env.language.startsWith('ru') ? /First pageПеренесено/ : /First pageMoved/;
  assert.match(await ui.evaluate("document.querySelector('.scm-form-diff aside button').textContent"), expectedMove);
  const wide = await ui.evaluate("getComputedStyle(document.querySelector('.wide-mode')).display !== 'none'");
  for (const index of wide ? [1, 0, 2, 1] : [1, 0, 1]) {
    const button = panel + ' nav button:nth-child(' + (index + 1) + ')';
    await ui.pointer(button, true);
    await until(() => ui.evaluate(`document.querySelector(${JSON.stringify(button)}).getAttribute('aria-pressed') === 'true'`), 'comparison mode');
    const samples = await ui.evaluate(`(async () => {
      const sizes = [];
      for (let tick = 0; tick < 12; tick++) {
        await new Promise(requestAnimationFrame);
        sizes.push([...document.querySelectorAll('.diff-previews .preview-scroll')].map(view => view.clientHeight));
      }
      return sizes;
    })()`);
    for (const sample of samples) {
      assert.equal(sample.length, index === 2 ? 2 : 1);
      sample.forEach((height, side) => assert.ok(height > 120 && Math.abs(height - samples.at(-1)[side]) <= 20,
        'viewport stays allocated while the renderer measures its contents: ' + JSON.stringify(samples)));
    }
    assert.ok(await ui.evaluate(`[...document.querySelectorAll('.diff-previews .taxi-form-frame')].every(form =>
      form.querySelector('input') && getComputedStyle(form, '::after').backgroundColor === 'rgba(0, 0, 0, 0)')`),
      'selection paint must leave the actual form visible');
  }
  await ui.pointer(row, true);
  if (wide) await ui.pointer(panel + ' nav .wide-mode', true);
  await until(() => ui.evaluate(`document.querySelectorAll('.diff-previews article').length === ${wide ? 2 : 1}
    && [...document.querySelectorAll('.diff-previews article')].every(article => {
    const badge = article.querySelector('.taxi-selected > .form-change-badge[data-scm-mark="↗"] button');
    if (!badge || !badge.querySelector('svg')) return false;
    const bounds = badge.getBoundingClientRect();
    return bounds.width > 0 && bounds.width < 32 && bounds.height > 0 && bounds.height < 32;
  })`), 'moved element is revealed with a small badge on each visible revision');
  assert.ok(await ui.evaluate(`['First','Other'].every(parent => document.querySelector('.scm-form-diff tbody').textContent.includes(parent))`));
  return wide ? ['before', 'after', 'both'] : ['before', 'after'];
}

async function exerciseNativeWindow(ui) {
  const native = await ui.nativeWindow();
  await ui.focusWorkbench();
  await ui.evaluate(`(() => {
    const zoom = document.querySelector('.scm-form-diff nav select');
    zoom.value = '125'; zoom.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await ui.pointer('.scm-form-diff nav .wide-mode', true);
  await ui.pointer('.scm-form-diff nav button:nth-last-child(2)', true);
  const floating = await frame({ detached: true, selector: '.scm-form-diff', state:{} });
  try {
    assert.notEqual((await floating.nativeWindow({detached:true})).targetId,native.targetId);
    const state = `document.querySelector('.scm-form-diff nav select').value === '125'
      && document.querySelector('.scm-form-diff .wide-mode').getAttribute('aria-pressed') === 'true'
      && document.querySelector('.scm-form-row[aria-pressed=true]')?.textContent.includes('First page')
      && document.querySelectorAll('.diff-previews .taxi-selected').length === 2`;
    await until(() => floating.evaluate(state), 'mode, zoom and selection restored in native comparison window');
    await floating.pointer('.scm-form-diff nav button:nth-last-child(2)', true);
    await until(async () => !(await floating.targets()).some(target => target.type === 'page' && /workbench/.test(target.url) && target.targetId !== native.targetId), 'native comparison window closed on return');
    const docked = await frame({selector:'.scm-form-diff',state:{}});
    try { await until(() => docked.evaluate(state), 'comparison state restored in original window'); }
    finally { docked.close(); }
  } finally { floating.close(); }
}
