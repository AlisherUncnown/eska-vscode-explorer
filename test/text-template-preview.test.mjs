import { test } from 'node:test';
import assert from 'node:assert/strict';
import { textTemplateExcerpts } from '../out/text-template-preview.js';

test('a late Cyrillic edit still appears after a long embedded PNG literal', () => {
  const png = 'iVBORw0KGgo' + 'A'.repeat(31_769);
  const source = '<img src="data:image/png;base64,' + png + '">😀'.repeat(5);
  const before = Buffer.from('\ufeff' + source + '<p>Метка: старая</p>');
  const after = Buffer.from(source + '<p>Метка: новая</p>');
  const excerpts = textTemplateExcerpts(before, after);
  assert.ok(excerpts.after.start > 3072);
  assert.match(excerpts.before.text,/Метка: старая/);
  assert.match(excerpts.after.text,/Метка: новая/);
  assert.ok(excerpts.after.end - excerpts.after.start <= 3072);
  assert.equal(excerpts.after.text.includes('\ufffd'), false);
  assert.equal(excerpts.before.text.includes('\ufffd'), false);
  assert.ok(before.includes(png) && after.includes(png));
});

test('UTF-8 boundaries and empty tails produce exact display slices', () => {
  const same = Buffer.from('Я😀'.repeat(2000));
  const tail = Buffer.from('終'.repeat(4500));
  const pair = textTemplateExcerpts(same, Buffer.concat([same,tail]));
  assert.equal(pair.before.end, same.length);
  assert.ok(pair.after.end - pair.after.start <= 3072);
  assert.match(pair.after.text,/終/);
  assert.equal(pair.after.text.includes('\ufffd'),false);
  assert.equal(pair.before.text.includes('\ufffd'),false);
  assert.deepEqual(textTemplateExcerpts(undefined, Buffer.from('\ufeffТекст')).after,
    {text:'Текст',start:0,end:10,size:10});
});
