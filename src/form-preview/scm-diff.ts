import * as vscode from "vscode";
import { createHash, randomBytes } from "node:crypto";
import { realpath, lstat } from "node:fs/promises";
import { relativeFile } from "../reveal.js";
import { formBeforeSource, formVersionUris } from "./scm-versions.js";
import { SCM_EMPTY } from "../scm-actions.js";
import { isRecord } from "../protocol.js";
import { runtimeJson } from "../runtime-tools.js";
import { formStrings } from "./strings.js";
import { movePreviewToNewWindow } from "./window.js";
import { scmContext, StaleFormSnapshot, type ContextModel, type FormSide } from "./scm-context.js";
import { comparisonSides } from "./scm-comparison.js";
import type { ScmFileEntry, ScmFileActionsContext } from "../scm-file-actions.js";

const snapshots = new Map<string, { before: string; after: string; visible: boolean }>();
const comparisons = new Map<string, { reveal(): void }>();
const xmlScheme = "eska-scm-form-xml";
let xmlSubscriptions: vscode.Disposable[] | undefined;
type XmlPair = readonly [string | null, string | null];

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

function sameIdentitySpace(left?: ContextModel, right?: ContextModel): boolean {
  const identity = (side?: ContextModel) => {
    const root = side?.model.root;
    return isRecord(root) && isRecord(root.identity) ? root.identity : undefined;
  };
  const a = identity(left), b = identity(right);
  return !!a && !!b && typeof a.source === "string" && a.source === b.source && a.part === b.part;
}

export async function openFormDiff(entry: ScmFileEntry, ctx: ScmFileActionsContext, executable: string, extension: vscode.Uri): Promise<boolean> {
  const {uri} = entry.change;
  if (!vscode.workspace.isTrusted || entry.group === "merge" || !/\/Ext\/Form\.xml$/i.test(uri.path)) return false;
  const {before, after} = formVersionUris(entry, ctx.api);
  const repository = ctx.source ?? ctx.repository;
  const initialHead = repository.state.HEAD?.commit;
  const head = initialHead ?? entry.change.indexEntry?.head;
  const refs: [FormSide,FormSide] = entry.group === "index" ? ["head","index"] : ["index","working"];
  const sources = [formBeforeSource(entry), uri] as const;
  const locale = vscode.env.language, ru = locale.startsWith("ru");
  const openOriginalXml = async (captured?: XmlPair) => {
    if (captured && repository.readComparisonBlob) {
      // A legacy projector may fail after a successful, uncached ESKA read.
      const id = randomBytes(16).toString("hex");
      const release = retainXml(id, captured[0] ?? "", captured[1] ?? "");
      try { await vscode.commands.executeCommand("vscode.diff", ...snapshotXmlUris(id), entry.label); }
      finally { release(); }
      return;
    }
    const empty = async () => repository.scmProvider === "eska"
      ? ctx.api.toGitUri(uri, SCM_EMPTY)
      : (await vscode.workspace.openTextDocument({language:"xml", content:""})).uri;
    const left = before ?? await empty(), right = after ?? await empty();
    ctx.validate();
    await vscode.commands.executeCommand("vscode.diff", left, right, entry.label);
  };
  const maxXmlBytes = 16 * 1024 * 1024;
  async function read(i: 0 | 1) {
    const side = i ? after : before;
    if (!side) return null;
    const ref = refs[i];
    let bytes: Uint8Array | null;
    if (ref === "working") {
      const info = await lstat(side.fsPath);
      if (!info.isFile() || info.size > maxXmlBytes
        || !relativeFile(await realpath(repository.rootUri.fsPath), await realpath(side.fsPath))) throw new Error();
      bytes = await vscode.workspace.fs.readFile(side);
    } else {
      // The normal diff provider can still have a cached blob for the same path and status.
      const revision = ref === "head" ? head : "index";
      if (!revision || (ref === "head" && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision))) throw new StaleFormSnapshot();
      bytes = repository.readComparisonBlob
        ? await repository.readComparisonBlob(sources[i], revision)
        : await vscode.workspace.fs.readFile(ref === "head" ? ctx.api.toGitUri(sources[i],revision) : side);
      if (bytes === null) throw new StaleFormSnapshot();
    }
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
  let models, revisions: XmlPair | undefined;
  try {
    models = await vscode.window.withProgress({
      location: vscode.ProgressLocation.Window,
      title: ru ? "ESKA: Сравнение формы" : "ESKA: Comparing form",
    }, async () => {
      const pair = await Promise.all([read(0),read(1)] as const);
      revisions = pair;
      // Do not share models across sides: the context may differ even when Form.xml is the same.
      const contexts = await Promise.all(comparisonSides.map(i => pair[i] === null ? undefined
        : scmContext(executable,ctx,sources[i],refs[i],pair[i],head)));
      // Workspace member IDs and XML-only IDs are incompatible. Keep layer IDs intact.
      const useContext = pair.includes(null) || sameIdentitySpace(contexts[0],contexts[1]);
      try {
        return await Promise.all(comparisonSides.map(async i => {
          const xml = pair[i];
          const contextual = useContext && contexts[i];
          if (contextual) return contextual;
          return {model:await project(xml), profile:undefined, limited:xml !== null, fingerprint:undefined, automaticCommandsOmitted:false, missingPicture:false};
        }));
      } finally {
        // Even a failed legacy projection can lead to an explicit XML diff of the captured pair.
        await Promise.all(comparisonSides.map(async i => {
          if (pair[i] === null || refs[i] === "head" || (useContext && contexts[i])) return;
          const current = await read(i).catch(() => null);
          if (current !== pair[i]) throw new StaleFormSnapshot();
        }));
        if (entry.group === "index" && initialHead !== repository.state.HEAD?.commit)
          throw new StaleFormSnapshot();
      }
    });
  }
  catch (error) {
    ctx.validate();
    if (error instanceof StaleFormSnapshot) throw new Error(ctx.text("scmChanged"));
    const compareXml = ru ? "Сравнить XML" : "Compare XML";
    const choice = await vscode.window.showWarningMessage(
      ru ? "Не удалось построить визуальное сравнение формы." : "Could not build a visual form comparison.",
      compareXml,
    );
    if (choice === compareXml && vscode.workspace.isTrusted) {
      ctx.validate();
      await openOriginalXml(revisions);
    }
    return true;
  }
  ctx.validate();
  if (!revisions) throw new Error(ctx.text("scmChanged"));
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
    missingPicture:models.map(side=>side.missingPicture),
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
