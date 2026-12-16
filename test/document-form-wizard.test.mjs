import assert from "node:assert/strict";
import test from "node:test";
import { chooseDocumentForm, documentFormSchema } from "../out/document-form-wizard.js";
import { objectPlan } from "../out/metadata-object-protocol.js";

const owner = "document:Заявка";
const previous = "Document.Заявка.Form.Прежняя";
const field = (key, ru, en, selected = true) => ({ key, caption: { "ru-RU": ru, "en-US": en }, selected });
const schema = { supported: true, defaultName: "СписокЗаявок", defaultForm: previous,
  fields: [field("Date", "Дата", "Date"), field("Number", "Номер", "Number"), field("Клиент", "Клиент", "Клиент", false)] };

function drive(actions, language = "ru-RU") {
  const back = { tooltip: "Back" };
  const events = new Map(), pages = [];
  let scoped = false;
  function channel(key) {
    return fn => {
      const bucket = events.get(key) ?? new Set();
      events.set(key, bucket);
      bucket.add(fn);
      return { dispose() { bucket.delete(fn); } };
    };
  }
  const fire = (key, value) => [...(events.get(key) ?? [])].forEach(fn => fn(value));
  function control() {
    return { selectedItems: [], activeItems: [], items: [], onDidAccept: channel("accept"), onDidHide: channel("hide"),
      onDidChangeValue: channel("change"), onDidTriggerButton: channel("button"),
      show() {
        pages.push(this.step);
        actions.shift()(this, fire, back);
      },
      dispose() { fire("hide"); } };
  }
  return { pages, api: { QuickInputButtons: { Back: back }, window: {
    createQuickPick: control, createInputBox: control, showInformationMessage() {} } },
    prompt: { language, check() { if (scoped) throw new Error("cancelled"); },
      token: { get isCancellationRequested() { return scoped; }, onCancellationRequested: channel("cancel") } },
    cancel() { scoped = true; fire("cancel"); } };
}

test("native Russian wizard explicitly replaces a previous default and submits ordered semantic fields", async () => {
  const driver = drive([
    (p, emit) => { assert.equal(p.items[0].label, "Форма списка"); p.selectedItems = [p.items[0]]; emit("accept"); },
    (p, emit) => { assert.equal(p.canSelectMany, true); assert.deepEqual(p.selectedItems.map(({key}) => key), ["Date", "Number"]);
      p.selectedItems = [p.items[2], p.items[0]]; emit("accept"); },
    (p, emit) => { assert.equal(p.value, "СписокЗаявок"); p.value = "СписокПоКлиентам"; emit("accept"); },
    (p, emit) => { assert.equal(p.activeItems[0].makeDefault, false);
      assert.equal(p.items[1].description, "Сейчас: Прежняя"); p.selectedItems = [p.items[1]]; emit("accept"); },
  ]);
  const result = await chooseDocumentForm(driver.api, owner, driver.prompt, async preset => {
    assert.equal(preset, "list"); return schema;
  });
  assert.deepEqual(result, { operation: "create-document-form", owner, name: "СписокПоКлиентам",
    preset: "list", fields: ["Date", "Клиент"], makeDefault: true, expectedDefault: previous });
  assert.deepEqual(driver.pages, [1, 2, 3, 4]);
  const hash = "0".repeat(64);
  const plan = { schemaVersion: 1, valid: true, changed: true, operation: "create-document-form",
    objectId: owner + "/form:СписокПоКлиентам", prepared: { request: result, sourceSnapshot: hash, expectedOutputSnapshot: hash,
      identities: {} }, files: [], directories: [], references: [], inputs: [] };
  assert.deepEqual(objectPlan(plan), plan);
  assert.throws(() => objectPlan({ ...plan, prepared: { ...plan.prepared,
    request: { ...result, fields: ["Date", "Date"] } } }), /protocolInvalid/);
});

test("English wizard preserves selection and name on Back, and does not replace existing default implicitly", async () => {
  const d = drive([
    (p, fire) => { assert.equal(p.items[1].label, "Document form"); p.selectedItems = [p.items[1]]; fire("accept"); },
    (p, fire) => { assert.equal(p.items[0].label, "Date"); p.selectedItems = [p.items[2]]; fire("accept"); },
    (p, fire) => { p.value = "Новая"; fire("accept"); },
    (p, fire, back) => { assert.equal(p.items[0].label, "Create without assigning as default"); fire("button", back); },
    (p, fire, back) => { assert.equal(p.value, "Новая"); fire("button", back); },
    (p, fire) => { assert.deepEqual(p.selectedItems.map(({key}) => key), ["Клиент"]); fire("accept"); },
    (p, fire) => { assert.equal(p.value, "Новая"); fire("accept"); },
    (p, fire) => { fire("accept"); },
  ], "en-US");
  const result = await chooseDocumentForm(d.api, owner, d.prompt, async preset => {
    assert.equal(preset, "card"); return schema;
  });
  assert.deepEqual(result, { operation: "create-document-form", owner, name: "Новая", preset: "card",
    fields: ["Клиент"], makeDefault: false, expectedDefault: null });
  assert.deepEqual(d.pages, [1, 2, 3, 4, 3, 2, 3, 4]);
});

test("empty, cancellation and unavailable template keep the original creation route safe", async () => {
  const empty = drive([(p, fire) => { p.selectedItems = [p.items[2]]; fire("accept"); }]);
  assert.equal(await chooseDocumentForm(empty.api, owner, empty.prompt, async () => assert.fail("empty must not load fields")), "empty");
  const cancelled = drive([(_p, fire) => fire("hide")]);
  assert.equal(await chooseDocumentForm(cancelled.api, owner, cancelled.prompt, async () => assert.fail("cancel must not load fields")), undefined);
  const fallback = drive([
    (p, fire) => { p.selectedItems = [p.items[0]]; fire("accept"); },
    (p, fire) => { assert.equal(p.items.length, 2); p.selectedItems = [p.items[1]]; fire("accept"); },
  ]);
  assert.equal(await chooseDocumentForm(fallback.api, owner, fallback.prompt, async () => ({ supported: false })), "empty");
  assert.throws(() => documentFormSchema({ ...schema, fields: [schema.fields[0], schema.fields[0]] }), /protocolInvalid/);
  assert.throws(() => documentFormSchema({ ...schema, fields: [field("Date", "", "Date")] }), /protocolInvalid/);
});
