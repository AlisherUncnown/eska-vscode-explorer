const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
let vscode;
const { frame, until, allocateFormViewport } = require('./webview-host.cjs');


const captured = ".scm-form-diff";
const commandGeometry = `(() => {
  const regions = [...document.querySelectorAll('.taxi-preview')];
  return regions.map(region => {
    const all = [...region.querySelectorAll('.taxi-root-commands button')].filter(item => item.getAttribute('aria-label') === 'Local icon');
    const button = all.find(item => item.getClientRects().length && item.getBoundingClientRect().width > 0) ?? all[0];
    const image = button?.querySelector('img');
    return {image:image?.src, label:button?.textContent, width:button?.getBoundingClientRect().width, profile:region.dataset.profile};
  });
})()`;

exports.prepare = async fixture => {
  const form = fixture.form;
  const git = (...args) => execFileSync('git', args, {cwd: fixture.root});
  const xml = await fs.readFile(form.path,'utf8');
  const configuration = path.join(fixture.source,'Configuration.xml');
  const config = await fs.readFile(configuration,'utf8');
  const manifest = path.join(fixture.root,'eska.toml');
  git('add','--','src','eska.toml');
  git('-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-qm','base');
  const image = await fs.readFile(form.one,'utf8');
  const stage = image.replace('red','blue');
  const work = image.replace('red','green');
  assert.notEqual(stage,image); assert.notEqual(work,stage);
  const version85 = config.replace('<Properties>','<Properties><InterfaceCompatibilityMode>Version8_5</InterfaceCompatibilityMode>');
  assert.notEqual(version85,config);
  const move = xml.match(/<Button name="Action" id="3">.*?<\/Button>/s)?.[0];
  const remove = xml.match(/<LabelDecoration name="SecondLabel" id="8">.*?<\/LabelDecoration>/s)?.[0];
  assert.ok(move && remove);
  const localization = (en, ru) => `<v8:item><v8:lang>en</v8:lang><v8:content>${en}</v8:content></v8:item><v8:item><v8:lang>ru</v8:lang><v8:content>${ru}</v8:content></v8:item>`;
  const ownerXml = await fs.readFile(form.owner,'utf8');
  const ownerWithCaption = (en, ru) => ownerXml.replace('<ChildObjects>', `<ChildObjects><Attribute uuid="a7de123c-e8f2-49dd-9bc2-1978769c1099"><Properties><Name>ProbeCatalogAttribute</Name><Synonym>${localization(en,ru)}</Synonym><Type><v8:Type xmlns:xs="http://www.w3.org/2001/XMLSchema">xs:string</v8:Type></Type></Properties></Attribute>`);
  const stageXml = xml
    .replace('<LabelDecoration name="Label" id="6">', `<UsualGroup name="NestedProbe" id="75"><ChildItems>
      <PictureDecoration name="UnavailableProbe" id="76"><Picture xmlns:xr="http://v8.1c.ru/8.3/xcf/readable"><xr:Ref>CommonPicture.MissingProbe</xr:Ref></Picture></PictureDecoration>
      </ChildItems></UsualGroup><LabelDecoration name="Label" id="6">`)
    .replace('</Attributes>', `<Attribute name="WhitespaceTitleProbe" id="77"><Title>${localization('Fallback note','   ')}</Title><Type><v8:Type xmlns:xs="http://www.w3.org/2001/XMLSchema">xs:string</v8:Type></Type></Attribute></Attributes>`)
    .replace('<InputField name="Name" id="2">', '<InputField name="BoundCaptionProbe" id="71"><DataPath>Object.ProbeCatalogAttribute</DataPath></InputField><InputField name="Name" id="2">')
    .replace('</Attributes>', `<Attribute name="PlainDefinitionProbe" id="72"><Title>${localization('Form note','Примечание формы')}</Title><Type><v8:Type xmlns:xs="http://www.w3.org/2001/XMLSchema">xs:string</v8:Type></Type></Attribute><Attribute name="UnnamedCaptionProbe" id="74"><Type><v8:Type xmlns:xs="http://www.w3.org/2001/XMLSchema">xs:string</v8:Type></Type></Attribute></Attributes>`)
    .replace('First page','staged form title')
    .replace(move,'').replace(remove,move)
    .replace('<LabelDecoration name="Label" id="6">','<LabelDecoration name="Inserted" id="73"><Title>Added field</Title></LabelDecoration><LabelDecoration name="Label" id="6">');
  assert.notEqual(stageXml,xml);
  await fs.appendFile(manifest,'\n[build]\nplatform_version="8.5.4.2072"\n');
  await fs.writeFile(form.path,stageXml);
  await fs.writeFile(configuration,version85);
  await fs.writeFile(form.one,stage);
  await fs.writeFile(form.owner,ownerWithCaption('Stock item note','Примечание товара'));
  git('add','--',form.path,form.one,form.owner,configuration,manifest);
  await fs.writeFile(form.owner,ownerWithCaption('Unstaged note','Неиндексированное примечание'));
  await fs.writeFile(form.one,work);
  fixture.comparison = {image,stage,work};
};

exports.run = async () => {
  vscode = require('vscode');
  const { attachScm } = require('./scm-view-host.cjs');
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE), form = fixture.form;
  const {image,stage,work} = fixture.comparison;
  const index = path.join(fixture.root,'.git','index'), originalIndex = await fs.readFile(index);
  const data = value => 'data:image/svg+xml;base64,' + Buffer.from(value).toString('base64');

  const explorer = await vscode.extensions.all.find(e => e.packageJSON.name === 'eska-explorer').activate();
  await vscode.commands.executeCommand('eska.explorer.connect');
  await vscode.commands.executeCommand('eska.explorer.scm.focus');
  await until(() => {
    const source = explorer.git.scmPanelSource(fixture.root);
    return source?.state === 'ready' && source.mode === fixture.formScmMode
      && (source.repository?.scmProvider ?? 'vscode') === (source.mode === 'eska' ? 'eska' : 'vscode')
      && (source.data?.scmProvider ?? 'vscode') === (source.mode === 'vscode' ? 'vscode' : 'eska');
  }, 'expected Git operations and data providers in ' + fixture.formScmMode);
  const scm = await attachScm();
  let ui;
  try {
    let descriptor;
    await until(async () => {
      descriptor = await scm.webview(`[...document.querySelectorAll('.scm-row')]
        .filter(row => row.querySelector('.scm-row-target')?.title.includes('Preview'))
        .map(row => JSON.parse(row.dataset.vscodeContext))
        .find(row => row.eskaScmGroup === 'index' )`);
      return descriptor;
    }, 'staged form in SCM');
    await vscode.commands.executeCommand('eska.explorer.scm.diff',{...descriptor,webview:'eska.explorer.scm'});
    ui = await frame({selector:captured,state:{}});
    const ru = vscode.env.language.startsWith('ru');
    const wanted = ru ? ['Примечание товара','Примечание формы'] : ['Stock item note','Form note'];
    const labels = await ui.evaluate(`(() => {
      const row = name => [...document.querySelectorAll('.scm-form-row')]
        .find(row => row.title.includes(name))?.querySelector('strong')?.textContent;
      return [row('BoundCaptionProbe'),row('PlainDefinitionProbe'),row('UnnamedCaptionProbe'),row('WhitespaceTitleProbe')];
    })()`);
    await ui.screenshot('scm-form-captions.png');
    assert.deepEqual(labels,[...wanted,'UnnamedCaptionProbe','Fallback note']);
    assert.ok(await ui.evaluate(`[...document.querySelectorAll('article[data-side="1"] .taxi-field-label')]
      .some(label => label.getAttribute('aria-label')?.includes(${JSON.stringify(wanted[0])}))`),
    'the staged preview uses the synonym from the index, not its later working copy');
    assert.deepEqual(await fs.readFile(index),originalIndex);
    if (process.env.ESKA_HOST_CAPTIONS_ONLY === '1') {
      await fs.writeFile(path.join(fixture.root,'host-result.json'),JSON.stringify({
        passed:true, locale:vscode.env.language, mode:fixture.formScmMode, labels, indexUnchanged:true,
      }));
      return;
    }
    await ui.pointer('.scm-form-diff .wide-mode',true);
    let regions;
    try {
      await until(async () => {
        regions = await ui.evaluate(commandGeometry);
        return regions?.[0]?.image === data(image) && regions?.[1]?.image === data(stage);
      }, 'HEAD command icon A and index command icon B');
    } catch (error) {
      throw new Error(error.message + ' ' + JSON.stringify({regions, warnings:await ui.evaluate("document.querySelector('.scm-form-diff')?.textContent")}),{cause:error});
    }
    assert.deepEqual(regions.map(region=>[region.label,region.profile]),[['','taxi-8.3.27'],['','version-8.5']]);
    const notes = await ui.evaluate(`[...document.querySelectorAll('article[data-side="1"] .scm-form-context')].map(item=>item.textContent)`);
    assert.ok(notes.some(value => /ресурсы недоступны|resources are unavailable/.test(value)),JSON.stringify(notes));
    assert.ok(await ui.evaluate(`(async () => {
      // Solid commits DOM changes synchronously. A paint tick is unnecessary for identity
      // checks and can be suspended in an otherwise responsive VSCodium webview.
      const settle = () => Promise.resolve();
      const row = name => document.querySelector('.scm-form-row[title*="' + name + '"]');
      const neighbor = row('PlainDefinitionProbe');
      const group = neighbor.closest('.scm-form-group');
      const toggle = () => row('NestedProbe').closest('.scm-form-change').querySelector('.scm-form-subtree');
      toggle().click();
      await settle();
      row('UnavailableProbe').click();
      await settle();
      const selected = row('UnavailableProbe').getAttribute('aria-pressed') === 'true';
      toggle().click();
      await settle();
      return selected && !row('UnavailableProbe') && neighbor.isSameNode(row('PlainDefinitionProbe'))
        && group.isSameNode(row('PlainDefinitionProbe').closest('.scm-form-group'));
    })()`), 'selecting and folding nested changes preserves neighboring groups and rows');
    await verifyMarkers(ui);
    await ui.screenshot('scm-form-context-native-pair.png');
    assert.equal(await fs.readFile(form.one,'utf8'),work);
    assert.deepEqual(await fs.readFile(index),originalIndex);
    await ui.pointer('.scm-form-diff nav button:nth-child(2)',true);
    const removed = '.scm-form-row:has(svg[data-scm-icon="−"])';
    await ui.pointer(removed,true);
    await until(() => ui.evaluate(`(() => {
      const before = document.querySelector('article[data-side="0"]');
      const badge=before?.querySelector('[role=tabpanel]:not([inert]) [data-scm-mark="−"]');
      return before?.querySelector('[role=tab][aria-label=Other]')?.getAttribute('aria-selected') === 'true'
        && !!badge?.getClientRects().length && !document.querySelector('article[data-side="1"]');
    })()`), 'the removed control opens its real Before page and minus marker');
    await ui.screenshot('scm-form-removed-control.png');
    await ui.pointer('.scm-form-diff nav button:nth-child(2)',true);
    if (await ui.evaluate("document.querySelector('.scm-form-diff nav button:nth-child(4)').getAttribute('aria-pressed') === 'true'"))
      await ui.pointer('.scm-form-diff nav button:nth-child(4)',true);
    assert.equal(await ui.evaluate("document.querySelectorAll('.form-change-badge').length"),0);
    const viewport = [1160,640];
    await allocateFormViewport(ui,viewport);
    let scmGeometry;
    await until(async () => (scmGeometry = (await ui.evaluate(commandGeometry))[0])?.width > 0, 'SCM image-only command has a measured width');
    assert.equal(scmGeometry.image,data(stage));

    // The ordinary control must use the same B inputs, not the C worktree.
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await fs.writeFile(form.one,stage);
    const source = await vscode.workspace.openTextDocument(vscode.Uri.file(form.path));
    await vscode.window.showTextDocument(source,{preview:false});
    await vscode.commands.executeCommand('eska.explorer.previewForm');
    await until(() => [...explorer.formPreview.views.values()][0]?.phase === 'ready','ordinary form preview');
    const ordinary = await frame({selector:'.form-shell .taxi-preview',state:{}});
    try {
      await allocateFormViewport(ordinary,viewport);
      let expected;
      await until(async () => {
        expected = (await ordinary.evaluate(commandGeometry))[0];
        return expected?.image === data(stage) && expected.width > 0;
      },
        'ordinary control renders the same captured resource');
      assert.deepEqual(scmGeometry,expected);
    } finally { ordinary.close(); }
    assert.deepEqual(await fs.readFile(index),originalIndex);
  } finally { ui?.close(); scm.close(); }
  await fs.writeFile(path.join(fixture.root,'host-result.json'),JSON.stringify({
    passed:true, mode:fixture.formScmMode, imageOnly:true, distinctProfiles:true, indexUnchanged:true,
  }));
};

async function verifyMarkers(ui) {
  const config = vscode.workspace.getConfiguration('workbench');
  for (const [theme,kind] of [['Default Dark Modern','dark'],['Default Light Modern','light'],['Default High Contrast','high-contrast']]) {
    await config.update('colorTheme',theme,vscode.ConfigurationTarget.Global);
    await until(() => ui.evaluate(`document.body.classList.contains('vscode-${kind}')`), 'actual webview theme ' + kind);
    const marks = await ui.evaluate(`[...document.querySelectorAll('.scm-form-row svg path')].map(path=>path.getAttribute('d'))`);
    assert.equal(new Set(marks).size,4,'each status uses a different path');
    const overlays = await ui.evaluate(`[...document.querySelectorAll('.form-change-badge button')].map(button=>({
      bg:getComputedStyle(button).backgroundColor, label:button.getAttribute('aria-label'), width:button.getBoundingClientRect().width
    }))`);
    assert.ok(overlays.length);
    assert.ok(overlays.every(item=>item.bg === 'rgba(0, 0, 0, 0)' && item.label && item.width <= 18),'visible markers have no filled background and have a readable label');
    await ui.screenshot('scm-form-markers-' + kind + '.png');
    const frames = () => ui.evaluate(`[...document.querySelectorAll('.taxi-form-frame')].map(element => {
      const rect=element.getBoundingClientRect();return [rect.width,rect.height];
    })`);
    const withMarkers = await frames();
    const toggle = '.scm-form-diff nav button:nth-child(4)';
    await ui.pointer(toggle,true);
    await until(() => ui.evaluate("!document.querySelector('.form-change-badge')"),'marks hidden');
    assert.deepEqual(await frames(),withMarkers,'showing marks does not affect either form frame geometry');
    await ui.pointer(toggle,true);
    await until(() => ui.evaluate("!!document.querySelector('.form-change-badge')"),'marks restored');
  }
}
