import { propertyContextMenu } from "../properties/context-menu";
import type { RenameFile, RenameOccurrence, RenamePlan } from "../../src/metadata-rename";

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };
type FileReview = RenameFile & { xml: boolean };
type Plan = Omit<RenamePlan, "files" | "issues"> & {
  files: FileReview[];
  issues: (RenamePlan["issues"][number] & { caption: string })[];
};
type Labels = Record<"renameApply" | "renameApplyShort" | "renameBlocked" | "renameCancel" |
  "renameFiles" | "renameMoves" | "renameOpenLocation" | "renameReplacementCount" | "renameReviewCount" |
  "renameReviewed" | "renameSummary" | "renameUncertain" | "openXml", string>;
type Input = { type: "plan"; plan: Plan; labels: Labels } | { type: "error"; text: string } | { type: "captions"; captions: [string, string][] };

const api = acquireVsCodeApi();
const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const reviewed = get<HTMLInputElement>("reviewed");
const apply = get<HTMLButtonElement>("apply");
const files = get("files");
const sourceMenu = propertyContextMenu(files);
let plan: Plan | undefined, stale = false, uncertain = 0;

/** Source names and snippets are text only, never DOM markup. */
function text<K extends keyof HTMLElementTagNameMap>(tag: K, value: string, style?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.textContent = value;
  if (style) node.className = style;
  return node;
}
function sourceName(path: string, style?: string) {
  const node = text("span", path, style);
  node.title = path;
  return node;
}
function arrow() {
  const node = text("span", " → ", "direction");
  node.setAttribute("aria-hidden", "true");
  return node;
}
function update() {
  apply.disabled = !plan || stale || plan.issues.length > 0 || uncertain > 0 && !reviewed.checked;
}
reviewed.addEventListener("change", update);
apply.addEventListener("click", () => { if (!apply.disabled) api.postMessage({ type: "apply", reviewed: reviewed.checked }); });
get("cancel").addEventListener("click", () => api.postMessage({ type: "cancel" }));

function fileView(file: FileReview, fileIndex: number, labels: Labels, expand: boolean) {
  const section = document.createElement("details");
  section.open = expand;
  const summary = document.createElement("summary");
  summary.append(sourceName(file.path, "file-path"));
  if (file.replacements.length) summary.append(text("span", labels.renameReplacementCount.replace("{0}", String(file.replacements.length)), "file-count"));
  if (file.uncertain.length) summary.append(text("span", labels.renameReviewCount.replace("{0}", String(file.uncertain.length)), "file-count attention"));
  section.append(summary);
  let rendered = false;
  function rows(items: RenameOccurrence[], ambiguous: boolean) {
    if (ambiguous && items.length) section.append(text("h3", labels.renameUncertain, "attention manual-title"));
    items.forEach((item, index) => {
      const row = text("div", "", ambiguous ? "change manual" : "change");
      row.append(text("pre", ambiguous ? item.text! : item.before!, ambiguous ? "uncertain" : "before"));
      if (!ambiguous) row.append(arrow(), text("pre", item.after!, "after"));
      const open = (type: "open" | "openXml") => api.postMessage({ type, file: fileIndex, index, uncertain: ambiguous });
      if (file.xml) {
        sourceMenu.bind(row, { label: labels.openXml, open: () => open("openXml") });
        row.setAttribute("aria-keyshortcuts", "Shift+F10 ContextMenu");
      } else {
        const button = text("button", labels.renameOpenLocation, "eska-link-button");
        button.type = "button";
        button.addEventListener("click", () => open("open"));
        row.append(button);
      }
      section.append(row);
    });
  }
  function renderFile() {
    if (rendered || !section.open) return;
    rendered = true;
    rows(file.replacements, false);
    rows(file.uncertain, true);
  }
  section.addEventListener("toggle", renderFile);
  renderFile();
  return section;
}

window.addEventListener("message", (event: MessageEvent<Input>) => {
  const input = event.data;
  if (input.type === "error") { get("notice").textContent = input.text; stale = true; update(); return; }
  if (input.type === "captions") {
    const names = new Map(input.captions);
    for (const node of document.querySelectorAll<HTMLElement>(".move [title], .file-path")) {
      node.textContent = names.get(node.title) ?? node.title;
    }
    return;
  }
  if (input.type !== "plan") return;
  sourceMenu.dismiss();
  const labels = input.labels;
  plan = input.plan;
  get("title").replaceChildren(text("span", plan.oldName, "old-name"), arrow(), text("span", plan.newName));
  get("title").setAttribute("aria-label", `${plan.oldName} → ${plan.newName}`);
  const changes = plan.files.reduce((count, file) => count + file.replacements.length, 0);
  uncertain = plan.files.reduce((count, file) => count + file.uncertain.length, 0);
  get("summary").textContent = labels.renameSummary.replace("{0}", String(changes)).replace("{1}", String(plan.moves.length)).replace("{2}", String(uncertain));
  get("review-label").textContent = labels.renameReviewed;
  get("review").hidden = uncertain === 0;
  apply.textContent = labels.renameApplyShort;
  apply.title = labels.renameApply;
  get("cancel").textContent = labels.renameCancel;
  const issues = get("issues"), moves = get("moves");
  issues.replaceChildren(); moves.replaceChildren(); files.replaceChildren();
  if (plan.issues.length) {
    issues.append(text("h2", labels.renameBlocked));
    for (const issue of plan.issues) issues.append(text("p", `${issue.path || plan.oldName} · ${issue.caption}`));
  }
  if (plan.moves.length) {
    moves.append(text("h2", labels.renameMoves));
    for (const move of plan.moves) {
      const row = text("p", "", "move");
      row.append(sourceName(move.from), arrow(), sourceName(move.to));
      moves.append(row);
    }
  }
  if (plan.files.length) files.append(text("h2", labels.renameFiles));
  const expand = plan.files.length <= 8;
  plan.files.forEach((file, index) => files.append(fileView(file, index, labels, expand)));
  update();
});
api.postMessage({ type: "ready" });
