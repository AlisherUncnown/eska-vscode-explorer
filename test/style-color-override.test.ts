import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readStyleColorRows } from "../src/style-color-override";
import { fontPoints, isRgb, styleRowLabels } from "../src/style-color-view";
import { changesSourceAuthorization, isStructuralMetadataRequest, isUnrepeatableMetadataRequest } from "../src/metadata-request-policy";

test("style listing preserves declared names and limits editing to an existing owned RGB row", () => {
  const font = { name: "StyleItem.F_ProbeFont", itemId: null, kind: "font", value: null, writable: false };
  const borrowed = { name: "StyleItem.Borrowed", itemId: null, kind: "color", value: "#aa0077", writable: false };
  const target = { name: "StyleItem.Цвет", itemId: "opaque-object-008", kind: "color", value: "#AA0077", writable: true };
  assert.deepEqual(readStyleColorRows([font, borrowed, target]), [font, borrowed, target]);
  for (const invalid of [[target, target], [target, { ...target, name: "other" }], [{ ...font, writable: true }],
    [{ ...target, value: "invalid" }], [{ ...font, itemId: "opaque-font" }]]) assert.throws(() => readStyleColorRows(invalid));
  assert.equal(isRgb("#AA017f"), true);
  assert.equal(isRgb("red"), false);
  assert.equal(isRgb("#eee"), false);
});

test("style write remains structural, trust-scoped and non-replayable", () => {
  const write = "metadata/styleColorOverrideApply";
  assert.ok(isUnrepeatableMetadataRequest(write) && isStructuralMetadataRequest(write) && changesSourceAuthorization(write));
  assert.ok(!isUnrepeatableMetadataRequest("metadata/styleColorOverridePreview"));
});

test("font rows are additive, validated and sent through the same non-replayable write policy", () => {
  const row = { name: "StyleItem.Font", itemId: null, kind: "font", value: null, writable: false,
    fontHeight: { itemId: "font-id", value: "24.0", writable: true } };
  assert.deepEqual(readStyleColorRows([row]), [row]);
  for (const value of ["22,5", "22.5"]) assert.equal(fontPoints(value), "22.5");
  for (const value of ["0", "72.1", "22.50", " NaN", "18e1", "24\n"]) assert.equal(fontPoints(value), undefined);
  for (const malformed of [{ ...row, kind: "color" }, { ...row, fontHeight: { ...row.fontHeight, value: "24,0" } }])
    assert.throws(() => readStyleColorRows([malformed]));
  const method = "metadata/styleFontHeightOverrideApply";
  assert.ok(isUnrepeatableMetadataRequest(method) && isStructuralMetadataRequest(method) && changesSourceAuthorization(method));
});

test("style menu preserves separate properties and explicit XML", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const objectMenu = (id: string) => new RegExp(pkg.contributes.menus["view/item/context"]
    .find((item: { command: string }) => item.command === id).when.match(/\/([^/]+)\//)[1]);
  assert.ok(objectMenu("eska.explorer.editStyleColorOverride").test("eskaMetadataStyleColorOverride"));
  assert.ok(!objectMenu("eska.explorer.editStyleColorOverride").test("eskaMetadata"));
  assert.ok(objectMenu("eska.explorer.properties").test("eskaMetadataStyleColorOverride"));
  assert.ok(objectMenu("eska.explorer.openXml").test("eskaMetadataStyleColorOverride"));
});

test("host consumes one exact preview, blocks unsafe/stale inputs and does not retry failed apply", async () => {
  const { StyleColorOverrideEditor } = await import("../src/style-color-override");
  const { ExplorerError } = await import("../src/protocol");
  for (const font of [false, true]) for (const mode of ["saved", "cancel", "same", "invalid", "forged", "dirty", "stale", "blocked", "unknown"] as const) {
    const methodBase = font ? "metadata/styleFontHeightOverride" : "metadata/styleColorOverride";
    const before = font ? "24.0" : "#FF00FF", after = font ? "22.5" : "#112233";
    const calls: { method: string; args: Record<string, unknown> }[] = [];
    let state: import("../src/style-color-view").StyleState;
    let receive: (message: unknown) => void = () => {};
    const root = process.platform === "win32" ? "C:\\style" : "/style";
    const path = (value: string) => ({ encoding: "utf-8", value });
    const descriptor = "Styles/Theme/Ext/Style.xml";
    const payload = path(descriptor);
    const snapshot = "a".repeat(64), outputSnapshot = "b".repeat(64);
    const writable = mode !== "blocked";
    let dirty = false, committed = false;
    const project = { info: { type: "extension", sourcePath: path(root) } };
    const entry = { key: "project/style", project, node: { id: { kind: "object", objectId: "opaque-style" },
      parent: { kind: "object", objectId: "root" }, metadataKind: "style", label: { kind: "name", text: "Theme" } } };
    const uri = (fsPath: string) => ({ fsPath, scheme: "file" });
    const api = { ViewColumn: { Active: 1 }, Uri: { file: uri, joinPath: (_root: unknown, name: string) => name },
      workspace: { isTrusted: true, get textDocuments() {
        return dirty ? [{ uri: uri(root + (process.platform === "win32" ? "\\" + descriptor.replaceAll("/", "\\") : "/" + descriptor)), isDirty: true }] : [];
      } },
      window: { createWebviewPanel: () => ({ onDidDispose() {}, webview: {
        asWebviewUri: (value: string) => value, onDidReceiveMessage: (handler: typeof receive) => { receive = handler; },
        postMessage: (message: { state: typeof state }) => { state = structuredClone(message.state); },
      } }) },
    };
    const tree = { request: async (_project: unknown, method: string, args: Record<string, unknown>) => {
      calls.push({ method, args });
      if (method === "metadata/styleColorOverrides") {
        assert.equal(args.includeFontHeights, font ? true : undefined);
        return { items: [font ? { name: "Font", itemId: null, kind: "font", value: null, writable: false,
          fontHeight: { itemId: "opaque-item", value: committed ? after : before, writable } }
          : { name: "Tint", itemId: "opaque-item", kind: "color", value: committed ? after : before, writable }] };
      }
      if (method === methodBase) return { snapshot, writable, value: mode === "stale" ? (font ? "23" : "#000000") : before,
        paths: [path("Configuration.xml"), payload] };
      if (method === methodBase + "Preview" && mode === "dirty") dirty = true;
      if (method === methodBase + "Apply") {
        assert.equal(args.outputSnapshot, outputSnapshot);
        if (mode === "unknown") throw new ExplorerError("requestFailed");
        committed = true;
      }
      return { snapshot, outputSnapshot, before, after, changed: true,
        paths: [mode === "forged" ? path("../other.xml") : payload] };
    } };
    const editor = new StyleColorOverrideEditor(api as never, () => false, {} as never);
    await editor.run(tree as never, entry as never, () => true, "ru-RU", true, font);
    receive({ type: "ready" });
    const request = { type: mode === "cancel" ? "cancel" : "commit", revision: state!.revision, itemId: "opaque-item",
      value: mode === "same" ? (font ? "24,0" : "#ff00ff") : mode === "invalid" ? (font ? "72.1" : "red") : (font ? "22,5" : after) };
    receive(request);
    receive(request); // repeat clicks cannot replay a write
    for (let i = 0; i < 50 && state!.busy; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(state!.busy, false, mode);
    const apply = calls.filter(value => value.method === methodBase + "Apply");
    assert.equal(apply.length, mode === "saved" || mode === "unknown" ? 1 : 0, mode);
    if (mode === "saved") {
      assert.deepEqual(apply[0]!.args, { styleId: "opaque-style", itemId: "opaque-item", snapshot, value: after, outputSnapshot });
      assert.equal(font ? state!.rows[0]!.fontHeight?.value : state!.rows[0]!.value, after);
      assert.equal(state!.notice, "saved");
    }
    if (mode === "stale") assert.equal(state!.notice, "stale");
    if (mode === "dirty") assert.equal(state!.notice, "dirty");
    if (mode === "unknown") assert.equal(state!.notice, "unknownWrite");
  }
});

test("late authored names are optional, localize the panel and do not advance its edit revision", async () => {
  const { StyleColorOverrideEditor } = await import("../src/style-color-override");
  type State = import("../src/style-color-view").StyleState;
  let state: State | undefined;
  let receive = (_message: unknown): void => {};
  const panel = { title: "", dispose() {}, onDidDispose() {}, webview: {
    asWebviewUri: (value: string) => value, onDidReceiveMessage: (handler: typeof receive) => { receive = handler; },
    postMessage: (message: { state: State }) => { state = structuredClone(message.state); },
  } };
  const entry = { key: "project/style", project: { info: { type: "extension" } }, node: {
    id: { kind: "object", objectId: "opaque-style" }, parent: { kind: "object", objectId: "root" },
    metadataKind: "style", label: { kind: "name", text: "F_ReportStyle" },
  } };
  const api = { ViewColumn: { Active: 1 }, Uri: { joinPath: (_root: unknown, name: string) => name },
    workspace: { isTrusted: true }, window: { createWebviewPanel: (_kind: string, title: string) => {
      panel.title = title; return panel;
    } } };
  let resolveName = (_value: unknown) => {};
  const localize = new Promise(resolve => { resolveName = resolve; });
  let calls = 0;
  const tree = { request: async (_project: unknown, method: string) => {
    if (method === "metadata/styleColorOverrides") return { items: [
      { name: "Color", itemId: "opaque-item", kind: "color", value: "#FF00FF", writable: true },
    ] };
    assert.equal(method, "metadata/properties");
    if (++calls > 1) throw Error("unavailable properties");
    return localize;
  } };
  const editor = new StyleColorOverrideEditor(api as never, () => false, {} as never);
  await editor.run(tree as never, entry as never, () => true, "ru-RU", true);
  receive({ type: "ready" });
  assert.equal(panel.title, "F_ReportStyle · Стиль");
  assert.equal(state?.busy, false, "the table is ready before the name lookup settles");
  assert.equal(state?.rows[0]?.writable, true);
  const revision = state?.revision, reset = state?.reset;
  editor.relabel("en-US");
  resolveName({ properties: [{ key: { namespace: "http://v8.1c.ru/8.3/MDClasses", name: "Synonym" },
    range: { start: 0, end: 1 }, value: { kind: "localized", items: [
      { language: "ru", content: "Стиль отчёта" }, { language: "en", content: "Report style" },
    ] },
  }] });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(panel.title, "Report style · Style");
  assert.equal(state?.technicalName, "F_ReportStyle");
  editor.relabel("ru-RU");
  assert.equal(state?.name, "Стиль отчёта");
  assert.equal(state?.revision, revision);
  assert.equal(state?.reset, reset);
  assert.equal(calls, 1, "locale changes do not request properties again");
  receive({ type: "refresh", revision });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(panel.title, "F_ReportStyle · Стиль");
  assert.equal(state?.technicalName, undefined);
  assert.equal(state?.rows[0]?.writable, true, "failed name lookup keeps the table usable");
  assert.equal(calls, 2);
  editor.dispose();
});

test("corporate captions are exact and authored style item synonyms stay distinct from protocol identity", () => {
  const builtIn = (name: string) => ({ name, itemId: null, kind: "color", value: "#123456", writable: false });
  const russian = ["Цвет активности", "Цвет навигации", "Цвет дополнительной навигации", "Цвет акцентирования", "Цвет важного"];
  const english = ["Activity color", "Navigation color", "Auxiliary navigation color", "Accent color", "Important color"];
  const rows = readStyleColorRows(["ActivityColor", "NavigationColor", "AuxiliaryNavigationColor", "AccentColor", "ImportantColor"].map(builtIn));
  assert.deepEqual([...styleRowLabels(rows, "ru-RU").values()], russian);
  assert.deepEqual([...styleRowLabels(rows, "en-US").values()], english);
  assert.deepEqual([...styleRowLabels(readStyleColorRows([builtIn("AdditionalNavigationColor"),
    builtIn("StyleItem.ActivityColor"), builtIn("activityColor")]), "ru-RU").values()],
  ["AdditionalNavigationColor", "ActivityColor", "activityColor"]);

  const synonyms = [{ language: "en", content: "Own color" }, { language: "ru", content: " Свой цвет " },
    { language: "ru-RU", content: "Цвет отчёта" }];
  const a = { ...builtIn("StyleItem.First"), itemId: "style-item:first", writable: true, synonyms };
  const b = { ...builtIn("StyleItem.Second"), synonyms };
  const both = readStyleColorRows([a, b]);
  assert.deepEqual(both.map(row => [row.name, row.itemId]), [[a.name, a.itemId], [b.name, null]]);
  assert.deepEqual([...styleRowLabels(both, "ru-RU").values()], ["Цвет отчёта · StyleItem.First", "Цвет отчёта · StyleItem.Second"]);
  assert.deepEqual([...styleRowLabels(both, "en-US").values()], ["Own color · StyleItem.First", "Own color · StyleItem.Second"]);
  assert.throws(() => readStyleColorRows([{ ...a, synonyms: [{ language: "ru", content: 42 }] }]));
});
