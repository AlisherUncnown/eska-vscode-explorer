/** A presentation-only excerpt. The original bytes and Rust's plan are never rebuilt from it. */
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const LIMIT = 3072;
const CONTEXT = 512;

function withoutBom(value: Buffer): Buffer {
  return value.subarray(0, BOM.length).equals(BOM) ? value.subarray(BOM.length) : value;
}

function firstDifference(before: Buffer, after: Buffer): number {
  const size = Math.min(before.length, after.length);
  let index = 0;
  while (index < size && before[index] === after[index]) index++;
  return index === size && before.length === after.length ? 0 : index;
}

function isContinuation(bytes: Buffer, offset: number): boolean {
  return offset < bytes.length && ((bytes[offset] ?? 0) & 0xc0) === 0x80;
}

function excerpt(bytes: Buffer, anchor: number) {
  let start = Math.min(Math.max(0, anchor - CONTEXT), Math.max(0, bytes.length - CONTEXT));
  while (start && isContinuation(bytes, start)) start--;
  let end = Math.min(bytes.length, start + LIMIT);
  while (end > start && isContinuation(bytes, end)) end--;
  return { text: new TextDecoder().decode(bytes.subarray(start, end)), start, end, size: bytes.length };
}

export function textTemplateExcerpts(before: Buffer | undefined, after: Buffer) {
  const old = before === undefined ? undefined : withoutBom(before);
  const next = withoutBom(after);
  // A BOM-only change belongs in the byte summary, not in the visible-text anchor.
  const anchor = old === undefined ? 0 : firstDifference(old, next);
  return { before: old === undefined ? undefined : excerpt(old, anchor), after: excerpt(next, anchor) };
}
