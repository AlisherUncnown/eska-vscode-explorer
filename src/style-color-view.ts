export type Language = "ru-RU" | "en-US";
export type StyleRow = { name: string; itemId: string | null; value: string | null; kind: "color" | "font" | "other"; writable: boolean; captions?: readonly [string, string] };
export type StyleNotice = "loading" | "ready" | "empty" | "dirty" | "readOnly" | "stale" | "unknownWrite" | "failed" | "saved" | "savedRefresh";
export type StyleState = { language: Language; name: string; technicalName?: string; revision: number; reset: number; rows: StyleRow[];
  busy: boolean; stale: boolean; notice: StyleNotice };
export const isRgb = (value: unknown): value is string => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);

export const sameRgb = (left: string | null, right: string): boolean => left?.toUpperCase() === right.toUpperCase();

/** A caption is presentation only; disambiguate repeated labels without changing row identity. */
export function styleRowLabels(rows: readonly StyleRow[], language: Language): Map<string, string> {
  const index = language === "ru-RU" ? 0 : 1;
  const labels = rows.map(row => row.captions?.[index] ?? row.name.replace(/^StyleItem\./, ""));
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return new Map(rows.map((row, i) => [row.name, counts.get(labels[i]!) === 1 ? labels[i]! : labels[i] + " · " + row.name]));
}
