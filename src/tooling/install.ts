import { createHash } from "node:crypto";
import { chmod, copyFile, lstat, mkdtemp, statfs, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { compareVersions } from "../installation.js";
import { isRecord } from "../protocol.js";
import type { DiagnosticLog } from "../diagnostics.js";
import { COMPONENTS, PROJECT_CONFIG, ToolFailure, assertCurrent, exactKeys, stableVersion, TOOL_NAMES, type NativeTarget, type ToolKind, type InstallKind, type ComponentName } from "./contracts.js";
import { componentPackage, unpackComponent, type ComponentPackage } from "./archive.js";
import { checksum, destination, fileHash, installationLock, readMetadata, recoverAbandonedClaim, writeJson } from "./files.js";
import { inspectAnalyzer, inspectComponentContract, type ToolInfo } from "./inspect.js";
import { hostTarget, NIGHTLY_TAG, type AnalyzerChannel, type ToolRelease } from "./releases.js";
import { cleanStage, pendingTransactions, publishTransaction, restoreTransaction } from "./transaction.js";

interface ComponentReceipt { schema_version: 1; method: "component-archive"; archive_sha256: string; package: ComponentPackage }
export interface ManagedAnalyzer {
  channel: AnalyzerChannel; tag: string; version: string; sha256: string; size: number;
}
interface AnalyzerReceipt extends ManagedAnalyzer {
  schema_version: 2; method: "upstream-binary"; target: NativeTarget; files: Record<string, string>;
}

/** Analyzer files have their own private root; the T97 root keeps only ESKA component receipts. */
export function toolRoot(root: string, kind: InstallKind): string { return kind === "analyzer" ? join(root, "analyzer") : root; }

/** Stable paths are independent of whichever executable a user explicitly selected. */
export function managedPath(root: string, kind: InstallKind, target?: NativeTarget): string {
  const windows = target ? target.includes("windows") : process.platform === "win32";
  return join(toolRoot(root, kind), "bin", `${TOOL_NAMES[kind]}${windows ? ".exe" : ""}`);
}

/** Map package notices into the exact namespace also owned by the Python installer. */
function componentFiles(value: ComponentPackage): Map<string, string> {
  return new Map(value.files.map(item => [item.executable ? item.path : `share/eska/${value.tool}/${item.path.slice("licenses/".length)}`, item.sha256]));
}

/** A missing receipt never authorizes replacement of an existing executable. */
async function componentReceipt(root: string, target: NativeTarget, tool: ComponentName = "eska-project"): Promise<ComponentReceipt | undefined> {
  const path = await destination(root, `components/${tool}.json`);
  if (!await lstat(path).catch(error => { if (error.code === "ENOENT") return undefined; throw error; })) return undefined;
  const value = await readMetadata(path);
  exactKeys(value, ["schema_version", "method", "archive_sha256", "package"]);
  if (value.schema_version !== 1 || value.method !== "component-archive") throw new ToolFailure("unmanaged", path);
  return { schema_version: 1, method: "component-archive", archive_sha256: checksum(value.archive_sha256), package: componentPackage(value.package, target, tool) };
}

/** Reject incompatible neighbouring components while preserving their files and independent versions. */
async function compatibleNeighbours(root: string, target: NativeTarget, selected: ComponentName): Promise<void> {
  for (const tool of COMPONENTS) {
    if (tool === selected) continue;
    const path = await destination(root, `components/${tool}.json`);
    if (!await lstat(path).catch(error => { if (error.code === "ENOENT") return undefined; throw error; })) continue;
    const receipt = await readMetadata(path);
    exactKeys(receipt, ["schema_version", "method", "archive_sha256", "package"]);
    if (receipt.schema_version !== 1 || receipt.method !== "component-archive" || !isRecord(receipt.package)) throw new ToolFailure("incompatible", tool);
    checksum(receipt.archive_sha256);
    const contract = receipt.package.contract;
    exactKeys(contract, ["schema_version", "tool", "target", "version", "config_schema", "bridge_schema", "metadata_api"]);
    stableVersion(contract.version);
    if (tool === "eska-project") exactKeys(contract.metadata_api, ["major", "minor"]);
    if (contract.schema_version !== 2 || contract.tool !== tool || contract.target !== target || contract.config_schema !== PROJECT_CONFIG
      || contract.bridge_schema !== 1 || (tool === "eska-project" ? !isRecord(contract.metadata_api) || contract.metadata_api.major !== 1
        || !Number.isSafeInteger(contract.metadata_api.minor) || (contract.metadata_api.minor as number) < 12 : contract.metadata_api !== null)
      || receipt.package.version !== contract.version
      || receipt.package.tool !== tool || receipt.package.target !== target) throw new ToolFailure("incompatible", tool);
  }
}

/** Validate all prior owned bytes before replacement, including notices and the receipt itself. */
async function verifyFiles(root: string, files: Map<string, string>): Promise<void> {
  for (const [name, expected] of files) {
    const path = await destination(root, name);
    if (await fileHash(path) !== expected) throw new ToolFailure("modified", path);
  }
}

/** Reject unmanaged collisions, pending recovery, downgrades and changed payloads under the same version. */
async function preflight(root: string, old: Map<string, string>, next: Iterable<string>, current: string | undefined,
  release: ToolRelease<InstallKind>, same: boolean): Promise<void> {
  const pending = await pendingTransactions(root);
  if (pending.length) throw new ToolFailure("recovery", pending[0]);
  if (current && (compareVersions(release.version, current) < 0 || (release.version === current && !same))) throw new ToolFailure("incompatible", "version-replacement");
  await verifyFiles(root, old);
  for (const name of next) if (!old.has(name) && await fileHash(await destination(root, name)) !== null) throw new ToolFailure("unmanaged", name);
}

/** Both frontends compute receipts identically enough to verify and update each other's managed project files. */
async function receiptHash(root: string, name: string, files: Map<string, string>): Promise<void> {
  const hash = await fileHash(await destination(root, name));
  if (hash) files.set(name, hash);
}

/** Only exact downloaded bytes can enter the staging/probe/publication sequence. */
function verified(release: ToolRelease<InstallKind>, data: Buffer, kind: InstallKind): void {
  if (release.kind !== kind || release.restriction || !release.asset || release.target !== hostTarget()) throw new ToolFailure("incompatible", "release");
  if (data.length !== release.asset.size || createHash("sha256").update(data).digest("hex") !== checksum(release.asset.sha256)) throw new ToolFailure("checksum");
}

interface NativePackage { data: Buffer; release: ToolRelease<InstallKind> }

/** A receipt-backed VCS and Project share a claim, a rollback journal and a release version. */
export async function installComponent(root: string, data: Buffer, release: ToolRelease, log: DiagnosticLog, signal?: AbortSignal,
  vcsData?: Buffer | null): Promise<ToolInfo> {
  if (release.kind === "analyzer") throw new ToolFailure("incompatible", "component-kind");
  const packages: NativePackage[] = [{ data, release }];
  if (vcsData) {
    if (release.kind !== "project" || !release.vcsAsset) throw new ToolFailure("releaseUnavailable", "eska-vcs");
    packages.push({ data: vcsData, release: { kind: "vcs", target: release.target, version: release.version, asset: release.vcsAsset } });
  }
  for (const pkg of packages) verified(pkg.release, pkg.data, pkg.release.kind);
  return installationLock(root, signal, async () => {
    if (vcsData !== undefined && Boolean(await componentReceipt(root, release.target, "eska-vcs")) !== Boolean(vcsData)) {
      throw new ToolFailure("busy", "eska-vcs");
    }
    const stage = await mkdtemp(join(root, ".eska-component-"));
    try {
      const oldFiles = new Map<string, string>(), incoming = new Map<string, string>();
      const probes: (() => Promise<ToolInfo>)[] = [];
      let required = 0;
      for (const pkg of packages) {
        const tool = TOOL_NAMES[pkg.release.kind];
        if (tool === "bsl-analyzer-app") throw new ToolFailure("incompatible", tool);
        const payload = join(stage, tool), value = await unpackComponent(pkg.data, payload, release.target, signal, tool);
        if (value.version !== release.version) throw new ToolFailure("incompatible", "release-version");
        await compatibleNeighbours(root, release.target, tool);
        const previous = await componentReceipt(root, release.target, tool);
        const old = previous ? componentFiles(previous.package) : new Map<string, string>();
        const next = componentFiles(value), same = previous?.archive_sha256 === pkg.release.asset!.sha256;
        await preflight(root, old, next.keys(), previous?.package.version, pkg.release, same);
        const path = managedPath(root, pkg.release.kind, release.target);
        probes.push(async () => {
          await verifyFiles(root, next);
          return inspectComponentContract(path, stage, value.contract, log, signal);
        });
        if (same) continue;
        required += [...value.files, ...(previous?.package.files ?? [])].reduce((sum, file) => sum + file.size, 0);
        const executable = value.files.find(file => file.executable)!;
        await inspectComponentContract(join(payload, executable.path), stage, value.contract, log, signal);
        const receipt = join(payload, "receipt.json"), name = `components/${tool}.json`;
        await writeJson(receipt, { schema_version: 1, method: "component-archive", archive_sha256: pkg.release.asset!.sha256, package: value });
        if (previous) await receiptHash(root, name, old);
        for (const [key, hash] of old) oldFiles.set(key, hash);
        for (const file of value.files) {
          incoming.set(file.executable ? file.path : `share/eska/${tool}/${file.path.slice(9)}`, join(payload, file.path));
        }
        incoming.set(name, receipt);
      }
      let info: ToolInfo | undefined;
      const verify = async () => {
        for (const probe of probes) { const inspected = await probe(); info ??= inspected; }
      };
      if (incoming.size) {
        const space = await statfs(root);
        if (space.bavail * space.bsize < required + 16 * 1024 * 1024) throw new ToolFailure("io", "space");
        await publishTransaction(root, stage, vcsData ? "project-and-vcs" : TOOL_NAMES[release.kind], release.target,
          oldFiles, incoming, verify, signal);
      } else await verify();
      return info!;
    } finally { await cleanStage(stage); }
  });
}

/** Analyzer receipts own the exact fixed binary and bundled upstream notices in their private namespace. */
async function analyzerReceipt(root: string, target: NativeTarget): Promise<AnalyzerReceipt | undefined> {
  const path = await destination(root, "components/bsl-analyzer-app.json");
  if (!await lstat(path).catch(error => { if (error.code === "ENOENT") return undefined; throw error; })) return undefined;
  const value = await readMetadata(path);
  const fields = ["schema_version", "method", "version", "target", "sha256", "size", "files"];
  const legacy = isRecord(value) && value.schema_version === 1;
  exactKeys(value, legacy ? fields : [...fields, "channel", "tag"]);
  const version = stableVersion(value.version);
  const channel = legacy ? "stable" : value.channel, tag = legacy ? `v${version}` : value.tag;
  if ((!legacy && value.schema_version !== 2) || value.method !== "upstream-binary" || value.target !== target
    || (channel !== "nightly" && channel !== "stable") || typeof tag !== "string"
    || (channel === "nightly" ? !NIGHTLY_TAG.test(tag) : tag !== `v${version}`)
    || !Number.isSafeInteger(value.size) || (value.size as number) <= 0 || !isRecord(value.files)) throw new ToolFailure("receipt", path);
  const binary = `bin/bsl-analyzer-app${target.includes("windows") ? ".exe" : ""}`;
  for (const [name, hash] of Object.entries(value.files)) {
    if (name !== binary && !/^share\/eska\/bsl-analyzer-app\/(LICENSE-(APACHE|GPL|LGPL|MIT)|NOTICE)$/.test(name)) throw new ToolFailure("receipt", name);
    checksum(hash);
  }
  if (Object.keys(value.files).length !== 6 || value.files[binary] !== checksum(value.sha256)) throw new ToolFailure("receipt", path);
  return { ...value, schema_version: 2, channel, tag } as AnalyzerReceipt;
}

function analyzerChannel(release: ToolRelease): AnalyzerChannel {
  return release.analyzerChannel ?? "stable";
}

function analyzerTag(release: ToolRelease): string {
  return analyzerChannel(release) === "nightly" ? release.version : `v${release.version}`;
}

export function analyzerReleaseAction(current: ManagedAnalyzer | undefined, release: ToolRelease): "install" | "update" | "switch" | "current" {
  if (!current) return "install";
  const channel = analyzerChannel(release);
  if (current.channel !== channel) return "switch";
  if (channel === "stable") return compareVersions(release.version, current.version) > 0 ? "update" : "current";
  if (current.tag !== release.version) return "update";
  if (release.asset && (current.sha256 !== release.asset.sha256 || current.size !== release.asset.size)) throw new ToolFailure("incompatible", "analyzer-release-identity");
  return "current";
}

function sameAnalyzerIdentity(a: ManagedAnalyzer, b: ManagedAnalyzer | undefined): boolean {
  return !!b && a.channel === b.channel && a.tag === b.tag && a.sha256 === b.sha256 && a.size === b.size && a.version === b.version;
}

/** Release identity is independent from the verified executable's version; a switch is bound to the reviewed local receipt. */
export async function installAnalyzer(root: string, data: Buffer, release: ToolRelease, notices: string, signal?: AbortSignal,
  confirmedSwitch?: ManagedAnalyzer): Promise<ToolInfo> {
  verified(release, data, "analyzer");
  const channel = analyzerChannel(release), tag = analyzerTag(release);
  if (channel === "nightly" ? !NIGHTLY_TAG.test(tag) : stableVersion(release.version) !== release.version) {
    throw new ToolFailure("incompatible", "analyzer-release-identity");
  }
  root = toolRoot(root, "analyzer");
  return installationLock(root, signal, async () => {
    const previous = await analyzerReceipt(root, release.target), old = new Map(Object.entries(previous?.files ?? {}));
    const action = analyzerReleaseAction(previous, release);
    if ((action === "switch" && !sameAnalyzerIdentity(previous!, confirmedSwitch)) || (confirmedSwitch && action !== "switch")) {
      throw new ToolFailure("incompatible", "analyzer-channel-switch");
    }
    const asset = release.asset!;
    const sameBytes = previous?.sha256 === asset.sha256 && previous.size === asset.size;
    const name = `bin/bsl-analyzer-app${release.target.includes("windows") ? ".exe" : ""}`, path = join(root, name);
    const stage = await mkdtemp(join(root, ".eska-component-"));
    const inspect = async (executable: string, expected?: string): Promise<ToolInfo> => {
      const info = await inspectAnalyzer(executable, stage, signal);
      if (expected !== undefined && info.version !== expected) throw new ToolFailure("incompatible", "analyzer-release-version");
      return info;
    };
    try {
      const expected = channel === "stable" ? release.version : undefined;
      // Preserve same-version and downgrade rejection for Stable. Nightly never compares commits by SemVer.
      const currentVersion = channel === "stable" && action !== "switch" ? previous?.version : undefined;
      const noticeNames = ["LICENSE-APACHE", "LICENSE-GPL", "LICENSE-LGPL", "LICENSE-MIT", "NOTICE"];
      const keys = [name, ...noticeNames.map(notice => `share/eska/bsl-analyzer-app/${notice}`)];
      await preflight(root, old, keys, currentVersion, release, sameBytes);
      if (sameBytes && previous!.tag === tag) return await inspect(path, expected ?? previous!.version);

      const incoming = new Map<string, string>();
      const next = new Map([[name, asset.sha256]]);
      let staged: ToolInfo;
      if (sameBytes) {
        // Update the reviewed release receipt without replacing a byte-identical executable or notice.
        staged = await inspect(path, expected ?? previous!.version);
        for (const [file, hash] of old) next.set(file, hash);
      } else {
        const space = await statfs(root);
        if (space.bavail * space.bsize < data.length * 2 + 16 * 1024 * 1024) throw new ToolFailure("io", "space");
        const binary = join(stage, basename(name));
        await writeFile(binary, data, { flag: "wx", mode: 0o755 }); await chmod(binary, 0o755);
        staged = await inspect(binary, expected);
        incoming.set(name, binary);
        for (const notice of noticeNames) {
          const output = join(stage, notice), key = `share/eska/bsl-analyzer-app/${notice}`;
          await copyFile(join(notices, notice), output);
          incoming.set(key, output); next.set(key, (await fileHash(output))!);
        }
      }
      assertCurrent(signal);
      const receiptName = "components/bsl-analyzer-app.json";
      await writeJson(join(stage, "receipt.json"), { schema_version: 2, method: "upstream-binary", version: staged.version, channel, tag,
        target: release.target, sha256: asset.sha256, size: asset.size, files: Object.fromEntries(next) });
      incoming.set(receiptName, join(stage, "receipt.json"));
      // Receipt-only transitions must never send absent entries to the journal as deletions.
      const replaced = sameBytes ? new Map<string, string>() : old;
      if (previous) await receiptHash(root, receiptName, replaced);
      let info: ToolInfo | undefined;
      await publishTransaction(root, stage, "bsl-analyzer-app", release.target, replaced, incoming, async () => {
        await verifyFiles(root, next); info = await inspect(path, staged.version);
      }, signal);
      return info!;
    } finally { await cleanStage(stage); }
  });
}

export async function managedAnalyzer(root: string, target = hostTarget()): Promise<ManagedAnalyzer | undefined> {
  return analyzerReceipt(toolRoot(root, "analyzer"), target);
}

/** Managed version lookup is local; selecting a custom executable never adopts it into these receipts. */
export async function managedVersion(root: string, kind: InstallKind, target = hostTarget()): Promise<string | undefined> {
  return kind === "analyzer" ? (await managedAnalyzer(root, target))?.version : (await componentReceipt(root, target, TOOL_NAMES[kind]))?.package.version;
}

/** Explicit recovery restores verified transactions only and never removes unrecognized temporary/user directories. */
export async function recoverInstallation(root: string, kind: ToolKind, target = hostTarget()): Promise<void> {
  root = toolRoot(root, kind);
  await recoverAbandonedClaim(root);
  await installationLock(root, undefined, async () => {
    for (const stage of await pendingTransactions(root)) {
      await restoreTransaction(root, stage, TOOL_NAMES[kind], target);
      await cleanStage(stage);
    }
  });
}
