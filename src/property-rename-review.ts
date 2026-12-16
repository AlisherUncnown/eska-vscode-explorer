import type * as vscode from "vscode";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { message } from "./messages.js";
import { editorRange, existingSource, nativePath } from "./source.js";
import { isRecord, isWirePath, type WirePath } from "./protocol.js";
import type { RenamePlan } from "./metadata-rename.js";

const isXml = (path: string): boolean => /\.xml$/i.test(path);

/** Bounded requests use the same Rust classifier as the SCM pane, including nonexistent destinations. */
export async function renameCaptions(plan: RenamePlan, language: string,
  request: (paths: WirePath[]) => Promise<Record<string, unknown>>, signal: AbortSignal) {
  const paths = [...new Set([...plan.files.map(file => file.path), ...plan.moves.flatMap(move => [move.from, move.to])])];
  const captions: [string, string][] = [];
  for (let offset = 0; offset < paths.length && !signal.aborted; offset += 512) {
    const batch = paths.slice(offset, offset + 512);
    try {
      const { labels } = await request(batch.map(value => ({ value, encoding: "utf-8" })));
      if (!Array.isArray(labels) || labels.length !== batch.length) break;
      for (const [index, item] of labels.entries()) {
        const path = batch[index]!;
        if (!isRecord(item) || !isWirePath(item.path) || nativePath(item.path) !== path || !isRecord(item.translations)) continue;
        const caption = item.translations[language];
        if (typeof caption === "string" && caption) captions.push([path, caption]);
      }
    } catch { break; }
  }
  return captions;
}

/** Present confirmed changes and uncertain locations in a temporary editor tab before publication. */
export function reviewRename(api: typeof vscode, context: vscode.ExtensionContext, source: WirePath, plan: RenamePlan,
  language: "ru-RU" | "en-US", signal: AbortSignal, labels?: (paths: WirePath[]) => Promise<Record<string, unknown>>): Promise<boolean> {
  const panel = api.window.createWebviewPanel("eska.rename", message(language, "renamePreviewTitle"), api.ViewColumn.Active,
    { enableScripts: true, localResourceRoots: [ api.Uri.joinPath(context.extensionUri, "resources", "shared"), api.Uri.joinPath(context.extensionUri, "out")] });
  const common = panel.webview.asWebviewUri(api.Uri.joinPath(context.extensionUri, "resources", "shared", "ui.css"));
  const css = panel.webview.asWebviewUri(api.Uri.joinPath(context.extensionUri, "out", "rename-review.css"));
  const script = panel.webview.asWebviewUri(api.Uri.joinPath(context.extensionUri, "out", "rename-review.js"));
  panel.webview.html = `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource}; script-src ${panel.webview.cspSource}">
    <link rel="stylesheet" href="${common}"><link rel="stylesheet" href="${css}"></head><body><main><header class="review-header">
    <div class="heading"><div class="identity"><div class="kicker">${message(language, "renamePreviewTitle")}</div><h1 id="title"></h1><p id="summary"></p></div>
    <div class="actions"><button id="apply" class="primary" disabled></button><button id="cancel"></button></div></div>
    <label id="review" hidden><input id="reviewed" type="checkbox"><span id="review-label"></span></label><p id="notice" role="status"></p></header>
    <section id="issues"></section><section id="moves"></section><section id="files"></section></main><script type="module" src="${script}"></script></body></html>`;
  return new Promise(resolve => {
    let settled = false;
    /** Release the tab and its listeners once; closing a preview never writes source files. */
    const finish = (accepted: boolean): void => {
      if (settled) return;
      settled = true; signal.removeEventListener("abort", aborted); resolve(accepted); panel.dispose();
    };
    /** A closed owning property tab must not leave an actionable orphan preview. */
    const aborted = (): void => finish(false);
    signal.addEventListener("abort", aborted, { once: true });
    panel.onDidDispose(() => finish(false));
    panel.webview.onDidReceiveMessage(async (input: unknown) => {
      if (settled || !isRecord(input)) return;
      if (input.type === "ready") {
        void panel.webview.postMessage({ type: "plan", plan: { ...plan, files: plan.files.map(file => ({ ...file, xml: isXml(file.path) })), issues: plan.issues.map(issue => ({ ...issue, caption: message(language,
          issue.reason === "source_session_active" ? "renameIssueSourceSession"
            : issue.reason === "source_read_only" ? "renameIssueReadOnly" : issue.reason === "opaque_code_or_form" ? "renameIssueOpaque"
            : issue.reason === "bsl_destination_shadowed" ? "renameIssueShadowed" : "renameIssueUnavailable") })) }, labels: Object.fromEntries([
          "renameSummary", "renameReviewed", "renameApply", "renameApplyShort", "renameCancel", "renameMoves", "renameUncertain",
          "renameBlocked", "openXml", "renameOpenLocation", "renameFiles", "renameReplacementCount", "renameReviewCount",
        ].map(key => [key, message(language, key as Parameters<typeof message>[1], "{0}", "{1}", "{2}")])) });
        if (labels) void renameCaptions(plan, language, labels, signal).then(captions => {
          if (!settled && captions.length) void panel.webview.postMessage({ type: "captions", captions });
        });
      } else if (input.type === "cancel") finish(false);
      else if (input.type === "apply" && !plan.issues.length && (!plan.files.some(file => file.uncertain.length) || input.reviewed === true)) finish(true);
      else if (input.type === "open" || input.type === "openXml") {
        const file = Number.isSafeInteger(input.file) ? plan.files[Number(input.file)] : undefined;
        const occurrence = file && Number.isSafeInteger(input.index)
          ? (input.uncertain === true ? file.uncertain : file.replacements)[Number(input.index)] : undefined;
        if (!file || !occurrence || isXml(file.path) !== (input.type === "openXml")) return;
        try {
          const path = await existingSource(source, { value: file.path, encoding: "utf-8" });
          const bytes = await readFile(path);
          if (createHash("sha256").update(bytes).digest("hex") !== file.snapshot) throw new Error("stale");
          const position = editorRange(bytes, occurrence.range.start, occurrence.range.end);
          const document = await api.workspace.openTextDocument(api.Uri.file(path));
          if (document.isDirty || document.getText() !== position.text) throw new Error("stale");
          if (!settled) await api.window.showTextDocument(document, { viewColumn: api.ViewColumn.Beside, preview: true,
            selection: new api.Range(document.positionAt(position.start), document.positionAt(position.end)) });
        } catch { if (!settled) void panel.webview.postMessage({ type: "error", text: message(language, "propertyConflict") }); }
      }
    });
    if (signal.aborted) finish(false);
  });
}
