import { test } from "bun:test";
import assert from "node:assert/strict";
import { isContextMenuKey, xmlAction } from "../webview/forms/xml-context-menu";

test("only keyboard context gestures open the XML action menu", () => {
  const event = { key: "F10", shiftKey: true, ctrlKey: false, altKey: false, metaKey: false };
  assert.ok(isContextMenuKey(event));
  assert.ok(isContextMenuKey({ ...event, key: "ContextMenu", shiftKey: false }));
  for (const key of ["F12", "Enter", "F10"]) assert.ok(!isContextMenuKey({ ...event, key, shiftKey: false }));
  assert.ok(!isContextMenuKey({ ...event, altKey: true }));
});

test("old XML actions cannot navigate after snapshot, session or phase changes", () => {
  const state = { phase: "ready", revision: "4", formSessionId: "one" };
  let actions = 0;
  const action = xmlAction(state, "locate", "Открыть XML", () => actions++);
  action.run();
  assert.equal(actions, 1);
  state.revision = "5"; action.run();
  state.revision = "4"; state.formSessionId = "two"; action.run();
  state.formSessionId = "one"; state.phase = "stale"; action.run();
  assert.equal(actions, 1);
});
