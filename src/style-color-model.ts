/** Local editor color coordinates. The wire value remains a six-digit RGB literal. */
export type Hsv = { h: number; s: number; v: number };
export type Rgb = [number, number, number];
export const unit = (value: number): number => Math.min(1, Math.max(0, value));
export const hue = (value: number): number => ((value % 360) + 360) % 360;

export function rgbToHsv(rgb: Rgb, last?: Hsv): Hsv {
  const [r, g, b] = rgb.map(value => value / 255) as Rgb;
  const max = Math.max(r, g, b), delta = max - Math.min(r, g, b);
  if (!delta) return { h: last?.h ?? 0, s: max === 0 ? last?.s ?? 0 : 0, v: max };
  const arc = max === r ? (g - b) / delta : max === g ? 2 + (b - r) / delta : 4 + (r - g) / delta;
  return { h: hue(arc * 60), s: delta / max, v: max };
}

export function hsvToRgb({ h, s, v }: Hsv): Rgb {
  const section = hue(h) / 60, c = unit(v) * unit(s);
  const x = c * (1 - Math.abs(section % 2 - 1)), m = unit(v) - c;
  const sectors: Rgb[] = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]];
  return sectors[Math.floor(section)]!.map(value => Math.round((value + m) * 255)) as Rgb;
}

export function parseHex(value: string): Rgb | undefined {
  if (!/^#[a-f0-9]{6}$/i.test(value)) return undefined;
  return [1, 3, 5].map(start => Number.parseInt(value.slice(start, start + 2), 16)) as Rgb;
}

export function toHex(rgb: Rgb): string {
  return "#" + rgb.map(value => value.toString(16).padStart(2, "0")).join("").toUpperCase();
}

export function parseChannels(values: [string, string, string]): Rgb | undefined {
  return values.every(value => /^[0-9]{1,3}$/.test(value) && Number(value) <= 255)
    ? values.map(Number) as Rgb : undefined;
}

export function planePoint(x: number, y: number, hsv: Hsv): Hsv {
  return { ...hsv, s: unit(x), v: 1 - unit(y) };
}
