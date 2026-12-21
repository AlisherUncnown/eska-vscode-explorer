const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");

const docName = "Заявка";
const list = "СписокЗаявок";
const card = "ФормаЗаявки";
const owner = "document:" + docName;
const preparedField = (name, value) => ({ name, value });

exports.prepare = async fixture => {
  const seed = process.env.ESKA_HOST_DOCUMENT_FORM_WIZARD_SOURCE;
  assert.ok(seed && path.isAbsolute(seed), "expected an absolute isolated demo source");
  assert.notEqual(seed, fixture.source);
  await fs.rm(fixture.source, { recursive: true });
  await fs.cp(seed, fixture.source, { recursive: true });
  // Only test setup uses XML: the two forms and their defaults must not exist before the wizard.
  await fs.rm(path.join(fixture.source, "Documents", docName, "Forms"), { recursive: true });
  const descriptor = path.join(fixture.source, "Documents", docName + ".xml");
  const xml = await fs.readFile(descriptor, "utf8");
  const blank = xml.replace(/<Default(?:List|Object)Form>[^<]+<\/Default(?:List|Object)Form>/g, "")
    .replace(/<Form>(?:СписокЗаявок|ФормаЗаявки)<\/Form>/g, "");
  assert.notEqual(blank, xml);
  await fs.writeFile(descriptor, blank);
  const configuration = path.join(fixture.source, "Configuration.xml");
  const config = await fs.readFile(configuration, "utf8");
  const second = config.replace("</ChildObjects>", "<Document>Соседний</Document></ChildObjects>");
  assert.notEqual(second, config);
  await fs.writeFile(configuration, second);
  await fs.writeFile(path.join(fixture.source, "Documents", "Соседний.xml"),
    '<MetaDataObject xmlns="http://v8.1c.ru/8.3/MDClasses" version="2.20"><Document uuid="b19ffa20-6902-4c64-9182-5d4cb97ca209"><Properties><Name>Соседний</Name></Properties></Document></MetaDataObject>');
};

exports.run = async () => {
  const vscode = require("vscode");
  const { find, snapshot } = require("./external-spreadsheet-cell-host.cjs");
  const { until } = require("./webview-host.cjs");
  const f = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const russian = vscode.env.language.startsWith("ru");
  const T = (ru, en) => russian ? ru : en;
  const extension = vscode.extensions.all.find(e => e.id === "1c-tooling.eska-explorer");
  const explorer = await extension.activate();
  await until(() => explorer.connection.state.kind === "ready" && explorer.tree, "metadata ready");
  assert.equal(explorer.connection.state.documentFormWizard, true);
  await vscode.commands.executeCommand("eska.explorer.projects.focus");
  let entry;
  await until(async () => !!(entry = await find(explorer, owner)), "document in current tree");
  const base = "http://127.0.0.1:" + process.env.ESKA_HOST_DEBUG_PORT;
  const targets = await (await fetch(base + "/json/list")).json();
  const workbench = targets.find(target => target.type === "page" && target.url.startsWith("vscode-file:"));
  assert.ok(workbench);
  const ws = new WebSocket(workbench.webSocketDebuggerUrl);
  await new Promise(resolve => ws.addEventListener("open", resolve, { once: true }));
  let serial = 0;
  const pending = new Map();
  ws.addEventListener("message", ev => {
    const x = JSON.parse(ev.data);
    const p = pending.get(x.id);
    if (!p) return;
    pending.delete(x.id);
    if (x.error) p.reject(Error(x.error.message));
    else p.resolve(x.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalx = async expression => (await send("Runtime.evaluate", { expression, returnByValue: true })).result.value;
  const widget = () => evalx("(()=>{const w=document.querySelector('.quick-input-widget'); return w?.getClientRects().length ? {title:w.querySelector('.quick-input-title')?.textContent,text:w.innerText}:null;})()");
  const waitTitle = title => until(async () => (await widget())?.title?.includes(title), title);
  const key = async (value, code) => {
    for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: value, code: value, nativeVirtualKeyCode: code, windowsVirtualKeyCode: code });
  };
  const entrySelector = label => `(()=>[...document.querySelectorAll('.quick-input-widget .monaco-list-row')].find(x=>x.offsetWidth&&[...x.querySelectorAll('.label-name')].some(l=>l.textContent.trim()===${JSON.stringify(label)})))()`;
  const hasOption = label => evalx(`!!(${entrySelector(label)})`);
  async function clickOption(label) {
    await until(() => hasOption(label), label);
    await evalx("(()=>{const e=document.querySelector('.quick-input-widget input');e.focus();e.select();})()");
    await send("Input.insertText", { text: label });
    await until(() => evalx(`[...document.querySelectorAll('.quick-input-widget .monaco-list-row.focused .label-name')].some(n=>n.textContent.trim()===${JSON.stringify(label)})`), "focused " + label);
    await key("Enter", 13);
  }
  async function setName(name) {
    await evalx("(()=>{const e=document.querySelector('.quick-input-widget input');e.focus();e.select();})()");
    await send("Input.insertText", { text: name });
    await key("Enter", 13);
  }
  const forms = (await explorer.getChildren(entry)).find(item => item.node?.id.collection?.metadataKind === "form");
  assert.ok(forms, "document Forms collection");
  const neighbour = await find(explorer, "document:Соседний");
  assert.ok(neighbour, "another document is available");
  assert.notEqual(neighbour.node.id.objectId, forms.node.id.owner);
  const runFromForms = async () => {
    await explorer.view.reveal(neighbour, { select: true, focus: true });
    assert.equal(explorer.view.selection[0].node.id.objectId, neighbour.node.id.objectId);
    return { completion: vscode.commands.executeCommand("eska.explorer.createObject", forms) };
  };
  async function create(preset, name, fields, assign) {
    const started = Date.now();
    const { completion } = await runFromForms();
    await waitTitle(T("Новая форма документа", "New document form"));
    await clickOption(preset);
    await waitTitle(T("Поля формы", "Fields on the form"));
    for (const field of fields) await until(async () => (await widget())?.text?.includes(field.name), field.name);
    await key("Enter", 13);
    await waitTitle(T("Имя формы", "Form name"));
    await setName(name);
    await waitTitle(T("Назначение формы", "Use of the form"));
    await clickOption(assign);
    await completion;
    const targetPath = path.join(f.source, "Documents", docName, "Forms", name, "Ext", "Form.xml");
    const xml = await fs.readFile(targetPath, "utf8");
    for (const field of fields) assert.ok(xml.includes(field.value), field.value);
    try {
      await until(() => [...explorer.formPreview.views.values()].some(view => view.path === targetPath && view.phase === "ready"
        && [...view.frames.values()].some(frame => frame.ready)), "native-style preview opened");
    } catch (error) {
      const current = [...explorer.formPreview.views.values()].map(view => ({
        path: view.path, phase: view.phase, notice: view.notice, frames: [...view.frames.values()].map(frame => frame.ready),
      }));
      const notifications = await evalx("[...document.querySelectorAll('.notification-list-item-message')].map(e=>e.innerText)");
      throw new Error(JSON.stringify({ problem: error.message, name, current, notifications, tabs: vscode.window.tabGroups.all.flatMap(g => g.tabs.map(t => t.label)) }));
    }
    return Date.now() - started;
  }
  try {
    const beforeCancel = await snapshot(f.source);
    const { completion: cancel } = await runFromForms();
    await waitTitle(T("Новая форма документа", "New document form"));
    await key("Escape", 27);
    await cancel;
    assert.deepEqual(await snapshot(f.source), beforeCancel, "Escape did not write files");
    const untouched = path.join("Documents", "Соседний.xml");
    const defaultAction = T("Создать и сделать основной", "Create and set as default");
    const timings = [
      await create(T("Форма списка", "List form"), list, [
        preparedField(T("Дата", "Date"), "Document.Заявка"), preparedField(T("Номер", "Number"), "Клиент"),
      ], defaultAction),
      await create(T("Форма документа", "Document form"), card, [
        preparedField(T("Номер", "Number"), "DocumentObject.Заявка"), preparedField("Описание", "Строки.Описание"),
      ], defaultAction),
    ];
    const xml = await fs.readFile(path.join(f.source, "Documents", docName + ".xml"), "utf8");
    assert.ok(xml.includes("<DefaultListForm>Document.Заявка.Form." + list + "</DefaultListForm>"));
    assert.ok(xml.includes("<DefaultObjectForm>Document.Заявка.Form." + card + "</DefaultObjectForm>"));
    // The existing default is not changed by picking the safe first action.
    await create(T("Форма списка", "List form"), "ВторойСписок", [preparedField(T("Дата", "Date"), "Document.Заявка")],
      T("Создать, не назначая основной", "Create without assigning as default"));
    const after = await fs.readFile(path.join(f.source, "Documents", docName + ".xml"), "utf8");
    assert.ok(after.includes("<DefaultListForm>Document.Заявка.Form." + list + "</DefaultListForm>"));
    assert.deepEqual(await fs.readFile(path.join(f.source, untouched)), beforeCancel[untouched]);
    const external = process.env.ESKA_HOST_DOCUMENT_FORM_WIZARD_OUTPUT;
    if (external) {
      assert.ok(path.isAbsolute(external) && external !== f.source);
      await fs.cp(f.source, external, { recursive: true, errorOnExist: true, force: false });
    }
    await fs.writeFile(path.join(f.root, "host-result.json"), JSON.stringify({ passed: true, wizard: ["list", "card"], timings, defaultPreserved: true }));
  } finally { ws.close(); }
};
