import { hsvToRgb, planePoint, toHex, unit, type Hsv } from "../../src/style-color-model";

type Props = {
  color: Hsv;
  disabled: boolean;
  onColor: (hsv: Hsv) => void;
  labels: { plane: string; planeValue: (s: number, v: number) => string; hue: string };
};

function drag(set: (event: PointerEvent, element: HTMLDivElement) => void, disabled: () => boolean) {
  function down(event: PointerEvent & { currentTarget: HTMLDivElement }) {
    if (disabled() || !event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    set(event, event.currentTarget);
  }
  function change(event: PointerEvent & { currentTarget: HTMLDivElement }) {
    if (!disabled() && event.currentTarget.hasPointerCapture(event.pointerId)) set(event, event.currentTarget);
  }
  function end(event: PointerEvent & { currentTarget: HTMLDivElement }) {
    change(event);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }
  return { onPointerDown: down, onPointerMove: change, onPointerUp: end };
}

export function ColorPalette(props: Props) {
  const field = drag((event, el) => {
    const bounds = el.getBoundingClientRect();
    if (bounds.width && bounds.height) props.onColor(planePoint((event.clientX - bounds.left) / bounds.width,
      (event.clientY - bounds.top) / bounds.height, props.color));
  }, () => props.disabled);
  const spectrum = drag((event, el) => {
    const bounds = el.getBoundingClientRect();
    if (bounds.height) props.onColor({ ...props.color, h: Math.round((1 - unit((event.clientY - bounds.top) / bounds.height)) * 359) });
  }, () => props.disabled);
  function nudge(event: KeyboardEvent, isHue: boolean) {
    if (props.disabled) return;
    const { h, s, v } = props.color;
    const step = event.shiftKey ? 10 : 1;
    let next: Hsv;
    if (isHue) {
      switch (event.key) {
        case "ArrowUp": case "ArrowRight": next = { h: Math.min(359, Math.round(h) + step), s, v }; break;
        case "ArrowDown": case "ArrowLeft": next = { h: Math.max(0, Math.round(h) - step), s, v }; break;
        case "Home": next = { h: 0, s, v }; break;
        case "End": next = { h: 359, s, v }; break;
        default: return;
      }
    } else {
      switch (event.key) {
        case "ArrowLeft": next = { h, s: unit(s - step / 100), v }; break;
        case "ArrowRight": next = { h, s: unit(s + step / 100), v }; break;
        case "ArrowUp": next = { h, s, v: unit(v + step / 100) }; break;
        case "ArrowDown": next = { h, s, v: unit(v - step / 100) }; break;
        default: return;
      }
    }
    event.preventDefault();
    props.onColor(next);
  }
  return <div class="picker-visuals">
    <div class="sv-field" role="group" tabindex={props.disabled ? -1 : 0}
      aria-label={props.labels.plane} aria-describedby="style-sv-position" aria-disabled={props.disabled ? "true" : "false"}
      onKeyDown={event => nudge(event, false)} {...field}>
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id="style-picker-saturation"><stop stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>
          <linearGradient id="style-picker-value" x1="0" x2="0" y1="0" y2="1"><stop stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000"/></linearGradient>
        </defs>
        <rect width="100" height="100" fill={toHex(hsvToRgb({ h: props.color.h, s: 1, v: 1 }))}/>
        <rect width="100" height="100" fill="url(#style-picker-saturation)"/>
        <rect width="100" height="100" fill="url(#style-picker-value)"/>
        <circle cx={props.color.s * 94 + 3} cy={(1 - props.color.v) * 94 + 3} r="2.7" fill="none" stroke="#111" stroke-width="1.7" vector-effect="non-scaling-stroke"/>
        <circle cx={props.color.s * 94 + 3} cy={(1 - props.color.v) * 94 + 3} r="2.7" fill="none" stroke="#fff" stroke-width=".8" vector-effect="non-scaling-stroke"/>
      </svg>
      <span class="sr-only" id="style-sv-position">{props.labels.planeValue(Math.round(props.color.s * 100), Math.round(props.color.v * 100))}</span>
    </div>
    <div class="hue-field" role="slider" aria-orientation="vertical" aria-valuemin={0} aria-valuemax={359}
      aria-valuenow={Math.min(359, Math.round(props.color.h))} aria-label={props.labels.hue}
      aria-disabled={props.disabled ? "true" : "false"} tabindex={props.disabled ? -1 : 0}
      onKeyDown={event => nudge(event, true)} {...spectrum}>
      <svg viewBox="0 0 16 100" preserveAspectRatio="none" aria-hidden="true">
        <defs><linearGradient id="style-picker-hue" x1="0" x2="0" y1="0" y2="1">
          <stop stop-color="#f00"/><stop offset=".1667" stop-color="#f0f"/><stop offset=".3333" stop-color="#00f"/>
          <stop offset=".5" stop-color="#0ff"/><stop offset=".6667" stop-color="#0f0"/><stop offset=".8333" stop-color="#ff0"/><stop offset="1" stop-color="#f00"/>
        </linearGradient></defs>
        <rect width="16" height="100" fill="url(#style-picker-hue)"/>
        <rect x="1" y={(1 - props.color.h / 359) * 96 + 1} width="14" height="2" rx="1" fill="#fff" stroke="#111" stroke-width="1" vector-effect="non-scaling-stroke"/>
      </svg>
    </div>
  </div>;
}
