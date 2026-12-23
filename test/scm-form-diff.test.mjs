import test from 'node:test';
import assert from 'node:assert/strict';
import { compareForms } from '../out/form-preview/scm-comparison.js';

const node = (name, id, children=[], properties=[]) => ({name, identity:{key:id===null?{kind:'root'}:{value:String(id)}},
  xmlName:{name:'Field'},properties,children,auxiliary:[]});
const form = children => ({root:node('Form',null,children)});
const event = text => ({key:{namespace:'http://v8.1c.ru/8.3/xcf/logform',name:'Events'},value:{kind:'text',text}});
test('snapshot lists a deleted Fax, moved Comment, changed Amount handler and inserted field', () => {
  const a=node('A',1), b=node('B',2), fax=node('Fax',3), comment=node('Comment',4), amount=node('Amount',5,[],[event('Old')]);
  const before=form([{...a,children:[fax,comment,amount]},b]);
  const after=form([{...a,children:[node('New',6),{...amount,properties:[event('New')]}]},{...b,children:[comment]}]);
  const rows=compareForms(before,after);
  assert.deepEqual(rows.map(r=>[(r.after ?? r.before).name,r.mark]),[['Fax','−'],['Comment','↗'],['Amount','~'],['New','+']]);
  assert.deepEqual(rows[1].properties,[['Parent','Form / A','Form / B'],['Position',2,1]]);
  assert.deepEqual(rows[2].properties,[['Events','Old','New']]);
  assert.ok(compareForms(null,after).every(r=>r.mark==='+'));
  assert.ok(compareForms(before,null).every(r=>r.mark==='−'));
  assert.deepEqual(compareForms(before,before),[]);
});

test('extension nodes sharing numeric ids are distinct and a moved edited node keeps both changes', () => {
  const base = {...node('Base',3),identity:{source:'base',part:'form',key:{value:'3'}}};
  const ext = {...node('Ext',3,[],[event('Old')]),identity:{source:'extension',part:'form',key:{value:'3'}}};
  const left = node('Left',1,[base,ext]), right = node('Right',2);
  const before = {...form([left,right]), commands:[{name:'Update',properties:[event('Old')]}]};
  const after = {...form([node('Left',1,[base]),node('Right',2,[{...ext,properties:[event('New')]}])]),
    commands:[{name:'Update',properties:[event('New')]}]};
  const rows = compareForms(before,after);
  assert.deepEqual(rows.map(row=>[row.after?.name ?? row.definition,row.mark]),[['Ext','↗'],['Update','~']]);
  assert.equal(rows[0].altered,true);
  assert.deepEqual(rows[1].properties,[['Events','Old','New']]);
});

import { formVersionUris } from '../out/form-preview/scm-versions.js';
import { Status } from '../out/git-status.js';
test('SCM snapshots isolate a partially staged path and select absent sides from status', () => {
  const api = {toGitUri:(name,ref)=>[name,ref||'index']};
  const versions = (group,status) => formVersionUris({group,change:{uri:'form',originalUri:'original',status}},api);
  assert.deepEqual(versions('index',Status.IndexModified),{before:['form','HEAD'],after:['form','index']});
  assert.deepEqual(versions('working',Status.Modified),{before:['form','index'],after:'form'});
  assert.deepEqual(versions('index',Status.IndexDeleted),{before:['form','HEAD'],after:undefined});
  assert.deepEqual(versions('working',Status.Deleted),{before:['form','index'],after:undefined});
  assert.deepEqual(versions('index',Status.IndexAdded),{before:undefined,after:['form','index']});
  assert.deepEqual(versions('untracked',Status.Untracked),{before:undefined,after:'form'});
  assert.deepEqual(versions('index',Status.IndexRenamed),{before:['original','HEAD'],after:['form','index']});
});

import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { formReferenceRoot } from './form-references.mjs';

test('native Designer XML snapshots preserve a partial stage and the original index bytes', {
  skip: !process.env.ESKA_FORM_SNAPSHOT_BINARY
}, async t => {
  const root = await mkdtemp(join(process.env.ESKA_TEST_ROOT, 'form-diff-index-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const git = (...args) => execFileSync('git',args,{cwd:root,encoding:'utf8'});
  const file = join(root,'Form.xml');
  const xml = await readFile(new URL('tests/fixtures/forms/native-usual-buttons/WidthShort.xml',formReferenceRoot),'utf8');
  const stage = xml.replace('<ChildItems>', '<ChildItems><InputField name="Staged" id="90001"/>');
  const work = stage.replace('name="Staged"', 'name="Unstaged"');
  assert.notEqual(xml,stage);
  git('init','--quiet'); await writeFile(file,xml); git('add','--','Form.xml');
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--quiet','-m','base');
  await writeFile(file,stage); git('add','--','Form.xml'); await writeFile(file,work);
  const index = await readFile(join(root,'.git/index'));
  const project = input => JSON.parse(execFileSync(process.env.ESKA_FORM_SNAPSHOT_BINARY,['__form-snapshot'],{input:JSON.stringify(input)}));
  const head=project(git('show','HEAD:Form.xml')), staged=project(git('show',':Form.xml')), working=project(await readFile(file,'utf8'));
  assert.deepEqual(compareForms(head,staged).map(r=>[r.mark,r.after.name]),[['+','Staged']]);
  assert.deepEqual(compareForms(staged,working).map(r=>r.properties),[[['Name','Staged','Unstaged']]]);
  assert.notDeepEqual(project(stage.replace('<ChildItems>', '<!-- external change --><ChildItems>')).unmapped, staged.unmapped);
  assert.deepEqual(await readFile(join(root,'.git/index')), index);
  assert.equal(await readFile(file,'utf8'),work);
});


test('partially staged UseAlways changes report the hidden field without implying polarity', {
  skip: !process.env.ESKA_FORM_SNAPSHOT_BINARY,
}, async t => {
  const root = await mkdtemp(join(process.env.ESKA_TEST_ROOT, 'form-diff-use-always-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const project = xml => JSON.parse(execFileSync(process.env.ESKA_FORM_SNAPSHOT_BINARY,
    ['__form-snapshot'], { input: JSON.stringify(xml) }));
  const forms = [
    { file: 'Object.xml', name: 'Объект', type: 'DocumentObject.Заявка', settings: '' },
    { file: 'List.xml', name: 'Список', type: 'DynamicList', settings:
      '<Settings xsi:type="DynamicList"><ManualQuery>false</ManualQuery><DynamicDataRead>true</DynamicDataRead><MainTable>Document.Заявка</MainTable><ListSettings/></Settings>' },
  ].map(item => {
    const prefix = '<Form xmlns="http://v8.1c.ru/8.3/xcf/logform" xmlns:v8="http://v8.1c.ru/8.1/data/core" xmlns:cfg="http://v8.1c.ru/8.1/data/enterprise/current-config" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" version="2.20">'
      + '<ChildItems>' + (item.settings
        ? '<Table id="9" name="Список"><DataPath>Список</DataPath></Table>'
        : '<InputField id="9" name="Номер"><DataPath>Объект.Number</DataPath></InputField>')
      + '</ChildItems>'
      + '<Attributes><Attribute id="1" name="' + item.name + '"><Type><v8:Type>cfg:' + item.type
      + '</v8:Type></Type><MainAttribute>true</MainAttribute>';
    const suffix = item.settings + '</Attribute></Attributes></Form>';
    const field = item.name + '.Клиент';
    return { ...item, field, xml: prefix + suffix,
      stage: prefix + '<UseAlways><Field>' + field + '</Field></UseAlways>' + suffix };
  });
  git('init', '--quiet');
  for (const { file, xml } of forms) await writeFile(join(root, file), xml);
  git('add', '--', 'Object.xml', 'List.xml');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', 'base');
  for (const { file, stage } of forms) await writeFile(join(root, file), stage);
  git('add', '--', 'Object.xml', 'List.xml');
  for (const { file, xml } of forms) await writeFile(join(root, file), xml);
  const index = await readFile(join(root, '.git/index'));
  const api = { toGitUri: (file, ref) => [file, ref || 'index'] };
  const snapshot = async uri => project(Array.isArray(uri)
    ? git('show', uri[1] === 'index' ? ':' + uri[0] : uri[1] + ':' + uri[0])
    : await readFile(join(root, uri), 'utf8'));
  for (const { file, name, field, xml, stage } of forms) {
    for (const [group, status, before, after] of [
      ['index', Status.IndexModified, undefined, field],
      ['working', Status.Modified, field, undefined],
    ]) {
      const pair = formVersionUris({ group, change: { uri: file, status } }, api);
      const rows = compareForms(await snapshot(pair.before), await snapshot(pair.after));
      assert.deepEqual(rows.map(row => [row.section, row.definition, row.mark, row.properties]),
        [['attributes', name, '~', [['UseAlways/Field', before, after]]]]);
    }
    assert.equal(await readFile(join(root, file), 'utf8'), xml);
    assert.equal(git('show', ':' + file), stage);
  }
  assert.deepEqual(await readFile(join(root, '.git/index')), index);
});

test("a failed visual comparison requires explicit XML consent and revalidates the same SCM row", async () => {
  const { createRequire } = await import("node:module");
  const { runInNewContext } = await import("node:vm");
  const compiled = new URL("../out/form-preview/scm-diff.js", import.meta.url);
  const require = createRequire(compiled);
  const source = await readFile(compiled, "utf8");
  for (const [locale, decision, stale] of [
    ["ru", undefined, false], ["en", "Compare XML", false], ["ru", "Сравнить XML", true],
  ]) {
    const calls = [], reads = [], projections = [];
    let selecting;
    const warning = new Promise(resolve => { selecting = resolve; });
    const working = { scheme: "file", path: "/workspace/Forms/F/Ext/Form.xml", fsPath: "/workspace/Forms/F/Ext/Form.xml" };
    const index = { scheme: "git", path: working.path, ref: "index" };
    const vscode = {
      env: { language: locale },
      ProgressLocation: { Window: 10 },
      workspace: { isTrusted: true, fs: { readFile: async uri => { reads.push(uri); return Buffer.from(uri.ref ?? 'work'); } } },
      window: {
        withProgress: ({ location }, work) => { assert.equal(location, 10); return work(); },
        showWarningMessage: (...args) => { calls.push(args); return warning; },
      },
      commands: { executeCommand: async (...args) => { calls.push(args); } },
    };
    const mock = {
      vscode,
      "../reveal.js": { relativeFile: () => "Forms/F/Ext/Form.xml" },
      "node:fs/promises": { realpath: async path => path, lstat: async () => ({ isFile: () => true, size: 12 }) },
      "../runtime-tools.js": { runtimeJson: async (exe, args, { input }) => {
        projections.push([exe, ...args, input]);
        throw new Error("malformed form");
      } },
      "./window.js": {},
      "./scm-context.js": { scmContext: async () => undefined, StaleFormSnapshot: class extends Error {} },
    };
    const module = { exports: {} };
    runInNewContext(`(function (require, module, exports) {${source}\n})`, { TextDecoder })(
      key => mock[key] ?? require(key), module, module.exports,
    );
    let invalid = false;
    const pending = module.exports.openFormDiff(
      { group: "working", label: "F", change: { uri: working, originalUri: working, status: Status.Modified } },
      { api: { toGitUri: () => index }, repository: {rootUri: {fsPath: "/workspace"}, state:{HEAD:{commit:"a"}}},
        validate: () => { if (invalid) throw new Error("stale row"); } },
      "eska", {},
    );
    for (let i = 0; i < 10 && !calls.length; i++) await new Promise(resolve => setImmediate(resolve));
    const ru = locale === "ru";
    assert.deepEqual(reads, [index, working, index, working], "both mutable versions are rechecked before offering XML");
    assert.deepEqual(projections, [["eska","__form-snapshot","index"],["eska","__form-snapshot","work"]]);
    assert.deepEqual(calls, [[ru ? "Не удалось построить визуальное сравнение формы." : "Could not build a visual form comparison.",
      ru ? "Сравнить XML" : "Compare XML"]], "opening the comparison never opens XML before consent");
    invalid = stale;
    selecting(decision);
    if (stale) await assert.rejects(pending, /stale row/);
    else assert.equal(await pending, true);
    assert.deepEqual(calls.slice(1), decision && !stale ? [["vscode.diff", index, working, "F"]] : []);
  }
});

import { comparisonWarnings } from '../out/form-preview/scm-comparison.js';

test('comparison warnings are independent on each side, including older results without reasons', () => {
  for (const locale of ['ru', 'en']) {
    const commands = locale === 'ru' ? /Автоматические команды/ : /Automatic commands/;
    const resources = locale === 'ru' ? /ресурсы недоступны/ : /resources are unavailable/;
    for (const missing of [true,false]) for (const omitted of [true,false]) {
      const payload = {locale,contextual:[true,true],limited:[missing || omitted,!missing || !omitted],
        missingPicture:[missing,!missing],automaticCommandsOmitted:[omitted,!omitted]};
      for (const i of [0,1]) {
        const warnings = comparisonWarnings(payload,i);
        assert.equal(warnings.some(value => commands.test(value)),payload.automaticCommandsOmitted[i]);
        assert.equal(warnings.some(value => resources.test(value)),payload.missingPicture[i]);
      }
    }
    const legacy = {locale,contextual:[true,false],limited:[true,true]};
    assert.match(comparisonWarnings(legacy,0).join(' '),resources);
    assert.match(comparisonWarnings(legacy,1).join(' '),/XML/);
  }
});

test('removed definitions retain the title authored only on the before side', () => {
  const title = {key:{namespace:'http://v8.1c.ru/8.3/xcf/logform',name:'Title'},
    value:{kind:'localized',items:[{language:'en',content:'Before only'}]}};
  const definition = {name:'OldNote',properties:[title]};
  const rows = compareForms({...form([]),attributes:[definition]},form([]));
  assert.equal(rows.length,1);
  assert.equal(rows[0].mark,'−');
  assert.equal(rows[0].definitionField,definition);
});
