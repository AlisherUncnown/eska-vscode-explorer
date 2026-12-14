const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const role = "РольПроверки", roleId = "role:" + role, objectId = "catalog:Товары";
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
  const { root, source } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const extension = vscode.extensions.all.find(e => e.packageJSON.name === "eska-explorer");
  const explorer = await extension.activate();
  await vscode.commands.executeCommand("eska.explorer.disconnect");
  const config = path.join(source, "Configuration.xml");
  const ns = "http://v8.1c.ru/8.3/MDClasses";
  const configXml = (await fs.readFile(config, "utf8"))
    .replace("</ChildObjects>", `<Role>${role}</Role></ChildObjects>`);
  const cat = path.join(source, "Catalogs", "Товары.xml");
  const catXml = await fs.readFile(cat, "utf8");
  const roleDescriptor = path.join(source, "Roles", role + ".xml");
  const rights = path.join(source, "Roles", role, "Ext", "Rights.xml");
  const initial = `<?xml version="1.0" encoding="UTF-8"?>\r\n<Rights xmlns="http://v8.1c.ru/8.2/roles" version="2.20">\r\n  <setForNewObjects>false</setForNewObjects>\r\n  <setForAttributesByDefault>true</setForAttributesByDefault>\r\n  <independentRightsOfChildObjects>false</independentRightsOfChildObjects>\r\n  <object>\r\n    <name>Catalog.Товары</name>\r\n    <right><name>Read</name><value>false</value></right>\r\n  </object>\r\n</Rights>\r\n`;
  await fs.mkdir(path.dirname(rights), { recursive: true });
  await fs.writeFile(config, configXml);
  await fs.writeFile(cat, catXml);
  await fs.writeFile(roleDescriptor, `<MetaDataObject xmlns="${ns}" version="2.20"><Role uuid="6c388996-6f9c-4694-849a-188afcb15853"><Properties><Name>${role}</Name></Properties></Role></MetaDataObject>`);
  await fs.writeFile(rights, initial);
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
  if (isNew) {
    await pause(850);
    const editor = explorer.roleRightsEditor, api = editor.api, review = editor.review.show;
    const notices = [], errors = [];
    editor.api = { workspace: vscode.workspace, Uri: vscode.Uri, window: {
      showQuickPick: async (items, options) => {
        if (!options.canPickMany) return items.find(item => item.id === roleId || item.id === objectId);
        return items.filter(item => item.picked || item.right.name === "Read");
      },
      showInformationMessage: async message => notices.push(message),
      showErrorMessage: async message => errors.push(message),
    } };
    let confirmed = 0;
    editor.review.show = async (_title, body) => {
      assert.match(body, /Rights\.xml/);
      assert.match(body, /\+ (Чтение|Read)/);
      assert.equal(await fs.readFile(rights, "utf8"), initial);
      return ++confirmed === 2;
    };
    try {
      await vscode.commands.executeCommand("eska.explorer.roleRights", roleEntry);
      assert.equal(await fs.readFile(rights, "utf8"), initial);
      await vscode.commands.executeCommand("eska.explorer.roleRights", objectEntry);
    } finally { editor.api = api; editor.review.show = review; }
    assert.deepEqual(errors, []);
    assert.equal(notices.length, 1);
    assert.equal(confirmed, 2);
    assert.equal(await fs.readFile(rights, "utf8"), initial.replace("<value>false</value>", "<value>true</value>"));
    assert.equal(await fs.readFile(config, "utf8"), configXml);
    assert.equal(await fs.readFile(cat, "utf8"), catXml);
  }
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, isNew, editor: vscode.version }));
};
