import type { PropertyField } from "../properties.js";
import type { FormDefinition, FormModel, FormNode } from "./protocol.js";
import type { PreviewNavigation } from "./navigation.js";

export type FormChangeMark = "+" | "−" | "~" | "↗";
type Definitions = "attributes" | "commands" | "parameters";
type SideIndex = 0 | 1;
export const comparisonSides = [0, 1] as const;
export type ComparisonMode = SideIndex | 2;
export type ComparisonScroll = Partial<Record<"preview" | "form", readonly [number, number]>>;
type Cell = string | number | null | undefined;
type PropertyChange = [string, Cell, Cell];

export interface ComparisonState {
  mode: ComparisonMode;
  selection: string | undefined;
  markers: boolean;
  zoom: number;
  folded: Record<string, boolean>;
  listWidth: number;
  inspectionHeight: number;
  scrolled: readonly [ComparisonScroll, ComparisonScroll];
  navigation: readonly (PreviewNavigation | null)[];
}

export interface ComparisonPayload {
  before: FormModel | null;
  after: FormModel | null;
  pairLabel: readonly [string, string];
  profiles: readonly (("taxi-8.3.27" | "version-8.5") | undefined)[];
  identical: boolean;
  incomplete: boolean;
  limited: readonly boolean[];
  automaticCommandsOmitted?: readonly boolean[];
  missingPicture?: readonly boolean[];
  contextual: readonly boolean[];
  locale: string;
  culture: string;
  os: string;
  strings: Record<string, string>;
  role: "main" | "detached";
  state?: ComparisonState;
}

export function comparisonWarnings(payload: ComparisonPayload, side: SideIndex): string[] {
  const ru = payload.locale.startsWith("ru");
  const commands = payload.automaticCommandsOmitted?.[side];
  const messages: string[] = [];
  if (commands) messages.push(ru
    ? "Автоматические команды из конфигурации не загружены. Явные команды формы показаны."
    : "Automatic commands from the configuration are not loaded. Explicit form commands are shown.");
  if (payload.missingPicture?.[side] || (payload.limited[side] && !commands)) {
    messages.push(payload.contextual[side]
      ? (ru ? "Некоторые ресурсы недоступны в этой версии." : "Some resources are unavailable in this revision.")
      : (ru ? "Только XML формы: профиль приложения, стили и ресурсы не проверены."
        : "Form XML only: application profile, styles and resources are not verified."));
  }
  return messages;
}

export type ComparisonMessage = { type: "comparisonState"; state: ComparisonState }
  | { type: "comparisonDetach" | "comparisonDock" };

export interface FormChange {
  key: string;
  before: FormNode | undefined;
  after: FormNode | undefined;
  mark: FormChangeMark;
  section?: Definitions;
  definition?: string;
  definitionField?: FormDefinition | undefined;
  properties: PropertyChange[];
  oldPath: string[];
  newPath: string[];
  parent?: string | undefined;
  altered?: boolean;
}

// Compare authored properties only. Source offsets and presentation depend on layout.
function fields(node: FormNode | FormDefinition): Map<string, Cell> {
  const result = new Map<string, Cell>([["Name", node.name]]);
  if ("xmlName" in node) result.set("Element", node.xmlName.name);
  function collect(property: PropertyField, prefix: string) {
    const ns = property.key.namespace;
    const name = !ns || ns === "http://v8.1c.ru/8.3/xcf/logform" || ns === "http://v8.1c.ru/8.1/data/core"
      ? property.key.name : "{" + ns + "}" + property.key.name;
    const attributes = (property.qualifiers ?? []).map(q => "[" + (q.key.namespace ?? "") + q.key.name + "=" + JSON.stringify(q.value) + "]").join("");
    const path = prefix + name + attributes;
    if (property.value.kind === "record" && property.value.fields.length) {
      for (const child of property.value.fields) collect(child, path + "/");
    } else {
      const value = property.value.kind === "text" ? property.value.text : JSON.stringify(property.value);
      result.set(path, result.has(path) ? result.get(path) + "\n" + value : value);
    }
  }
  for (const property of node.properties) collect(property, "");
  return result;
}

// Base and extension may legally reuse the same designer element id.
const id = (node: FormNode) => node.identity.key.kind === "root" ? "root"
  : JSON.stringify([node.identity.source, node.identity.part, node.identity.key.value]);
interface Entry { node: FormNode; parent: string | undefined; group: string }
function path(nodes: Map<string, Entry>, item: Entry) {
  const result: string[] = [];
  for (let cursor: Entry | undefined = item; cursor; cursor = cursor.parent ? nodes.get(cursor.parent) : undefined)
    result.unshift(cursor.node.name || cursor.node.xmlName.name);
  return result;
}
function propertyChanges(left: Map<string, Cell>, right: Map<string, Cell>): PropertyChange[] {
  return [...new Set([...left.keys(), ...right.keys()])]
    .filter(name => left.get(name) !== right.get(name)).map(name => [name, left.get(name), right.get(name)]);
}
function index(root: FormNode | undefined) {
  const nodes = new Map<string, Entry>(), groups = new Map<string, string[]>();
  function visit(node: FormNode, parent: string | undefined, group: string) {
    const key = id(node);
    nodes.set(key, { node, parent, group });
    for (const section of ["children", "auxiliary"] as const) {
      const group = JSON.stringify([key, section]);
      groups.set(group, node[section].map(id));
      for (const child of node[section]) visit(child, key, group);
    }
  }
  if (root) visit(root, undefined, "");
  return { nodes, groups };
}

// Keep a longest increasing subsequence of surviving siblings in their original order.
function reordered(a: readonly string[], b: readonly string[]) {
  const positions = new Map(a.map((key, i) => [key, i]));
  const keys = b.filter(key => positions.has(key)), tails: number[] = [], previous: (number | undefined)[] = [];
  for (let i = 0; i < keys.length; i++) {
    let lo = 0, hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (positions.get(keys[tails[mid]!]!)! < positions.get(keys[i]!)!) lo = mid + 1;
      else hi = mid;
    }
    previous[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const moved = new Set(keys);
  for (let i = tails.at(-1); i !== undefined; i = previous[i]) moved.delete(keys[i]!);
  return moved;
}

export function compareForms(before: FormModel | null, after: FormModel | null): FormChange[] {
  const a = index(before?.root), b = index(after?.root), moved = new Set<string>();
  for (const [group, keys] of b.groups)
    for (const key of reordered(a.groups.get(group) ?? [], keys)) moved.add(key);
  const rows: FormChange[] = [];
  for (const key of new Set([...a.nodes.keys(), ...b.nodes.keys()])) {
    const old = a.nodes.get(key), next = b.nodes.get(key);
    const properties = propertyChanges(old ? fields(old.node) : new Map(), next ? fields(next.node) : new Map());
    const move = old && next && (old.group !== next.group || moved.has(key));
    const oldPath = old ? path(a.nodes, old) : [], newPath = next ? path(b.nodes, next) : [];
    const altered = properties.length > 0;
    if (move) {
      properties.unshift(["Position", (a.groups.get(old.group)?.indexOf(key) ?? -1) + 1, (b.groups.get(next.group)?.indexOf(key) ?? -1) + 1]);
      properties.unshift(["Parent", oldPath.slice(0, -1).join(" / "), newPath.slice(0, -1).join(" / ")]);
    }
    if (!old || !next || move || properties.length) rows.push({key, before:old?.node, after:next?.node, properties, altered, oldPath, newPath, parent:next?.parent ?? old?.parent,
      mark:!old ? "+" : !next ? "−" : move ? "↗" : "~"});
  }
  for (const section of ["attributes", "commands", "parameters"] as const) {
    const definitions = (model: FormModel | null) => new Map((model?.[section] ?? []).flatMap(item =>
      item.name === null ? [] : [[item.name,item] as const]));
    const left = definitions(before), right = definitions(after);
    for (const name of new Set([...left.keys(), ...right.keys()])) {
      const old = left.get(name), next = right.get(name);
      const properties = propertyChanges(old ? fields(old) : new Map(), next ? fields(next) : new Map());
      if (properties.length) rows.push({ key:JSON.stringify([section,name]), definition:name, definitionField:next ?? old, section, properties, before:undefined, after:undefined,
        oldPath:old ? [section, name] : [], newPath:next ? [section, name] : [], mark:!old ? "+" : !next ? "−" : "~" });
    }
  }
  return rows;
}
