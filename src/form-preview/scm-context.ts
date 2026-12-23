import * as vscode from "vscode";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { join, sep } from "node:path";
import { relativeFile } from "../reveal.js";
import { isRecord } from "../protocol.js";
import type { ScmFileActionsContext } from "../scm-file-actions.js";

const maxFile = 32 * 1024 * 1024;
const maxReceived = 38 * 1024 * 1024;
const maxInputs = 1024;
const maxTotal = 48 * 1024 * 1024;

export type FormSide = "head" | "index" | "working";
export interface ContextModel {
  model: Record<string, unknown>;
  profile: "taxi-8.3.27" | "version-8.5";
  limited: boolean;
  automaticCommandsOmitted: boolean;
  fingerprint: string;
}

function relativePath(root: string, file: string): string {
  const relative = relativeFile(root, file)?.split(sep).join("/");
  if (!relative) throw new Error("Unowned form source");
  return relative;
}

function components(path: string): string[] {
  const parts = path.split("/");
  if (path.length > 32_000 || parts.length > 64 || parts.some(part =>
    !part || part === "." || part === ".." || part.toLowerCase() === ".git" || /[\\:\0]/.test(part))) {
    throw new Error("Invalid form dependency");
  }
  return parts;
}

function missing(error: unknown): boolean {
  const code = (error as {code?: unknown})?.code;
  return code === "ENOENT" || code === "FileNotFound";
}

function digest(value: Uint8Array | null): string | null {
  return value === null ? null : createHash("sha256").update(value).digest("hex");
}

async function indexStamp(root: string): Promise<string> {
  const git = join(root, ".git");
  if (!(await lstat(git)).isDirectory() || process.env.GIT_INDEX_FILE) throw new Error("Unsupported Git index location");
  try {
    const index = await lstat(join(git,"index"),{bigint:true});
    if (!index.isFile()) throw new Error("Unsupported Git index");
    return [index.dev,index.ino,index.size,index.mtimeNs,index.ctimeNs].join(":");
  } catch (error) {
    if (missing(error)) return "missing";
    throw error;
  }
}

async function workFile(root: string, parts: readonly string[]): Promise<Buffer | null> {
  const target = join(root,...parts);
  try {
    // Match Designer's directory containment checks. Do not copy repository links or devices.
    const expected = await realpath(target);
    if (!relativeFile(root,expected) || (process.platform === "win32" ? expected.toLowerCase() !== target.toLowerCase() : expected !== target) || !(await lstat(target)).isFile()) throw new Error("Non-regular form dependency");
    const handle = await open(expected,constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const file = await handle.stat();
      if (!file.isFile() || file.size > maxFile) throw new Error("Form dependency exceeds size limit");
      const data = Buffer.alloc(file.size + 1);
      const {bytesRead} = await handle.read(data);
      if (bytesRead !== file.size) throw new Error("Form dependency changed while reading");
      return data.subarray(0,bytesRead);
    } finally { await handle.close(); }
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

async function projectContext(executable: string, path: string, read: (path: string) => Promise<Buffer | null>): Promise<unknown> {
  const child = spawn(executable, ["__form-snapshot-context"], {stdio:["pipe","pipe","ignore"], windowsHide:true, timeout:30_000});
  const exit = new Promise<number|null>(resolve => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  child.stdin.on("error",()=>{});
  child.stdin.write(JSON.stringify(path)+"\n");
  try {
    let output = "";
    child.stdout.setEncoding("utf8");
    for await (const chunk of child.stdout) {
      output += chunk;
      if (Buffer.byteLength(output) > maxReceived) throw new Error("Context result exceeds size limit");
      for (let newline = output.indexOf("\n"); newline >= 0; newline = output.indexOf("\n")) {
        const message: unknown = JSON.parse(output.slice(0,newline));
        output = output.slice(newline+1);
        if (!isRecord(message) || message.type !== "read" || typeof message.path !== "string") throw new Error("Invalid form snapshot");
        const value = await read(message.path);
        child.stdin.write(JSON.stringify(value?.toString("base64") ?? null)+"\n");
      }
    }
    if (await exit === 0) return JSON.parse(output) as unknown;
  } finally { child.stdin.destroy(); if (child.exitCode === null) child.kill(); }
}

/** Build only from one side's exact point inputs. Unsupported/moving sides use an explicit XML-only fallback. */
export async function scmContext(executable: string, ctx: ScmFileActionsContext, source: vscode.Uri, side: FormSide,
  capturedXml: string, head: string | undefined): Promise<ContextModel | undefined> {
  try {
    const root = await realpath(ctx.repository.rootUri.fsPath);
    const path = relativePath(ctx.repository.rootUri.fsPath,source.fsPath);
    const index = side === "index" ? await indexStamp(root) : undefined;
    if (side === "head" && !head?.match(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)) return;
    async function read(name: string) {
      const parts = components(name);
      if (side === "working") return workFile(root,parts);
      const file = vscode.Uri.joinPath(ctx.repository.rootUri,...parts);
      const revision = side === "head" ? head! : "index";
      if (ctx.repository.readComparisonBlob) return ctx.repository.readComparisonBlob(file,revision);
      try {
        const uri = ctx.api.toGitUri(file,side === "head" ? revision : "");
        return Buffer.from(await vscode.workspace.fs.readFile(uri));
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    }
    const inputs = new Map<string,string|null>();
    let total = 0;
    const value = await projectContext(executable,path,async name => {
      if (inputs.size >= maxInputs || inputs.has(name)) throw new Error("Invalid snapshot request");
      const bytes = await read(name);
      total += bytes?.length ?? 0;
      if ((bytes?.length ?? 0) > maxFile || total > maxTotal) throw new Error("Form context exceeds size limit");
      if (name === path && (!bytes || new TextDecoder("utf-8",{fatal:true}).decode(bytes) !== capturedXml)) {
        throw new Error("Form XML changed before model capture");
      }
      inputs.set(name,digest(bytes));
      return bytes;
    });
    if (!isRecord(value) || value.type !== "result" || !isRecord(value.model) || !isRecord(value.model.root)
      || (value.profile !== "taxi-8.3.27" && value.profile !== "version-8.5") || !inputs.get(path)
      || (side === "index" && index !== await indexStamp(root))) return;
    // A worktree has no transaction ID. Reject a mixed capture rather than presenting it as exact.
    if (side === "working") {
      for (const [file, hash] of inputs) if (digest(await read(file)) !== hash) return;
    }
    const appearance = value.model.diagnostics;
    const missingPicture = isRecord(appearance) && Array.isArray(appearance.appearance)
      && appearance.appearance.some(item => isRecord(item) && item.code === "picture_unavailable");
    return {model:value.model,profile:value.profile,limited:value.limited === true || missingPicture,
      automaticCommandsOmitted:value.automaticCommandsOmitted === true,
      fingerprint:createHash("sha256").update(JSON.stringify([...inputs].sort(([a],[b]) => a.localeCompare(b,"en")))).digest("hex")};
  } catch { return; }
}
