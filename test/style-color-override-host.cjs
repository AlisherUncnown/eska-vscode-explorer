const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { snapshot } = require("./external-spreadsheet-cell-host.cjs");
const { until } = require("./webview-host.cjs");
const { connect, connectWorkbench } = require("./query-constructor-dom.cjs");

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
  const ru = vscode.env.language.startsWith("ru");
  const t = (ruText, enText) => ru ? ruText : enText;
  const fontEditing = process.env.ESKA_STYLE_FONT_EDIT === "1";
  const localized = process.env.ESKA_STYLE_LOCALIZED_DEMO === "1";
  const colorName = localized ? t("Цвет отчёта", "Report color") : "F_ProbeColor";
  const fontName = localized ? t("Шрифт отчёта", "Report font") : "F_ProbeFont";
  const activityName = t("Цвет активности", "Activity color");
  const narrowLight = process.env.ESKA_STYLE_NARROW_LIGHT === "1";
  if (narrowLight) await vscode.workspace.getConfiguration("workbench").update("colorTheme", "Default Light Modern", vscode.ConfigurationTarget.Global);
  const descriptor = path.join(first, "Styles/F_ReportStyle.xml");
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(descriptor));
  await vscode.commands.executeCommand("eska.explorer.revealActiveFile");
  await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
  await vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar");
  await vscode.commands.executeCommand("workbench.action.closePanel");
  const workbench = await connectWorkbench(until);
  await workbench.focus();
  let ui;
  const captures = process.env.ESKA_STYLE_SCREENSHOTS;
  async function capture(name) {
    if (!captures) return;
    await fs.mkdir(captures, { recursive: true });
    await new Promise(resolve => setTimeout(resolve, 300));
    await workbench.screenshot(path.join(captures, name + ".png"));
  }
  async function position(selector, text) {
    let point;
    await until(async () => !!(point = await workbench.evaluate(`(() => {
      const row = Array.from(document.querySelectorAll(${JSON.stringify(selector)}))
        .find(el => el.getClientRects().length && el.textContent.trim() === ${JSON.stringify(text)});
      if (!row) return null;
      const r = row.getBoundingClientRect(), x = r.left + r.width / 2;
      for (let y = r.top + 2; y < r.bottom - 1; y += 3)
        if (row.contains(document.elementFromPoint(x, y))) return {x, y};
      row.scrollIntoView({ block: "center" }); return null;
    })()`)), "visible " + text);
    return point;
  }
  async function clickWorkbench(selector, text, button) {
    const { x, y } = await position(selector, text);
    await workbench.movePointer(x, y);
    await workbench.click(x, y, button);
  }
  const row = '.monaco-list-row[aria-label^="F_ReportStyle."] .label-name';
  const readText = selector => ui.evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent?.trim()`);
  const clickUi = selector => ui.evaluate(`document.querySelector(${JSON.stringify(selector)})?.click()`);
  const paletteValue = () => ui.evaluate('document.querySelector("#style-hex")?.value');
  async function openDraft() {
    await clickUi('.row-action[data-row="StyleItem.F_ProbeColor"]');
    await until(() => ui.evaluate('document.activeElement?.id === "style-hex"'), "HEX focused for keyboard");
    assert.equal(await paletteValue(), "#FF00FF");
  }
  async function openRgb() {
    await openDraft();
    await workbench.typeText("#1379CA");
    await until(async () => await paletteValue() === "#1379CA", "draft received keyboard input");
    await until(() => ui.evaluate('document.querySelector(".actions button[type=submit]")?.disabled === false'), "valid draft");
  }
  async function visualPointer(selector, startX, startY, endX = startX, endY = startY) {
    const rect = await ui.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
    const point = (fractionX, fractionY) => [rect.x + fractionX * rect.w, rect.y + fractionY * rect.h];
    await ui.pointer("mousePressed", ...point(startX, startY));
    await ui.pointer("mouseMoved", ...point(endX, endY));
    await ui.pointer("mouseReleased", ...point(endX, endY));
  }
  try {
    await clickWorkbench(row, "F_ReportStyle");
    ui = await connect(until, ".style-pane");
    await until(() => ui.evaluate('document.querySelector(".style-pane")?.getAttribute("aria-busy") === "false"'), "styles loaded");
    const styleName = localized ? t("Стиль отчёта", "Report style") : "F_ReportStyle";
    await until(async () => await readText(".style-pane h1") === styleName, "style heading in editor language");
    await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label === styleName + " · " + t("Стиль", "Style"), "style tab in editor language");
    assert.equal(await ui.evaluate('document.querySelector(".style-pane h1").getAttribute("title")'), localized ? "F_ReportStyle" : null);
    assert.equal(await ui.evaluate('document.querySelectorAll(".row-action").length'), fontEditing ? 2 : 1, "only evidenced owned literals can be edited");
    assert.equal(await ui.evaluate(`!document.querySelector('.row-button[data-row="StyleItem.F_ProbeFont"]').classList.contains('row-action')`), !fontEditing);
    assert.equal(await readText('.row-button[data-row="ActivityColor"] .row-name'), activityName);
    assert.equal(await readText('.row-button[data-row="StyleItem.F_ProbeColor"] .row-name'), colorName);
    assert.equal(await readText('.row-button[data-row="StyleItem.F_ProbeFont"] .row-name'), fontName);
    assert.equal(await ui.evaluate(`document.querySelector('.row-button[data-row="ActivityColor"]').title`), 'ActivityColor');
    assert.equal(await ui.evaluate(`document.querySelector('.row-button[data-row="StyleItem.F_ProbeColor"]').getAttribute('aria-label')`),
      t('Изменить цвет: ', 'Edit color: ') + colorName);
    const geometry = await ui.evaluate(`(() => {
      const row = name => document.querySelector('.row-button[data-row="' + name + '"]');
      const coords = button => {
        const cell = selector => button.querySelector(selector);
        const x = selector => cell(selector).getBoundingClientRect().x;
        return { kind: cell('.row-kind').textContent, kindX: x('.row-kind'), nameX: x('.row-name'),
          swatchX: x('.row-swatch'), hexX: x('.row-hex'), lockX: x('.row-lock'),
          sampleX: cell('.row-swatch .swatch')?.getBoundingClientRect().x, hasLock: !!cell('.row-lock .lock'),
          title: button.title };
      };
      return { editable: coords(row('StyleItem.F_ProbeColor')), locked: coords(row('ActivityColor')), empty: coords(row('StyleItem.F_ProbeFont')),
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth };
    })()`);
    assert.equal(geometry.overflow, false, "palette has no horizontal scroll");
    assert.equal(geometry.editable.kind, t("Цвет", "Color"));
    assert.equal(geometry.locked.kind, t("Цвет", "Color"));
    assert.equal(geometry.empty.kind, t("Шрифт", "Font"));
    assert.equal(geometry.editable.title, "StyleItem.F_ProbeColor");
    assert.equal(geometry.editable.hasLock, false);
    assert.equal(geometry.locked.hasLock, true);
    assert.equal(geometry.empty.sampleX, undefined, "missing swatch still reserves its slot");
    assert.equal(geometry.editable.sampleX, geometry.locked.sampleX, "actual swatches do not shift when locked");
    for (const column of ["kindX", "nameX", "swatchX", "hexX", "lockX"]) {
      assert.equal(geometry.editable[column], geometry.locked[column], column + " aligns across writable/locked");
      assert.equal(geometry.editable[column], geometry.empty[column], column + " aligns when the value is absent");
    }
    assert.ok(geometry.editable.kindX < geometry.editable.nameX, "type precedes the name");
    assert.ok(!vscode.window.visibleTextEditors.some(editor => editor.document.uri.fsPath === descriptor), "ordinary click must not reopen XML");
    if (fontEditing) {
      const selectFont = () => clickUi('.row-button[data-row="StyleItem.F_ProbeFont"]');
      const readFont = () => readText('.row-button[data-row="StyleItem.F_ProbeFont"] .row-hex');
      const inputFont = async (value) => {
        await selectFont();
        await until(() => ui.evaluate('document.activeElement?.id === "style-font-size"'), "font size focused");
        await workbench.typeText(value);
        await until(() => ui.evaluate('document.querySelector("#style-font-size")?.value').then(text => text === value), "font keyboard input");
      };
      assert.equal(await readFont(), t("24 пт", "24 pt"));
      await inputFont("72.1");
      await until(() => ui.evaluate('document.querySelector(".font-draft button[type=submit]").disabled'), "font range checked");
      assert.deepEqual(await snapshot(first), before);
      await workbench.key("Escape", "Escape", 27);
      await until(() => ui.evaluate('!document.querySelector(".font-draft") && document.activeElement?.classList.contains("row-action")'), "font Escape and focus");
      assert.deepEqual(await snapshot(first), before);
      await inputFont(t("22,5", "22.5"));
      await capture("01-font-draft");
      await clickUi(".font-draft .secondary");
      await until(() => ui.evaluate('!document.querySelector(".font-draft")'), "font cancelled");
      assert.deepEqual(await snapshot(first), before);
      await inputFont(t("22,5", "22.5"));
      await clickUi(".font-draft .primary");
      const expectedFont = { ...before, [relative]: Buffer.from(source.replace('height="24"', 'height="22.5"')) };
      await until(async () => await readFont() === t("22,5 пт", "22.5 pt"), "font reloaded");
      assert.deepEqual(await snapshot(first), expectedFont);
      await inputFont("24");
      await clickUi(".font-draft .primary");
      await until(async () => await readFont() === t("24 пт", "24 pt"), "font restored");
      assert.deepEqual(await snapshot(first), before);
    } else {
      await clickUi('.row-button[data-row="StyleItem.F_ProbeFont"]');
      await until(async () => await readText(".inspector h2") === fontName, "select and inspect a read-only item");
      assert.equal(await readText(".entry-status"), t("Только просмотр", "Read-only"));
      assert.equal(await ui.evaluate('!!document.querySelector(".draft")'), false);
    }
    await capture("01-style-layout");
    await openDraft();
    await visualPointer(".hue-field", .5, .45, .5, .55);
    await until(async () => await paletteValue() !== "#FF00FF", "native hue drag changes the draft");
    const hueColor = await paletteValue();
    await visualPointer(".sv-field", .5, .28, 1.15, .55);
    await until(async () => await paletteValue() !== hueColor, "native saturation/brightness drag through boundary changes the draft");
    assert.equal(await ui.evaluate('document.activeElement?.className'), "sv-field");
    assert.deepEqual(await snapshot(first), before, "dragging only changes the local draft");
    await workbench.key("Escape", "Escape", 27);
    await until(() => ui.evaluate('!document.querySelector(".draft") && document.activeElement?.classList.contains("row-action")'), "Escape closes and restores focus");
    assert.deepEqual(await snapshot(first), before, "Escape did not write");
    await openDraft();
    const reused = await ui.evaluate('document.querySelector(".reuse-color")?.title.split(" · ").at(-1)');
    assert.equal(reused, "#228800");
    assert.equal(await ui.evaluate('document.querySelector(".reuse-color").title'),
      t("Взять цвет из ", "Use color from ") + activityName + " · #228800");
    await clickUi(".reuse-color");
    await until(async () => await paletteValue() === reused, "reused color is a local draft");
    assert.deepEqual(await snapshot(first), before, "swatch reuse does not write");
    await clickUi(".actions .secondary");
    await until(() => ui.evaluate('!document.querySelector(".draft")'), "reuse cancelled");
    await openDraft();
    await workbench.typeText("#1");
    assert.equal(await ui.evaluate('document.querySelector("button[type=submit]").disabled'), true, "partial HEX cannot apply");
    const lastHue = await ui.evaluate('document.querySelector(".hue-field").getAttribute("aria-valuenow")');
    assert.equal(lastHue, "300", "partial HEX did not move hue");
    await ui.evaluate('document.getElementById("style-hex").select()');
    await workbench.typeText("#1379CA");
    await until(async () => await paletteValue() === "#1379CA", "exact RGB entered via HEX");
    assert.equal(await readText("#style-color-change"), t("Текущий цвет #FF00FF; новый цвет #1379CA", "Current color #FF00FF; new color #1379CA"));
    assert.deepEqual(await ui.evaluate('Array.from(document.querySelectorAll(".rgb-inputs input")).map(input => [input.getAttribute("aria-label"),input.parentElement.title])'),
      t(["Красный", "Зелёный", "Синий"], ["Red", "Green", "Blue"]).map(label => [label, label]));
    assert.deepEqual(await ui.evaluate(`(() => {
      const boxes = Array.from(document.querySelectorAll(".rgb-inputs input")).map(input => input.getBoundingClientRect());
      const row = document.querySelector(".expanded-row"), button = row.querySelector(".row-button");
      const form = row.querySelector("form"), draft = button.querySelector(".row-draft");
      return [Math.max(...boxes.map(box => box.width)) - Math.min(...boxes.map(box => box.width)) < 1,
        button.getAttribute("aria-expanded") === "true" && button.getAttribute("aria-controls") === form.id,
        !button.contains(form) && draft.querySelector("code").textContent === "#1379CA" && !form.querySelector(".comparison"),
        [".row-kind", ".row-swatch", ".row-hex", ".row-lock"].every(selector =>
          button.querySelector(selector).getBoundingClientRect().x ===
          row.parentElement.querySelector("li:not(.expanded-row) .row-button " + selector).getBoundingClientRect().x),
        innerWidth >= document.documentElement.scrollWidth,
        row.getBoundingClientRect().right - form.getBoundingClientRect().right < 2];
    })()`), [true, true, true, true, true, true], "expanded row keeps aligned columns and right-aligned picker");
    assert.equal(await ui.evaluate(`(() => {
      const box = selector => document.querySelector(selector).getBoundingClientRect();
      const visual = box(".picker-visuals"), inputs = box(".picker-inputs"), fields = box(".picker-fields");
      const apply = box(".actions .primary"), cancel = box(".actions .secondary");
      return apply.top === cancel.top && apply.top >= fields.bottom
        && (visual.top !== inputs.top || apply.bottom >= visual.bottom - 1)
        && Math.abs((apply.left + cancel.right) / 2 - (inputs.left + inputs.right) / 2) < 1;
    })()`), true, "actions are centered at the bottom of the settings column");
    assert.deepEqual(await ui.evaluate('Array.from(document.querySelectorAll(".rgb-inputs input")).map(input=>input.value)'), ["19", "121", "202"]);
    await ui.evaluate('document.querySelector(".rgb-inputs input").focus(); document.querySelector(".rgb-inputs input").select()');
    await workbench.typeText("256");
    await until(() => ui.evaluate('document.querySelector(".rgb-inputs input").getAttribute("aria-invalid") === "true" && document.querySelector("button[type=submit]").disabled'), "RGB outside byte range cannot apply");
    assert.equal(await paletteValue(), "#1379CA");
    await ui.evaluate('document.querySelector(".rgb-inputs input").select()');
    await workbench.typeText("20");
    await until(async () => await paletteValue() === "#1479CA", "exact RGB changes HEX");
    await ui.evaluate('document.querySelector(".rgb-inputs input").select()');
    await workbench.typeText("19");
    await until(async () => await paletteValue() === "#1379CA", "exact RGB restores expected draft");
    const treeLanguage = vscode.workspace.getConfiguration("eska.explorer");
    const localeConfig = vscode.ConfigurationTarget.Workspace;
    const originalLanguage = treeLanguage.inspect("treeLanguage")?.workspaceValue;
    const alternateLanguage = ru ? "en-US" : "ru-RU";
    await treeLanguage.update("treeLanguage", alternateLanguage, localeConfig);
    await until(async () => await ui.evaluate("document.documentElement.lang") === alternateLanguage, "open picker relabelled");
    assert.equal(await readText("#style-color-change"), t("Current color #FF00FF; new color #1379CA", "Текущий цвет #FF00FF; новый цвет #1379CA"));
    const alternateName = localized ? t("Report style", "Стиль отчёта") : "F_ReportStyle";
    assert.equal(await readText(".style-pane h1"), alternateName);
    assert.equal(await readText('.row-button[data-row="ActivityColor"] .row-name'), t("Activity color", "Цвет активности"));
    assert.equal(await readText('.row-button[data-row="StyleItem.F_ProbeColor"] .row-name'),
      localized ? t("Report color", "Цвет отчёта") : "F_ProbeColor");
    await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label === alternateName + " · " + t("Style", "Стиль"), "live localized tab");
    await capture("02-style-alternate-language");
    assert.equal(await paletteValue(), "#1379CA", "live localization preserves the selected draft");
    await treeLanguage.update("treeLanguage", originalLanguage, localeConfig);
    await until(async () => await ui.evaluate("document.documentElement.lang") === t("ru-RU", "en-US"), "return to editor language");
    assert.equal(await readText(".style-pane h1"), styleName);
    await capture("02-style-draft");
    assert.deepEqual(await snapshot(first), before, "typing does not write");
    await clickUi(".actions .secondary");
    await until(() => ui.evaluate('!document.querySelector(".draft")'), "draft cancelled");
    assert.deepEqual(await snapshot(first), before, "cancel left XML byte identical");
    await openRgb();
    assert.equal(await readText(".actions .primary"), t("Применить", "Apply"));
    assert.deepEqual(await snapshot(first), before, "draft comparison left XML byte identical");
    await clickUi(".actions .primary");
    await until(async () => (await fs.readFile(path.join(first, relative))).equals(expected[relative]), "reviewed RGB is persisted");
    await until(async () => await readText(".notice") === t("Переопределение сохранено.", "Override saved."), "confirmed save");
    assert.deepEqual(await snapshot(first), expected);
    assert.deepEqual(await snapshot(styleComposition.members.base.source), baseBefore);
    assert.deepEqual(await snapshot(styleComposition.members.second.source), secondBefore);
    assert.ok(!vscode.window.visibleTextEditors.some(editor => editor.document.uri.fsPath === descriptor), "apply leaves the XML editor closed");

    await clickWorkbench(row, "F_ReportStyle", "right");
    const xmlCaption = t("Открыть XML", "Open XML");
    const xml = await position(".context-view .action-label", xmlCaption);
    await workbench.movePointer(xml.x, xml.y);
    await capture("04-style-context-xml");
    await workbench.key("Enter", "Enter", 13);
    await until(() => vscode.window.activeTextEditor?.document.uri.fsPath === descriptor, "explicit Open XML context action");
  } catch (error) {
    const visible = await workbench.evaluate(`Array.from(document.querySelectorAll('.monaco-list-row,.context-view .action-label'))
      .filter(el => el.getClientRects().length).slice(0,40).map(el => [el.innerText,el.getAttribute('aria-label')])`);
    const frame = ui ? await ui.evaluate("document.body.innerText").catch(() => undefined) : undefined;
    throw new Error(JSON.stringify({ problem: error.message, frame, visible }));
  } finally { ui?.close(); workbench.close(); }
  await fs.writeFile(path.join(root, "host-result.json"), JSON.stringify({ passed: true, suite: "style-color-override",
    profile: "own extension style, XML 2.20; exact byte edits, explicit XML and no writes on cancel", fontEditing, vscode: vscode.version }));
};
