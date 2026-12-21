import { Show, createSignal } from "solid-js";

type Props = {
  path: string; enabled: boolean; writable: boolean;
  strings: { editUseAlways: string; editUseAlwaysHint: string; editUseAlwaysApply: string; editCancel: string };
  apply: (path: string, enabled: boolean) => Promise<{ message?: string }>;
};

export function FormUseAlways(props: Props) {
  const [draft, setDraft] = createSignal<boolean>();
  const [busy, setBusy] = createSignal(false);
  async function apply() {
    const enabled = draft();
    if (!props.writable || busy() || enabled === undefined || enabled === props.enabled) return;
    setBusy(true);
    try {
      const result = await props.apply(props.path, enabled);
      if (!result.message) setDraft(undefined);
    } finally {
      setBusy(false);
    }
  }
  return <section class="form-use-always" data-use-always={props.path}>
    <label title={props.strings.editUseAlwaysHint}>
      <input type="checkbox" checked={draft() ?? props.enabled} disabled={!props.writable || busy()}
        onChange={event => setDraft(event.currentTarget.checked === props.enabled ? undefined : event.currentTarget.checked)}/>
      {props.strings.editUseAlways}
    </label>
    <Show when={draft() !== undefined && draft() !== props.enabled}>
      <div class="form-edit-actions">
        <button type="button" data-action="apply" onClick={() => void apply()} disabled={!props.writable || busy()}>{props.strings.editUseAlwaysApply}</button>
        <button type="button" data-action="cancel" onClick={() => setDraft(undefined)} disabled={busy()}>{props.strings.editCancel}</button>
      </div>
    </Show>
  </section>;
}
