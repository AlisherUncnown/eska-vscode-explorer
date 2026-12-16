import type * as vscode from "vscode";
import { randomUUID } from "node:crypto";

export interface PngReviewImage { label: string; png: string | null }

/** A review owns only its acknowledgement; the backend revalidates the exact plan before writing. */
export class ApplyReview {
  private readonly pending = new Set<() => void>();

  constructor(private readonly api: typeof vscode) {}

  show(title: string, detail: string, accept: string | null, cancel: string, images?: readonly PngReviewImage[],
    source?: { title: string; label: string; open(): void }): Promise<boolean> {
    const panel = this.api.window.createWebviewPanel("eska.applyReview", title, this.api.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: [], enableFindWidget: true });
    const nonce = randomUUID();
    panel.webview.html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
      <style nonce="${nonce}">
      *{box-sizing:border-box}body{margin:0;color:var(--vscode-foreground);background:var(--vscode-editor-background);font-family:var(--vscode-font-family)}
      main{height:100vh;display:grid;grid-template-rows:auto minmax(0,1fr) auto;gap:16px;padding:20px;max-width:1200px;margin:auto}
      h1{font-size:18px;font-weight:500;margin:0;overflow-wrap:anywhere}
      #content{min-height:0;display:grid;grid-template-rows:auto minmax(0,1fr);gap:10px}
      #images{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}#images:empty{display:none}#content:has(#images:empty){grid-template-rows:minmax(0,1fr);gap:0}
      #images figure{margin:0;min-width:0}#images figcaption{margin-bottom:4px;overflow-wrap:anywhere}
      #images .preview{height:min(24vh,180px);display:grid;place-items:center;overflow:hidden;border:1px solid var(--vscode-panel-border);
        background-color:var(--vscode-editor-background);background-image:conic-gradient(var(--vscode-editor-lineHighlightBackground) 25%,transparent 0 50%,var(--vscode-editor-lineHighlightBackground) 0 75%,transparent 0);background-size:16px 16px}
      #images img{display:block;max-width:100%;max-height:min(24vh,180px);object-fit:contain}
      pre{margin:0;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.7 var(--vscode-editor-font-family);padding:12px;border:1px solid var(--vscode-panel-border)}
      pre:focus{outline:1px solid var(--vscode-focusBorder)}footer{display:flex;gap:12px;flex-wrap:wrap}
      button{border:1px solid transparent;padding:7px 14px;cursor:pointer;color:var(--vscode-button-foreground);background:var(--vscode-button-background);font:inherit}
      button:hover{background:var(--vscode-button-hoverBackground)}button:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:2px}
      #source{margin-inline-end:auto}#source,#cancel{color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground)}
      #kind{margin:0 0 4px;color:var(--vscode-descriptionForeground)}
      main:has(#source:not([hidden])) pre{font:inherit;align-self:start;max-height:100%;border:0;padding:4px 0}
      main:has(#source:not([hidden])) footer{justify-content:flex-end;border-top:1px solid var(--vscode-panel-border);padding-top:8px}
      @media(max-height:260px){main{padding:8px;gap:6px}h1{font-size:14px}button{padding:3px 8px}}
      </style></head><body><main id="root"><header><p id="kind" hidden></p><h1 id="title"></h1></header><div id="content"><section id="images"></section><pre id="changes" tabindex="0" role="region"></pre></div>
      <footer><button id="source" hidden></button><button id="accept" disabled></button><button id="cancel"></button></footer></main>
      <script nonce="${nonce}">
      const api=acquireVsCodeApi();
      const accept=document.getElementById('accept'), cancel=document.getElementById('cancel'), changes=document.getElementById('changes');
      const pictures=document.getElementById('images'), source=document.getElementById('source'), kind=document.getElementById('kind');
      window.addEventListener('message',event=>{const value=event.data;if(value?.type!=='review')return;
        document.getElementById('title').textContent=value.title;changes.textContent=value.detail;changes.setAttribute('aria-label',value.title);
        pictures.replaceChildren();
        for(const entry of Array.isArray(value.images)?value.images.slice(0,2):[]){
          const card=document.createElement('figure'),caption=document.createElement('figcaption'),canvas=document.createElement('div');
          caption.textContent=entry.label;canvas.className='preview';card.append(caption,canvas);
          if(typeof entry.png==='string' && entry.png.length<=5592408 && /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(entry.png)){
            const image=document.createElement('img');image.alt=entry.label;image.src='data:image/png;base64,'+entry.png;canvas.append(image);
          }
          pictures.append(card);
        }
        source.hidden=!value.source;source.textContent=value.source;kind.hidden=!value.kind;kind.textContent=value.kind;accept.textContent=value.accept;accept.hidden=value.accept===null;accept.disabled=value.accept===null;cancel.textContent=value.cancel;if(!value.source)changes.focus();});
      source.onclick=()=>api.postMessage({type:'source'});
      accept.addEventListener('click',()=>{accept.disabled=true;api.postMessage({type:'accept'});});
      cancel.addEventListener('click',()=>api.postMessage({type:'cancel'}));
      window.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();api.postMessage({type:'cancel'});}});
      api.postMessage({type:'ready'});
      </script></body></html>`;
    return new Promise(resolve => {
      let settled = false;
      const finish = (accepted: boolean): void => {
        if (settled) return;
        settled = true;
        this.pending.delete(abort);
        received.dispose(); closed.dispose();
        panel.dispose(); resolve(accepted);
      };
      const abort = (): void => finish(false);
      const closed = panel.onDidDispose(abort);
      const received = panel.webview.onDidReceiveMessage((value: unknown) => {
        if (!value || typeof value !== "object" || !("type" in value)) return;
        if (value.type === "ready") void panel.webview.postMessage({ type: "review", title, detail, accept, cancel, source: source?.label, kind: source?.title, ...(images ? { images } : {}) });
        else if (value.type === "source") source?.open();
        else if (value.type === "accept" && accept !== null) finish(true);
        else if (value.type === "cancel") finish(false);
      });
      this.pending.add(abort);
    });
  }

  dispose(): void { for (const abort of [...this.pending]) abort(); }
}
