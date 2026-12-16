import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type * as vscode from "vscode";
import { StyleColorOverrideEditor, styleColorOverrideTarget } from "../src/style-color-override";
import { changesSourceAuthorization, isStructuralMetadataRequest, isUnrepeatableMetadataRequest } from "../src/metadata-request-policy";
import { ExplorerError } from "../src/protocol";
import type { MetadataTree, TreeEntry } from "../src/tree";

const wire = (value: string) => ({ value, encoding: "utf-8" });
const paths = ["Configuration.xml", "Styles/Theme.xml", "StyleItems/Tint.xml", "Styles/Theme/Ext/Style.xml"].map(wire);
const hash = "a".repeat(64), outputHash = "b".repeat(64), write = "metadata/styleColorOverrideApply";
const current = "#012345", next = "#abcdef";
const readOnlyError = "read-only";

function mock(options: { previewChanged?: boolean; cancelled?: boolean; dirtyAfterReview?: boolean; readOnly?: boolean;
  stale?: boolean; wrongPath?: boolean; unavailable?: boolean; language?: "en-US" | "ru-RU"; invalidValue?: boolean;
  disconnectedApply?: boolean } = {}) {
  const project = { info: { type: "extension", sourcePath: wire(process.platform === "win32" ? "C:\\src" : "/src") } };
  const id = (objectId: string) => ({ kind: "object", objectId });
  const create = (objectId: string, metadataKind: string, parent = id("cfg"), text = metadataKind) =>
    ({ node: { id: id(objectId), metadataKind, parent, label: { kind: "name", text } }, project }) as unknown as TreeEntry;
  const root = create("cfg", "configuration");
  const common = { node: { id: { kind: "collection", collection: { kind: "common" } } } };
  const styleItems = { node: { id: { kind: "collection", collection: { kind: "metadata", metadataKind: "style-item" } } } };
  const item = create("opaque-item-004", "style-item", id("cfg"), "Tint");
  const foreign = create("opaque-non-item", "common-picture", id("cfg"), "Other");
  const style = create("opaque-style-013", "style", id("cfg"), "Theme");
  const calls: [string, Record<string, unknown>][] = [], notifications: string[] = [], errors: string[] = [];
  let confirm = "", inputOpened = false;
  const api = {
    Uri: { file: (fsPath: string) => ({ fsPath, scheme: "file" }) },
    workspace: { isTrusted: true, textDocuments: [] as { uri: { fsPath: string; scheme: string }; isDirty: boolean }[] },
    CancellationTokenSource: class {
      token = { isCancellationRequested: false };
      cancel() { this.token.isCancellationRequested = true; }
      dispose() {}
    },
    window: {
      showQuickPick: async (entries: [{ item: TreeEntry }]) => {
        assert.deepEqual(entries.map(entry => entry.item), [item]); return entries[0];
      },
      showInputBox: async (settings: vscode.InputBoxOptions) => {
        inputOpened = true;
        assert.equal(settings.value, current);
        assert.equal(typeof await settings.validateInput?.("#123"), "string");
        assert.equal(await settings.validateInput?.(next), undefined);
        return options.invalidValue ? "blue" : options.previewChanged === false ? current : next;
      },
      showWarningMessage: async (_title: string, settings: { modal: boolean; detail: string }, apply: string) => {
        assert.equal(settings.modal, true);
        confirm = settings.detail;
        if (options.dirtyAfterReview) api.workspace.textDocuments.push({ uri: api.Uri.file(
          process.platform === "win32" ? "C:\\src\\StyleItems\\Tint.xml" : "/src/StyleItems/Tint.xml"), isDirty: true });
        return options.cancelled ? undefined : apply;
      },
      showErrorMessage: async (error: string) => { errors.push(error); },
      showInformationMessage: async (notice: string) => { notifications.push(notice); },
    },
  };
  const tree = { root: async () => root, children: async (node: unknown) =>
    node === root ? [common] : node === common ? [styleItems] : node === styleItems ? [item, foreign] : [],
  request: async (_project: unknown, method: string, args: Record<string, unknown>) => {
    calls.push([method, args]);
    if (method === "metadata/styleColorOverride") {
      if (options.unavailable) throw new ExplorerError("requestFailed", "object_invalid");
      return { snapshot: hash, writable: true, value: current, paths };
    }
    if (method === write && options.disconnectedApply) throw new ExplorerError("requestFailed");
    const changed = options.previewChanged !== false;
    return { snapshot: hash, outputSnapshot: outputHash, changed, before: current, after: changed ? next : current,
      paths: changed ? [options.wrongPath ? wire("../Outside.xml") : paths[3]] : [] };
  } } as unknown as MetadataTree;
  const editor = new StyleColorOverrideEditor(api as unknown as typeof vscode, () => options.readOnly === true);
  return { style, item, project, calls, notifications, errors, inspect: () => ({ confirm, inputOpened }),
    run: () => editor.run(tree, style, () => !options.stale, options.language ?? "en-US") };
}

test("style color command uses only declared tree IDs, previews first, then applies the exact reviewed snapshot once", async () => {
  const scenario = mock({ language: "ru-RU" });
  await scenario.run();
  const ids = { styleId: "opaque-style-013", itemId: "opaque-item-004" };
  assert.deepEqual(scenario.calls, [
    ["metadata/styleColorOverride", ids],
    ["metadata/styleColorOverridePreview", { ...ids, snapshot: hash, value: next }],
    [write, { ...ids, snapshot: hash, value: next, outputSnapshot: outputHash }],
  ]);
  assert.equal(scenario.inspect().confirm, "Theme › Tint\n#012345 → #abcdef");
  assert.deepEqual(scenario.notifications, ["Цвет стиля изменён."]);
  assert.ok(isUnrepeatableMetadataRequest(write) && isStructuralMetadataRequest(write) && changesSourceAuthorization(write));
});

test("cancel, dirty source, configured read-only, no change, invalid RGB and unsafe preview never apply", async () => {
  for (const options of [{ cancelled: true }, { dirtyAfterReview: true }, { readOnly: true },
    { previewChanged: false }, { wrongPath: true }, { stale: true }, { unavailable: true }, { invalidValue: true }]) {
    const scenario = mock(options);
    await scenario.run();
    assert.ok(!scenario.calls.some(([method]) => method === write), JSON.stringify(options));
    if ("dirtyAfterReview" in options) assert.match(scenario.errors[0]!, /Save the open style sources/);
    if ("readOnly" in options) { assert.match(scenario.errors[0]!, new RegExp(readOnlyError)); assert.ok(!scenario.inspect().inputOpened); }
    if ("unavailable" in options) assert.match(scenario.errors[0]!, /no supported own RGB/);
  }
  const scenario = mock({ disconnectedApply: true });
  await scenario.run();
  assert.equal(scenario.calls.filter(([method]) => method === write).length, 1);
  assert.match(scenario.errors[0]!, /Save not confirmed/);
});

test("only extension Styles get the command while standard metadata menus remain available", () => {
  const { style, item, project } = mock();
  assert.ok(styleColorOverrideTarget(style));
  assert.ok(!styleColorOverrideTarget(item));
  project.info.type = "configuration";
  assert.ok(!styleColorOverrideTarget(style));
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const menu = pkg.contributes.menus["view/item/context"].find((item: { command: string }) => item.command === "eska.explorer.editStyleColorOverride");
  assert.match(menu.when, /isWorkspaceTrusted/);
  const objectMenu = (id: string) => new RegExp(pkg.contributes.menus["view/item/context"]
    .find((item: { command: string }) => item.command === id).when.match(/\/([^/]+)\//)[1]);
  assert.ok(objectMenu("eska.explorer.editStyleColorOverride").test("eskaMetadataStyleColorOverride"));
  assert.ok(!objectMenu("eska.explorer.editStyleColorOverride").test("eskaMetadata"));
  assert.ok(objectMenu("eska.explorer.properties").test("eskaMetadataStyleColorOverride"));
  assert.ok(objectMenu("eska.explorer.openXml").test("eskaMetadataStyleColorOverride"));
});
