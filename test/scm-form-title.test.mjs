import test from 'node:test';
import assert from 'node:assert/strict';
import { caption, nonemptyText } from '../webview/forms/model.mjs';

test('SCM titles skip blank translations and prefer locale, base, then first nonempty', () => {
  const title = {kind:'literal', items:[{language:'ru',content:'  '},{language:'en',content:' English '},{language:'ru-RU',content:' Русский '}]};
  assert.equal(nonemptyText(title,'ru-RU'),'Русский');
  assert.equal(nonemptyText(title,'ru'),'English');
  assert.equal(nonemptyText(title,'en-US'),'English');
  assert.equal(nonemptyText(undefined,'ru'),'');
  assert.equal(nonemptyText({kind:'literal',items:[{language:'ru',content:' \t '}]},'ru'),'');
});

test('a whitespace-only designer caption permits a localized fallback in the comparison list', () => {
  const node = {presentation:{caption:{kind:'literal',items:[
    {language:'ru-RU',content:' '},{language:'en',content:'Note'},{language:'ru',content:'Текст'},
  ]}}};
  assert.equal(caption(node,{locale:'ru-RU'},nonemptyText),'Текст');
  assert.equal(caption(node,{locale:'ru-RU'}),' ','ordinary preview captions are unchanged');
  node.presentation.caption.items = [{language:'ru',content:'   '}];
  assert.equal(caption(node,{locale:'ru'},nonemptyText),'');
});
