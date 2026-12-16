import type * as vscode from "vscode";
import { ExplorerError, isRecord } from "./protocol.js";
import { message } from "./messages.js";
import type { DocumentFormPreset, ObjectRequest } from "./metadata-object-protocol.js";

type Language = "ru-RU" | "en-US";
type Prompt = { language: Language; token: vscode.CancellationToken; check(): void };
type Caption = Record<Language, string>;
type Field = { key: string; caption: Caption; selected: boolean };
type Schema = { supported: false } | { supported: true; defaultName: string; defaultForm: string | null; fields: Field[] };
type Outcome<T> = { kind: "accept"; value: T } | { kind: "back" | "cancel" };
type AcceptedInput = vscode.QuickInput & { onDidAccept: vscode.Event<void>; buttons: readonly vscode.QuickInputButton[];
  onDidTriggerButton: vscode.Event<vscode.QuickInputButton> };

/** Read the backend's semantic selection; the client does not infer a 1C data path. */
export function documentFormSchema(value: unknown): Schema {
  const validText = (part: unknown): part is string => typeof part === "string" && part.length > 0 && !part.includes("\0");
  if (isRecord(value) && value.supported === false) return { supported: false };
  if (!isRecord(value) || value.supported !== true
    || !validText(value.defaultName) || !(value.defaultForm === null || validText(value.defaultForm))
    || !Array.isArray(value.fields) || value.fields.length > 512) throw new ExplorerError("protocolInvalid");
  const keys = new Set<string>();
  const fields: Field[] = [];
  for (const field of value.fields) {
    if (!isRecord(field) || !validText(field.key) || keys.has(field.key)
      || typeof field.selected !== "boolean" || !isRecord(field.caption)
      || !validText(field.caption["ru-RU"]) || !validText(field.caption["en-US"])) throw new ExplorerError("protocolInvalid");
    keys.add(field.key);
    fields.push({ key: field.key, caption: { "ru-RU": field.caption["ru-RU"], "en-US": field.caption["en-US"] }, selected: field.selected });
  }
  return { supported: true, defaultName: value.defaultName, defaultForm: value.defaultForm, fields };
}

function step<T>(api: typeof vscode, input: AcceptedInput, prompt: Prompt,
  position: number, title: string, value: () => T | undefined): Promise<Outcome<T>> {
  input.title = title;
  input.step = position;
  input.totalSteps = 4;
  input.ignoreFocusOut = true;
  if (position > 1) input.buttons = [api.QuickInputButtons.Back];
  return new Promise(resolve => {
    let done = false;
    const disposables: vscode.Disposable[] = [];
    function finish(outcome: Outcome<T>): void {
      if (done) return;
      done = true;
      for (const subscription of disposables) subscription.dispose();
      input.dispose();
      resolve(outcome);
    }
    disposables.push(
      input.onDidAccept(() => {
        const accepted = value();
        if (accepted !== undefined) finish({ kind: "accept", value: accepted });
      }),
      input.onDidTriggerButton(button => {
        if (button === api.QuickInputButtons.Back) finish({ kind: "back" });
      }),
      input.onDidHide(() => finish({ kind: "cancel" })),
      prompt.token.onCancellationRequested(() => finish({ kind: "cancel" })),
    );
    if (prompt.token.isCancellationRequested) finish({ kind: "cancel" });
    else input.show();
  });
}

type Preset = DocumentFormPreset | "empty";
type Request = Extract<ObjectRequest, { operation: "create-document-form" }>;

/** Native Quick Input; leave tree rendering, preview and write/review ownership unchanged. */
export async function chooseDocumentForm(api: typeof vscode, owner: string, prompt: Prompt,
  readSchema: (preset: DocumentFormPreset) => Promise<unknown>): Promise<Request | "empty" | undefined> {
  const say = (key: Parameters<typeof message>[1], ...args: string[]) => message(prompt.language, key, ...args);
  let page = 1;
  let preset: DocumentFormPreset = "list";
  let schema: Extract<Schema, { supported: true }> | undefined;
  const unsupported = new Set<DocumentFormPreset>();
  const selection = new Map<DocumentFormPreset, string[]>();
  const names = new Map<DocumentFormPreset, string>();
  while (true) {
    prompt.check();
    if (page === 1) {
      const picker = api.window.createQuickPick<vscode.QuickPickItem & { preset: Preset }>();
      const templates: (vscode.QuickPickItem & { preset: Preset })[] = [
        { preset: "list", label: say("formWizardList"), description: say("formWizardListHint") },
        { preset: "card", label: say("formWizardCard"), description: say("formWizardCardHint") },
        { preset: "empty", label: say("formWizardEmpty"), description: say("formWizardEmptyHint") },
      ];
      picker.items = templates.filter(item => item.preset === "empty" || !unsupported.has(item.preset));
      picker.activeItems = picker.items.filter(item => item.preset === preset);
      const picked = await step(api, picker, prompt, page, say("formWizardTitle"), () => picker.selectedItems[0]?.preset ?? picker.activeItems[0]?.preset);
      if (picked.kind !== "accept") return;
      if (picked.value === "empty") return "empty";
      preset = picked.value;
      const result = documentFormSchema(await readSchema(preset));
      prompt.check();
      if (!result.supported) {
        unsupported.add(preset);
        void api.window.showInformationMessage(say("formWizardUnsupported"));
        continue;
      }
      schema = result;
      page = 2;
    } else if (page === 2 && schema) {
      const picker = api.window.createQuickPick<vscode.QuickPickItem & { key: string }>();
      picker.canSelectMany = true;
      picker.placeholder = say("formWizardChooseFields");
      const wanted = new Set(selection.get(preset) ?? schema.fields.filter(field => field.selected).map(field => field.key));
      picker.items = schema.fields.map(field => ({ label: field.caption[prompt.language], key: field.key }));
      picker.selectedItems = picker.items.filter(item => wanted.has(item.key));
      const picked = await step(api, picker, prompt, page, say("formWizardFields"), () => {
        const selected = new Set(picker.selectedItems.map(item => item.key));
        const ordered = picker.items.filter(item => selected.has(item.key)).map(item => item.key);
        if (!ordered.length) {
          picker.placeholder = say("formWizardFieldsRequired");
          return;
        }
        return ordered;
      });
      if (picked.kind === "cancel") return;
      if (picked.kind === "back") { page = 1; continue; }
      if (picked.kind !== "accept") return;
      selection.set(preset, picked.value);
      page = 3;
    } else if (page === 3 && schema) {
      const input = api.window.createInputBox();
      input.value = names.get(preset) ?? schema.defaultName;
      input.prompt = say("objectName");
      const change = input.onDidChangeValue(value => {
        input.validationMessage = !value.trim() ? say("creationInvalidName") : undefined;
      });
      const picked = await step(api, input, prompt, page, say("formWizardName"), () => {
        const name = input.value.trim();
        if (!name) { input.validationMessage = say("creationInvalidName"); return; }
        return name;
      }).finally(() => change.dispose());
      if (picked.kind === "cancel") return;
      if (picked.kind === "back") { page = 2; continue; }
      if (picked.kind !== "accept") return;
      names.set(preset, picked.value);
      page = 4;
    } else if (schema) {
      const picker = api.window.createQuickPick<vscode.QuickPickItem & { makeDefault: boolean }>();
      const current = schema.defaultForm?.split(".").at(-1);
      const assign = { label: say(current ? "formWizardReplaceDefault" : "formWizardSetDefault"),
        ...(current ? { description: say("formWizardCurrentDefault", current) } : {}), makeDefault: true };
      const createOnly = { label: say("formWizardCreateOnly"), makeDefault: false };
      picker.items = current ? [createOnly, assign] : [assign, createOnly];
      picker.activeItems = [picker.items[0]!];
      const picked = await step(api, picker, prompt, page, say("formWizardFinish"), () => (picker.selectedItems[0] ?? picker.activeItems[0])?.makeDefault);
      if (picked.kind === "cancel") return;
      if (picked.kind === "back") { page = 3; continue; }
      if (picked.kind !== "accept") return;
      return { operation: "create-document-form", owner, name: names.get(preset)!, preset, fields: selection.get(preset)!,
        makeDefault: picked.value, expectedDefault: picked.value ? schema.defaultForm : null };
    }
  }
}
