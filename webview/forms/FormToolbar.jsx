import { For, Show, onSettled } from 'solid-js';
import { FormSearch } from './FormSearch.jsx';
import { comparisonStrings } from './ComparisonPreview.jsx';
import { InspectorIcon, InspectorIconButton } from './InspectorIcon.jsx';

export function FormToolbar(props) {
  const c = props.controller;
  const strings = () => c.state.strings;
  function toggle(event) {
    if (c.menu.menu()?.anchor === event.currentTarget) { c.menu.close(); return; }
    const s = strings();
    const actions = [
      { id: 'appearance', label: s.editAppearance, icon: 'format', get disabled() { return !c.writable(); }, run: () => c.openEditor('appearance') },
      { id: 'refresh', label: s.refresh, icon: 'reset', run: () => c.post({ type: 'refresh' }) },
    ];
    if (c.state.detached) actions.push(
      { id: 'revealPreview', label: s.revealPreview, icon: 'preview', run: () => c.post({ type: 'revealPreview' }) },
      { id: 'dock', label: s.dock, icon: 'pip', run: () => c.post({ type: 'dock' }) },
    );
    if (c.state.draftStatus?.dirty) actions.push({
      id: 'discard', label: s.editDiscard, icon: 'clear', disabled: c.handlerBusy(), run: () => c.post({ type: 'confirmDiscard' }),
    });
    c.menu.open({ anchor: event.currentTarget, label: s.form, actions });
  }
  return <>
    <FormSearch controller={c} index={props.index}/>
    <div class="form-tools">
      <InspectorIconButton icon="undo" label={strings().editUndo} action="undo" disabled={!c.history().undo || c.replaying() || c.handlerBusy()} onClick={() => c.replayForm('undo')}/>
      <InspectorIconButton icon="redo" label={strings().editRedo} action="redo" disabled={!c.history().redo || c.replaying() || c.handlerBusy()} onClick={() => c.replayForm('redo')}/>
      <Show when={c.state.draftStatus?.dirty && !c.state.draftStatus?.saving}><InspectorIconButton icon="save" label={strings().editSave} action="save"
        disabled={!c.dirty() || c.replaying() || c.handlerBusy() || c.state.draftStatus?.conflict} onClick={c.save}/></Show>
    </div>
    <div class="form-tools"><button type="button" class="form-tool" data-edit-action="formMenu" aria-haspopup="menu"
      aria-expanded={String(c.menu.menu()?.anchor.dataset.editAction === 'formMenu')} onClick={toggle}>{strings().form}<InspectorIcon name="down"/></button></div>
  </>;
}

export function PreviewToolbar(props) {
  const c = props.controller, state = c.state, s = state.strings;
  const comparison = comparisonStrings(state.locale);
  const comparisonAction = () => props.comparing ? comparison.back : comparison.compare;
  let toolbar;
  onSettled(() => {
    const measure = () => props.onResize(toolbar.getBoundingClientRect().height);
    const observer = new ResizeObserver(measure);
    observer.observe(toolbar);
    measure();
    return () => observer.disconnect();
  });
  return <div class="form-preview-toolbar" ref={toolbar} role="group" aria-label={s.preview}>
    <span class="form-preview-heading">{s.preview}</span>
    <div class="form-tools form-preview-settings">
      <label class="form-zoom" title={s.zoom}><span class="form-control-label">{s.zoom}</span>
        <select aria-label={s.zoom} value={state.ui.zoom} onChange={event => c.ui('zoom', Number(event.currentTarget.value))}>
          <For each={[50, 75, 100, 125, 150, 200]}>{value => <option value={value}>{value}%</option>}</For>
        </select>
      </label>
      <Show when={state.profile === 'version-8.5' && !props.comparing}>
        <label class="form-zoom" title={s.previewTheme}><span class="form-control-label">{s.previewTheme}</span>
          <select aria-label={s.previewTheme} value={state.ui.previewTheme} onChange={event => c.ui('previewTheme', event.currentTarget.value)}>
            <option value="vscode">{s.previewVscode}</option><option value="light">{s.previewLight}</option><option value="dark">{s.previewDark}</option>
          </select>
        </label>
      </Show>
      <Show when={props.comparing}>
        <label class="form-zoom" title={comparison.width}><span class="form-control-label">{comparison.width}</span>
          <input aria-label={comparison.width} type="number" min="320" max="2400" step="20" value={props.width}
            onChange={event => {
              const width = Math.min(2400, Math.max(320, Number(event.currentTarget.value) || 760));
              event.currentTarget.value = String(width);
              props.setWidth(width);
            }}/>
        </label>
        <label class="form-zoom" title={comparison.theme}><span class="form-control-label">{comparison.theme}</span>
          <select aria-label={comparison.theme} data-comparison-theme value={props.theme} onChange={event => props.setTheme(event.currentTarget.value)}>
            <option value="light">{comparison.light}</option><option value="dark">{comparison.dark}</option>
          </select>
        </label>
      </Show>
    </div>
    <div class="form-tools">
      <Show when={!props.comparing}>
        <button type="button" class="form-tool" data-edit-action="focusOrder" title={s.focusOrder} aria-label={s.focusOrder}
          aria-pressed={String(props.showFocus)} onClick={props.toggleFocus}><InspectorIcon name="tabOrder"/><span class="form-tool-text">{s.focusOrder}</span></button>
      </Show>
      <button type="button" class="form-tool" data-edit-action="compareInterfaces" title={comparisonAction()} aria-label={comparisonAction()}
        onClick={props.toggleComparison}><InspectorIcon name="compare"/><span class="form-tool-text">{comparisonAction()}</span></button>
      <Show when={state.role === 'preview'}><InspectorIconButton icon="pip" label={s.dock} action="dockPreview"
        onClick={() => c.post({ type: 'dock' })}/></Show>
    </div>
  </div>;
}
