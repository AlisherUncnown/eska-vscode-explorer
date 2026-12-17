import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { transform } from 'esbuild';

test('settings CSS only strips whitespace and rebases references to the same shipped icons', async () => {
  const root = new URL('../', import.meta.url);
  const css = await readFile(new URL('resources/settings/settings.css', root), 'utf8');
  const generated = await readFile(new URL('out/project-settings.css', root), 'utf8');
  const expected = await transform(css.replaceAll('../icons/', '../resources/icons/'), { loader: 'css', minifyWhitespace: true });
  assert.equal(generated, expected.code);
  const originalIcons = [...css.matchAll(/url\(\s*["']([^"']+)["']\s*\)/g)].map(match => new URL(match[1], new URL('resources/settings/', root)).href);
  const packagedIcons = [...generated.matchAll(/url\(([^)]+)\)/g)].map(match => new URL(match[1], new URL('out/', root)).href);
  assert.deepEqual(packagedIcons, originalIcons);
  for (const uri of packagedIcons) assert.equal((await stat(new URL(uri))).isFile(), true);
  const metadata = JSON.parse(await readFile(new URL('out/query-designer-meta.json', root), 'utf8'));
  assert.deepEqual(Object.keys(metadata.outputs['out/project-settings.css'].inputs), ['resources/settings/settings.css']);
});
