interface SourceAction {
  readonly label: string;
  readonly open: () => void;
}

/** One transient menu for the whole property list. The host still validates the captured revision and index. */
export function propertyContextMenu(list: HTMLElement) {
  const sources = new WeakMap<HTMLElement, SourceAction>();
  const document = list.ownerDocument;
  const window = document.defaultView;
  let active: { row: HTMLElement; menu: HTMLElement } | undefined;

  function dismiss(restore = false): boolean {
    if (!active) return false;
    const { row, menu } = active;
    active = undefined;
    menu.remove();
    row.setAttribute("aria-expanded", "false");
    if (restore && row.isConnected) row.focus({ preventScroll: true });
    return true;
  }

  function show(row: HTMLElement, point?: { x: number; y: number }) {
    const source = sources.get(row);
    if (!source || !window) return;
    dismiss();
    const menu = document.createElement("div");
    menu.id = "property-source-menu";
    menu.className = "property-context-menu";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", source.label);
    const item = document.createElement("button");
    item.type = "button";
    item.tabIndex = -1;
    item.setAttribute("role", "menuitem");
    item.textContent = source.label;
    menu.append(item);
    document.body.append(menu);
    active = { row, menu };
    row.setAttribute("aria-expanded", "true");
    const anchor = row.getBoundingClientRect();
    const bounds = menu.getBoundingClientRect();
    const position = (desired: number, size: number, viewport: number) =>
      Math.max(4, Math.min(desired, viewport - size - 4));
    menu.style.left = `${position(point?.x ?? anchor.left + 12, bounds.width, window.innerWidth)}px`;
    menu.style.top = `${position(point?.y ?? Math.min(anchor.bottom, anchor.top + 26), bounds.height, window.innerHeight)}px`;
    item.addEventListener("click", () => { dismiss(true); source.open(); });
    menu.addEventListener("keydown", event => {
      switch (event.key) {
        case "Escape":
          event.preventDefault();
          event.stopPropagation();
          dismiss(true);
          break;
        case "Tab":
          dismiss(true); // Continue normal Tab order from the row, not from the overlay.
          break;
        case "ArrowUp": case "ArrowDown": case "Home": case "End":
          event.preventDefault();
          item.focus({ preventScroll: true });
      }
    });
    item.focus({ preventScroll: true });
  }
  function sourceRow(event: Event) {
    const target = event.target;
    if (!(target instanceof Element)) return;
    // Keep the editor/browser's ordinary context actions for links, text entry and native controls.
    if (target.closest("input,textarea,select,button,a,summary,[contenteditable=true]")
        || (window?.getSelection()?.toString() && event.type === "contextmenu")) return;
    const row = target.closest<HTMLElement>("[data-property-context]");
    return row && sources.has(row) ? row : undefined;
  }
  list.addEventListener("contextmenu", event => {
    const row = sourceRow(event);
    if (!row) return;
    event.preventDefault();
    event.stopPropagation();
    show(row, event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : undefined);
  });
  list.addEventListener("keydown", event => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    const row = sourceRow(event);
    if (!row) return;
    event.preventDefault();
    event.stopPropagation();
    show(row);
  });
  document.addEventListener("pointerdown", event => {
    if (active && event.target instanceof Node && !active.menu.contains(event.target)) dismiss();
  }, true);
  document.addEventListener("focusin", event => {
    if (active && event.target instanceof Node && !active.menu.contains(event.target)) dismiss();
  });
  window?.addEventListener("resize", () => dismiss(true));

  return {
    dismiss,
    bind(row: HTMLElement, action: SourceAction) {
      sources.set(row, action);
      row.tabIndex = 0;
      row.dataset.propertyContext = "";
      row.setAttribute("aria-haspopup", "menu");
      row.setAttribute("aria-expanded", "false");
    },
  };
}
