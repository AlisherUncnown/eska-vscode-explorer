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
/** A detected revision change must not be downgraded to an XML-only comparison. */
export class StaleFormSnapshot extends Error {}

export interface ContextModel {
  model: Record<string, unknown>;
  profile: "taxi-8.3.27" | "version-8.5";
  limited: boolean;
  automaticCommandsOmitted: boolean;
  missingPicture: boolean;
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
      if (bytesRead !== file.size) throw new StaleFormSnapshot();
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
    // Each read request is a line. The (potentially large) final model has no newline.
    const parts: Buffer[] = [];
    let size = 0;
    function parse(): unknown {
      const bytes = Buffer.concat(parts, size);
      parts.length = size = 0;
      return JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(bytes));
    }
    for await (const chunk of child.stdout) {
      if (!Buffer.isBuffer(chunk)) throw new Error("Invalid form snapshot");
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        const part = chunk.subarray(start, newline < 0 ? chunk.length : newline);
        size += part.length;
        if (size > maxReceived) throw new Error("Context result exceeds size limit");
        if (part.length) parts.push(part);
        if (newline < 0) break;
        start = newline + 1;
        const message = parse();
        if (!isRecord(message) || message.type !== "read" || typeof message.path !== "string") throw new Error("Invalid form snapshot");
        const value = await read(message.path);
        child.stdin.write(JSON.stringify(value?.toString("base64") ?? null)+"\n");
      }
    }
    if (await exit === 0) return parse();
  } finally { child.stdin.destroy(); if (child.exitCode === null) child.kill(); }
}

/** Unsupported context is optional. Changing inputs invalidate the entire pair. */
export async function scmContext(executable: string, ctx: ScmFileActionsContext, source: vscode.Uri, side: FormSide,
  capturedXml: string, head: string | undefined): Promise<ContextModel | undefined> {
  try {
    const repository = ctx.source ?? ctx.repository;
    const root = await realpath(repository.rootUri.fsPath);
    const path = relativePath(repository.rootUri.fsPath,source.fsPath);
    const index = side === "index" ? await indexStamp(root) : undefined;
    if (side === "head" && !head?.match(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)) return;
    async function read(name: string) {
      const parts = components(name);
      if (side === "working") return workFile(root,parts);
      const file = vscode.Uri.joinPath(repository.rootUri,...parts);
      const revision = side === "head" ? head! : "index";
      if (repository.readComparisonBlob) return repository.readComparisonBlob(file,revision);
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
      if (name === path) {
        // The first read was valid UTF-8. A missing or now undecodable blob is a different revision.
        let xml: string | undefined;
        if (bytes && bytes.length <= maxFile) {
          try { xml = new TextDecoder("utf-8",{fatal:true}).decode(bytes); }
          catch { throw new StaleFormSnapshot(); }
        }
        if (xml !== capturedXml) throw new StaleFormSnapshot();
      }
      if ((bytes?.length ?? 0) > maxFile || total > maxTotal) throw new Error("Form context exceeds size limit");
      inputs.set(name,digest(bytes));
      return bytes;
    });
    if (side === "index" && index !== await indexStamp(root)) throw new StaleFormSnapshot();
    if (!isRecord(value) || value.type !== "result" || !isRecord(value.model) || !isRecord(value.model.root)
      || (value.profile !== "taxi-8.3.27" && value.profile !== "version-8.5") || !inputs.get(path)) return;
    // A worktree has no transaction ID. Reject a mixed capture rather than presenting it as exact.
    if (side === "working") {
      for (const [file, hash] of inputs) if (digest(await read(file)) !== hash) throw new StaleFormSnapshot();
    }
    const appearance = value.model.diagnostics;
    const missingPicture = value.missingPicture === true || isRecord(appearance) && Array.isArray(appearance.appearance)
      && appearance.appearance.some(item => isRecord(item) && item.code === "picture_unavailable");
    const automaticCommandsOmitted = value.automaticCommandsOmitted === true;
    return {model:value.model,profile:value.profile,limited:value.limited === true || missingPicture || automaticCommandsOmitted,
      automaticCommandsOmitted,missingPicture,
      fingerprint:createHash("sha256").update(JSON.stringify([...inputs].sort(([a],[b]) => a.localeCompare(b,"en")))).digest("hex")};
  } catch (error) {
    if (error instanceof StaleFormSnapshot) throw error;
    return;
  }
}
