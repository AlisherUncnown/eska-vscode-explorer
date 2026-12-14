import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { RoleRightsEditor } from "../out/role-rights-editor.js";

const roleId = "role:Бухгалтер", objectId = "document:Заявка";
const sha = "a".repeat(64), output = "b".repeat(64);
const root = resolve(tmpdir(), "eska-rights-editor");
const roleFile = "Roles/Бухгалтер/Ext/Rights.xml";
const uri = fsPath => ({ fsPath, scheme: "file" });
const wire = value => ({ value, encoding: "utf-8" });

function setup(mode, byRole) {
  const calls = [], reviews = [], errors = [];
  const project = { info: { type: "configuration", sourcePath: wire(root) } };
  const entry = { project, node: { id: { kind: "object", objectId: byRole ? roleId : objectId } } };
  let reviewed = false;
  const api = {
    Uri: { file: uri },
    workspace: { isTrusted: true, get textDocuments() {
      return reviewed && mode === "dirty" ? [{ uri: uri(join(root, roleFile)), isDirty: true }] : [];
    } },
    window: {
      showQuickPick: async (items, options) => options.canPickMany ? items : items[0],
      showErrorMessage: async message => errors.push(message),
      showInformationMessage: async () => {},
    },
  };
  const editor = new RoleRightsEditor(api, () => mode === "readonly");
  editor.review.show = async (_title, body) => {
    reviews.push(body);
    reviewed = true;
    return mode !== "cancel";
  };
  const tree = { request: async (scope, method, args) => {
    assert.equal(scope, project);
    calls.push([method, args]);
    const rights = [
      { objectId, roleId, name: "Read", enabled: false, editable: true, restricted: false },
      { objectId, roleId, name: "Update", enabled: false, editable: true, restricted: true },
    ];
    switch (method) {
      case "metadata/roleRights":
        return { snapshot: sha, writable: true, paths: [wire("Configuration.xml"), wire(roleFile)],
          objects: [{ id: objectId, name: "Заявка" }], roles: [{ id: roleId, name: "Бухгалтер" }], rights };
      case "metadata/roleRightsPreview":
        return { snapshot: sha, changed: true, outputSnapshot: output, paths: [wire(mode === "foreign" ? "Other.xml" : roleFile)] };
      case "metadata/roleRightsApply":
        return { changed: true, outputSnapshot: output };
      default:
        assert.fail(method);
    }
  } };
  return { calls, reviews, errors, run: () => editor.run(tree, entry, () => true, "ru-RU") };
}

test("role and object menus support one scoped review; RLS rows cannot be changed", async () => {
  for (const byRole of [false, true]) {
    const f = setup("apply", byRole);
    await f.run();
    assert.deepEqual(f.errors, []);
    assert.deepEqual(f.calls[0][1], byRole ? { roleId } : { objectId });
    assert.deepEqual(f.calls[1][1], { objectId, roleId });
    assert.deepEqual(f.calls[2][1].changes, [{ name: "Read", enabled: true }]);
    assert.deepEqual(f.calls[3][1], { ...f.calls[2][1], outputSnapshot: output });
    assert.match(f.reviews[0], /Бухгалтер[\s\S]*\+ Чтение/);
  }
});

test("cancel, dirty source, read-only policy and unreviewed paths prevent role writes", async () => {
  for (const mode of ["cancel", "dirty", "readonly", "foreign"]) {
    const f = setup(mode, false);
    await f.run();
    assert.equal(f.calls.some(([method]) => method === "metadata/roleRightsApply"), false, mode);
    assert.equal(f.errors.length, mode === "cancel" ? 0 : 1, mode);
  }
});

test("role-editor command is a trusted tree context action; no newly exposed DCS UI", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const c = manifest.contributes;
  assert.ok(c.commands.some(item => item.command === "eska.explorer.roleRights"));
  const menus = c.menus["view/item/context"];
  assert.match(menus.find(item => item.command === "eska.explorer.roleRights").when, /RoleRights.*isWorkspaceTrusted/);
  assert.ok(menus.some(item => item.command === "eska.explorer.templateContents"));
  assert.ok(!c.commands.some(item => /DcsTemplate/.test(item.command)));
});
