import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { SpreadsheetCellEditor } from '../out/spreadsheet-cell-editor.js';

const wire=value=>({value,encoding:'utf-8'});
const root=resolve(tmpdir(),'eska-cell-editor-mock');
const paths=[
  'Configuration.xml','CommonTemplates/Лист.xml','CommonTemplates/Лист/Ext/Template.xml',
].map(wire);
const hash1='a'.repeat(64), output='b'.repeat(64), hash2='c'.repeat(64);
const uri=fsPath=>({fsPath,scheme:'file'});

function setup(mode, listing = false, document = false) {
  const sources = document ? [
    'Configuration.xml','Documents/Notice/Templates/Лист.xml',
    'Documents/Notice/Templates/Лист/Ext/Template.xml','Documents/Notice.xml',
  ].map(wire) : paths;
  const calls=[], reviews=[], errors=[], info=[];
  const project={info:{type:'configuration',sourcePath:wire(root)}};
  let reviewed=false;
  const answers=listing && mode !== 'manual' ? ['Новый <текст>'] : ['R5C6','ru','Новый <текст>'];
  const api={
    workspace:{isTrusted:true,get textDocuments(){
      return reviewed && mode==='dirty' ? [{uri:uri(join(root,sources[document ? 3 : 0].value)),isDirty:true}] : [];
    }},
    Uri:{file:uri},
    window:{
      showInputBox:async opt=>{
        const answer=answers.shift();
        assert.equal(opt.validateInput(answer),undefined);
        return answer;
      },
      showQuickPick:async (picks,options)=>{
        assert.equal(options.matchOnDescription,true);
        const choice = mode === 'manual' ? 'manual' : mode === 'pages' && picks.some(pick=>pick.choice==='next') ? 'next' : 'cell';
        return picks.find(pick=>pick.choice===choice);
      },
      showInformationMessage:async value=>info.push(value),
      showErrorMessage:async value=>errors.push(value),
    },
  };
  const editor=new SpreadsheetCellEditor(api,()=>false);
  editor.review.show=async (_title,detail)=>{
    reviewed=true;reviews.push(detail);
    return mode!=='cancel';
  };
  const entry={project,node:{metadataKind:document?'template':'common-template',id:{kind:'object',objectId:document?'document:Notice/template:Лист':'common-template:Лист'}}};
  const tree={request:async (scope,method,args)=>{
    assert.equal(scope,project);
    calls.push([method,args]);
    if (method==='metadata/spreadsheetCells') {
      if (mode === 'manual') return {snapshot:hash1,writable:true,items:[],next:null};
      if (mode === 'pages' && !args.cursor) {
        const items=Array.from({length:32},(_,column)=>({address:{row:0,column,language:'ru'},excerpt:'Первая страница'}));
        return {snapshot:hash1,writable:true,items,next:{snapshot:hash1,after:items[31].address}};
      }
      const cell={row:4,column:5,language:'ru'};
      return {snapshot:hash1,writable:true,items:[{address:cell,excerpt:'Старый'}],next:null};
    }
    if (method==='metadata/spreadsheetCell') return {snapshot:mode==='stalePick'?hash2:hash1,text:'Старый',writable:true,paths:sources};
    if (method==='metadata/spreadsheetCellPreview') return {
      snapshot:hash1,changed:true,before:'Старый',after:'Новый <текст>',outputSnapshot:output,
      resultSnapshot:hash2,paths:mode==='wrongPath' ? [sources[1]] : [sources[2]],
    };
    assert.equal(method,'metadata/spreadsheetCellApply');
    return {changed:true,outputSnapshot:output,resultSnapshot:hash2};
  }};
  return {calls,reviews,errors,info,run:()=>editor.run(tree,entry,()=>true,'ru-RU',listing)};
}

test('spreadsheet cell editor translates display coordinates and applies the exact reviewed scalar once', async ()=>{
  const test = setup('apply');
  await test.run();
  assert.deepEqual(test.errors,[]);
  assert.deepEqual(test.calls.map(([method])=>method),[
    'metadata/spreadsheetCell','metadata/spreadsheetCellPreview','metadata/spreadsheetCellApply',
  ]);
  assert.deepEqual(test.calls[0][1].cell,{row:4,column:5,language:'ru'});
  assert.equal(test.calls[2][1].outputSnapshot,output);
  assert.match(test.reviews[0],/R5C6 · ru[\s\S]*Старый[\s\S]*Новый <текст>/);
  assert.equal(test.info.length,1);
});

test('spreadsheet cell editor will not write after cancellation, dirty source or a mismatched path', async ()=>{
  for(const mode of ['cancel','dirty','wrongPath']) {
    const test=setup(mode);
    await test.run();
    assert.equal(test.calls.some(([method])=>method==='metadata/spreadsheetCellApply'),false,mode);
    assert.equal(test.errors.length,mode==='cancel'?0:1,mode);
  }
});

test('spreadsheet picker paginates, retains manual entry and rejects a stale choice before review', async ()=>{
  for(const mode of ['pages','manual','stalePick']) {
    const fixture=setup(mode,true);
    await fixture.run();
    const [lists, reads, writes] = ['metadata/spreadsheetCells','metadata/spreadsheetCell','metadata/spreadsheetCellApply']
      .map(method=>fixture.calls.filter(([name])=>name===method));
    assert.equal(lists.length,mode==='pages'?2:1,mode);
    if(mode==='pages') assert.deepEqual(lists[1][1].cursor,{snapshot:hash1,after:{row:0,column:31,language:'ru'}});
    assert.deepEqual(reads[0][1].cell,{row:4,column:5,language:'ru'});
    assert.equal(writes.length,mode==='stalePick'?0:1,mode);
    assert.equal(fixture.reviews.length,writes.length,mode);
    assert.equal(fixture.errors.length,mode==='stalePick'?1:0,mode);
  }
});

test('document spreadsheet cell edits only the payload and blocks a dirty owner after review', async ()=>{
  for (const mode of ['apply','dirty']) {
    const fixture=setup(mode,true,true);
    await fixture.run();
    assert.ok(fixture.calls.every(([,args])=>args.objectId==='document:Notice/template:Лист'));
    assert.equal(fixture.reviews.length,1);
    assert.match(fixture.reviews[0],/Documents[/\\]Notice[/\\]Templates/);
    assert.equal(fixture.calls.some(([method])=>method==='metadata/spreadsheetCellApply'), mode==='apply');
    assert.equal(fixture.errors.length,mode==='dirty'?1:0);
  }
});
