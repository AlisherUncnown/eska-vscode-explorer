import { createSignal, createMemo, For, Show } from "solid-js";
import { render } from "@solidjs/web";
import { isRgb, sameRgb, type StyleNotice, type StyleRow, type StyleState } from "../../src/style-color-view";
import "./style.css";

type Draft = { itemId: string; value: string; reset: number };
declare function acquireVsCodeApi(): { postMessage(message: unknown): void; getState(): Draft | undefined; setState(draft: Draft | null): void };

const notices: Record<StyleNotice, [string, string]> = {
  loading: ["Загружаем стиль…", "Loading style…"],
  ready: ["", ""],
  empty: ["Для этого стиля нет доступных переопределений.", "This style has no available overrides."],
  dirty: ["Сохраните открытые исходники стиля, затем проверьте изменение снова.", "Save the open style sources, then review the change again."],
  readOnly: ["Исходники доступны только для чтения.", "The sources are read-only."],
  stale: ["Исходники изменились. Обновите список перед продолжением.", "The sources changed. Refresh the list before continuing."],
  unknownWrite: ["Сохранение не подтверждено. Обновите список и проверьте результат.", "Save not confirmed. Refresh the list and check the result."],
  failed: ["Не удалось прочитать или подготовить изменение стиля.", "Could not read the style or prepare its change."],
  saved: ["Переопределение сохранено.", "Override saved."],
  savedRefresh: ["Изменение сохранено. Обновите список, чтобы увидеть результат.", "Change saved. Refresh the list to see the result."],
};

const api = acquireVsCodeApi();
const [state, setState] = createSignal<StyleState>({ language: document.documentElement.lang === "ru-RU" ? "ru-RU" : "en-US",
  name: "", revision: 0, reset: 0, rows: [], busy: true, stale: false, notice: "loading" });
const [draft, setDraft] = createSignal<Draft | null>(api.getState() ?? null);
const t = (ru: string, en: string) => state().language === "ru-RU" ? ru : en;
const send = (type: string, fields: Record<string, unknown> = {}) => api.postMessage({ type, revision: state().revision, ...fields });
function edit(value: Draft | null) { setDraft(value); api.setState(value); }
window.addEventListener("message", event => {
  const data = event.data as { type: string; state: StyleState } | undefined;
  if (data?.type !== "styleState") return;
  setState(data.state);
  if (!data.state.busy && draft() && draft()?.reset !== data.state.reset) edit(null);
});

function Swatch(props: { value: string | null; large?: boolean }) {
  return <Show when={isRgb(props.value)}>
    <svg class={props.large ? "swatch swatch-large" : "swatch"} viewBox="0 0 16 16" preserveAspectRatio="none" aria-hidden="true"><rect width="16" height="16" fill={props.value ?? ""}/></svg>
  </Show>;
}
function LockIcon() {
  return <svg class="lock" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor">
    <rect x="4" y="7" width="8" height="6" rx="1"/><path d="M6 7V5a2 2 0 0 1 4 0v2"/>
  </svg>;
}
function App() {
  const [selected, select] = createSignal<string | null>(null);
  const active = createMemo(() => state().rows.find(row => row.itemId && row.itemId === draft()?.itemId));
  const selection = createMemo(() => active() ?? state().rows.find(row => row.name === selected()));
  const value = () => draft()?.value ?? "";
  const notice = () => t(...notices[state().notice]);
  const locked = () => state().busy || state().stale;
  const kindLabel = (kind: string) => kind === "color" ? t("Цвет", "Color") : kind === "font" ? t("Шрифт", "Font") : t("Другое", "Other");
  const invalid = () => value() !== "" && !isRgb(value());
  const changed = () => !!active() && !sameRgb(active()?.value ?? null, value());
  const labels = createMemo(() => {
    const raw = state().rows.map(row => row.name.replace(/^StyleItem\./, ""));
    const counts = new Map<string, number>();
    for (const label of raw) counts.set(label, (counts.get(label) ?? 0) + 1);
    return new Map(state().rows.map((row, i) => [row.name, counts.get(raw[i]!) === 1 ? raw[i]! : row.name]));
  });
  const rowName = (row: StyleRow) => labels().get(row.name) ?? row.name;
  const setValue = (value: string) => { const current = draft(); if (current) edit({ ...current, value }); };
  const cancel = () => {
    const name = active()?.name;
    edit(null); send("cancel");
    requestAnimationFrame(() => [...document.querySelectorAll<HTMLButtonElement>(".row-button")].find(button => button.dataset.row === name)?.focus());
  };
  function choose(row: StyleRow) {
    if (locked() || changed()) return;
    select(row.name);
    if (!row.writable || !row.itemId || !row.value) { edit(null); return; }
    edit({ itemId: row.itemId, value: row.value, reset: state().reset });
    requestAnimationFrame(() => { const input = document.querySelector<HTMLInputElement>("#style-hex"); input?.focus(); input?.select(); });
  }
  return <article class="style-pane" aria-busy={state().busy ? "true" : "false"}>
    <header class="heading">
      <div class="identity"><span class="overline">{t("Стиль расширения", "Extension style")}</span><h1>{state().name || t("Стиль", "Style")}</h1></div>
      <button class="secondary" type="button" disabled={state().busy || (changed() && !state().stale)}
        onClick={() => { edit(null); select(null); send("refresh"); }}>{t("Обновить", "Refresh")}</button>
    </header>
    <Show when={state().rows.length > 0}>
      <div class="workspace">
        <section class="elements" aria-labelledby="style-elements">
          <h2 id="style-elements" class="section-title">{t("Переопределения", "Overrides")} <span>{state().rows.length}</span></h2>
          <ul class="row-list"><For each={state().rows}>{row =>
            <li><button type="button" class={row.writable ? "row-button row-action" : "row-button"}
              data-row={row.name} title={row.name}
              aria-pressed={selection()?.name === row.name ? "true" : "false"}
              aria-disabled={locked() || changed() ? "true" : "false"}
              aria-label={row.writable ? `${t("Изменить цвет", "Edit color")}: ${row.name}` : `${row.name}, ${kindLabel(row.kind)}, ${t("Только просмотр", "Read-only")}`}
              onClick={() => choose(row)}>
              <div class="row-label"><span>{rowName(row)}</span><small>{kindLabel(row.kind)}</small></div>
              <span class="row-detail"><Show when={row.value}><Swatch value={row.value}/></Show><Show when={!row.writable}><LockIcon/></Show></span>
            </button></li>
          }</For></ul>
        </section>
        <section class="inspector" aria-label={t("Свойства элемента", "Item details")}>
          <Show when={selection()} fallback={<div class="empty-selection">
            <h2>{t("Выберите элемент", "Select an item")}</h2><p>{t("Здесь появятся его значение и доступные действия.", "Its value and available actions will appear here.")}</p>
          </div>}>
            <div class="inspector-title">
              <div><span class="overline">{kindLabel(selection()!.kind)}</span><h2 title={selection()!.name}>{rowName(selection()!)}</h2></div>
              <Show when={!selection()!.writable || changed()}>
                <span class="entry-status"><Show when={!selection()!.writable}><LockIcon/></Show>{selection()!.writable ? t("Черновик", "Draft") : t("Только просмотр", "Read-only")}</span>
              </Show>
            </div>
            <Show when={active()?.name === selection()!.name} fallback={<Show when={selection()!.value}
              fallback={<p class="muted">{selection()!.writable ? t("Выберите элемент в списке, чтобы изменить цвет.", "Select the item in the list to edit its color.") : t("Редактирование этого значения пока недоступно.", "Editing this value is not available yet.")}</p>}>
              <div class="sample"><span class="muted">{t("Текущее значение", "Current value")}</span><Swatch value={selection()!.value} large/><code>{selection()!.value}</code></div>
            </Show>}>
              <form class="draft" onSubmit={event => {
                event.preventDefault();
                if (locked()) return;
                if (isRgb(value()) && changed()) send("commit", { itemId: selection()!.itemId, value: value() });
              }} onKeyDown={event => { if (event.key === "Escape" && !state().busy) { event.preventDefault(); cancel(); } }}>
                <div class="pair">
                  <div class="sample"><span class="muted">{t("Текущий цвет", "Current color")}</span>
                    <Swatch value={selection()!.value} large/><code>{selection()!.value}</code></div>
                  <div class="sample"><label class="muted" for="style-hex">{t("Новый цвет", "New color")}</label>
                    <input class="color-pick" type="color" value={isRgb(value()) ? value() : selection()!.value ?? "#000000"}
                      aria-label={t("Выбрать цвет", "Pick color")} disabled={locked()} onInput={event => setValue(event.currentTarget.value)}/>
                    <input id="style-hex" type="text" spellcheck={false} aria-invalid={invalid() ? "true" : "false"} maxlength={7} value={value()}
                      disabled={locked()} placeholder="#RRGGBB" onInput={event => setValue(event.currentTarget.value)}/>
                    <Show when={invalid()}><span class="validation">{t("Формат: #RRGGBB", "Format: #RRGGBB")}</span></Show>
                  </div>
                </div>
                <div class="actions">
                  <button class="primary" type="submit" disabled={locked() || !isRgb(value()) || !changed()}>{t("Применить", "Apply")}</button>
                  <button type="button" class="secondary" disabled={state().busy} onClick={cancel}>{t("Отменить", "Cancel")}</button>
                </div>
              </form>
            </Show>
          </Show>
          <Show when={notice()}><p class={state().stale || state().notice === "failed" ? "notice warning" : "notice"} role="status">{notice()}</p></Show>
        </section>
      </div>
    </Show>
    <Show when={!state().rows.length && notice()}><p class="notice" role="status">{notice()}</p></Show>
  </article>;
}
const root = document.getElementById("root");
if (root) { render(() => <App/>, root); send("ready"); }
