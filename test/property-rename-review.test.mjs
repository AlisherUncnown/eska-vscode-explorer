import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renameCaptions, reviewRename } from "../out/property-rename-review.js";

test("rename review opens the exact XML snapshot only through its explicit action and keeps BSL navigation", async () => {
  const root = await mkdtemp(join(tmpdir(), "eska-rename-source-"));
  const xml = "Catalog.XML", bsl = "Module.bsl", before = "Товары";
  const text = `\ufeff😀#${before}\r\n`;
  const start = Buffer.byteLength("\ufeff😀#"), end = start + Buffer.byteLength(before);
  const digest = value => createHash("sha256").update(value).digest("hex");
  let receive, settled, dirty = false;
  const opens = [], errors = [], published = [];
  const api = {
    Uri: { joinPath: join, file: path => ({ path }) },
    ViewColumn: { Active: 1, Beside: 2 },
    Range: class { constructor(from, to) { Object.assign(this, { from, to }); } },
    workspace: { openTextDocument: async ({ path }) => ({
      path, isDirty: dirty, getText: () => text.slice(1), positionAt: offset => offset,
    }) },
    window: {
      createWebviewPanel: () => ({ onDidDispose() {}, dispose() {}, webview: {
        asWebviewUri: path => path,
        postMessage: value => (value.type === "error" ? errors : published).push(value),
        onDidReceiveMessage: handler => { receive = handler; },
      } }),
      showTextDocument: (document, options) => { opens.push({ path: document.path, range: options.selection }); },
    },
  };
  const path = name => join(root, name);
  try {
    await Promise.all([writeFile(path(xml), text), writeFile(path(bsl), text)]);
    const controller = new AbortController();
    const plan = { oldName: before, newName: "Материалы", moves: [], issues: [], files: [xml, bsl].map(path => ({
      path, snapshot: digest(text), replacements: [{ range: { start, end }, before, after: "Материалы" }], uncertain: [],
    })) };
    settled = reviewRename(api, { extensionUri: root }, { value: root, encoding: "utf-8" }, plan, "ru-RU", controller.signal);
    await receive({ type: "ready" });
    assert.deepEqual(published[0].plan.files.map(file => file.xml), [true, false]);
    const open = (type, file) => receive({ type, file, index: 0 });
    await open("open", 0);
    await open("openXml", 1);
    assert.deepEqual(opens, [], "XML and BSL routes must not be interchanged");
    await open("openXml", 0);
    await open("open", 1);
    assert.deepEqual(opens.map(({ path, range }) => [path, range.from, range.to]), [[path(xml), 3, 9], [path(bsl), 3, 9]]);
    dirty = true;
    await open("openXml", 0);
    dirty = false;
    const differentRevision = text.replace(before, "ТоварыИзДругойРевизии");
    await writeFile(path(xml), differentRevision);
    await open("openXml", 0);
    assert.equal(opens.length, 2, "dirty text and changed on-disk bytes must not open the planned occurrence");
    assert.equal(errors.length, 2);
    assert.equal(await readFile(path(xml), "utf8"), differentRevision, "preview never writes files");
    controller.abort();
    assert.equal(await settled, false);
  } finally { await rm(root, { force: true, recursive: true }); }
});

test("source captions keep distinct paths, unknown rows and old/new identities without a per-file request", async () => {
  const unknown = "notes/mapping.xml", old = "Catalogs/Товары.xml", next = "Catalogs/Материалы.xml";
  const xml = "Catalogs/A/Forms/B/Ext/Form.xml", bsl = "Documents/D/Ext/ObjectModule.bsl";
  const paths = [unknown, old, xml, bsl, next];
  const wire = value => ({ value, encoding: "utf-8" });
  const plan = { files: paths.slice(0, -1).map(path => ({ path })), moves: [{ from: old, to: next }] };
  const kind = { "ru-RU": "Справочник", "en-US": "Catalog" };
  const captions = await renameCaptions(plan, "en-US", async input => {
    assert.deepEqual(input, paths.map(wire));
    return { labels: [
      { path: wire(unknown), translations: null },
      { path: wire(old), translations: { "en-US": "Catalog.Товары.Properties" } },
      { path: wire(xml), translations: kind },
      { path: wire(bsl), translations: kind },
      { path: wire(next), translations: { "en-US": "Catalog.Материалы.Properties" } },
    ] };
  }, new AbortController().signal);
  assert.deepEqual(captions, [[old, "Catalog.Товары.Properties"], [xml, "Catalog"], [bsl, "Catalog"], [next, "Catalog.Материалы.Properties"]]);
  assert.deepEqual(await renameCaptions(plan, "ru-RU", async () => { throw Error("offline"); }, new AbortController().signal), []);
});
