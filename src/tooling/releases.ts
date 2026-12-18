import { createHash } from "node:crypto";
import { isRecord } from "../protocol.js";
import { TOOL_NAMES, ToolFailure, analyzerAsset, assertCurrent, nativeTarget, stableVersion, type NativeTarget, type ToolKind, type InstallKind } from "./contracts.js";
import { checksum, strictJson } from "./files.js";
import { MAX_ARCHIVE } from "./archive.js";

export interface Asset { name: string; url: string; sha256: string; size: number }
export type AnalyzerChannel = "stable" | "nightly";
export interface ToolRelease<K extends InstallKind = ToolKind> {
  kind: K; vcsAsset?: Asset; version: string; target: NativeTarget; asset?: Asset; restriction?: string;
  // Nightly has a release identity, not a version claim about the executable.
  analyzerChannel?: "nightly";
}
export const NIGHTLY_TAG = /^nightly-[0-9a-f]{40}$/;
const REPOSITORIES = { vcs: "odineska/eska", project: "odineska/eska", analyzer: "itrous/bsl-analyzer", formatter: "odineska/eska", debugger: "odineska/eska" } as const;
let target: NativeTarget | undefined;

/** Resolve the extension host's runtime rather than the desktop UI's platform in Remote workspaces. */
export function hostTarget(): NativeTarget {
  if (target) return target;
  const report = process.platform === "linux" ? process.report.getReport() : undefined;
  const header = isRecord(report) && isRecord(report.header) ? report.header : undefined;
  target = nativeTarget(process.platform, process.arch, typeof header?.glibcVersionRuntime === "string");
  return target;
}

/** Bound response bytes and total elapsed time; an aborted fetch never publishes a completed download. */
export async function fetchBytes(url: string, limit: number, signal?: AbortSignal): Promise<Buffer> {
  assertCurrent(signal);
  const source = new URL(url);
  if (source.protocol !== "https:" || source.username || source.password) throw new ToolFailure("network", "https");
  const combined = AbortSignal.any([AbortSignal.timeout(limit > 4 * 1024 * 1024 ? 180_000 : 30_000), ...(signal ? [signal] : [])]);
  try {
    const response = await fetch(url, { signal: combined, headers: { "User-Agent": "eska-explorer", "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2026-03-10" } });
    if (!response.ok || !response.body || new URL(response.url).protocol !== "https:") throw new ToolFailure("network", `http-${response.status}`);
    const declared = response.headers.get("content-length");
    if (declared && Number(declared) > limit) { await response.body.cancel(); throw new ToolFailure("network", "size"); }
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of response.body) {
      assertCurrent(signal); size += chunk.length;
      if (size > limit) throw new ToolFailure("network", "size");
      chunks.push(Buffer.from(chunk));
    }
    assertCurrent(signal);
    return Buffer.concat(chunks);
  } catch (error) {
    assertCurrent(signal);
    throw error instanceof ToolFailure ? error : new ToolFailure("network", source.hostname, { cause: error });
  }
}

/** Only an exact named asset in the expected official release can become an installation proposal. */
export function parseRelease<K extends InstallKind>(kind: K, target: NativeTarget, value: unknown): ToolRelease<K> {
  if (!isRecord(value) || value.draft !== false || value.prerelease !== false || typeof value.tag_name !== "string" || !value.tag_name.startsWith("v")
    || !Array.isArray(value.assets)) throw new ToolFailure("releaseUnavailable", "release");
  const version = stableVersion(value.tag_name.slice(1));
  const result: ToolRelease<K> = { kind, version, target };
  const name = kind === "analyzer" ? analyzerAsset(target) : `${TOOL_NAMES[kind]}-${version}-${target}.zip`;
  const selected = releaseAsset(result, `v${version}`, name, value.assets);
  if (kind === "project" && selected.asset) {
    const vcs = parseRelease("vcs", target, value);
    if (vcs.asset) selected.vcsAsset = vcs.asset;
  }
  return selected;
}

function releaseAsset<K extends InstallKind>(release: ToolRelease<K>, tag: string, name: string, assets: unknown[]): ToolRelease<K> {
  const candidates = assets.filter(asset => isRecord(asset) && asset.name === name);
  if (candidates.length !== 1) return { ...release, restriction: `missing-asset:${name}` };
  const asset = candidates[0];
  if (!isRecord(asset) || !Number.isSafeInteger(asset.size) || (asset.size as number) <= 0 || (asset.size as number) > MAX_ARCHIVE
    || asset.state !== "uploaded" || typeof asset.digest !== "string" || !asset.digest.startsWith("sha256:")
    || asset.browser_download_url !== `https://github.com/${REPOSITORIES[release.kind]}/releases/download/${tag}/${name}`) {
    return { ...release, restriction: "asset-integrity" };
  }
  return { ...release, asset: { name, url: asset.browser_download_url as string, sha256: checksum(asset.digest.slice(7)), size: asset.size as number } };
}

/** Pick the newest published, commit-bound prerelease, never an older usable asset or a Stable fallback. */
export function parseAnalyzerNightly(target: NativeTarget, releases: unknown[]): ToolRelease<"analyzer"> {
  const name = analyzerAsset(target);
  let latest: { tag: string; published: number; assets: unknown[] } | undefined;
  for (const release of releases) {
    if (!isRecord(release) || release.draft !== false || release.prerelease !== true || typeof release.tag_name !== "string"
      || !NIGHTLY_TAG.test(release.tag_name) || release.target_commitish !== release.tag_name.slice(8)
      || typeof release.published_at !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(release.published_at)) continue;
    const published = Date.parse(release.published_at);
    if (!Number.isFinite(published) || new Date(published).toISOString().replace(".000Z", "Z") !== release.published_at) continue;
    const tag = release.tag_name;
    if (!latest || published > latest.published || (published === latest.published && tag > latest.tag)) {
      latest = { tag, published, assets: Array.isArray(release.assets) ? release.assets : [] };
    }
  }
  if (!latest) throw new ToolFailure("releaseUnavailable", "analyzer-nightly");
  return releaseAsset({ kind: "analyzer", version: latest.tag, target, analyzerChannel: "nightly" }, latest.tag, name, latest.assets);
}

/** Missing upstream packages remain explicit; neither another channel nor a full ESKA installer is substituted. */
export async function latestToolRelease(kind: ToolKind, target = hostTarget(), signal?: AbortSignal, channel: AnalyzerChannel = "stable"): Promise<ToolRelease> {
  const releases = `https://api.github.com/repos/${REPOSITORIES[kind]}/releases`;
  if (kind === "analyzer" && channel === "nightly") {
    analyzerAsset(target); // Unsupported hosts do not query or select another architecture.
    const candidates: unknown[] = [];
    for (let page = 1; page <= 3; page++) {
      const current = strictJson(await fetchBytes(`${releases}?per_page=100&page=${page}`, 4 * 1024 * 1024, signal));
      if (!Array.isArray(current) || current.length > 100) throw new ToolFailure("releaseUnavailable", "analyzer-nightly");
      candidates.push(...current);
      if (current.length < 100) return parseAnalyzerNightly(target, candidates);
    }
    // GitHub paginates by creation, not publication time; never claim an incomplete scan found the newest release.
    throw new ToolFailure("releaseUnavailable", "analyzer-nightly-page-limit");
  }
  return parseRelease(kind, target, strictJson(await fetchBytes(`${releases}/latest`, 4 * 1024 * 1024, signal)));
}

/** Verify the release-provided digest and exact size before opening or executing an asset. */
export async function downloadAsset(asset: Asset, signal?: AbortSignal): Promise<Buffer> {
  const data = await fetchBytes(asset.url, Math.min(asset.size, MAX_ARCHIVE), signal);
  if (data.length !== asset.size || createHash("sha256").update(data).digest("hex") !== checksum(asset.sha256)) throw new ToolFailure("checksum", asset.name);
  return data;
}
