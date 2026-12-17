import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { transform } from "esbuild";

const source = await readFile(new URL("../webview/roles/navigator.ts", import.meta.url), "utf8");
const { indexNavigation, filterNavigation } = await import("data:text/javascript;base64," +
  Buffer.from((await transform(source, { loader: "ts", format: "esm" })).code).toString("base64"));

test("role navigator page and next-page sentinel match original localized captions and order", () => {
  const entries = Array.from({ length: 10_000 }, (_, i) => ({ id: i, kind: i % 2, name: i % 17 === 0 ? "Ёлка" : "Sample" }));
  for (const language of ["ru-RU", "en-US"]) {
    const caption = ({ kind, name }) => (language === "ru-RU" ? ["Справочник.", "Документ."] : ["Catalog.", "Document."])[kind] + name;
    let captions = 0;
    const search = indexNavigation(entries, entry => { captions++; return caption(entry); }, language);
    for (const term of ["ёлк", "ЕЛКА", "sample", "Sample".toLocaleLowerCase(language), "документ.", "catalog.", "absent", ""]) {
      const expected = entries.filter(entry => caption(entry).toLocaleLowerCase(language).includes(term));
      for (const limit of [80, 160, 1_000]) {
        const actual = filterNavigation(search, term, limit);
        assert.deepEqual(actual.slice(0, limit), expected.slice(0, limit));
        assert.equal(actual.length > limit, expected.length > limit);
      }
    }
    assert.equal(captions, entries.length);
  }
});

test("common matches stop at the sentinel without touching the rest of the directory", () => {
  let visited = 0;
  const indexed = Array.from({ length: 10_000 }, (_, entry) => ({ entry, get text() { visited++; return "matched"; } }));
  assert.equal(filterNavigation(indexed, "matched", 80).length, 81);
  assert.equal(visited, 81);
});
