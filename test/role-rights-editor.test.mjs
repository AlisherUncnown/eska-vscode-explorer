import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { ExplorerError } from "../out/protocol.js";
import { RoleRightsEditor, roleRightsTarget } from "../out/role-rights-editor.js";

const configurationId = "opaque/configuration/definition";
const roleId = "role:Бухгалтер", objectId = "document:Заявка";
const sha = "a".repeat(64), output = "b".repeat(64);
const root = resolve(tmpdir(), "eska-rights-editor");
const roleFile = "Roles/Бухгалтер/Ext/Rights.xml";
const uri = fsPath => ({ fsPath, scheme: "file" });
const wire = value => ({ value, encoding: "utf-8" });

function setup(mode, byRole, many = 1) {
  const calls = [], states = [];
  const project = { info: { type: "configuration", sourcePath: wire(root) } };
  const entry = { project, node: { id: { kind: "object", objectId: byRole ? roleId : objectId } } };
  let reviewed = false, listener, onDispose, opened = 0, revealed = 0;
  const panel = { webview: { cspSource: "vscode-webview:", asWebviewUri: value => value.fsPath,
    postMessage: async message => { states.push(message); return true; }, onDidReceiveMessage: fn => { listener = fn; } },
    reveal: () => { revealed++; }, onDidDispose: fn => { onDispose = fn; }, dispose: () => onDispose() };
  const api = {
    Uri: { file: uri, joinPath: (base, ...parts) => uri(join(base.fsPath, ...parts)) },
    ViewColumn: { Active: -1 },
    workspace: { isTrusted: true, get textDocuments() {
      return reviewed && mode === "dirty" ? [{ uri: uri(join(root, roleFile)), isDirty: true }] : [];
    } },
    window: { createWebviewPanel: (type, title, _column, options) => {
      assert.equal(type, "eska.roleRights"); assert.equal(title, "Роли и права 1С");
      assert.deepEqual(options.localResourceRoots, [uri(join(root, "out")), uri(join(root, "resources", "shared"))]); opened++; return panel;
    } },
  };
  const editor = new RoleRightsEditor(api, () => mode === "readonly", uri(root));
  const tree = { request: async (scope, method, args) => {
    assert.equal(scope, project);
    calls.push([method, args]);
    const configuration = mode.startsWith("configuration");
    const scoped = args.objectId === configurationId;
    const named = name => ({objectId:args.objectId,roleId:args.roleId,name,enabled:false,editable:true,restricted:false});
    const rights = scoped ? [
      {...named("Administration"),category:"administration",caption:{"ru-RU":"Администрирование","en-US":"Administration"}},
      {...named("DataAdministration"),category:"administration",caption:{"ru-RU":"Работа с данными","en-US":"Data administration"}},
      named("AliasReadOnly"),
    ] : [
      { objectId: args.objectId, roleId: args.roleId, name: "Read", enabled: false, editable: true, restricted: false },
      { objectId: args.objectId, roleId: args.roleId, name: "Update", enabled: false, editable: true, restricted: true },
    ];
    if (!scoped && mode === "provenance") rights.push(
      {...named("View"),enabled:true,declared:true},
      {...named("Insert"),declared:true},
      {...named("Edit"),declared:false},
    );
    switch (method) {
      case "metadata/roleRights":
        return { snapshot: sha, writable: true, paths: [wire("Configuration.xml"), wire(roleFile)],
          scope: scoped ? "configuration" : "object",
          objects: [{ id: mode === "missing-target" ? "catalog:НеПодменять" : objectId, name: "Заявка" }, ...(configuration ? [{id:configurationId,name:"Конфигурация",scope:"configuration"}] : [])], roles: [{ id: roleId, name: "Бухгалтер" }, ...Array.from({ length: many - 1 }, (_, i) => ({ id: "role:Роль" + i, name: "Роль " + i }))], rights };
      case "metadata/roleRightsPreview":
        if (mode === "configuration-failure") throw new ExplorerError("requestFailed","object_invalid",{reason:"role_right_dependencies",right:"Administration",missing:["DataAdministration"]});
        if (mode === "object-failure") throw new ExplorerError("requestFailed","object_invalid",{reason:"role_right_dependencies",right:"Edit",missing:["Update"]});
        reviewed = true;
        return { snapshot: sha, changed: true, outputSnapshot: output, paths: [wire(mode === "foreign" ? "Other.xml" : roleFile)] };
      case "metadata/roleRightsApply":
        if (mode === "uncertain") throw new Error("transport disconnected after write");
        return { changed: true, outputSnapshot: output };
      default:
        assert.fail(method);
    }
  } };
  return { calls, panel, listener: () => listener, last: () => states.at(-1), counts: () => [opened, revealed],
    run: () => editor.run(tree, entry, () => true, "ru-RU"),
    action: (type, extra = {}) => editor.receive([...editor.views.values()][0], { type, revision: states.at(-1).revision, ...extra }) };
}

test("role and object commands open a reusable tab; locked RLS never enters the reviewed plan", async () => {
  for (const byRole of [false, true]) {
    const f = setup("apply", byRole);
    await f.run(); await f.run(); await f.action("ready");
    assert.deepEqual(f.counts(), [1, 1]);
    assert.match(f.panel.webview.html, /default-src 'none'.*role-rights\.js/s);
    assert.ok(f.listener());
    assert.equal(f.last().mode, byRole ? "role" : "object");
    assert.equal(f.last().anchor, byRole ? roleId : objectId);
    assert.deepEqual(f.calls[0][1], {});
    assert.deepEqual(f.calls[1][1], { objectId, roleId });
    const row = { id: byRole ? objectId : roleId };
    await f.action("toggle", { ...row, name: "Update" });
    await f.action("toggle", { ...row, name: "Read", revision: -1 });
    await f.action("apply"); // no review, no write
    assert.deepEqual(f.last().draft, []);
    await f.action("toggle", { ...row, name: "Read" });
    assert.equal(f.last().draft.length, 1);
    await f.action("preview");
    assert.deepEqual(f.last().review, { paths: [roleFile], changes: [{ name: "Read", enabled: true }] });
    await f.action("apply");
    assert.deepEqual(f.calls[3][1], { ...f.calls[2][1], outputSnapshot: output });
    assert.deepEqual(f.last().draft, []);
    assert.match(f.last().notice, /сохранены/);
  }
});

test("cancel, dirty source, read-only policy and unreviewed paths prevent role writes", async () => {
  for (const mode of ["cancel", "dirty", "readonly", "foreign"]) {
    const f = setup(mode, false);
    await f.run();
    await f.action("toggle", { id: roleId, name: "Read" });
    await f.action("preview");
    if (mode === "cancel") await f.action("cancelReview");
    await f.action("apply");
    assert.equal(f.calls.some(([method]) => method === "metadata/roleRightsApply"), false, mode);
    assert.equal(f.last().draft.length, 1);
    assert.equal(Boolean(f.last().notice), mode !== "cancel", mode);
  }
});

test("matrix reads one page, rejects navigation with a draft, and pivots from role to object", async () => {
  const f = setup("apply", false, 40);
  await f.run();
  assert.equal(f.calls.length, 9);
  assert.equal(f.last().total, 40);
  assert.equal(f.last().rows.length, 8);
  await f.action("toggle", { id: roleId, name: "Read" });
  await f.action("page", { delta: 1 });
  assert.equal(f.calls.length, 9);
  assert.equal(f.last().offset, 0);
  await f.action("reset");
  await f.action("page", { delta: 1 });
  assert.equal(f.last().offset, 8);
  assert.equal(f.calls.length, 17);
  const pivot = f.last().focus;
  await f.action("mode", { mode: "role" });
  assert.equal(f.last().mode, "role");
  assert.equal(f.last().anchor, pivot);
  assert.equal(f.last().focus, objectId);
});

test("uncertain write cannot be repeated without refreshing source", async () => {
  const f = setup("uncertain", false);
  await f.run();
  await f.action("toggle", { id: roleId, name: "Read" });
  await f.action("preview");
  await f.action("apply");
  assert.equal(f.last().needsRefresh, true);
  await f.action("preview");
  await f.action("apply");
  assert.equal(f.calls.filter(([method]) => method === "metadata/roleRightsApply").length, 1);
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


test("configuration scope uses its opaque registry ID, localizes dependencies and disallows alias writes", async () => {
  const f = setup("configuration-failure",true);
  await f.run();
  assert.equal(f.last().configurationAvailable,true);
  await f.action("configuration");
  assert.equal(f.last().configurationMode,true);
  assert.deepEqual(f.calls.at(-1),["metadata/roleRights",{objectId:configurationId,roleId}]);
  const [row]=f.last().rows;
  assert.equal(row.rights.find(r=>r.name==="AliasReadOnly").editable,false);
  await f.action("toggle",{id:configurationId,name:"AliasReadOnly"});
  assert.deepEqual(f.last().draft,[]);
  await f.action("toggle",{id:configurationId,name:"Administration"});
  await f.action("preview");
  assert.match(f.last().notice,/Администрирование.*Работа с данными/);
  assert.equal(f.last().draft.length,1);
  await f.action("configuration");
  assert.equal(f.last().configurationMode,true,"draft prevents scope change");
  await f.action("reset");
  await f.action("configuration");
  assert.equal(f.last().configurationMode,false);
  assert.equal(f.last().rows[0].id,objectId);
});

test("configuration preview and apply preserve the original pair and require snapshot consent", async () => {
  const f=setup("configuration-success",true);
  await f.run(); await f.action("configuration");
  await f.action("toggle",{id:configurationId,name:"DataAdministration"});
  await f.action("preview"); await f.action("apply");
  const actual=f.calls.find(([method])=>method==="metadata/roleRightsApply");
  assert.deepEqual(actual[1],{objectId:configurationId,roleId,snapshot:sha,changes:[{name:"DataAdministration",enabled:true}],outputSnapshot:output});
  assert.equal(f.last().configurationMode,true);
});


test("register route accepts the typed opaque registry identity; it is not an extension write route", () => {
  const entry = {project:{info:{type:"configuration"}},node:{metadataKind:"information-register",id:{kind:"object",objectId:"opaque-id"}}};
  assert.deepEqual(roleRightsTarget(entry),{objectId:"opaque-id"});
  assert.deepEqual(roleRightsTarget({...entry,node:{...entry.node,metadataKind:"accumulation-register"}}),{objectId:"opaque-id"});
  for (const metadataKind of ["accounting-register","calculation-register","chart-of-accounts","chart-of-calculation-types","document-journal","exchange-plan","chart-of-characteristic-types","business-process","task","constant","common-form","external-data-source","common-command"]) {
    assert.deepEqual(roleRightsTarget({...entry,node:{...entry.node,metadataKind}}),{objectId:"opaque-id"});
  }
  assert.equal(roleRightsTarget({...entry,node:{...entry.node,metadataKind:"exchange-rules"}}),undefined);
  for (const metadataKind of ["report","data-processor"]) {
    assert.deepEqual(roleRightsTarget({...entry,node:{...entry.node,metadataKind}}),{objectId:"opaque-id"});
    assert.equal(roleRightsTarget({...entry,project:{info:{type:metadataKind === "report" ? "report" : "processing"}},node:{...entry.node,metadataKind}}),undefined);
  }
  assert.deepEqual(roleRightsTarget({...entry,node:{...entry.node,metadataKind:"subsystem"}}),{objectId:"opaque-id"});
  assert.equal(roleRightsTarget({...entry,node:{metadataKind:"subsystem",id:{kind:"object",objectId:"x/child"}}}),undefined);
  assert.equal(roleRightsTarget({...entry,node:{...entry.node,id:{kind:"object",objectId:"x/child"}}}),undefined);
  assert.equal(roleRightsTarget({...entry,project:{info:{type:"extension"}}},true),undefined);
});

test("an unavailable registry target never opens or requests permissions of a different object", async () => {
  const f=setup("missing-target",false);
  await f.run();
  assert.equal(f.calls.length,1,"only the rights directory was requested");
  assert.equal(f.last().anchor,"");
  assert.deepEqual(f.last().rows,[]);
  assert.match(f.last().notice,/не поддерживается/);
});


test("ordinary permission dependency notices use the table labels and retain the draft", async () => {
  const f = setup("object-failure", false);
  await f.run();
  const id = f.last().focus;
  await f.action("toggle", { id, name: "Read" });
  await f.action("preview");
  assert.equal(f.last().notice, "Для права «Редактирование» недоступны обязательные права: Изменение.");
  assert.deepEqual(f.last().draft, [{name:"Read",enabled:true}]);
  assert.equal(f.last().review, null);
});


test("the webview receives observed, absent and unknown legacy declaration states", async () => {
  const f = setup("provenance", false);
  await f.run();
  const rights=f.last().rows[0].rights;
  assert.equal(rights.find(r=>r.name==="View").declared,true);
  assert.equal(rights.find(r=>r.name==="Insert").declared,true);
  assert.equal(rights.find(r=>r.name==="Edit").declared,false);
  assert.equal(rights.find(r=>r.name==="Read").declared,undefined);
  assert.equal(rights.find(r=>r.name==="Update").restricted,true);
});
