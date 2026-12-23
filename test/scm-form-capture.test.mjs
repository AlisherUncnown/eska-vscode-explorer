import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { join, resolve } from 'node:path';
import { Status } from '../out/git-status.js';
import { compareForms } from '../out/form-preview/scm-comparison.js';

function load(name, overrides) {
  const url = new URL('../out/form-preview/' + name + '.js', import.meta.url);
  const require = createRequire(url), module = {exports:{}};
  runInNewContext('(function(require,module,exports){' + readFileSync(url,'utf8') + '\n})',
    {Buffer, TextDecoder, process:{platform:process.platform,env:{}}})(
      key => overrides[key] ?? require(key), module, module.exports);
  return module.exports;
}

function model(xml, source) {
  const node = (name,key,children,properties) => ({name,identity:{source,part:'current',key},
    xmlName:{name:'Field'},children,auxiliary:[],properties});
  const field = node('Name',{kind:'xml',value:'7'},[],[{key:{name:'Title'},value:{kind:'text',text:xml}}]);
  return {root:node('Form',{kind:'root'},[field],[])};
}

// Drive the real context reader through the child's line protocol. The final JSON has no newline.
function backend(result) {
  return (_executable, args) => {
    assert.equal(args[0],'__form-snapshot-context');
    const replies = [], child = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(),{write: line => replies.push(JSON.parse(line)),destroy() {}});
    child.kill = () => {};
    child.stdout = (async function* () {
      const request = path => JSON.stringify({type:'read',path}) + '\n';
      const reads = Buffer.from(request(replies[0]) + request('Missing.xml'));
      yield reads.subarray(0,3);
      yield reads.subarray(3);
      assert.equal(replies[2],null,'a missing dependency is distinct from an empty blob');
      const xml = Buffer.from(replies[1],'base64').toString('utf8');
      const value = result(xml);
      if (value) {
        const bytes = Buffer.from(JSON.stringify(value));
        for (let i=0; i<bytes.length; i+=4093) yield bytes.subarray(i,i+4093);
      }
      child.exitCode = value ? 0 : 1;
      child.emit('close',child.exitCode);
    })();
    return child;
  };
}

function fixture(mode='both', options={}) {
  const head = 'a'.repeat(40), root = resolve('workspace');
  const file = fsPath => ({fsPath,path:fsPath.replaceAll('\\','/'),scheme:'file',toString:()=>fsPath});
  const rootUri = file(root), uri = file(join(root,'Forms','F','Ext','Form.xml'));
  const state = {index:'B',work:'work',stamp:0};
  const reads = [], cached = [], snapshots = [], panels = [], warnings = [], xml = [];
  const result = input => {
    if (options.unsupported?.includes(input)) return;
    const source = options.members?.[input] ?? 'member';
    const value = model(input,source);
    if (options.large) value.note = 'ёж😀'.repeat(150000);
    if (input === 'A') value.diagnostics = {appearance:[{code:'picture_unavailable'}]};
    return {type:'result',model:value,profile:input === 'A' ? 'taxi-8.3.27' : 'version-8.5',
      ...(input !== 'A' && {automaticCommandsOmitted:true,missingPicture:true})};
  };
  const read = (file,ref) => {
    if (file.fsPath.endsWith('Missing.xml')) return null;
    reads.push(ref);
    assert.equal(file.fsPath,uri.fsPath);
    if (ref === head) return Buffer.from('A');
    assert.equal(ref,'index');
    if (options.movingHead) source.state.HEAD.commit='d'.repeat(40);
    const count = reads.filter(value => value === 'index').length;
    const value = options.index ? options.index(count,state) : state.index;
    return value === null ? null : Buffer.from(value);
  };
  const source = {rootUri,state:{HEAD:{commit:head}},
    ...(mode !== 'vscode' && {scmProvider:'eska',readComparisonBlob:read})};
  const repository = mode === 'both' ? {rootUri,state:{HEAD:{commit:'b'.repeat(40)}}} : source;
  const api = {toGitUri(file,ref) {
    if (mode !== 'vscode' && ref !== '' && ref !== 'HEAD') throw new Error('Unsupported SCM revision');
    return {...file,scheme:'git',ref,toString:()=>file.fsPath+'?'+ref};
  }};
  let provider;
  const vscode = {
    env:{language:'en'},ProgressLocation:{Window:10},ViewColumn:{Active:-1},
    Uri:{joinPath:(base,...parts) => file(join(base.fsPath,...parts)),from:value=>value},
    workspace:{isTrusted:true,registerTextDocumentContentProvider(_scheme,value) {provider=value;return {dispose(){}};},
      fs:{async readFile(file) {
        if (file.scheme === 'file') return Buffer.from(state.work);
        if (mode !== 'vscode') {cached.push(file);return Buffer.from('B');}
        const bytes = read(file,file.ref || 'index');
        if (!bytes) throw Object.assign(new Error(),{code:'FileNotFound'});
        return bytes;
      }}},
    commands:{executeCommand(command,left,right) {
      assert.equal(command,'vscode.diff');
      xml.push([left,right].map(side=>provider.provideTextDocumentContent(side)));
    }},
    window:{withProgress:(_options,work)=>work(),showWarningMessage(message,choice){
      warnings.push(message);
      if (options.acceptXml) return choice;
    },
      tabGroups:{all:[],onDidChangeTabs:()=>({dispose(){}})},
      createWebviewPanel() {
        const panel = {reveals:0,reveal(){this.reveals++;},onDidDispose(){},
          webview:{asWebviewUri:uri=>uri,onDidReceiveMessage(listener){panel.receive=listener;return {dispose(){}};},
            postMessage(payload){panel.payload=payload;}}};
        panels.push(panel);
        return panel;
      }},
  };
  const fs = {
    realpath:async path=>path,
    lstat:async () => ({isDirectory:()=>true,isFile:()=>true,mtimeNs:state.stamp,size:4}),
    open:async path=>{
      if (path.endsWith('Missing.xml')) throw Object.assign(new Error(),{code:'ENOENT'});
      const content=Buffer.from(state.work);
      if (options.movingWork) state.work='moved';
      return {stat:async()=>({isFile:()=>true,size:content.length}),
        read:async data=>({bytesRead:content.copy(data)}),close(){}};
    },
  };
  const mocks = {vscode,'node:fs/promises':fs,'node:child_process':{spawn:backend(result)},'./window.js':{},
    '../runtime-tools.js':{runtimeJson:async (_exe,args,{input})=>{
      assert.equal(args[0],'__form-snapshot');
      snapshots.push(input);
      if (options.noProjection) throw new Error('unsupported');
      return model(input,'scm');
    }}};
  const context = load('scm-context',mocks);
  const {openFormDiff} = load('scm-diff',{...mocks,'./scm-context.js':context});
  const ctx = {repository,source,api,validate(){},text:key=>key};
  async function open(group='index',status=Status.IndexModified) {
    await openFormDiff({group,label:'F',change:{uri,originalUri:uri,status}},ctx,'eska',rootUri);
    const panel = panels.at(-1);
    await panel?.receive({type:'ready'});
    return panel?.payload;
  }
  return {state,head,reads,cached,snapshots,panels,warnings,xml,open};
}

for (const mode of ['eska','both','vscode']) test(mode + ' captures pinned HEAD and fresh index even before cache invalidation', async () => {
  const f = fixture(mode);
  const first = await f.open();
  f.state.index='C';
  const second = await f.open();
  assert.deepEqual(f.cached,[]);
  assert.deepEqual(f.reads.slice(0,2),[f.head,'index']);
  assert.notEqual(first.id,second.id);
  assert.equal(f.panels.length,2);
  assert.equal(f.panels[0].reveals,0);
  assert.deepEqual(Array.from(second.contextual),[true,true]);
  assert.deepEqual(Array.from(second.profiles),['taxi-8.3.27','version-8.5']);
  assert.deepEqual(Array.from(second.missingPicture),[true,true]);
  assert.deepEqual(Array.from(second.automaticCommandsOmitted),[false,true]);
  assert.deepEqual(compareForms(second.before,second.after).map(row=>row.properties),[[['Title','A','C']]]);
  for (const panel of f.panels) await panel.receive({type:'xml'});
  assert.deepEqual(f.xml,[['A','B'],['A','C']]);
  assert.deepEqual(f.snapshots,[]);
});

test('working comparison keeps the index and disk contexts separate', async () => {
  const f=fixture();
  const pair=await f.open('working',Status.Modified);
  assert.deepEqual(Array.from(pair.contextual),[true,true]);
  assert.deepEqual(compareForms(pair.before,pair.after).map(row=>row.properties),[[['Title','B','work']]]);
  assert.deepEqual(f.reads,['index','index']);
});

for (const [name,options] of [
  ['different XML',{index:count=>count===1 ? 'B' : 'C'}],
  ['invalid UTF-8 in a later read',{index:count=>count===1 ? 'B' : Buffer.from([0xff])}],
  ['disappeared blob',{index:count=>count===1 ? 'B' : null}],
  ['new index stamp',{index:(count,state)=>{if(count===2) state.stamp++;return 'B';}}],
  ['HEAD changed during projection',{movingHead:true}],
  ['obsolete XML-only projection',{unsupported:['B'],index:count=>count===3 ? 'C' : 'B'}],
  ['failed projection followed by a changed index',{unsupported:['B'],noProjection:true,index:count=>count===3 ? 'C' : 'B'}],
  ['undecodable XML after a legacy projection',{unsupported:['B'],index:count=>count===3 ? Buffer.from([0xff]) : 'B'}],
  ['working dependency changed during verification',{movingWork:true}],
]) test('stale capture cannot create a panel or offer cached XML: '+name, async () => {
  const f=fixture('both',options);
  await assert.rejects(options.movingWork ? f.open('working',Status.Modified) : f.open(),/scmChanged/);
  assert.equal(f.panels.length,0);
  assert.deepEqual(f.warnings,[]);
  if (!options.unsupported) assert.deepEqual(f.snapshots,[]);
});

test('a changed XML cannot reveal an existing panel for the previous index',async()=>{
  const f=fixture('both',{index:count=>count===4 ? 'C' : 'B'});
  await f.open();
  await assert.rejects(f.open(),/scmChanged/);
  assert.equal(f.panels.length,1);
  assert.equal(f.panels[0].reveals,0);
  assert.deepEqual(f.warnings,[]);
});

test('explicit XML fallback on an older ESKA backend also bypasses stale provider bytes',async()=>{
  const f=fixture('both',{unsupported:['A','C'],noProjection:true,acceptXml:true});
  f.state.index='C';
  await f.open();
  assert.equal(f.warnings.length,1);
  assert.deepEqual(f.snapshots,['A','C']);
  assert.deepEqual(f.xml,[['A','C']]);
  assert.deepEqual(f.cached,[]);
  assert.equal(f.panels.length,0);
});

for (const [name,options] of [
  ['unsupported context on one side',{unsupported:['work']}],
  ['different workspace member identities',{members:{work:'other'}}],
  ['legacy backend with XML snapshots only',{unsupported:['B','work']}],
]) test('both models share an XML identity space for '+name, async () => {
  const f=fixture('both',options);
  const pair=await f.open('working',Status.Modified);
  assert.deepEqual(f.snapshots,['B','work']);
  assert.deepEqual(Array.from(pair.contextual),[false,false]);
  assert.deepEqual(compareForms(pair.before,pair.after).map(row=>row.mark),['~']);
});

test('a missing side keeps the present side contextual, even for a fragmented UTF-8 model',async()=>{
  const f=fixture('both',{large:true});
  const pair=await f.open('index',Status.IndexAdded);
  assert.equal(pair.before,null);
  assert.equal(pair.after.note,'ёж😀'.repeat(150000));
  assert.deepEqual(Array.from(pair.contextual),[false,true]);
  assert.deepEqual(f.snapshots,[]);
});
