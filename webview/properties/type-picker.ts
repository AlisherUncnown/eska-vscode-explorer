import { searchableTypeChoices, type Choice } from "./type-choice-rows.js";

type Post = (message: Record<string, unknown>) => void;

interface ViewLabels {
  changeType: string; typeSearch: string; typeLoading: string; typeError: string;
  noTypes: string; noMatches: string; typeMore: string; apply: string; cancel: string;
}

interface Reply {
  request: number; field: number; revision: number; multiple: boolean; options?: Choice[]; error?: string;
}

/** One field-anchored picker per property card. The host owns and validates choice IDs. */
export function createTypePicker(post: Post) {
  let serial = 0;
  let active: { anchor: HTMLButtonElement; panel: HTMLElement; request: number; field: number; revision: number;
    show: (reply: Reply) => void; listeners: AbortController } | undefined;

  function close(restore = false, notify = true) {
    if (!active) return;
    const { anchor, panel, listeners, request, field, revision } = active;
    active = undefined;
    listeners.abort();
    panel.remove();
    anchor.setAttribute("aria-expanded", "false");
    anchor.removeAttribute("aria-controls");
    if (notify) post({ type: "closeTypePicker", request, field, revision });
    if (restore && anchor.isConnected) anchor.focus({ preventScroll: true });
  }

  function open(anchor: HTMLButtonElement, field: number, revision: number, labels: ViewLabels) {
    if (active?.anchor === anchor) { close(true); return; }
    close();
    if (anchor.disabled) return;
    const request = ++serial;
    const listeners = new AbortController();
    const scope = { signal: listeners.signal };
    const panel = document.createElement("section");
    panel.id = "property-type-picker";
    panel.className = "property-type-picker";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", labels.changeType);
    anchor.setAttribute("aria-expanded", "true");
    anchor.setAttribute("aria-controls", panel.id);

    const search = document.createElement("input");
    search.type = "search";
    search.autocomplete = "off";
    search.placeholder = labels.typeSearch;
    search.setAttribute("aria-label", labels.typeSearch);
    const list = document.createElement("div");
    list.className = "property-type-options";
    list.setAttribute("aria-busy", "true");
    const status = document.createElement("div");
    status.className = "property-type-status";
    status.setAttribute("role", "status");
    status.textContent = labels.typeLoading;
    const actions = document.createElement("div");
    actions.className = "property-type-actions";
    actions.hidden = true;
    const button = (label: string) => {
      const node = document.createElement("button");
      node.type = "button";
      node.textContent = label;
      return node;
    };
    const apply = button(labels.apply);
    apply.className = "primary";
    const cancel = button(labels.cancel);
    actions.append(apply, cancel);
    panel.append(search, list, status, actions);
    // Keep the search and choices adjacent to the field in keyboard navigation order.
    anchor.after(panel);

    let data: Reply | undefined;
    let matchChoices = searchableTypeChoices([]);
    const expanded = new Set<string>();
    const unfilteredGroups = new Map<string, HTMLDetailsElement>();
    const selected = new Set<number>();
    function place() {
      const rect = anchor.getBoundingClientRect();
      if (!anchor.isConnected || rect.bottom <= 0 || rect.top >= innerHeight) { close(); return; }
      const inset = 8, gap = 4;
      const width = Math.min(Math.max(rect.width, 240), 520, innerWidth - 2 * inset);
      const above = rect.top - inset - gap;
      const below = innerHeight - rect.bottom - inset - gap;
      panel.style.insetInlineStart = Math.max(inset, Math.min(rect.left, innerWidth - width - inset)) + "px";
      panel.style.width = width + "px";
      const flip = below < 235 && above > below;
      panel.style.maxHeight = Math.max(1, Math.min(290, flip ? above : below)) + "px";
      panel.style.top = (flip ? rect.top - gap - panel.offsetHeight : rect.bottom + gap) + "px";
    }

    function commit(selection: number[]) {
      close(true, false);
      post({ type: "applyTypes", request, field, revision, selection });
    }

    function optionRow(option: Choice, multiple: boolean, updateGroup?: () => void) {
      const row = multiple ? document.createElement("label") : button("");
      row.className = "property-type-option";
      if (row instanceof HTMLLabelElement) {
        const check = document.createElement("input");
        check.type = "checkbox";
        check.checked = selected.has(option.index);
        check.addEventListener("change", () => {
          if (check.checked) selected.add(option.index);
          else selected.delete(option.index);
          updateGroup?.();
        });
        row.append(check);
      } else {
        row.setAttribute("aria-pressed", String(selected.has(option.index)));
        row.addEventListener("click", () => commit([option.index]));
      }
      const title = document.createElement("span");
      title.textContent = option.label;
      title.title = option.label;
      row.append(title);
      if (option.detail && option.detail !== option.label) {
        const detail = document.createElement("small");
        detail.textContent = option.detail;
        detail.title = option.name ?? option.detail;
        row.append(detail);
      }
      return row;
    }

    function renderChoices() {
      if (!data) return;
      const multiple = data.multiple;
      const query = search.value.trim();
      // Read the current disclosures before replacing DOM: native toggle events can
      // still be queued when the user has already started typing a search.
      for (const [id, section] of unfilteredGroups) {
        if (section.open) expanded.add(id);
        else expanded.delete(id);
      }
      unfilteredGroups.clear();
      const {standalone, grouped} = matchChoices(query);
      const rows = document.createDocumentFragment();
      for (const option of standalone) rows.append(optionRow(option, multiple));
      for (const {group, choices} of grouped) {
        const section = document.createElement("details");
        section.className = "property-type-group";
        const heading = document.createElement("summary");
        heading.textContent = `${group.label} (${choices.length})`;
        const updateGroup = () => heading.classList.toggle("has-selection", choices.some(option => selected.has(option.index)));
        updateGroup();
        const children = document.createElement("div");
        let rendered = 0;
        const more = button(labels.typeMore);
        more.className = "property-type-more";
        const showPage = (moveFocus = false) => {
          const page = choices.slice(rendered, rendered + 80).map(option => optionRow(option, multiple, updateGroup));
          rendered += page.length;
          children.append(...page, more);
          more.hidden = rendered >= choices.length;
          if (moveFocus) page[0]?.querySelector<HTMLElement>("input")?.focus();
          if (moveFocus && page[0] instanceof HTMLButtonElement) page[0].focus();
          if (section.isConnected) place();
        };
        more.addEventListener("click", () => showPage(true));
        section.append(heading, children);
        section.open = Boolean(query) || expanded.has(group.id);
        if (!query) unfilteredGroups.set(group.id, section);
        section.addEventListener("toggle", () => {
          if (!section.isConnected) return;
          if (section.open && rendered === 0) showPage();
          else place();
        });
        if (section.open) showPage();
        rows.append(section);
      }
      list.replaceChildren(rows);
      list.scrollTop = 0;
      status.textContent = !data.options ? data.error ?? labels.typeError : standalone.length || grouped.length ? "" : data.options.length ? labels.noMatches : labels.noTypes;
      place();
    }

    active = { anchor, panel, request, field, revision, listeners, show(reply) {
      data = reply;
      matchChoices = searchableTypeChoices(reply.options ?? []);
      list.setAttribute("aria-busy", "false");
      for (const option of reply.options ?? []) if (option.picked) selected.add(option.index);
      actions.hidden = !reply.multiple || !reply.options?.length;
      renderChoices();
    }};
    search.addEventListener("input", renderChoices, scope);
    apply.addEventListener("click", () => commit([...selected]), scope);
    cancel.addEventListener("click", () => close(true), scope);
    panel.addEventListener("keydown", event => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close(true);
      } else if (event.target instanceof HTMLElement && event.target.tagName === "SUMMARY"
        && ["Enter", " ", "ArrowRight", "ArrowLeft"].includes(event.key)) {
        const group = event.target.parentElement;
        if (!(group instanceof HTMLDetailsElement)) return;
        event.preventDefault();
        event.stopPropagation();
        group.open = event.key === "ArrowRight" || (event.key !== "ArrowLeft" && !group.open);
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const controls = [search, ...Array.from(list.querySelectorAll<HTMLElement>("button, input, summary")).filter(node => node.getClientRects().length)];
        const at = controls.indexOf(document.activeElement as HTMLElement);
        if (at < 0 || controls.length < 2) return;
        event.preventDefault();
        controls[Math.max(0, Math.min(controls.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)))]?.focus();
      } else if (event.key === "Enter" && event.target === search && !event.isComposing && data && !data.multiple) {
        event.preventDefault();
        const matches = Array.from(list.querySelectorAll<HTMLButtonElement>("button.property-type-option")).filter(node => node.getClientRects().length);
        if (matches.length === 1) matches[0]?.click();
        else matches[0]?.focus();
      }
    }, scope);
    panel.addEventListener("focusout", event => {
      const next = event.relatedTarget;
      if (next instanceof Node && next !== anchor && !panel.contains(next)) close();
    }, scope);
    document.addEventListener("pointerdown", event => {
      const target = event.target;
      if (target instanceof Node && !panel.contains(target) && !anchor.contains(target)) close();
    }, { ...scope, capture: true });
    window.addEventListener("scroll", event => {
      if (!(event.target instanceof Node && panel.contains(event.target))) place();
    }, { ...scope, capture: true, passive: true });
    window.addEventListener("resize", place, scope);
    place();
    if (active?.request !== request) return;
    search.focus({ preventScroll: true });
    post({ type: "pickType", request, field, revision });
  }

  return { open, close, receive(reply: Reply) {
    if (active && reply.request === active.request && reply.field === active.field && reply.revision === active.revision) {
      active.show(reply);
    }
  }};
}
