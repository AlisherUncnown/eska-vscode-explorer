import { For, Show, createMemo, createSignal, onCleanup, snapshot } from 'solid-js';
import { Preview } from './Preview.jsx';
import { controller } from './controller.js';
import { comparisonController } from './comparison-controller.mjs';
import { compareForms, comparisonSides, type ComparisonMessage, type ComparisonMode, type ComparisonPayload,
  type ComparisonScroll, type ComparisonState, type FormChange, type FormChangeMark } from '../../src/form-preview/scm-comparison.js';
import type { FormNode } from '../../src/form-preview/protocol.js';
import type { createInputBorderPaintQueue } from './NativeInputBorder.jsx';
import type { createNativeTextRuntime } from './native-text.js';
import { caption, key, property, text } from './model.mjs';
import { localizedEntries } from '../../resources/properties/model.mjs';
import { createKeyedSelection } from './keyed-selection.js';

const aria = (value: boolean) => value ? 'true' : 'false';
const paths: Record<FormChangeMark,string> = {'+':'M 3 6 H 9 M 6 3 V 9','−':'M 3 6 H 9','~':'M 3 8 L 8 3 L 9 4 L 4 9 H 3 Z','↗':'M 3 9 L 9 3 M 5 3 H 9 V 7'};

interface Props {
  payload: ComparisonPayload;
  xml: () => void;
  post: (message: ComparisonMessage) => void;
  renderZoom: (value: number) => void;
  nativeText: ReturnType<typeof createNativeTextRuntime>;
  scheduleInputBorderPaint: ReturnType<typeof createInputBorderPaintQueue>;
}

function ChangeIcon({mark}: {mark: FormChangeMark}) {
  return <svg class="scm-form-change-icon" data-scm-icon={mark} width="14" height="14" viewBox="0 0 12 12" aria-hidden="true">
    <path d={paths[mark]} fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>;
}

export function ScmFormDiff({payload, xml, post, renderZoom, nativeText, scheduleInputBorderPaint}: Props) {
  const ru = payload.locale.startsWith('ru');
  const labels = ru ? ['Было', 'Стало', 'Рядом', 'Изменения', 'Свойство'] : ['Before', 'After', 'Side by side', 'Changes', 'Property'];
  const status = ru ? {'+':'Добавлено','−':'Удалено','~':'Изменено','↗':'Перенесено'} : {'+':'Added','−':'Removed','~':'Changed','↗':'Moved'};
  const sectionName = ru ? {attributes:'Реквизиты',commands:'Команды',parameters:'Параметры'} : {attributes:'Attributes',commands:'Commands',parameters:'Parameters'};
  const zooms = [75, 90, 100, 110, 125, 150];
  const initialMode: ComparisonMode = payload.after ? 1 : 0;
  const [mode, setMode] = createSignal<ComparisonMode>(initialMode);
  const [selected, setSelected] = createSignal<FormChange>();
  const selectedLine = createKeyedSelection();
  const selectedSide = [createKeyedSelection(), createKeyedSelection()] as const;
  function selectChange(row?: FormChange) {
    setSelected(row);
    selectedLine.set(row?.key);
    selectedSide[0].set(row?.before ? key(row.before) : undefined);
    selectedSide[1].set(row?.after ? key(row.after) : undefined);
  }
  const [markers, setMarkers] = createSignal(true);
  const [zoom, setZoom] = createSignal(100);
  const [notice, setNotice] = createSignal('');
  const [folded, setFolded] = createSignal<Record<string,boolean>>({});
  const [listWidth, setListWidth] = createSignal(256);
  const [inspectionHeight, setInspectionHeight] = createSignal(176);
  const rows = compareForms(payload.before, payload.after);
  const byIdentity = [new Map<string,FormChange>(), new Map<string,FormChange>()] as const;
  for (const row of rows) {
    if (row.before) byIdentity[0].set(key(row.before),row);
    if (row.after) byIdentity[1].set(key(row.after),row);
  }
  const byRow = new Map(rows.map(row => [row.key,row]));
  function subtreeParent(row: FormChange) {
    const parent = row.parent === undefined ? undefined : byRow.get(row.parent);
    return parent && (row.mark === '+' || row.mark === '−') && parent.mark === row.mark ? parent : undefined;
  }
  const descendants = new Map<string,number>();
  for (const row of rows) {
    for (let parent = subtreeParent(row); parent; parent = subtreeParent(parent))
      descendants.set(parent.key, (descendants.get(parent.key) ?? 0) + 1);
  }
  const groups = createMemo(() => {
    const result = new Map<string,FormChange[]>();
    for (const row of rows) {
      let parent = subtreeParent(row), top = row, hidden = false;
      while (parent) {
        if (!folded()[parent.key]) { hidden = true; break; }
        top = parent; parent = subtreeParent(parent);
      }
      if (hidden) continue;
      const path = top.newPath.length ? top.newPath : top.oldPath;
      const name = top.section ? sectionName[top.section] : path.slice(1,-1).join(' / ') || (ru ? 'Форма' : 'Form');
      const group = result.get(name) ?? [];
      group.push(row);
      result.set(name,group);
    }
    return [...result];
  });
  const scrolled: [ComparisonScroll,ComparisonScroll] = [{}, {}];
  let view: HTMLElement | undefined, pendingSave = 0, restoring = false;
  const sides = comparisonSides.map(i => {
    const model = i ? payload.after : payload.before;
    if (!model) return;
    const local = controller({getState:() => undefined, setState:() => scheduleSave(), postMessage:() => {}}, false);
    const profile = payload.profiles?.[i];
    local.receive({data:{...payload, model, type:'state', sequence:1, phase:'ready', profile}});
    onCleanup(local.dispose);
    const comparison = comparisonController(local, profile, () => local.state.ui.previewTheme ?? 'vscode');
    const state = new Proxy(comparison.state, {get(target, property) {
      // The unloaded/unchosen comparison has no root outline.
      if (property === 'selected') return key(i ? selected()?.after : selected()?.before);
      return Reflect.get(target,property);
    }});
    return {...comparison, state, nativeText, scheduleInputBorderPaint,
      isSelected(node: FormNode & {key: string}) { return selectedSide[i].has(node.key); },
      changeBadge(node: FormNode & {key: string}) {
        const row = byIdentity[i].get(node.key);
        if (!row) return null;
        return <Show when={markers()}><span class="form-change-badge" data-scm-mark={row.mark}>
          <button type="button" aria-label={status[row.mark]} title={status[row.mark]} onClick={event => {
            event.stopPropagation(); choose(row);
          }}><ChangeIcon mark={row.mark}/></button>
        </span></Show>;
      },
      select(node: FormNode & {key: string}) {
        const row = byIdentity[i].get(key(node));
        if (row) choose(row);
      }};
  });
  function takeState(): ComparisonState {
    return { mode:mode(), selection:selected()?.key, markers:markers(), zoom:zoom(), folded:folded(),
      listWidth:listWidth(), inspectionHeight:inspectionHeight(), scrolled,
      navigation:sides.map(side => side ? {pages:snapshot(side.state.ui.pages), collapsed:snapshot(side.state.ui.collapsed)} : null) };
  }
  function save() { if (!restoring) post({type:'comparisonState', state:takeState()}); }
  function scheduleSave() {
    cancelAnimationFrame(pendingSave);
    pendingSave = requestAnimationFrame(save);
  }
  function act(type: 'comparisonDetach' | 'comparisonDock') {
    save();
    post({type});
  }
  function choose(row: FormChange) {
    if (!row) return;
    selectChange(row);
    setNotice('');
    let parent = subtreeParent(row);
    while (parent) { const id = parent.key; setFolded(values => ({...values, [id]:true})); parent = subtreeParent(parent); }
    if (!row.definition && mode() !== 2 && !(mode() === 0 ? row.before : row.after)) {
      setMode(row.after ? 1 : 0);
      setNotice(row.after ? (ru ? 'Добавленный элемент виден в «Стало».' : 'The added control is visible in After.')
        : (ru ? 'Удалённый элемент виден в «Было».' : 'The removed control is visible in Before.'));
    }
    [row.before,row.after].forEach((node,i) => { if (node) sides[i]?.revealInPreview(node.identity); });
    requestAnimationFrame(() => {
      for (const [i,node] of [row.before,row.after].entries()) if (node) {
        const target = CSS.escape(key(node));
        view?.querySelector(`article[data-side="${i}"] [data-element="${target}"]`)?.scrollIntoView({block:'nearest',inline:'nearest'});
      }
      view?.querySelector(`[data-row="${CSS.escape(row.key)}"]`)?.scrollIntoView({block:'nearest'});
      scheduleSave();
    });
  }
  function updateZoom(value: number) {
    setZoom(value);
    renderZoom(value);
    sides.forEach(side => side?.ui('zoom',value));
    scheduleSave();
  }
  function captureScroll(i: 0 | 1, element: HTMLElement) {
    const name = element.classList.contains('preview-scroll') ? 'preview'
      : element.classList.contains('taxi-form-scrollport') ? 'form' : undefined;
    if (!name) return;
    scrolled[i][name] = [element.scrollLeft,element.scrollTop];
    scheduleSave();
  }
  function restoreScroll() {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      for (const [i, values] of scrolled.entries()) for (const [name,[x,y]] of Object.entries(values)) {
        const selector = name === 'preview' ? '.preview-scroll' : '.taxi-form-scrollport';
        view?.querySelector(`article[data-side="${i}"] ${selector}`)?.scrollTo(x,y);
      }
      restoring = false;
    }));
  }
  function restore(value: ComparisonState | undefined) {
    if (!value) return;
    restoring = true;
    setMode([0,1,2].includes(value.mode) ? value.mode : initialMode);
    setMarkers(value.markers !== false);
    setFolded(value.folded ?? {});
    if (Number.isFinite(value.listWidth)) setListWidth(value.listWidth);
    if (Number.isFinite(value.inspectionHeight)) setInspectionHeight(value.inspectionHeight);
    updateZoom(zooms.includes(value.zoom) ? value.zoom : 100);
    const row = value.selection === undefined ? undefined : byRow.get(value.selection);
    selectChange(row);
    for (const [i,side] of sides.entries()) {
      const navigation = value.navigation[i];
      if (!side || !navigation) continue;
      // Install the saved page choices after selection; the controller reveal resets tabs.
      const node = i ? row?.after : row?.before;
      if (node) side.revealInPreview(node.identity);
      side.ui('pages', navigation.pages);
      side.ui('collapsed', navigation.collapsed);
    }
    for (const i of comparisonSides) Object.assign(scrolled[i],value.scrolled?.[i]);
    restoreScroll();
  }
  function addListeners(message: MessageEvent<{type?: string; state?: ComparisonState}>) {
    if (message.data?.type === 'restoreComparison') restore(message.data.state);
  }
  const handleScroll = (event: Event) => {
    if (!(event.target instanceof HTMLElement)) return;
    const value = event.target.closest<HTMLElement>('article[data-side]')?.dataset.side;
    if (value === "0" || value === "1") captureScroll(value === "0" ? 0 : 1,event.target);
  };
  function attach(element: HTMLElement) {
    view = element;
    view.addEventListener('scroll',handleScroll,true);
    window.addEventListener('message',addListeners);
    queueMicrotask(() => { if (element.isConnected) restore(payload.state); });
  }
  onCleanup(() => {
    view?.removeEventListener('scroll',handleScroll,true);
    window.removeEventListener('message',addListeners);
    cancelAnimationFrame(pendingSave);
  });
  function adjacent(step: -1 | 1) {
    const current = selected();
    const index = current ? rows.indexOf(current) : -1;
    const next = index < 0 && step < 0 ? rows.at(-1) : rows[index + step];
    if (next) choose(next);
  }
  function resize(event: PointerEvent & {currentTarget: HTMLElement}, vertical: boolean) {
    if (event.button !== 0) return;
    const handle = event.currentTarget;
    const origin = vertical ? event.clientY : event.clientX;
    const dimension = vertical ? inspectionHeight : listWidth;
    const setDimension = vertical ? setInspectionHeight : setListWidth;
    const start = dimension();
    handle.setPointerCapture(event.pointerId);
    const move = (next: PointerEvent) => setDimension(Math.max(vertical ? 100 : 156, Math.min(vertical ? 400 : 480,
      start + (vertical ? origin - next.clientY : next.clientX - origin))));
    const stop = () => { handle.removeEventListener('pointermove',move); save(); };
    handle.addEventListener('pointermove',move);
    handle.addEventListener('lostpointercapture',stop,{once:true});
  }
  function title(row: FormChange) {
    const node = row.after ?? row.before;
    const value = property(row.definitionField, 'Title')?.value;
    const items = value && localizedEntries(value);
    const definitionTitle = items ? text({kind:'literal', items}, payload.locale, payload.strings)
      : value?.kind === 'text' ? value.text : '';
    return caption(node,payload) || node?.name || definitionTitle?.trim() || row.definition || labels[4];
  }
  const detail = (row: FormChange) => [row.oldPath.join(' / '),row.newPath.join(' / ')].filter(Boolean).join(' → ');
  const statusLabel = (row: FormChange) => row.mark === '↗' && row.altered
    ? status['↗'] + (ru ? ' и изменено' : ' and changed') : status[row.mark];
  const propertyLabels: Partial<Record<string,string>> = { Parent:'Родитель', Position:'Позиция' };
  return <main ref={attach} class="scm-form-diff" style={{'--scm-list-width':`${listWidth()}px`,'--scm-inspection-height':`${inspectionHeight()}px`}}>
    <header>
      <h2>{payload.pairLabel.join(' → ')}</h2>
      <nav aria-label={ru ? 'Режим сравнения' : 'Comparison mode'}>
        {labels.slice(0,3).map((label,i) =>
          <button class={i===2?'wide-mode':''} aria-pressed={aria(mode()===i)} onClick={() => {setMode(i as ComparisonMode);setNotice('');restoreScroll();scheduleSave();}}>{label}</button>)}
        <button aria-pressed={aria(markers())} onClick={() => {setMarkers(!markers());save();}}>{ru ? 'Метки' : 'Markers'}</button>
        <label>{ru ? 'Масштаб' : 'Zoom'} <select value={zoom()} onChange={event => updateZoom(Number(event.currentTarget.value))}>
          {zooms.map(value => <option value={value}>{value}%</option>)}
        </select></label>
        <button onClick={() => act(payload.role === 'detached' ? 'comparisonDock' : 'comparisonDetach')}>
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3h12v10H2zM8 7h5v5H8z" fill="none" stroke="currentColor"/></svg>
          {payload.role === 'detached' ? (ru ? 'Вернуть во вкладку' : 'Return to tab') : (ru ? 'Открыть в отдельном окне' : 'Open in separate window')}
        </button>
        <button onClick={xml}>XML diff</button>
      </nav>
      <span class="scm-form-notice" role="status">{notice()}</span>
    </header>
    <aside><details open><summary>{labels[3]} <small>{rows.length}</small></summary>
      <For each={groups()}>{([name,items]) => <section class="scm-form-group">
        <h3>{name} <small>{items.length}</small></h3>
        <For each={items}>{row => <div class="scm-form-change">
          <button class="scm-form-row" data-row={row.key} aria-pressed={aria(selectedLine.has(row.key))} title={detail(row)} onClick={() => choose(row)}>
            <ChangeIcon mark={row.mark}/><span><strong>{title(row)}</strong><small>{statusLabel(row)}</small></span>
          </button>
          <Show when={descendants.get(row.key)}>{count => <button class="scm-form-subtree" aria-expanded={aria(!!folded()[row.key])}
            aria-label={(ru ? 'Вложенные изменения: ' : 'Nested changes: ') + count()} onClick={() => {
              setFolded(values => ({...values,[row.key]:!values[row.key]})); save();
            }}>{folded()[row.key] ? '▾' : '▸'} {count()}</button>}</Show>
        </div>}</For>
      </section>}</For>
      <Show when={payload.incomplete || !rows.length}>
        <p>{payload.identical ? (ru ? 'Содержимое XML совпадает.' : 'XML contents are identical.') : ru ? 'Есть изменения XML вне визуальной модели.' : 'Some XML changes fall outside the visual model.'}</p>
      </Show>
    </details></aside>
    <div class="scm-form-resize-list" aria-hidden="true" onPointerDown={event => resize(event,false)}></div>
    <section class={['diff-previews', {'diff-previews--paired':mode()===2}]}><For each={comparisonSides}>{i =>
      <Show when={mode()===i || mode()===2}><article data-side={i}>
        <h3>{labels[i]} <small>{payload.pairLabel[i]}</small></h3>
        <Show when={payload.limited[i]}><p class="scm-form-context">{payload.automaticCommandsOmitted?.[i]
          ? (ru ? 'Автоматические команды из конфигурации не загружены. Явные команды формы показаны.'
            : 'Automatic commands from the configuration are not loaded. Explicit form commands are shown.')
          : payload.contextual?.[i]
          ? (ru ? 'Некоторые ресурсы недоступны в этой версии.' : 'Some resources are unavailable in this revision.')
          : (ru ? 'Только XML формы: профиль приложения, стили и ресурсы не проверены.'
            : 'Form XML only: application profile, styles and resources are not verified.')}</p></Show>
        <Show when={!!sides[i]} fallback={<p>{ru ? 'Формы нет в этой версии.' : 'The form does not exist in this revision.'}</p>}>
          <Preview controller={sides[i]}/>
        </Show>
      </article></Show>}</For>
    </section>
    <section class="scm-form-inspector">
      <div class="scm-form-resize-inspector" aria-hidden="true" onPointerDown={event => resize(event,true)}></div>
      <details open><summary>{ru ? 'Изменённые свойства' : 'Changed properties'}</summary>
        <div class="scm-form-inspector-toolbar">
          <Show when={selected()}>{row => <span title={detail(row())}>{detail(row())}</span>}</Show>
          <button disabled={!rows.length || selected() === rows[0]} onClick={() => adjacent(-1)}>{ru ? 'Предыдущее' : 'Previous'}</button>
          <button disabled={!rows.length || selected() === rows.at(-1)} onClick={() => adjacent(1)}>{ru ? 'Следующее' : 'Next'}</button>
        </div>
        <table><thead><tr>{[labels[4],labels[0],labels[1]].map(label => <th>{label}</th>)}</tr></thead>
          <tbody><For each={selected()?.properties ?? []}>{property =>
            <tr>{property.map((value,i) => <td>{(ru && i === 0 ? typeof value === 'string' ? propertyLabels[value] : undefined : undefined) ?? value ?? '∅'}</td>)}</tr>}</For></tbody>
        </table>
      </details>
    </section>
  </main>;
}
