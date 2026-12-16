import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { transform } from 'esbuild';

test('query stylesheet is generated from authored CSS using whitespace-only esbuild transform', async () => {
  const [source, bundled, metadata] = await Promise.all([
    readFile(new URL('../resources/query/designer.css', import.meta.url), 'utf8'),
    readFile(new URL('../out/query-designer.css', import.meta.url), 'utf8'),
    readFile(new URL('../out/query-designer-meta.json', import.meta.url), 'utf8'),
  ]);
  assert.doesNotMatch(source, /url\s*\(|@import\b/i, 'moving the asset to out/ must not relocate any relative references');
  assert.equal((await transform(source, { loader: 'css', minifyWhitespace: true })).code, bundled);
  assert.deepEqual(Object.keys(JSON.parse(metadata).outputs['out/query-designer.css'].inputs), ['resources/query/designer.css']);
});
