import * as vscode from "vscode";
import { createHash, randomBytes } from "node:crypto";
import { realpath, lstat } from "node:fs/promises";
import { relativeFile } from "../reveal.js";
import { formVersionUris } from "./scm-versions.js";
import { SCM_EMPTY } from "../scm-actions.js";
import { Status } from "../git-status.js";
import { isRecord } from "../protocol.js";
import { runtimeJson } from "../runtime-tools.js";
import { formStrings } from "./strings.js";
import { movePreviewToNewWindow } from "./window.js";
import { scmContext, type FormSide } from "./scm-context.js";
import type { ScmFileEntry, ScmFileActionsContext } from "../scm-file-actions.js";

const snapshots = new Map<string, { before: string; after: string; visible: boolean }>();
const comparisons = new Map<string, { reveal(): void }>();
const xmlScheme = "eska-scm-form-xml";
let xmlSubscriptions: vscode.Disposable[] | undefined;

function collectXml() {
  const retained = new Set<string>();
  for (const group of vscode.window.tabGroups.all) for (const tab of group.tabs) {
    const input = tab.input;
    const uris = input instanceof vscode.TabInputTextDiff ? [input.original, input.modified]
      : input instanceof vscode.TabInputText ? [input.uri] : [];
    for (const uri of uris) if (uri.scheme === xmlScheme) retained.add(uri.authority);
  }
  for (const [id, snapshot] of snapshots) if (!snapshot.visible && !retained.has(id)) snapshots.delete(id);
  if (!snapshots.size) {
    for (const subscription of xmlSubscriptions ?? []) subscription.dispose();
    xmlSubscriptions = undefined;
  }
}

function retainXml(pair: string, before: string, after: string) {
  snapshots.set(pair, { before, after, visible: true });
  xmlSubscriptions ??= [vscode.workspace.registerTextDocumentContentProvider(xmlScheme, {
    provideTextDocumentContent(uri) {
      const pair = snapshots.get(uri.authority);
      if (!pair) throw new Error("The captured form comparison is no longer available.");
      return uri.path.endsWith("/before/Form.xml") ? pair.before : pair.after;
    },
  }), vscode.window.tabGroups.onDidChangeTabs(collectXml)];
  return () => {
    const snapshot = snapshots.get(pair);
    if (snapshot) snapshot.visible = false;
    collectXml();
  };
}

function snapshotXmlUris(pair: string) {
  return ["before", "after"].map(side => vscode.Uri.from({scheme: xmlScheme, authority: pair, path: `/${side}/Form.xml`}));
}

export async function openFormDiff(entry: ScmFileEntry, ctx: ScmFileActionsContext, executable: string, extension: vscode.Uri): Promise<boolean> {
  const {uri} = entry.change;
  if (!vscode.workspace.isTrusted || entry.group === "merge" || !/\/Ext\/Form\.xml$/i.test(uri.path)) return false;
  const {before, after} = formVersionUris(entry, ctx.api);
  const locale = vscode.env.language, ru = locale.startsWith("ru");
  const openOriginalXml = async () => {
    const empty = async () => ctx.repository.scmProvider === "eska"
      ? ctx.api.toGitUri(uri, SCM_EMPTY)
      : (await vscode.workspace.openTextDocument({language:"xml", content:""})).uri;
    const left = before ?? await empty(), right = after ?? await empty();
    ctx.validate();
    await vscode.commands.executeCommand("vscode.diff", left, right, entry.label);
  };
  const maxXmlBytes = 16 * 1024 * 1024;
  async function read(side?: vscode.Uri) {
    if (!side) return null;
    if (side.scheme === "file") {
      const info = await lstat(side.fsPath);
      if (!info.isFile() || info.size > maxXmlBytes
        || !relativeFile(await realpath(ctx.repository.rootUri.fsPath), await realpath(side.fsPath))) throw new Error();
    }
    const bytes = await vscode.workspace.fs.readFile(side);
    if (bytes.length > maxXmlBytes) throw new Error();
    // Reject invalid UTF-8 rather than quietly replacing bytes in the captured revision.
    return new TextDecoder("utf-8",{fatal:true}).decode(bytes);
  }
  async function project(xml: string | null) {
    if (xml === null) return null;
    const model = await runtimeJson(executable, ["__form-snapshot"], {timeout:30000,input:xml});
    if (!isRecord(model) || !isRecord(model.root)) throw new Error();
    return model;
  }
  let models, revisions: readonly [string | null, string | null];
  const head = entry.change.indexEntry?.head ?? ctx.repository.state.HEAD?.commit;
  const refs: [FormSide,FormSide] = entry.group === "index" ? ["head","index"] : ["index","working"];
  try {
    [revisions, models] = await vscode.window.withProgress({
      location: vscode.ProgressLocation.Window,
      title: ru ? "ESKA: Сравнение формы" : "ESKA: Comparing form",
    }, async () => {
      const revisions = await Promise.all([read(before),read(after)] as const);
      // Do not share models across sides: the context may differ even when Form.xml is the same.
      const models = await Promise.all(revisions.map(async (xml,i) => {
        const source = i === 0 && [Status.IndexRenamed,Status.IntentToRename].some(status => status === entry.change.status) ? entry.change.originalUri : uri;
        const contextual = xml !== null && await scmContext(executable,ctx,source,refs[i]!,xml,head);
        if (contextual) return contextual;
        return {model:await project(xml), profile:undefined, limited:xml !== null, fingerprint:undefined, automaticCommandsOmitted:false};
      }));
      return [revisions, models] as const;
    });
  }
  catch {
    ctx.validate();
    const compareXml = ru ? "Сравнить XML" : "Compare XML";
    const choice = await vscode.window.showWarningMessage(
      ru ? "Не удалось построить визуальное сравнение формы." : "Could not build a visual form comparison.",
      compareXml,
    );
    if (choice === compareXml && vscode.workspace.isTrusted) {
      ctx.validate();
      await openOriginalXml();
    }
    return true;
  }
  ctx.validate();
  const identity = createHash("sha256").update(JSON.stringify([uri.toString(), before?.toString(), after?.toString(), entry.group, revisions, models.map(model=>model.fingerprint)])).digest("hex");
  const existing = comparisons.get(identity);
  if (existing) { existing.reveal(); return true; }

  const releaseXml = retainXml(identity, revisions[0] ?? "", revisions[1] ?? "");
  const pairLabel = entry.group === "index" ? ["HEAD", ru ? "Индекс" : "Index"] : [
    ru ? "Индекс" : "Index", ru ? "Рабочая копия" : "Working tree",
  ];
  const payload = {
    type:"scmFormDiff", id:identity, before:models[0]?.model, after:models[1]?.model, pairLabel,
    profiles:models.map(side=>side.profile),
    identical:revisions[0] !== null && revisions[0] === revisions[1],
    incomplete:JSON.stringify(models[0]?.model?.unmapped ?? null) !== JSON.stringify(models[1]?.model?.unmapped ?? null),
    limited:models.map(side=>side.limited),
    automaticCommandsOmitted:models.map(side=>side.automaticCommandsOmitted),
    contextual:models.map(side=>!!side.fingerprint),
    locale,culture:Intl.DateTimeFormat().resolvedOptions().locale,os:process.platform,strings:formStrings(locale),
  };
  const out = vscode.Uri.joinPath(extension,"out"), pictures = vscode.Uri.joinPath(extension,"resources","forms","jet");
  let main: vscode.WebviewPanel | undefined, detached: vscode.WebviewPanel | undefined;
  let state: Record<string, unknown> | undefined;
  let moving = false;
  function openPanel(role: "main" | "detached") {
    const panel = vscode.window.createWebviewPanel("eska.scmFormDiff",entry.label,vscode.ViewColumn.Active,
      {enableScripts:true,localResourceRoots:[out,pictures]});
    const web = panel.webview, nonce = randomBytes(16).toString("hex");
    const asset = (file:string) => web.asWebviewUri(vscode.Uri.joinPath(out,file));
    const receive = web.onDidReceiveMessage(async message => {
      if (!isRecord(message)) return;
      if (message.type === "xml") await vscode.commands.executeCommand("vscode.diff", ...snapshotXmlUris(identity), entry.label);
      if (message.type === "ready") await web.postMessage({...payload, role, state});
      if (message.type === "comparisonState" && isRecord(message.state)) state = message.state;
      if (message.type === "comparisonDetach" && role === "main" && !moving) {
        if (detached) { detached.reveal(undefined,false); return; }
        moving = true;
        try {
          detached = openPanel("detached");
          if (!await movePreviewToNewWindow(detached)) void vscode.window.showWarningMessage(formStrings(locale).floatFailed ?? "");
        } finally { moving = false; }
      }
      if (message.type === "comparisonDock" && role === "detached") {
        main ??= openPanel("main");
        main.reveal(undefined,false);
        void main.webview.postMessage({type:"restoreComparison", state});
        panel.dispose();
      }
    });
    panel.onDidDispose(() => {
      receive.dispose();
      if (role === "main") main = undefined;
      else {
        detached = undefined;
        void main?.webview.postMessage({type:"restoreComparison", state});
      }
      if (!main && !detached) { comparisons.delete(identity); releaseXml(); }
    });
    web.html = `<!doctype html><html lang="${ru ? "ru" : "en"}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}' ${web.cspSource} 'wasm-unsafe-eval'; style-src ${web.cspSource} 'unsafe-inline'; font-src ${web.cspSource}; img-src ${web.cspSource} data:; connect-src ${web.cspSource}"><link rel="stylesheet" href="${asset("form-preview.css")}"></head><body data-mode="scm"><div id="root"></div><script id="form-preview-script" nonce="${nonce}" data-picture-root="${web.asWebviewUri(pictures)}/" src="${asset("form-preview.js")}"></script></body></html>`;
    return panel;
  }
  try {
    main = openPanel("main");
    comparisons.set(identity, { reveal: () => (detached ?? main)?.reveal(undefined,false) });
  } catch (error) {
    releaseXml();
    throw error;
  }
  return true;
}
