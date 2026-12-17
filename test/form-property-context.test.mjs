import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { transformAsync } from '@babel/core';
import solid from '@solidjs/babel-plugin';

const rendered = build({
  stdin: { contents: `import { renderToString } from '@solidjs/web';
    import { PropertyInspector } from './webview/forms/PropertyInspector.jsx';
    import { formStrings } from './src/form-preview/strings.ts';
    export const render=(locale,label,path,commands=false,readyPalette=false)=>{
      const node={key:'field',kind:commands?'Table':'InputField',name:label,identity:{source:'form',key:{kind:'xml',value:'1'}},properties:[],presentation:{displayed:true}};
      const edit={target:{kind:'element',id:1},kind:commands?'Table':'InputField',properties:[]};
      const state={revision:1,locale,strings:formStrings(locale),authoring:true,phase:'ready',model:{root:node},editSchema:{propertyCaptions:{},nodes:[edit],elementKinds:[{kind:commands?'Table':'InputField',catalog:[{id:'Title',name:'Title',source:'property',editor:'localized',default:{kind:'empty'}},...(commands?[{id:'CommandSet',name:'CommandSet',source:'property',editor:'dialog',default:{kind:'empty'},values:['MoveUp','MoveDown']}]:[])]}],definitionKinds:[]}};
      if(readyPalette)state.palette={revision:1,identity:node.identity,categories:[{id:'usage',caption:{'ru-RU':'Использование','en-US':'Usage'}}],rows:[{id:'platform:CommandSet',category:'usage',value:{kind:'absent',default:{kind:'empty'}}}]};
      const controller={state,flushField:()=>{},selectedNodes:()=>[node],registerTitleEditor:()=>()=>{},propertyReveal:()=>'',writable:()=>true,edit:()=>false};
      const index={handlers:new Map(),byData:new Map()};
      return renderToString(()=>PropertyInspector({controller,index,selected:{node,label,path},editTarget:edit.target,canLocateData:()=>false}));
    };`, resolveDir: fileURLToPath(new URL('../', import.meta.url)) },
  bundle: true, write: false, platform: 'node', format: 'cjs', conditions: ['node'],
  define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [{ name: 'solid-ssr', setup(builder) {
    builder.onLoad({ filter: /\.jsx$/ }, async args => ({
      contents: (await transformAsync(await readFile(args.path, 'utf8'), { filename: args.path,
        plugins: [[solid, { generate: 'ssr', hydratable: false }]], babelrc: false, configFile: false })).code,
      loader: 'js',
    }));
    builder.onResolve({filter:/\/src\/icons\.js$/},args=>({path:resolve(args.resolveDir,args.path.replace(/\.js$/,'.ts'))}));
  } }],
}).then(bundle => {
  const module = { exports: {} };
  runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, require: createRequire(import.meta.url), setTimeout, clearTimeout, queueMicrotask });
  return module.exports.render;
});

test('property context groups accessible icon actions in both languages', async () => {
  for (const locale of ['ru-RU', 'en-US']) {
    const result = (await rendered)(locale, 'FormCommandBar', 'FormCommandBar');
    assert.match(result, /class="form-tools form-property-actions" role="group" aria-label="[^"]+"/u);
    assert.equal((result.match(/class="form-icon-button"/g) ?? []).length, 2, "XML is no longer an inline icon");
    assert.match(result, /class="form-property-context"[^>]*aria-keyshortcuts="Shift\+F10 ContextMenu"/u);
    assert.match(result, /data-edit-action="editTitle"[^>]*aria-keyshortcuts="F2"[^>]*title="[^"]+"[^>]*aria-label="[^"]+"/u);
    assert.match(result, /<path d="M3 10\.5L10\.5 3/u, 'edit pencil has an actual path');
    assert.doesNotMatch(result, /<kbd|class="form-context-path"/u);
    assert.match(result, /<h3 title="FormCommandBar">FormCommandBar<\/h3>/u);
  }
});

test('a distinct ancestor path remains available as property context', async () => {
  const result = (await rendered)('ru-RU', 'Имя', 'Форма / ОбщаяГруппа / Имя');
  assert.match(result, /class="form-context-path" title="Форма \/ ОбщаяГруппа \/ Имя">Форма \/ ОбщаяГруппа \/ Имя/u);
});


test('command set remains available from the edit schema while the native palette is pending', async () => {
  for (const readyPalette of [false, true]) {
    const result = (await rendered)('ru-RU', 'Таблица', 'Форма / Таблица', true, readyPalette);
    assert.equal((result.match(/data-command-set-editor/g) ?? []).length, 1);
    assert.equal((result.match(/data-edit-property="CommandSet"/g) ?? []).length, 1);
  }
});
