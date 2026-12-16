const assert = require("node:assert/strict");
const { until } = require("./webview-host.cjs");

async function showPropertyXmlMenu(ui, row, mouse = false) {
  await ui.evaluate(`(() => {
    const row = ${row};
    row.focus();
    row.dispatchEvent(${mouse ? "new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:row.getBoundingClientRect().left+15,clientY:row.getBoundingClientRect().top+12})"
      : "new KeyboardEvent('keydown',{key:'F10',shiftKey:true,bubbles:true,cancelable:true})"});
  })()`);
  const item = '.form-action-menu [data-edit-action="locateProperty"]';
  await until(() => ui.evaluate(`!!document.querySelector(${JSON.stringify(item)})`), "visible Open XML property action");
  assert.match(await ui.evaluate(`document.querySelector(${JSON.stringify(item)})?.textContent.trim()`), /^(Открыть XML|Open XML)$/u);
}
async function openPropertyXml(ui, row) {
  await showPropertyXmlMenu(ui, row);
  await ui.evaluate("document.querySelector('.form-action-menu [data-edit-action=locateProperty]').click()");
}
module.exports = { showPropertyXmlMenu, openPropertyXml };
