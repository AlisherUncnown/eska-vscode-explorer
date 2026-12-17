import { For, Show, Switch, Match, createMemo } from 'solid-js';
import { PropertyScalar, PropertyValue, ReadonlyFlag } from './PropertyValue.jsx';
import { isContextMenuKey, openXmlContext, xmlAction, xmlMenuKeys } from './xml-context-menu.js';
import { InspectorIconButton } from './InspectorIcon.jsx';

function caption(value, state) {
  return value?.[state.locale.startsWith('ru') ? 'ru-RU' : 'en-US'];
}

function Row(props) {
  const row = () => props.row;
  const value = () => row().value;
  const state = props.state;
  const field = () => ['declared', 'declaredEvent'].includes(value().kind) ? props.node.properties[value().propertyIndex] : undefined;
  const eventText = () => value().kind === 'declaredEvent' ? field()?.value.fields?.[value().entryIndex]?.value.text : undefined;
  const handler = () => props.handlers.get(row().id);
  const xmlKey = () => field()?.key ?? (value().kind === 'qualifier' ? value().key : undefined);
  const label = () => caption(row().caption ?? field()?.caption, state) ?? xmlKey()?.name ?? row().id;
  const declaredSource = () => value().sourceKind === 'extension' ? state.strings.paletteExtension : undefined;
  const source = () => {
    switch (value().kind) {
      case 'declared':
      case 'declaredEvent': return declaredSource();
      case 'qualifier': return [state.strings.paletteQualifier, declaredSource()].filter(Boolean).join(' · ');
      case 'absent': return state.strings.paletteDefault;
      default: return state.strings.paletteIntrinsic;
    }
  };
  const hint = () => {
    const key = xmlKey();
    const origin = [key && `{${key.namespace ?? ''}}${key.name}`, source()].filter(Boolean).join(' — ');
    return [origin, row().available === false && state.strings.paletteUnavailable].filter(Boolean).join(' · ') || undefined;
  };
  const target = () => {
    if (state.phase !== 'ready') return;
    if (field()) return { kind: 'property', property: field().key, occurrence: value().occurrence };
    if (value().kind === 'qualifier') return { kind: 'attribute', attribute: value().key };
  };
  const sourceMenu = event => {
    const selection = target();
    if (!selection) return;
    const identity = props.node.identity;
    openXmlContext(props.menu, event, label(), [xmlAction(state, 'locateProperty', state.strings.source,
      () => props.locate({ ...selection, identity }))]);
  };
  const control = () => props.field(row().id);
  return <tr class={{ 'form-event': value().kind === 'declaredEvent' }} data-palette-id={row().id} data-palette-source={value().sourceKind ?? value().kind}
    data-property-name={value().kind === 'declaredEvent' ? 'Event' : xmlKey()?.name} data-property-namespace={xmlKey() ? xmlKey().namespace ?? '' : undefined}
    tabindex={target() ? '0' : undefined} aria-keyshortcuts={target() ? xmlMenuKeys : undefined}
    data-palette-available={row().available === false ? 'false' : undefined}
    title={hint()}
    onContextMenu={sourceMenu} onKeyDown={event => { if (isContextMenuKey(event)) sourceMenu(event); }}>
    <th>{label()}</th><td class={{ 'form-property-default': value().kind === 'absent' }}>
      <Show when={control()} fallback={<Switch>
        <Match when={handler()}><button class="form-handler" type="button" title={state.strings.handler} onClick={() => props.openHandler(handler().index)}>{handler().handler.name}</button></Match>
        <Match when={eventText() !== undefined}>{eventText()}</Match>
        <Match when={field()}><PropertyValue field={field()} state={state} valueCaption={caption(value().caption, state)} scalarType={value().scalarType}/></Match>
        <Match when={value().kind === 'absent' && value().default.kind === 'boolean'}>
          <ReadonlyFlag checked={value().default.value} label={label()}/>
        </Match>
        <Match when={value().kind === 'absent'}>{caption(value().caption, state) ?? value().default.value}</Match>
        <Match when={value().kind === 'qualifier'}>
          <PropertyScalar raw={value().text} scalarType={value().scalarType} label={label()} caption={caption(value().caption, state)}/>
        </Match>
        <Match when={true}>{caption(value().caption, state) ?? value().value ?? state.strings.form}</Match>
      </Switch>}>
        {field => <>{props.control(field())}<Show when={handler() && !props.editableHandler(field())}>
          <InspectorIconButton icon="xml" label={state.strings.handler} onClick={() => props.openHandler(handler().index)}/>
        </Show></>}
      </Show>
    </td>
  </tr>;
}

export function PropertyPalette(props) {
  const rows = category => props.palette.rows.filter(row => row.category === category && row.available !== false && !props.exclude?.(row));
  const render = row => <Row row={row()} node={props.node} state={props.state} menu={props.menu} locate={props.locate}
    field={props.field} control={props.control} handlers={props.handlers} openHandler={props.openHandler} editableHandler={props.editableHandler}/>;
  const group = (id, label, entries) => {
    const indexed = createMemo(() => new Map(entries().map(row => [row.id, row])));
    const body = () => <For each={[...indexed().keys()]}>{id => render(() => indexed().get(id))}</For>;
    return <Show when={props.state.authoring
    && ['appearance', 'layout', 'events'].includes(id) && entries().length > 1} fallback={<table class="form-properties"><tbody>
      <Show when={!props.state.authoring}><tr class="form-property-category"><th colspan="2">{label()}</th></tr></Show>{body()}
    </tbody></table>}>
      <details class="form-property-section"><summary>{label()}</summary>
        <table class="form-properties"><tbody>{body()}</tbody></table>
      </details>
    </Show>;
  };
  return <>
    <For each={props.palette.categories.map(category => category.id)}>{id => <Show when={rows(id).length > 0}>
      {group(id, () => caption(props.palette.categories.find(category => category.id === id)?.caption, props.state), () => rows(id))}
    </Show>}</For>
    <Show when={rows(null).length > 0}>{group(null, () => props.state.strings.paletteXml, () => rows(null))}</Show>
  </>;
}
