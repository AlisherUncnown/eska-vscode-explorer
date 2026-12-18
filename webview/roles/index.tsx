import { createEffect, createMemo, createSignal, createStore, reconcile, For, Show } from "solid-js";
import { render } from "@solidjs/web";
import { permissions, additionalPermissions, ordinaryRoleRightLabel } from "../../src/role-right-labels.js";
import { filterNavigation, indexNavigation } from "./navigator.js";
import { limitRolePage } from "../../src/role-table-page.js";
import { RestrictionsDetail } from "./restrictions.jsx";
import type { RestrictionsState } from "../../src/role-restrictions-read.js";
import "./style.css";

declare function acquireVsCodeApi(): { postMessage: (message: unknown) => void };
type Identity = { id: string; name: string; kind?: string };
type Change = { name: string; enabled: boolean };
type Right = Change & { declared?: boolean; editable: boolean; restricted: boolean; category?: string; caption?: Record<State["language"], string> };
type Row = Identity & { writable: boolean; rights: Right[] };
type State = { language: "ru-RU" | "en-US"; revision: number; mode: "role" | "object"; anchor: string; focus: string;
  rows: Row[]; unavailable: string[]; busy: boolean; query: string; offset: number; total: number; pageSize: number; notice: string;
  related?: boolean; relationsAvailable?: boolean; relationStatus?: "loading" | "partial" | "stale" | "failed" | "";
  restrictions?: RestrictionsState | null; restrictionsAvailable?: boolean; configurationAvailable?: boolean; configurationMode?: boolean; needsRefresh: boolean; draft: Change[]; review: null | { paths: string[]; changes: Change[] } };
const interactive = new Set<string>(["View", "InteractiveInsert", "Edit", "InteractiveDelete", ...additionalPermissions.map(([name]) => name).filter(name => name.startsWith("Interactive"))]);
const api = acquireVsCodeApi();
const [model, setState] = createStore<State>({
  language: document.documentElement.lang === "ru-RU" ? "ru-RU" : "en-US", revision: 0, mode: "object", anchor: "", focus: "",
  rows: [], unavailable: [], busy: true, query: "", offset: 0, total: 0, pageSize: 8, notice: "", needsRefresh: false, draft: [], review: null,
});
const state = () => model;
const aria = (value: boolean) => value ? "true" : "false";
const [objects, setObjects] = createSignal<Identity[]>([]);
const [roles, setRoles] = createSignal<Identity[]>([]);
const [nav, setNav] = createSignal("");
const [navLimit, setNavLimit] = createSignal(80);
const [query, setQuery] = createSignal("");
const [group, setGroup] = createSignal("all");
const [selected, setSelected] = createSignal("");
const t = (ru: string, en: string) => state().language === "ru-RU" ? ru : en;
const declaration = (right: Right) => right.declared === false
  ? t("Нет явной записи", "No explicit declaration") : right.declared === undefined
    ? t("Состояние записи неизвестно", "Declaration state unknown")
    : right.enabled ? t("Явно включено", "Explicitly enabled") : t("Явно выключено", "Explicitly disabled");
const mark = (right: Right, draft?: boolean) => draft === undefined && right.declared !== true
  ? right.declared === false ? "·" : "?" : (draft ?? right.enabled) ? "✓" : "−";
const description = (right: Right, draft?: boolean) => declaration(right)
  + (right.restricted ? " · RLS" : "")
  + (draft === undefined ? "" : ` · ${t("Черновик", "Draft")}: ${draft ? t("Включить", "Enable") : t("Выключить", "Disable")}`);
const send = (type: string, args: Record<string, unknown> = {}) => api.postMessage({ type, revision: state().revision, ...args });
const label = (name: string) => {
  if (state().configurationMode) {
    const right = state().rows[0]?.rights.find(item => item.name === name);
    if (right) return right.caption?.[state().language] ?? name;
  }
  return ordinaryRoleRightLabel(name, state().language);
};
const caption = ({ id, name, kind }: Identity) => {
  if (kind === "CommonCommand") return t("Общая команда.", "Common command.") + name;
  if (kind === "ExternalDataSource") return t("Внешний источник данных.", "External data source.") + name;
  if (kind === "Constant") return t("Константа.", "Constant.") + name;
  if (kind === "CommonForm") return t("Общая форма.", "Common form.") + name;
  if (kind === "BusinessProcess") return t("Бизнес-процесс.", "Business process.") + name;
  if (kind === "Task") return t("Задача.", "Task.") + name;
  if (kind === "ChartOfCharacteristicTypes") return t("План видов характеристик.", "Chart of characteristic types.") + name;
  if (kind === "ExchangePlan") return t("План обмена.", "Exchange plan.") + name;
  if (kind === "DocumentJournal") return t("Журнал документов.", "Document journal.") + name;
  if (kind === "ChartOfAccounts") return t("План счетов.", "Chart of accounts.") + name;
  if (kind === "ChartOfCalculationTypes") return t("План видов расчёта.", "Chart of calculation types.") + name;
  if (kind === "AccountingRegister") return t("Регистр бухгалтерии.", "Accounting register.") + name;
  if (kind === "CalculationRegister") return t("Регистр расчёта.", "Calculation register.") + name;
  if (kind === "Subsystem") return t("Подсистема.", "Subsystem.") + name;
  if (kind === "Report") return t("Отчёт.", "Report.") + name;
  if (kind === "DataProcessor") return t("Обработка.", "Data processor.") + name;
  if (kind === "AccumulationRegister") return t("Регистр накопления.", "Accumulation register.") + name;
  if (kind === "InformationRegister") return t("Регистр сведений.", "Information register.") + name;
  if (id.startsWith("catalog:")) return t("Справочник.", "Catalog.") + name;
  if (id.startsWith("document:")) return t("Документ.", "Document.") + name;
  return name;
};
window.addEventListener("message", event => {
  const data = event.data as State & { type?: string; objects?: Identity[]; roles?: Identity[] };
  if (!data || data.type !== "roleState" || !Array.isArray(data.rows)) return;
  if (data.objects) setObjects(data.objects);
  if (data.roles) setRoles(data.roles);
  if (data.mode !== state().mode) { setNav(""); setNavLimit(80); setSelected(""); }
  if (data.anchor !== state().anchor || data.configurationMode !== state().configurationMode) { setSelected(""); setQuery(data.query); }
  const { type: _type, objects: _objects, roles: _roles, rows, ...next } = data;
  setState(draft => { reconcile(rows, "id")(draft.rows); Object.assign(draft, next); });
});

function App() {
  const mode = () => state().mode;
  const left = () => mode() === "object" ? objects() : roles();
  const active = createMemo(() => left().find(x => x.id === state().anchor));
  const term = createMemo(() => nav().trim().toLocaleLowerCase(state().language));
  const searching = createMemo(() => term().length > 0);
  const navigationIndex = createMemo(() => searching() ? indexNavigation(left(), caption, state().language) : []);
  const candidates = createMemo(() => {
    const text = term(), limit = navLimit();
    return text ? filterNavigation(navigationIndex(), text, limit) : left().slice(0, limit + 1);
  });
  const focused = createMemo(() => state().rows.find(row => row.id === state().focus));
  const inspected = createMemo(() => focused()?.rights.find(r => r.name === selected()));
  const columns = createMemo(() => {
    const list: string[] = permissions.map(column => column[0]);
    const handled = new Set(list);
    const extra = new Set<string>();
    for (const row of state().rows) for (const r of row.rights) if (!handled.has(r.name)) extra.add(r.name);
    list.push(...[...extra].sort());
    return list.filter(name => group() === "all" || interactive.has(name) === (group() === "interactive"));
  });
  const draft = createMemo(() => new Map(state().draft.map(change => [change.name, change.enabled])));
  const waiting = () => state().busy || state().needsRefresh;
  const [table, setTable] = createSignal<HTMLDivElement>();
  // Measure the scroll viewport, not rendered row count. The footer reservation is stable
  // whether the current result spans one page or many.
  createEffect(() => ({ element: table(), blocked: waiting() || state().draft.length > 0 || state().configurationMode }), ({ element, blocked }) => {
    if (!element || blocked) return;
    let timer: ReturnType<typeof setTimeout>;
    const sync = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (waiting() || state().draft.length || state().configurationMode || !element.isConnected) return;
        const header = element.querySelector("thead")?.getBoundingClientRect().height ?? 82;
        const footer = element.closest(".matrix")?.querySelector(".pagination")?.getBoundingClientRect().height ?? 0;
        const row = element.querySelector("tbody tr")?.getBoundingClientRect().height ?? 35;
        const desired = limitRolePage((element.clientHeight + (footer ? footer + 8 : 0) - 36 - header) / Math.max(35, row));
        if (desired !== state().pageSize) send("pageSize", { size: desired });
      }, 110);
    };
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    sync();
    return () => { clearTimeout(timer); observer.disconnect(); };
  });
  const unlocked = (row: Row, right: Right) => row.writable && right.editable && !right.restricted;
  const refreshLabel = () => t("Обновить", "Refresh");
  const heading = () => t("Роли и права", "Roles and Permissions");
  return <>
    <header class="titlebar">
      <div><h1>{heading()}</h1><p>{t("Записи выгрузки Designer XML. Не показывает итоговый доступ пользователя.", "Declarations from Designer XML. Does not calculate effective user access.")}</p></div>
      <button type="button" class="refresh-icon" aria-label={refreshLabel()} title={refreshLabel()} disabled={state().busy} onClick={() => send("refresh")}/>
    </header>
    <div class={state().configurationMode ? "workspace configuration-rights" : "workspace"}>
      <aside class="navigator" aria-label={t("Навигатор", "Navigator")}>
        <div class="segmented" aria-label={t("Разрез прав", "Permission perspective")}>
          <button type="button" aria-pressed={aria(mode() === "object")} disabled={waiting()} onClick={() => send("mode", { mode: "object" })}>{t("По объектам", "By object")}</button>
          <button type="button" aria-pressed={aria(mode() === "role")} disabled={waiting()} onClick={() => send("mode", { mode: "role" })}>{t("По ролям", "By role")}</button>
        </div>
        <input aria-label={t("Поиск по навигатору", "Search navigation")} placeholder={mode() === "object" ? t("Найти объект", "Find object") : t("Найти роль", "Find role")}
          type="search" value={nav()} onInput={e => { setNav(e.currentTarget.value); setNavLimit(80); }} />
        <div class="nav-list">
          <For each={candidates().slice(0, navLimit())}>{entry =>
            <button type="button" aria-current={state().anchor === entry.id ? "true" : undefined} aria-disabled={waiting() ? "true" : undefined}
              title={caption(entry)} class={state().anchor === entry.id ? "current" : ""} onClick={() => { if (!waiting()) send("select", { id: entry.id }); }}>{caption(entry)}</button>
          }</For>
          <Show when={candidates().length > navLimit()}><button type="button" onClick={() => setNavLimit(n => n + 80)}>{t("Показать ещё", "Show more")}</button></Show>
        </div>
      </aside>

      <section class="matrix">
        <h2>{active() ? caption(active()!) : heading()}</h2>
        <div class="section-tab">
          <Show when={mode() === "role" && state().configurationAvailable} fallback={t("Права", "Permissions")}>
            <button type="button" class="scope-button" aria-pressed={aria(!state().configurationMode)} disabled={waiting()}
              onClick={() => { if (state().configurationMode) send("configuration"); }}>{t("Объекты", "Objects")}</button>
            <button type="button" class="scope-button" aria-pressed={aria(!!state().configurationMode)} disabled={waiting()}
              onClick={() => { if (!state().configurationMode) send("configuration"); }}>{t("Вся конфигурация", "Configuration-wide")}</button>
          </Show>
        </div>
        <Show when={state().configurationMode} fallback={<>
        <div class="filters">
          <form onSubmit={e => { e.preventDefault(); send("search", { query: query().trim() }); }}>
            <input aria-label={t("Найти в таблице", "Search the table")} placeholder={t("Найти в таблице", "Search the table")} type="search" maxlength={128}
              value={query()} onInput={e => setQuery(e.currentTarget.value)} />
            <button disabled={waiting()} type="submit">{t("Найти", "Find")}</button>
          </form>
          <label class="related-filter" title={state().relationsAvailable
            ? t("Прямые записи в выгрузке роли, включая выключенные и записи с RLS. Не показывает итоговый доступ.", "Direct role declarations, including explicit false and RLS. Does not calculate effective access.")
            : t("Требуется более новый ESKA. Показаны все пары.", "Requires a newer ESKA. All pairs are shown.")}>
            <input type="checkbox" checked={!!state().related} disabled={waiting() || state().draft.length > 0 || !state().relationsAvailable}
              onChange={event => send("related", { enabled: event.currentTarget.checked })}/>
            {t("Только связанные", "Related only")}
          </label>
          <select aria-label={t("Группа прав", "Permission group")} value={group()} onChange={e => setGroup(e.currentTarget.value)}>
            <option value="all">{t("Все права", "All permissions")}</option>
            <option value="basic">{t("Основные", "Basic")}</option>
            <option value="interactive">{t("Интерактивные", "Interactive")}</option>
          </select>
        </div>
        <Show when={state().relationStatus === "loading"}><p class="relation-status relation-loading" role="status">
          <span class="eska-progress-surface" aria-busy="true" aria-hidden="true"/>
          {mode() === "object" ? t("Ищу связанные роли…", "Finding related roles…") : t("Ищу связанные объекты…", "Finding related objects…")}
        </p></Show>
        <Show when={state().relationStatus && state().relationStatus !== "loading"}><p class="relation-status" role="status">{state().relationStatus === "partial"
          ? t("Часть связей не прочитана. Сними фильтр, чтобы увидеть все пары.", "Some links could not be read. Clear the filter to see all pairs.")
          : state().relationStatus === "stale" ? t("Данные связей могли измениться. Обнови список.", "Link data may have changed. Refresh the list.")
          : t("Не удалось прочитать связи. Сними фильтр, чтобы увидеть все пары.", "Could not read links. Clear the filter to see all pairs.")}</p></Show>
        <div ref={setTable} class="table-scroll" tabindex="0" aria-busy={aria(state().busy)} aria-label={t("Матрица прав", "Permission matrix")}>
          <table>
            <thead><tr><th scope="col">{mode() === "object" ? t("Роль", "Role") : t("Объект", "Object")}</th>
              <For each={columns()}>{name => <th scope="col">{label(name)}</th>}</For></tr></thead>
            <tbody hidden={state().relationStatus === "loading"}><For each={state().rows}>{row =>
              <tr data-permission-row={row.id} class={row.id === state().focus ? "focused" : ""}>
                <th scope="row"><button title={caption(row)} disabled={waiting()} onClick={() => { setSelected(""); send("focus", { id: row.id }); }}>{caption(row)}</button></th>
                <For each={columns()}>{name => {
                  const right = () => row.rights.find(item => item.name === name);
                  const changed = () => row.id === state().focus && draft().has(name);
                  const granted = () => changed() ? draft().get(name) : right()?.enabled;
                  const title = (r: Right) => `${caption(row)} · ${label(name)} · ${description(r, changed() ? draft().get(name) : undefined)}`;
                  return <td><Show when={right()} fallback={<span class="missing" title={t("Нет сведений", "No value")}>·</span>}>{r =>
                    <button class={["permission", changed() ? "changed" : "", granted() ? "granted" : "", unlocked(row, r()) ? "" : "locked"].join(" ")}
                      type="button" data-permission={name} aria-label={title(r())} title={title(r())} aria-pressed={aria(!!granted())} disabled={waiting()}
                      onClick={() => {
                        setSelected(name);
                        send(unlocked(row, r()) ? "toggle" : "focus", { id: row.id, name });
                      }}><span class="permission-mark" aria-hidden="true">{mark(r(), changed() ? draft().get(name) : undefined)}</span><Show when={r().restricted}><span class="rls" aria-hidden="true">RLS</span></Show></button>
                  }</Show></td>;
                }}</For>
              </tr>
            }</For></tbody>
          </table>
        </div>
        </>}>
          <Show when={state().rows[0]}>{row =>
            <div class="config-groups"><For each={[
              ["administration", "Администрирование", "Administration"],
              ["clients", "Клиенты", "Clients"], ["interaction", "Взаимодействие", "Interaction"],
              ["", "Другие записи", "Other declarations"],
            ] as const}>{([category, ru, en]) =>
              <Show when={row().rights.filter(right => right.category === category || (!category && !["administration","clients","interaction"].includes(right.category ?? "")))}>{items =>
                <Show when={items().length}><section class="config-group">
                  <h3>{t(ru,en)}</h3>
                  <For each={items()}>{right => {
                    const granted = () => draft().get(right.name) ?? right.enabled;
                    const title = () => `${label(right.name)} · ${description(right, draft().get(right.name))}`;
                    return <button type="button" class={["permission config-right", granted() ? "granted" : "", draft().has(right.name) ? "changed" : "", unlocked(row(), right) ? "" : "locked"].join(" ")}
                      aria-pressed={aria(granted())} aria-label={title()} title={title()} disabled={waiting()} data-permission={right.name}
                      onClick={() => { setSelected(right.name); if (unlocked(row(), right)) send("toggle", { id: row().id, name: right.name }); }}>
                      <span class="permission-mark" aria-hidden="true">{mark(right, draft().get(right.name))}</span>
                      <span>{label(right.name)}</span><Show when={!unlocked(row(), right)}><small>{t("Только чтение", "Read-only")}</small></Show>
                    </button>;
                  }}</For>
                </section></Show>
              }</Show>
            }</For></div>
          }</Show>
        </Show>
        <Show when={state().busy && state().relationStatus !== "loading"}><p class="muted" role="status">{t("Загружаю права…", "Loading permissions…")}</p></Show>
        <Show when={!state().busy && !state().rows.length && !state().relationStatus}><p class="muted">{t("Нет записей для текущего выбора.", "No entries for the current selection.")}</p></Show>
        <Show when={state().unavailable.length}><p class="muted">{t("Не прочитаны: ", "Not read: ")}{state().unavailable.join(", ")}</p></Show>
        <Show when={state().total > state().pageSize}>
          <nav class="pagination" aria-label={t("Страницы таблицы", "Table pages")}>
            <button disabled={waiting() || state().offset === 0} onClick={() => send("page", { delta: -1 })}>{t("Назад", "Previous")}</button>
            <span>{state().offset + 1}–{Math.min(state().offset + state().pageSize, state().total)} / {state().total}</span>
            <button disabled={waiting() || state().offset + state().pageSize >= state().total} onClick={() => send("page", { delta: 1 })}>{t("Дальше", "Next")}</button>
          </nav>
        </Show>
      </section>

      <aside class="inspector" aria-label={t("Инспектор права и черновик", "Permission inspector and draft")}>
        <h2>{selected() ? label(selected()) : t("Сведения о праве", "Permission details")}</h2>
        <Show when={focused()} keyed>{row =>
          <>
            <div class="pair-name">{caption(row)}</div>
            <div class="muted">{active() ? caption(active()!) : ""}</div>
            <Show when={inspected()} keyed fallback={<p class="muted">{t("Выбери ячейку, чтобы увидеть сведения.", "Choose a cell to inspect the declaration.")}</p>}>{right =>
              <dl><dt>{state().configurationMode ? t("Состояние", "State") : t("В выгрузке", "In the export")}</dt><dd>{declaration(right)}</dd>
                <dt>RLS</dt><dd>{right.restricted ? t("Есть ограничения", "Restricted") : right.declared === true ? t("Без условия", "No condition") : "—"}</dd>
                <dt>{t("Правка", "Editing")}</dt><dd>{unlocked(row, right) ? t("Доступна", "Available") : t("Только чтение", "Read-only")}</dd>
              </dl>
            }</Show>
          </>
        }</Show>
        <Show when={state().restrictionsAvailable}>
          <RestrictionsDetail state={state().restrictions ?? null} busy={waiting()} t={t} label={label}
            declaration={name => {
              const right = focused()?.rights.find(item => item.name === name);
              return right ? declaration(right) : t("Состояние записи неизвестно", "Declaration state unknown");
            }}
            toggle={() => send(state().restrictions ? "hideRestrictions" : "showRestrictions")}/>
        </Show>
        <div class="draft">
          <h2>{t("Черновик", "Draft")} <span class="count">{state().draft.length}</span></h2>
          <Show when={state().draft.length > 0} fallback={<p class="muted">{t("Нет подготовленных изменений.", "No pending changes.")}</p>}>
            <ul><For each={state().draft}>{item =>
              <li><div>{label(item.name)}<small>{item.enabled ? t("Предоставить", "Grant") : t("Снять", "Remove")}</small></div>
                <button title={t("Убрать из черновика", "Remove from draft")} aria-label={t("Убрать из черновика", "Remove from draft") + ": " + label(item.name)}
                  disabled={waiting() || !!state().review} onClick={() => send("toggle", { id: state().focus, name: item.name })}>×</button></li>
            }</For></ul>
            <Show when={state().review} keyed fallback={<button class="primary" data-action="preview" disabled={waiting()} onClick={() => send("preview")}>{t("Проверить правки", "Review changes")}</button>}>{review =>
              <section class="review">
                <h3>{t("Готово к записи", "Ready to write")}</h3>
                <ul><For each={review.paths}>{path => <li><code>{path}</code></li>}</For></ul>
                <p>{t("Запишутся только перечисленные права выбранной роли.", "Only the reviewed permissions for the selected role will be written.")}</p>
                <button class="primary" data-action="apply" disabled={waiting()} onClick={() => send("apply")}>{t("Применить", "Apply")}</button>
                <button disabled={waiting()} onClick={() => send("cancelReview")}>{t("Отмена", "Cancel")}</button>
              </section>
            }</Show>
            <button disabled={state().busy} onClick={() => send("reset")}>{t("Сбросить", "Reset")}</button>
          </Show>
        </div>
        <Show when={state().notice}><p class="notice" role="status">{state().notice}</p></Show>
      </aside>
    </div>
  </>;
}

const root = document.getElementById("root");
if (root) { render(() => <App />, root); send("ready"); }
