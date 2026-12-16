const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { snapshot } = require("./external-spreadsheet-cell-host.cjs");
const { until } = require("./webview-host.cjs");

exports.run = async () => {
  const { root, styleComposition } = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const first = styleComposition.members.first.source;
  const relative = "Styles/F_ReportStyle/Ext/Style.xml";
  const before = await snapshot(first);
  const baseBefore = await snapshot(styleComposition.members.base.source);
  const secondBefore = await snapshot(styleComposition.members.second.source);
  const source = before[relative].toString("utf8");
  const colorSpan = /(<Item name="StyleItem\.F_ProbeColor">\s*<Color>)#FF00FF(<\/Color>)/;
  assert.match(source, colorSpan);
  const expected = { ...before, [relative]: Buffer.from(source.replace(colorSpan, "$1#1379CA$2")) };
  const extension = vscode.extensions.all.find(item => item.packageJSON.name === "eska-explorer");
  await extension.activate();
  const russian = vscode.env.language.startsWith("ru");
  const caption = russian ? "Изменить переопределение цвета стиля…" : "Edit style color override…";
  const applyCaption = russian ? "Применить" : "Apply";
  const review = russian ? "Переопределение цвета стиля" : "Style color override";
  const descriptor = path.join(first, "Styles/F_ReportStyle.xml");
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(descriptor));
  await vscode.commands.executeCommand("eska.explorer.revealActiveFile");

  const tabs = await (await fetch(`http://127.0.0.1:${process.env.ESKA_HOST_DEBUG_PORT}/json/list`)).json();
  const tab = tabs.find(item => item.type === "page" && item.url.startsWith("vscode-file:"));
  assert.ok(tab, "native workbench target");
  const ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  const pending = new Map();
  let serial = 0;
  ws.addEventListener("message", event => {
    const message = JSON.parse(event.data), waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    message.error ? waiter.reject(new Error(message.error.message)) : waiter.resolve(message.result);
  });
  const send = (method, params) => new Promise((resolve, reject) => {
    const id = ++serial; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const result = await send("Runtime.evaluate", { expression, returnByValue: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const locate = async (selector, text) => evaluate(`(() => {
    const el = Array.from(document.querySelectorAll(${JSON.stringify(selector)}))
      .find(row => row.getClientRects().length && (row.innerText ?? row.textContent).trim() === ${JSON.stringify(text)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    for (let y = r.top + 2; y < r.bottom - 1; y += 3) {
      if (el.contains(document.elementFromPoint(x, y))) return { x, y };
    }
    el.scrollIntoView({ block: 'center' });
    return null;
  })()`);
  const click = async (point, button = "left") => {
    for (const type of ["mousePressed", "mouseReleased"]) {
      await send("Input.dispatchMouseEvent", { type, ...point, button, clickCount: 1 });
    }
  };
  const key = async (key, code) => {
    for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", {
      type, key, code: key, nativeVirtualKeyCode: code, windowsVirtualKeyCode: code,
    });
  };
  async function clickCaption(selector, text, button) {
    let point;
    await until(async () => !!(point = await locate(selector, text)), `visible: ${text}`);
    await click(point, button);
  }
  async function proposed() {
    await vscode.commands.executeCommand("eska.explorer.revealActiveFile");
    await clickCaption('.monaco-list-row[aria-label^="F_ReportStyle."]', "F_ReportStyle", "right");
    await until(() => evaluate(`Array.from(document.querySelectorAll(".context-view .action-label"))
      .some(el => el.textContent.trim() === ${JSON.stringify(caption)})`), "localized command visible in native menu");
    await key("Escape", 27);
    // Execute the contributed command with the actual entry obtained from the selected tree row.
    const action = vscode.commands.executeCommand("eska.explorer.editStyleColorOverride");
    action.catch(() => {});
    await clickCaption(".quick-input-list .monaco-list-row", "F_ProbeColor");
    const input = ".quick-input-widget input";
    await until(() => evaluate(`document.querySelector(${JSON.stringify(input)})?.value === "#FF00FF"`), "on-disk hex in native input");
    await evaluate(`(() => {const e=document.querySelector(${JSON.stringify(input)});e.focus();e.select();})()`);
    await send("Input.insertText", { text: "#1379CA" });
    await key("Enter", 13);
    await until(() => evaluate(`(() => {
      const dialog = document.querySelector(".monaco-dialog-box");
      return dialog?.innerText.includes("#FF00FF → #1379CA") && dialog.innerText.includes(${JSON.stringify(review)});
    })()`), "visible native review");
    assert.deepEqual(await snapshot(first), before, "opening the review did not write files");
    return { action };
  }
  try {
    const cancel = await proposed();
    // Cancel is supplied by VS Code itself; the synthetic RU language pack only selects the locale.
    await key("Escape", 27);
    await until(() => evaluate("!document.querySelector('.monaco-dialog-box')"), "review cancelled");
    await cancel.action;
    assert.deepEqual(await snapshot(first), before, "cancel did not write files");
    const apply = await proposed();
    await clickCaption(".monaco-dialog-box .monaco-button", applyCaption);
    await until(async () => (await fs.readFile(path.join(first, relative))).equals(expected[relative]), "reviewed literal written");
    await apply.action;
    assert.deepEqual(await snapshot(first), expected);
    assert.deepEqual(await snapshot(styleComposition.members.base.source), baseBefore);
    assert.deepEqual(await snapshot(styleComposition.members.second.source), secondBefore);
  } catch (error) {
    const visible = await evaluate(`Array.from(document.querySelectorAll('.monaco-list-row,.context-view .action-label,.monaco-dialog-box'))
      .filter(el => el.getClientRects().length).slice(0,40).map(el => [el.className,el.innerText,el.getAttribute('aria-label')])`);
    throw new Error(JSON.stringify({ problem: error.message, visible }));
  } finally { ws.close(); }
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, suite: "style-color-override",
    profile: "own extension style RGB, XML 2.20; native context menu, cancel, apply; exactly one XML literal changed", vscode: vscode.version }));
};
