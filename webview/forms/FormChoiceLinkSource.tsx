import { For, Show, createSignal } from "solid-js";

export type ChoiceLink = {
  target: { kind: "element"; id: number };
  parameter: string; source?: string; sources: string[]; removable?: boolean; policy?: "clear";
};

type Props = {
  link: ChoiceLink; writable: boolean;
  strings: { editChoiceLink: string; editChoiceLinkAdd: string; editChoiceLinkSource: string; editChoiceLinkChooseSource: string; editChoiceLinkRemove: string; editChoiceLinkClear: string; editUseAlwaysApply: string; editCancel: string };
  apply: (link: ChoiceLink, source: string | null) => Promise<{ message?: string }>;
};

export function FormChoiceLinkSource(props: Props) {
  const [draft, setDraft] = createSignal<string>();
  const [busy, setBusy] = createSignal(false);
  const changed = () => draft() !== undefined && draft() !== props.link.source;
  async function apply() {
    const source = draft();
    if (!props.writable || busy() || source === undefined || !changed()) return;
    if (source === "" ? props.link.removable !== true : !props.link.sources.includes(source)) return;
    setBusy(true);
    try { if (!(await props.apply(props.link, source || null)).message) setDraft(undefined); }
    finally { setBusy(false); }
  }
  const initial = () => props.link.source ?? "";
  return <section class="form-use-always form-choice-link" data-form-choice-link={props.link.parameter}>
    <strong>{props.link.source === undefined ? props.strings.editChoiceLinkAdd : props.strings.editChoiceLink}</strong>
    <div class="form-truncate" title={props.link.parameter}>{props.link.parameter}</div>
    <Show when={props.link.policy === "clear"}><div data-form-choice-clear>{props.strings.editChoiceLinkClear}</div></Show>
    <label>
      {props.strings.editChoiceLinkSource}
      <select value={draft() ?? initial()} disabled={!props.writable || busy()}
        onChange={event => setDraft(event.currentTarget.value)}>
        <Show when={props.link.source === undefined}><option value="" disabled>{props.strings.editChoiceLinkChooseSource}</option></Show>
        <For each={props.link.sources}>{source => <option value={source}>{source}</option>}</For>
        <Show when={props.link.removable === true}><option value="">{props.strings.editChoiceLinkRemove}</option></Show>
      </select>
    </label>
    <Show when={changed()}>
      <div class="form-edit-actions">
        <button type="button" data-action="apply" onClick={() => void apply()} disabled={!props.writable || busy()}>{props.strings.editUseAlwaysApply}</button>
        <button type="button" data-action="cancel" onClick={() => setDraft(undefined)} disabled={busy()}>{props.strings.editCancel}</button>
      </div>
    </Show>
  </section>;
}
