import { createSignal, createMemo, For, Show } from "solid-js";
import { render } from "@solidjs/web";
import { isRgb, sameRgb, type StyleNotice, type StyleState } from "../../src/style-color-view";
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

function Swatch(props: { value: string | null }) {
  return <Show when={isRgb(props.value)}>
    <svg class="swatch" width="21" height="21" viewBox="0 0 21 21" aria-hidden="true"><rect width="21" height="21" fill={props.value ?? ""}/></svg>
  </Show>;
}
function App() {
  const active = createMemo(() => state().rows.find(row => row.itemId && row.itemId === draft()?.itemId));
  const value = () => draft()?.value ?? "";
  const notice = () => t(...notices[state().notice]);
  const locked = () => state().busy || state().stale;
  const kindLabel = (kind: string) => kind === "color" ? t("Цвет", "Color") : kind === "font" ? t("Шрифт", "Font") : t("Другое", "Other");
  const invalid = () => value() !== "" && !isRgb(value());
  const setValue = (value: string) => { const current = draft(); if (current) edit({ ...current, value }); };
  const cancel = () => {
    const id = active()?.itemId;
    edit(null); send("cancel");
    requestAnimationFrame(() => [...document.querySelectorAll<HTMLButtonElement>(".row-action")].find(button => button.dataset.item === id)?.focus());
  };
  return <article class="style-pane" aria-busy={state().busy ? "true" : "false"}>
    <header class="heading">
      <div class="identity"><span class="overline">{t("Стиль расширения", "Extension style")}</span><h1>{state().name || t("Стиль", "Style")}</h1></div>
      <button class="secondary" type="button" disabled={state().busy || !!(draft() && !state().stale)}
        onClick={() => { edit(null); send("refresh"); }}>{t("Обновить", "Refresh")}</button>
    </header>
    <div class="section-title"><h2>{t("Переопределения", "Overrides")}</h2><Show when={state().rows.length}><span>{state().rows.length}</span></Show></div>
    <Show when={state().rows.length > 0}>
      <div class="table-wrap">
        <table>
          <thead><tr><th scope="col">{t("Элемент", "Style item")}</th><th scope="col">{t("Тип", "Type")}</th>
            <th scope="col">{t("Текущее значение", "Current value")}</th><th scope="col">{t("Действие", "Action")}</th></tr></thead>
          <tbody><For each={state().rows}>{row =>
            <tr class={active()?.name === row.name ? "selected" : ""}>
              <th scope="row"><span title={row.name}>{row.name}</span></th><td class="muted">{kindLabel(row.kind)}</td>
              <td><Show when={row.value} fallback={<span class="muted">—</span>}><span class="value"><Swatch value={row.value}/><code>{row.value}</code></span></Show></td>
              <td><Show when={row.writable && row.itemId} fallback={<span class="muted">{t("Только просмотр", "Read-only")}</span>}>
                <button class="row-action" type="button" data-item={row.itemId ?? ""} disabled={locked() || !!active()}
                  aria-label={`${t("Изменить цвет", "Edit color")}: ${row.name}`}
                  onClick={() => {
                    if (!row.itemId || !row.value) return;
                    edit({ itemId: row.itemId, value: row.value, reset: state().reset });
                    requestAnimationFrame(() => { const input = document.querySelector<HTMLInputElement>("#style-hex"); input?.focus(); input?.select(); });
                  }}>{t("Изменить", "Edit")}</button>
              </Show></td>
            </tr>}
          </For></tbody>
        </table>
      </div>
    </Show>
    <Show when={active()}>{row =>
      <form class="draft" onSubmit={event => {
        event.preventDefault();
        if (locked()) return;
        if (isRgb(value()) && !sameRgb(row().value, value())) send("commit", { itemId: row().itemId, value: value() });
      }} onKeyDown={event => { if (event.key === "Escape" && !state().busy) { event.preventDefault(); cancel(); } }}>
        <div class="draft-title"><div><h2>{t("Цвет", "Color")}</h2><div class="muted">{row().name}</div></div>
          <span class="draft-label">{t("Черновик", "Draft")}</span></div>
        <div class="pair">
          <div class="sample"><span class="muted">{t("Сейчас", "Current")}</span><span class="value"><Swatch value={row().value}/><code>{row().value}</code></span></div>
          <div class="sample"><label class="muted" for="style-hex">{t("Новый цвет", "New color")}</label>
            <span class="value"><input class="color-pick" type="color" value={isRgb(value()) ? value() : row().value ?? "#000000"}
                aria-label={t("Выбрать цвет", "Pick color")} disabled={locked()} onInput={event => setValue(event.currentTarget.value)}/>
            <input id="style-hex" type="text" spellcheck={false} aria-invalid={invalid() ? "true" : "false"} maxlength={7} value={value()}
              disabled={locked()} placeholder="#RRGGBB" onInput={event => setValue(event.currentTarget.value)}/></span>
            <Show when={invalid()}><span class="validation">{t("Формат: #RRGGBB", "Format: #RRGGBB")}</span></Show>
          </div>
        </div>
        <div class="actions">
          <button type="button" class="secondary" disabled={state().busy} onClick={cancel}>{t("Отменить", "Cancel")}</button>
          <button class="primary" type="submit" disabled={locked() || (!isRgb(value()) || sameRgb(row().value, value()))}>
            {t("Применить", "Apply")}</button>
        </div>
      </form>}
    </Show>
    <Show when={notice()}><p class={state().stale || state().notice === "failed" ? "notice warning" : "notice"} role="status">{notice()}</p></Show>
  </article>;
}
const root = document.getElementById("root");
if (root) { render(() => <App/>, root); send("ready"); }
