const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { role } = require("./role-rights-fixture.cjs");
const roleId = "role:" + role, objectId = "catalog:Товары";
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(get, reason) {
  for (let i = 0; i < 180; i++) {
    const value = await get();
    if (value) return value;
    await pause(50);
  }
  throw new Error(reason);
}
async function find(explorer, objectId) {
  let queue = await explorer.getChildren();
  for (let i = 0; i < 6 && queue.length; i++) {
    const found = queue.find(entry => entry.node?.id.objectId === objectId);
    if (found) return found;
    queue = (await Promise.all(queue.map(entry => explorer.getChildren(entry)))).flat();
  }
}
exports.run = async () => {
  const { root, roleRights } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  if (process.env.ESKA_HOST_ROLE_LOCALE === "ru-RU") {
    await vscode.workspace.getConfiguration("eska.explorer").update("treeLanguage", "ru-RU", vscode.ConfigurationTarget.Workspace);
  }
  const extension = vscode.extensions.all.find(e => e.packageJSON.name === "eska-explorer");
  const explorer = await extension.activate();
  const { rights, initial, config, configXml, cat, catXml } = roleRights;
  await vscode.commands.executeCommand("eska.explorer.connect");
  const state = await until(() => explorer.connection.state.kind === "ready" && explorer.connection.state, "backend not ready");
  assert.equal(await fs.realpath(state.target.executable), await fs.realpath(process.env.ESKA_TEST_BINARY));
  const isNew = process.env.ESKA_SMOKE_EXPECT_OLD !== "1";
  assert.equal(Boolean(state.roleRightsEditor), isNew);
  const roleEntry = await until(() => find(explorer, roleId), "role not visible");
  const objectEntry = await until(() => find(explorer, objectId), "catalog not visible");
  const rows = extension.packageJSON.contributes.menus["view/item/context"];
  const matches = (entry, name) => {
    const contribution = rows.find(row => row.command === "eska.explorer." + name);
    return [...contribution.when.matchAll(/=~ \/([^/]+)\//g)]
      .some(([, regex]) => new RegExp(regex).test(explorer.getTreeItem(entry).contextValue));
  };
  for (const entry of [roleEntry, objectEntry]) {
    assert.equal(matches(entry, "roleRights"), isNew);
    assert.equal(matches(entry, "properties"), true);
  }
  const roleCommand = explorer.getTreeItem(roleEntry).command;
  assert.equal(roleCommand?.command, isNew ? "eska.explorer.roleRights" : "eska.explorer.openSource");
  assert.equal(explorer.getTreeItem(objectEntry).command?.command, "eska.explorer.openSource");
  if (isNew) {
    await pause(850);
    const editor = explorer.roleRightsEditor;
    await vscode.commands.executeCommand(roleCommand.command, ...roleCommand.arguments);
    const view = await until(() => [...editor.views.values()].find(v => v.loaded && !v.busy), "role tab did not load");
    assert.equal(view.panel.viewType, "eska.roleRights");
    assert.equal(view.anchor, roleId);
    assert.equal(view.mode, "role");
    assert.match(view.panel.webview.html, /role-rights\.css/);
    const post = (type, extra = {}) => editor.receive(view, { type, revision: view.revision, ...extra });
    assert.ok(view.rows.some(row => row.pair.objectId === objectId));
    await post("toggle", { id: objectId, name: "Read" });
    await post("preview");
    assert.equal(view.plan?.paths.at(-1).value, "Roles/" + role + "/Ext/Rights.xml");
    assert.equal(await fs.readFile(rights, "utf8"), initial);
    await post("cancelReview");
    assert.equal(view.draft.size, 1);
    assert.equal(await fs.readFile(rights, "utf8"), initial);
    await post("reset");
    await vscode.commands.executeCommand("eska.explorer.roleRights", objectEntry);
    assert.equal([...editor.views.values()][0], view);
    assert.equal(view.anchor, objectId);
    assert.equal(view.mode, "object");
    if (process.env.ESKA_HOST_DEBUG_PORT) {
      await vscode.commands.executeCommand("workbench.action.closeSidebar");
      await vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar");
      const ui = await require("./webview-host.cjs").frame({ selector: ".workspace .inspector", state: { title: view.panel.title } });
      const click = async selector => {
        await until(() => ui.evaluate(`(() => { const button = document.querySelector(${JSON.stringify(selector)}); if (!button || button.disabled) return false; button.click(); return true; })()`), selector);
      };
      try {
        if (process.env.ESKA_HOST_RIGHTS_WIDE === "1") {
          await until(() => ui.evaluate("innerWidth > 1000 && getComputedStyle(document.querySelector('.workspace')).gridTemplateColumns.split(' ').length === 3"), "three-pane desktop layout");
        }
        if (process.env.ESKA_HOST_ROLE_LOCALE === "ru-RU") {
          assert.equal(await ui.evaluate("document.querySelector('h1')?.textContent"), "Роли и права");
          assert.equal(await ui.evaluate("document.querySelector('.segmented button')?.textContent"), "По объектам");
        }
        const captures = process.env.ESKA_HOST_RIGHTS_TOOLBAR;
        if (captures) {
          const base = process.env.ESKA_HOST_RIGHTS_TOOLBAR_BASE === "1";
          const caption = vscode.env.language.startsWith("ru") ? "Обновить" : "Refresh";
          const toolbar = ".titlebar > button";
          const info = await ui.evaluate(`(() => {
            const b=document.querySelector('${toolbar}'), i=getComputedStyle(b,"::before"), r=b.getBoundingClientRect();
            return {text:b.textContent.trim(), title:b.title, aria:b.getAttribute("aria-label"), width:r.width, height:r.height,
              icon:i.width, color:i.backgroundColor===getComputedStyle(b).color, clip:i.clipPath, disabled:b.disabled};
          })()`);
          assert.equal(info.text, base ? caption : "");
          assert.equal(info.disabled,false);
          if (!base) {
            assert.equal(info.title,caption); assert.equal(info.aria,caption);
            assert.equal(info.icon,"14px"); assert.equal(info.color,true); assert.match(info.clip,/^path\(/);
            assert.ok(info.width>=28&&info.height>=26);
          }
          await fs.mkdir(captures,{recursive:true});
          const work = await require("./query-constructor-dom.cjs").connectWorkbench(until);
          try { await work.screenshot(path.join(captures,base?"roles-before.png":"roles-after.png")); }
          finally { work.close(); }
          const revision=view.revision;
          await click(toolbar);
          await until(()=>!view.busy && view.revision>revision,"toolbar refresh round-tripped through the real backend");
          assert.equal(await fs.readFile(rights,"utf8"),initial,"refresh does not write rights");
        }
        const permissionSelector = `[data-permission-row="${roleId}"] [data-permission="Read"]`;
        const measurePermission = () => ui.evaluate(`(() => {
          const button = document.querySelector(${JSON.stringify(permissionSelector)});
          if (!button) return null;
          const mark = button.querySelector(".permission-mark");
          return {
            width: mark.getBoundingClientRect().width, height: mark.getBoundingClientRect().height,
            hitWidth: button.getBoundingClientRect().width, hitHeight: button.getBoundingClientRect().height,
            pressed: button.getAttribute("aria-pressed"), mark: mark.textContent,
          };
        })()`);
        const initialPermission = await until(measurePermission, "permission not rendered");
        assert.deepEqual([initialPermission.width, initialPermission.height], [14, 14]);
        assert.ok(initialPermission.hitWidth >= 26 && initialPermission.hitHeight >= 28);
        assert.equal(initialPermission.pressed, "false");
        await click(permissionSelector);
        await until(() => view.draft.size === 1, "DOM click did not enter the role draft");
        const granted = await until(async () => {
          const measured = await measurePermission();
          return measured?.pressed === "true" && measured;
        }, "checked state did not render");
        assert.equal(granted.mark, "✓");
        await ui.screenshot("roles-draft.png");
        await click('[data-action="preview"]');
        await until(() => !view.busy && view.plan?.changes.length === 1, "DOM review did not publish the exact plan");
        assert.equal(await fs.readFile(rights, "utf8"), initial);
        await ui.screenshot("roles-review.png");
        await click('[data-action="apply"]');
        await until(() => !view.busy && view.draft.size === 0, "DOM apply did not finish");
      } finally { ui.close(); }
    } else {
      await post("toggle", { id: roleId, name: "Read" });
      await post("preview");
      assert.equal(view.plan?.changes.length, 1);
      await post("apply");
    }
    assert.equal(view.draft.size, 0);
    assert.equal(await fs.readFile(rights, "utf8"), initial.replace("<value>false</value>", "<value>true</value>"));
    assert.equal(await fs.readFile(config, "utf8"), configXml);
    assert.equal(await fs.readFile(cat, "utf8"), catXml);
  }
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, isNew, editor: vscode.version }));
};
