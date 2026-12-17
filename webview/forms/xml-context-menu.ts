interface XmlAction {
  id: string;
  label: string;
  icon: "xml" | "link";
  run: () => void;
}
interface ContextMenu {
  open(request: { anchor: HTMLElement; x?: number; y?: number; label: string; actions: XmlAction[] }): void;
}
interface ContextLocation {
  phase: string;
  revision: number | string;
  formSessionId: string;
}

export const xmlMenuKeys = "Shift+F10 ContextMenu";

export function isContextMenuKey(event: Pick<KeyboardEvent, "key" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey">): boolean {
  return !event.altKey && !event.ctrlKey && !event.metaKey && (event.key === "ContextMenu" || event.shiftKey && event.key === "F10");
}

/** A popup opened for an old rendered revision cannot navigate using the current source model. */
export function xmlAction(state: ContextLocation, id: string, label: string, run: () => void, icon: XmlAction["icon"] = "xml"): XmlAction {
  const { revision, formSessionId } = state;
  return { id, label, icon, run: () => {
    if (state.phase === "ready" && state.revision === revision && state.formSessionId === formSessionId) run();
  } };
}

export function openXmlContext(menu: ContextMenu, event: (KeyboardEvent | MouseEvent) & { currentTarget: HTMLElement },
  label: string, actions: XmlAction[]): void {
  if (!actions.length) return;
  event.preventDefault();
  event.stopPropagation();
  const point = "clientX" in event ? { x: event.clientX, y: event.clientY } : {};
  menu.open({ anchor: event.currentTarget, ...point, label, actions });
}
