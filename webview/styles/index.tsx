import { createSignal, createMemo, For, Show } from "solid-js";
import { render } from "@solidjs/web";
import { fontPoints, isRgb, sameRgb, styleRowLabels, styleTarget, type StyleNotice, type StyleRow, type StyleState } from "../../src/style-color-view";
import { hsvToRgb, parseChannels, parseHex, rgbToHsv, toHex, type Hsv } from "../../src/style-color-model";
import { ColorPalette } from "./color-palette";
import "./style.css";

type Draft = { itemId: string; value: string; reset: number; hsv?: Hsv; channels?: [string, string, string] };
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
let pendingRowFocus: string | null = null;
function focusRow(name: string) {
  requestAnimationFrame(() => [...document.querySelectorAll<HTMLButtonElement>(".row-button")].find(button => button.dataset.row === name)?.focus());
}
window.addEventListener("message", event => {
  const data = event.data as { type: string; state: StyleState } | undefined;
  if (data?.type !== "styleState") return;
  const newReset = data.state.reset !== state().reset;
  document.documentElement.lang = data.state.language;
  setState(data.state);
  if (!data.state.busy && newReset && pendingRowFocus) {
    focusRow(pendingRowFocus);
    pendingRowFocus = null;
  }
  if (!data.state.busy && draft() && draft()?.reset !== data.state.reset) edit(null);
});

function Swatch(props: { value: string | null }) {
  return <Show when={isRgb(props.value)}>
    <svg class="swatch" viewBox="0 0 16 16" preserveAspectRatio="none" aria-hidden="true"><rect width="16" height="16" fill={props.value ?? ""}/></svg>
  </Show>;
}
function LockIcon() {
  return <svg class="lock" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor">
    <rect x="4" y="7" width="8" height="6" rx="1"/><path d="M6 7V5a2 2 0 0 1 4 0v2"/>
  </svg>;
}
function App() {
  const [selected, select] = createSignal<string | null>(null);
  const active = createMemo(() => state().rows.find(row => styleTarget(row).itemId === draft()?.itemId));
  const selection = createMemo(() => active() ?? state().rows.find(row => row.name === selected()));
  const value = () => draft()?.value ?? "";
  const notice = () => t(...notices[state().notice]);
  const locked = () => state().busy || state().stale;
  const kindLabel = (kind: string) => kind === "color" ? t("Цвет", "Color") : kind === "font" ? t("Шрифт", "Font") : t("Другое", "Other");
  const hsv = () => draft()?.hsv ?? rgbToHsv(parseHex(active()?.value ?? "") ?? [0, 0, 0]);
  const channels = (): [string, string, string] => draft()?.channels ?? hsvToRgb(hsv()).map(String) as [string, string, string];
  const invalidHex = () => !isRgb(value());
  const invalidChannels = () => !parseChannels(channels());
  const invalid = () => active()?.fontHeight ? !fontPoints(value()) : invalidHex() || invalidChannels();
  const changed = () => {
    const row = active();
    return !!row && (invalid() || (row.fontHeight ? fontPoints(row.fontHeight.value) !== fontPoints(value()) : !sameRgb(row.value, value())));
  };
  const points = (value: string) => t(value.replace(".", ",") + " пт", value + " pt");
  const labels = createMemo(() => styleRowLabels(state().rows, state().language));
  const rowName = (row: StyleRow) => labels().get(row.name) ?? row.name;
  const palette = createMemo(() => {
    const current = active();
    const seen = new Set(current?.value ? [current.value.toUpperCase()] : []);
    const choices: { row: StyleRow; value: string }[] = [];
    for (const row of state().rows) {
      if (!isRgb(row.value) || row.kind !== "color") continue;
      const value = row.value.toUpperCase();
      if (seen.has(value)) continue;
      seen.add(value);
      choices.push({ row, value });
      if (choices.length === 6) break;
    }
    return choices;
  });
  function setValue(value: string) {
    const current = draft();
    if (!current) return;
    const rgb = parseHex(value), coordinates = hsv();
    edit({ itemId: current.itemId, reset: current.reset, value, hsv: rgb ? rgbToHsv(rgb, coordinates) : coordinates });
  }
  function setColor(coordinates: Hsv) {
    const current = draft();
    if (current) edit({ itemId: current.itemId, reset: current.reset, value: toHex(hsvToRgb(coordinates)), hsv: coordinates });
  }
  function setChannel(index: number, value: string) {
    const current = draft();
    if (!current) return;
    const next = [...channels()] as [string, string, string];
    next[index] = value;
    const rgb = parseChannels(next);
    if (rgb) edit({ itemId: current.itemId, reset: current.reset, value: toHex(rgb), hsv: rgbToHsv(rgb, hsv()) });
    else edit({ ...current, channels: next });
  }
  const cancel = () => {
    const name = active()?.name;
    if (name) { pendingRowFocus = name; focusRow(name); }
    edit(null); send("cancel");
  };
  function choose(row: StyleRow) {
    if (locked() || changed()) return;
    select(row.name);
    if (active()?.name === row.name) { edit(null); return; }
    const target = styleTarget(row);
    if (!target.writable || !target.itemId || !target.value) { edit(null); return; }
    edit({ itemId: target.itemId, value: row.fontHeight ? t(target.value.replace(".", ","), target.value) : target.value,
      reset: state().reset, ...(row.fontHeight ? {} : { hsv: rgbToHsv(parseHex(row.value ?? "") ?? [0, 0, 0]) }) });
    requestAnimationFrame(() => {
      const input = document.querySelector<HTMLInputElement>(row.fontHeight ? "#style-font-size" : "#style-hex");
      input?.focus(); input?.select();
    });
  }
  return <article class="style-pane" aria-busy={state().busy ? "true" : "false"}>
    <header class="heading">
      <div class="identity"><span class="overline">{t("Стиль расширения", "Extension style")}</span><h1 title={state().technicalName}>{state().name || t("Стиль", "Style")}</h1></div>
      <button class="secondary" type="button" disabled={state().busy || (changed() && !state().stale)}
        onClick={() => { edit(null); select(null); send("refresh"); }}>{t("Обновить", "Refresh")}</button>
    </header>
    <Show when={state().rows.length > 0}>
      <section class="elements" aria-labelledby="style-elements">
        <h2 id="style-elements" class="section-title">{t("Переопределения", "Overrides")} <span>{state().rows.length}</span></h2>
        <ul class="row-list"><For each={state().rows}>{row =>
          <li class={active()?.name === row.name ? "expanded-row" : undefined}>
            <button type="button" class={styleTarget(row).writable ? "row-button row-action" : "row-button"}
              data-row={row.name} title={row.name}
              aria-pressed={!styleTarget(row).writable ? selection()?.name === row.name ? "true" : "false" : undefined}
              aria-expanded={styleTarget(row).writable ? active()?.name === row.name ? "true" : "false" : undefined}
              aria-controls={active()?.name === row.name ? "style-picker" : undefined}
              aria-describedby={!row.fontHeight && active()?.name === row.name ? "style-color-change" : undefined}
              aria-disabled={locked() || changed() ? "true" : "false"}
              aria-label={styleTarget(row).writable ? `${row.fontHeight ? t("Изменить размер шрифта", "Edit font size") : t("Изменить цвет", "Edit color")}: ${rowName(row)}` : `${rowName(row)}, ${kindLabel(row.kind)}, ${t("Только просмотр", "Read-only")}`}
              onClick={() => choose(row)}>
              <span class="row-kind">{kindLabel(row.kind)}</span>
              <span class="row-name">{rowName(row)}</span>
              <span class="row-swatch" aria-hidden="true"><Swatch value={row.value}/></span>
              <code class="row-hex" aria-hidden={row.value || row.fontHeight ? undefined : "true"}>{row.fontHeight ? points(row.fontHeight.value) : row.value}</code>
              <span class="row-lock" aria-hidden="true"><Show when={!styleTarget(row).writable}><LockIcon/></Show></span>
              <Show when={!row.fontHeight && active()?.name === row.name}>
                <span class="row-draft" title={t("Новый цвет", "New color")} aria-hidden="true">
                  <span class="draft-arrow">→</span><Swatch value={invalid() ? null : value()}/><code>{invalid() ? "—" : value()}</code>
                </span>
                <span class="sr-only" id="style-color-change">
                  {t(`Текущий цвет ${row.value}; новый цвет ${invalid() ? "не задан" : value()}`, `Current color ${row.value}; new color ${invalid() ? "not set" : value()}`)}
                </span>
              </Show>
            </button>
            <Show when={selection()?.name === row.name && !styleTarget(row).writable}>
              <section class="inspector readonly-info">
                <h2 title={row.name}>{rowName(row)}</h2>
                <span class="entry-status"><LockIcon/>{t("Только просмотр", "Read-only")}</span>
                <Show when={row.value || row.fontHeight}><code>{row.fontHeight ? points(row.fontHeight.value) : row.value}</code></Show>
              </section>
            </Show>
            <Show when={row.fontHeight && active()?.name === row.name}>
              <form id="style-picker" class="font-draft" aria-label={t("Размер шрифта", "Font size")} onSubmit={event => {
                event.preventDefault();
                if (!locked() && !invalid() && changed() && row.fontHeight) send("commit", { itemId: row.fontHeight.itemId, value: value() });
              }} onKeyDown={event => { if (event.key === "Escape" && !state().busy) { event.preventDefault(); cancel(); } }}>
                <div class="font-field">
                  <label for="style-font-size">{t("Новый размер", "New size")}</label>
                  <input id="style-font-size" type="text" inputmode="decimal" maxlength={4} value={value()}
                    aria-invalid={invalid() ? "true" : "false"} disabled={locked()}
                    onInput={event => { const old = draft(); if (old) edit({ ...old, value: event.currentTarget.value }); }}/>
                  <span>{t("пт", "pt")}</span>
                </div>
                <Show when={invalid()}><p class="validation" role="status">{t("От 1 до 72 пт, до одного десятичного знака.", "1–72 pt, up to one decimal place.")}</p></Show>
                <div class="actions">
                  <button class="primary" type="submit" disabled={locked() || invalid() || !changed()}>{t("Применить", "Apply")}</button>
                  <button type="button" class="secondary" disabled={state().busy} onClick={cancel}>{t("Отменить", "Cancel")}</button>
                </div>
              </form>
            </Show>
            <Show when={!row.fontHeight && active()?.name === row.name}>
              <form id="style-picker" class="draft" aria-label={t("Палитра цвета", "Color picker")} onSubmit={event => {
                event.preventDefault();
                if (locked() || invalid() || !changed() || !row.itemId) return;
                send("commit", { itemId: row.itemId, value: value() });
              }} onKeyDown={event => { if (event.key === "Escape" && !state().busy) { event.preventDefault(); cancel(); } }}>
                <ColorPalette color={hsv()} disabled={locked()} onColor={setColor} labels={{
                  plane: t("Насыщенность и яркость. Стрелки вправо и влево меняют насыщенность, вверх и вниз — яркость.", "Saturation and brightness. Left and right change saturation; up and down change brightness."),
                  planeValue: (s, v) => t(`Насыщенность ${s}%, яркость ${v}%`, `Saturation ${s}%, brightness ${v}%`),
                  hue: t("Цветовой тон", "Hue"),
                }}/>
                <div class="picker-inputs">
                  <div class="picker-fields">
                    <label class="picker-caption" for="style-hex">HEX</label>
                    <input id="style-hex" type="text" spellcheck={false} aria-invalid={invalidHex() ? "true" : "false"} maxlength={7} value={value()}
                      disabled={locked()} placeholder="#RRGGBB" onInput={event => setValue(event.currentTarget.value)}/>
                    <span class="picker-caption" aria-hidden="true">RGB</span>
                    <div class="rgb-inputs" role="group" aria-label="RGB"><For each={[
                      ["R", "Красный", "Red"], ["G", "Зелёный", "Green"], ["B", "Синий", "Blue"],
                    ] as const}>{([channel, ru, en], i) =>
                      <label title={t(ru, en)}><span aria-hidden="true">{channel}</span><input type="text" inputmode="numeric" maxlength={3}
                        aria-label={t(ru, en)} value={channels()[i()]}
                        aria-invalid={/^[0-9]{1,3}$/.test(channels()[i()]!) && Number(channels()[i()]) <= 255 ? "false" : "true"}
                        disabled={locked()} onInput={event => setChannel(i(), event.currentTarget.value)}/></label>
                    }</For></div>
                    <Show when={invalid()}><span class="validation" role="status">{invalidHex() ? t("Формат: #RRGGBB", "Format: #RRGGBB") : t("Введите значения RGB от 0 до 255.", "Enter RGB values from 0 to 255.")}</span></Show>
                    <Show when={palette().length > 0}>
                      <span class="picker-caption">{t("Цвета стиля", "Style colors")}</span>
                      <div class="reuse-swatches" role="group" aria-label={t("Цвета из этого стиля", "Colors from this style")}>
                        <For each={palette()}>{item =>
                          <button type="button" class="reuse-color" aria-pressed={!invalid() && sameRgb(item.value, value()) ? "true" : "false"} disabled={locked()}
                            title={t(`Взять цвет из ${rowName(item.row)} · ${item.value}`, `Use color from ${rowName(item.row)} · ${item.value}`)}
                            aria-label={t(`Цвет ${item.value} из ${rowName(item.row)}`, `Color ${item.value} from ${rowName(item.row)}`)}
                            onClick={() => setValue(item.value)}><Swatch value={item.value}/></button>
                        }</For>
                      </div>
                    </Show>
                  </div>
                  <div class="actions">
                    <button class="primary" type="submit" disabled={locked() || invalid() || !changed()}>{t("Применить", "Apply")}</button>
                    <button type="button" class="secondary" disabled={state().busy} onClick={cancel}>{t("Отменить", "Cancel")}</button>
                  </div>
                </div>
              </form>
            </Show>
          </li>
        }</For></ul>
      </section>
    </Show>
    <Show when={notice()}><p class="notice" role="status">{notice()}</p></Show>
  </article>;
}
const root = document.getElementById("root");
if (root) { render(() => <App/>, root); send("ready"); }
