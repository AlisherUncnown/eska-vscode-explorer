const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const vscode = require("vscode");
const { until } = require("./webview-host.cjs");
const { connect } = require("./query-constructor-dom.cjs");

exports.run = async () => {
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const manifest = path.join(fixture.root, "eska.toml"), bytes = await fs.readFile(manifest);
  await vscode.extensions.all.find(value => value.packageJSON.name === "eska-explorer").activate();
  await vscode.commands.executeCommand("eska.explorer.restart");
  await vscode.commands.executeCommand("eska.explorer.configureProject");
  const ui = await connect(until, ".settings-page");
  try {
    await until(() => ui.evaluate('!!document.querySelector("#platform")'), "settings ready");
    await until(() => ui.evaluate('!!document.querySelector(".settings-icon")'), "settings icon ready");
    const receipt = await ui.evaluate(`(async () => {
      const css = [...document.styleSheets].find(sheet => sheet.href?.endsWith("/settings.css") || sheet.href?.endsWith("/project-settings.css"));
      const sample = document.querySelector(".settings-icon");
      const icon = getComputedStyle(sample).getPropertyValue("--settings-icon").trim();
      const names = new Set(Array.from(css.cssRules).flatMap(rule => [...rule.cssText.matchAll(/url\\(["']?([^)"']+)["']?\\)/g)].map(match => new URL(match[1], css.href).href)));
      for (const uri of names) {
        const image = new Image();
        image.src = uri;
        await image.decode();
        if (!image.naturalWidth) throw new Error("Missing settings icon");
      }
      const elements = [".settings-page", ".settings-field", "#platform", '[data-settings-section]', ".settings-icon"];
      const metrics = elements.map(selector => {
        const style = getComputedStyle(document.querySelector(selector));
        return [style.display, style.gridTemplateColumns, style.gap, style.padding, style.border, style.color, style.width, style.height];
      });
      const rules = Array.from(css.cssRules, rule => rule.cssText.replace(/url\\(["']?([^)"']+)["']?\\)/g,
        (_whole, relative) => "url(" + new URL(relative, css.href).pathname.split("/resources/icons/").at(-1) + ")"));
      return { stylesheet: new URL(css.href).pathname.split("/1c-tooling.eska-explorer-")[1].split("/").slice(1).join("/"),
        icons: [...names].map(uri => new URL(uri).pathname.split("/resources/icons/").at(-1)).sort(), icon, rules, metrics };
    })()`);
    const progress = await ui.evaluate(`(() => {
      const shared = [...document.styleSheets].find(sheet => sheet.href?.endsWith("/resources/shared/ui.css"));
      const imported = [...shared.cssRules].find(rule => rule instanceof CSSImportRule)?.styleSheet;
      const probe = document.createElement("div");
      probe.className = "eska-progress-surface";
      probe.setAttribute("aria-busy","true");
      document.body.append(probe);
      const style = getComputedStyle(probe,"::before");
      const result = { loaded: imported?.href?.endsWith("/out/progress.css"),
        rules: imported?.cssRules.length, height: style.height, animation: style.animationName };
      probe.remove();
      return result;
    })()`);
    assert.deepEqual(progress, { loaded:true, rules:5, height:"2px", animation:"eska-progress-travel" });
    assert.equal(receipt.icons.length, 15, "all stylesheet icons decode from the installed extension");
    assert.ok(receipt.icon.includes("url("), "visible settings navigation resolves an icon");
    await ui.evaluate(`document.querySelector('[data-settings-section="git"]').click()`);
    await until(() => ui.evaluate(`document.querySelector('[data-settings-section="git"]').getAttribute("aria-pressed") === "true"`), "Git settings section opened");
    await ui.evaluate(`document.querySelector('[data-settings-section="run"]').click()`);
    await until(() => ui.evaluate('!!document.querySelector("#database")'), "run settings section still switches");
    assert.deepEqual(await fs.readFile(manifest), bytes, "navigation makes no writes");
    if (process.env.ESKA_SETTINGS_CSS_RECEIPT) await fs.writeFile(process.env.ESKA_SETTINGS_CSS_RECEIPT, JSON.stringify(receipt));
    await fs.writeFile(path.join(fixture.root, "host-result.json"), JSON.stringify({ passed: true, suite: "settings-stylesheet",
      locale: vscode.env.language, asset: receipt.stylesheet, rules: receipt.rules.length, icons: receipt.icons.length }));
  } finally { ui.close(); }
};
