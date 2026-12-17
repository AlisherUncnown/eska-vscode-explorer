const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const vscode = require("vscode");
const { until } = require("./webview-host.cjs");
const { connectWorkbench } = require("./query-constructor-dom.cjs");

exports.run = async () => {
  const fixture = JSON.parse(process.env.ESKA_HOST_FIXTURE);
  const home = os.homedir();
  assert.equal(home, process.env.ESKA_CHANNEL_TEST_HOME, "use an empty disposable home");
  const key = "analyzerReleaseChannel", id = "eska.explorer." + key;
  const config = () => vscode.workspace.getConfiguration("eska.explorer");
  const explorer = vscode.extensions.all.find(({ packageJSON }) => packageJSON.name === "eska-explorer");
  assert.equal(explorer.packageJSON.contributes.configuration.properties[id].scope, "machine");
  assert.equal(config().inspect(key).defaultValue, "stable");
  assert.equal(config().inspect(key).globalValue, undefined);
  assert.equal(config().get(key), "stable");
  await explorer.activate();

  const ui = await connectWorkbench(until);
  try {
    await vscode.commands.executeCommand("workbench.action.openSettings", "@id:" + id);
    const setting = `[...document.querySelectorAll(".setting-item")].find(item => item.getAttribute("data-key") === "${id}" || item.querySelector(".setting-item-title")?.textContent.includes("Analyzer Release Channel"))`;
    const current = () => ui.evaluate(`(() => {
      const row = ${setting};
      const select = row?.querySelector("select");
      if (!select) return;
      return { value: select.value, options: [...select.options].map(option => option.value) };
    })()`);
    await until(async () => (await current())?.value === "stable", "native Stable channel");
    assert.deepEqual((await current()).options, ["stable", "nightly"]);
    if (process.env.ESKA_CHANNEL_SCREENSHOT) await ui.screenshot(process.env.ESKA_CHANNEL_SCREENSHOT);
    await config().update(key, "nightly", vscode.ConfigurationTarget.Global);
    await until(async () => (await current())?.value === "nightly", "native Nightly channel");
    assert.equal(config().inspect(key).globalValue, "nightly");
    const managed = path.join(home, ".eska", "analyzer");
    await assert.rejects(fs.access(managed), { code: "ENOENT" }, "choosing a channel does not install a binary");
    await config().update(key, undefined, vscode.ConfigurationTarget.Global);
    await until(async () => (await current())?.value === "stable", "native reset to Stable");
    await fs.writeFile(path.join(fixture.root, "host-result.json"), JSON.stringify({
      passed: true, suite: "analyzer-release-channel", locale: vscode.env.language, scope: "machine", default: "stable",
      switched: true, installed: false,
    }));
  } finally { ui.close(); }
};
