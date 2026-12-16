export type Language = "ru-RU" | "en-US";
export type StyleRow = { name: string; itemId: string | null; value: string | null; kind: "color" | "font" | "other"; writable: boolean };
export type StyleNotice = "loading" | "ready" | "empty" | "dirty" | "readOnly" | "stale" | "unknownWrite" | "failed" | "saved" | "savedRefresh";
export type StyleState = { language: Language; name: string; technicalName?: string; revision: number; reset: number; rows: StyleRow[];
  busy: boolean; stale: boolean; notice: StyleNotice };
export const isRgb = (value: unknown): value is string => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);

export const sameRgb = (left: string | null, right: string): boolean => left?.toUpperCase() === right.toUpperCase();
