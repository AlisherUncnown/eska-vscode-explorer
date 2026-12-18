import { deferCleanup } from "./cleanup.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { chmod, copyFile, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { strictJson, relativePath, installationLock, fileHash, recoverAbandonedClaim } from "../out/tooling/files.js";
import { installComponent, installAnalyzer, managedAnalyzer, managedPath, managedVersion } from "../out/tooling/install.js";
import { hostTarget, latestToolRelease, parseAnalyzerNightly, parseRelease } from "../out/tooling/releases.js";
import { analyzerAsset } from "../out/tooling/contracts.js";
import { runProbe } from "../out/installation.js";
import { componentPackage, unpackComponent } from "../out/tooling/archive.js";
import { publishTransaction, cleanStage, restoreTransaction } from "../out/tooling/transaction.js";

const run = promisify(execFile), repository = fileURLToPath(new URL("../", import.meta.url));
const pythonTools = process.env.ESKA_TEST_PYTHON_TOOLS ?? resolve(repository, "../eska/tools");
const python = process.env.ESKA_TEST_PYTHON ?? (process.platform === "win32" ? "python" : "python3");

/** Each scenario owns one unique playground directory and removes only that directory. */
async function fixture(t) {
  const path = await mkdtemp(join(process.env.ESKA_TEST_ROOT ?? resolve(repository, "../eska-playground"), "explorer-install-каталог-😀-"));
  deferCleanup(t, () => rm(path, { recursive: true, force: true }));
  return path;
}

/** Test archives use Python's independent ZIP writer, with real executable bytes for native acceptance. */
async function archive(root, binary, contract) {
  const payload = await readFile(binary), notice = Buffer.from("Fixture notice\n");
  const executable = `${contract.tool}${contract.target.includes("windows") ? ".exe" : ""}`;
  const files = [{ path: `bin/${executable}`, sha256: createHash("sha256").update(payload).digest("hex"), size: payload.length, executable: true },
    { path: "licenses/LICENSE", sha256: createHash("sha256").update(notice).digest("hex"), size: notice.length, executable: false }];
  const value = { schema_version: 1, tool: contract.tool, version: contract.version, target: contract.target, contract, files };
  const metadata = join(root, "package.json"), license = join(root, "LICENSE"), output = join(root, "component.zip");
  await writeFile(metadata, JSON.stringify(value)); await writeFile(license, notice);
  await run(python, ["-B", "-c", "import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],'w',compression=zipfile.ZIP_DEFLATED) as z:\n z.write(sys.argv[2],'package.json')\n z.write(sys.argv[3],'bin/'+sys.argv[5])\n z.write(sys.argv[4],'licenses/LICENSE')", output, metadata, binary, license, executable]);
  const data = await readFile(output), sha256 = createHash("sha256").update(data).digest("hex");
  return { data, output, release: { kind: contract.tool === "eska-fmt" ? "formatter" : contract.tool === "eska-debug" ? "debugger" : "project", version: value.version, target: value.target, asset: { name: "fixture.zip", url: "https://example.invalid/fixture.zip", size: data.length, sha256 } } };
}

test("strict JSON and portable paths reject ambiguous installation instructions", () => {
  assert.deepEqual(strictJson('{"a":[{"b":1},true,null,"x"]}'), { a: [{ b: 1 }, true, null, "x"] });
  for (const text of ['{"a":1,"a":2}', '{"a":{"x":1,"\\u0078":2}}', '['.repeat(66) + '0' + ']'.repeat(66)]) assert.throws(() => strictJson(text));
  for (const path of ["../x", "bin//x", "C:/x", "bin\\x", "bin/CON.txt", "licenses/x.", "licenses/x "]) assert.throws(() => relativePath(path));
});

test("release selection never substitutes the monolith or an unverified analyzer version/asset", () => {
  const target = hostTarget(), value = { draft: false, prerelease: false, tag_name: "v0.14.3", assets: [] };
  assert.match(parseRelease("project", target, value).restriction, /^missing-asset:/);
  const analyzerTarget = "x86_64-unknown-linux-gnu", asset = analyzerAsset(analyzerTarget);
  for (const version of ["0.4.1", "0.5.0", "1.2.3"]) {
    const release = parseRelease("analyzer", analyzerTarget, { ...value, tag_name: `v${version}`, assets: [{ name: asset, size: 1,
      state: "uploaded", digest: "sha256:" + "b".repeat(64),
      browser_download_url: `https://github.com/itrous/bsl-analyzer/releases/download/v${version}/${asset}` }] });
    assert.equal(release.version, version);
    assert.equal(release.asset.sha256, "b".repeat(64));
    assert.equal(release.restriction, undefined);
  }
  const name = `eska-project-0.14.3-${target}.zip`;
  value.assets.push({ name, size: 1, state: "uploaded", digest: "sha256:" + "a".repeat(64), browser_download_url: `https://github.com/odineska/eska/releases/download/v0.14.3/${name}` });
  assert.equal(parseRelease("project", target, value).asset.sha256, "a".repeat(64));
  const vcsName = `eska-vcs-0.14.3-${target}.zip`;
  value.assets.push({ name: vcsName, size: 1, state: "uploaded", digest: "sha256:" + "c".repeat(64),
    browser_download_url: `https://github.com/odineska/eska/releases/download/v0.14.3/${vcsName}` });
  assert.equal(parseRelease("project", target, value).vcsAsset.sha256, "c".repeat(64));
  value.assets[1].browser_download_url = value.assets[1].browser_download_url.replace("/odineska/", "/other/");
  assert.equal(parseRelease("project", target, value).vcsAsset, undefined);
  const officialUrl = value.assets[0].browser_download_url;
  for (const owner of ["1c-tooling", "unrelated-owner"]) {
    value.assets[0].browser_download_url = officialUrl.replace("/odineska/", `/${owner}/`);
    assert.equal(parseRelease("project", target, value).restriction, "asset-integrity");
  }
  value.assets[0].browser_download_url = officialUrl;
  value.assets[0].digest = null;
  assert.equal(parseRelease("project", target, value).restriction, "asset-integrity");
});

test("ZIP validation rejects traversal, links, undeclared members, lengths and corrupt payloads", { timeout: 30_000 }, async t => {
  const root = await fixture(t), binary = join(root, "fixture"); await writeFile(binary, "fixture");
  const contract = { schema_version: 2, tool: "eska-project", target: hostTarget(), version: "0.14.3", config_schema: "designer-xml-4", bridge_schema: 1, metadata_api: { major: 1, minor: 12 } };
  const packed = await archive(root, binary, contract);
  const valid = await unpackComponent(packed.data, join(root, "valid"), hostTarget());
  assert.deepEqual(await readFile(join(root, "valid", valid.files[0].path)), await readFile(binary));
  const program = "import json,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1]) as z: items=[(i,z.read(i)) for i in z.infolist()]\nmode=sys.argv[3]\nwith zipfile.ZipFile(sys.argv[2],'w') as z:\n for info,data in items:\n  if info.filename=='package.json':\n   v=json.loads(data)\n   if mode=='length': v['files'][0]['size']+=1\n   if mode=='checksum': v['files'][0]['sha256']='0'*64\n   if mode=='schema': v['contract']['bridge_schema']=99\n   data=json.dumps(v).encode()\n  elif mode=='link' and info.filename.startswith('bin/'):\n   info.external_attr=0o120777<<16\n  z.writestr(info,data)\n if mode=='traversal': z.writestr('../escape',b'escape')\n if mode=='extra': z.writestr('extra',b'extra')\n if mode=='duplicate': z.writestr('package.json',b'{}')";
  for (const mode of ["traversal", "link", "extra", "length", "checksum", "schema", "duplicate"]) {
    const output = join(root, mode + ".zip");
    await run(python, ["-B", "-c", program, packed.output, output, mode]);
    await assert.rejects(unpackComponent(await readFile(output), join(root, "stage-" + mode), hostTarget()));
  }
  assert.equal(await fileHash(join(root, "escape")), null);
  assert.throws(() => strictJson(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])));
});

test("shared claim excludes Python and Node writers and cannot evict a live owner", { timeout: 30_000 }, async t => {
  const root = await fixture(t), prefix = join(root, "install");
  const program = "import sys\nsys.path.insert(0,sys.argv[1])\nfrom pathlib import Path\nfrom component_package import installation_lock\nwith installation_lock(Path(sys.argv[2])):\n print('locked',flush=True)\n input()";
  const child = spawn(python, ["-B", "-c", program, pythonTools, prefix], { stdio: ["pipe", "pipe", "pipe"] });
  deferCleanup(t, () => child.kill());
  const closed = once(child, "close");
  const ready = await Promise.race([
    once(child.stdout, "data").then(([chunk]) => chunk.toString().trim()),
    closed.then(([code, signal]) => `Python lock helper exited before acquiring the claim: ${signal ?? code}`),
  ]);
  assert.equal(ready, "locked");
  await assert.rejects(installationLock(prefix, undefined, async () => {}), { code: "busy" });
  await assert.rejects(recoverAbandonedClaim(prefix), { code: "busy" });
  child.stdin.end("release\n");
  assert.deepEqual(await closed, [0, null]);
  await installationLock(prefix, undefined, async () => {
    const value = await run(python, ["-B", "-c", "import sys\nsys.path.insert(0,sys.argv[1])\nfrom pathlib import Path\nfrom component_package import installation_lock,Failure\ntry:\n with installation_lock(Path(sys.argv[2])): print('unsafe')\nexcept Failure as e: print(e.code)", pythonTools, prefix]);
    assert.equal(value.stdout.trim(), "busy");
  });
  assert.equal((await readdir(prefix)).includes(".eska-components.claim"), false);
});

test("journal rollback restores every previous byte and retains all backups after an external conflict", async t => {
  const root = await fixture(t), prefix = join(root, "install");
  await mkdir(join(prefix, "bin"), { recursive: true });
  const name = `bin/eska-project${process.platform === "win32" ? ".exe" : ""}`;
  const file = join(prefix, name); await writeFile(file, "previous"); await chmod(file, 0o755);
  const old = new Map([[name, await fileHash(file)]]);
  for (const conflict of [false, true]) {
    const stage = await mkdtemp(join(prefix, ".eska-component-")), incoming = join(stage, "next"); await writeFile(incoming, "next");
    await assert.rejects(publishTransaction(prefix, stage, "eska-project", hostTarget(), old, new Map([[name, incoming]]), async () => {
      if (conflict) await writeFile(file, "external");
      throw new Error("injected verification failure");
    }), conflict ? { code: "recovery" } : /injected/);
    await cleanStage(stage);
    if (conflict) {
      assert.equal(await readFile(file, "utf8"), "external");
      await assert.rejects(restoreTransaction(prefix, stage, "eska-project", hostTarget()), { code: "recovery" });
      await writeFile(file, "next");
      await restoreTransaction(prefix, stage, "eska-project", hostTarget()); await cleanStage(stage);
    }
    assert.equal(await readFile(file, "utf8"), "previous");
  }
});

test("real project ZIP is shared with the Python CLI, preserves sibling files and reaps a cancelled probe", {
  skip: !process.env.ESKA_TEST_BINARY,
  timeout: 120_000,
}, async t => {
  const root = await fixture(t), prefix = join(root, "install"), binary = process.env.ESKA_TEST_BINARY;
  const contract = JSON.parse((await runProbe(binary, ["__tool-contract"], root, 10_000, 65536)).stdout);
  const packed = await archive(root, binary, contract);
  assert.equal(componentPackage(JSON.parse(await readFile(join(root, "package.json"), "utf8"))).version, contract.version);
  await mkdir(join(prefix, "bin"), { recursive: true }); await writeFile(join(prefix, "bin/eska-vcs"), "unmanaged sibling");
  const info = await installComponent(prefix, packed.data, packed.release, () => {});
  assert.equal(info.path, managedPath(prefix, "project")); assert.equal(info.version, contract.version);
  assert.equal(await readFile(join(prefix, "bin/eska-vcs"), "utf8"), "unmanaged sibling");
  const status = await run(python, ["-B", join(pythonTools, "components.py"), "status", "--root", prefix, "--component", "eska-project", "--format", "json"]);
  assert.equal(JSON.parse(status.stdout).status, "installed");
  assert.equal(await managedVersion(prefix, "project"), contract.version);
  assert.equal((await installComponent(prefix, packed.data, packed.release, () => {})).version, contract.version);
  await run(python, ["-B", join(pythonTools, "components.py"), "remove", "--root", prefix, "--component", "eska-project", "--format", "json"]);
  assert.equal(await fileHash(info.path), null);
  await run(python, ["-B", join(pythonTools, "components.py"), "install", "--root", prefix, "--archive", packed.output, "--sha256", packed.release.asset.sha256, "--format", "json"]);
  assert.equal((await installComponent(prefix, packed.data, packed.release, () => {})).version, contract.version);
  const modified = Buffer.concat([await readFile(info.path), Buffer.from("changed")]);
  await writeFile(info.path, modified);
  await assert.rejects(installComponent(prefix, packed.data, packed.release, () => {}), { code: "modified" });
  assert.deepEqual(await readFile(info.path), modified);
  const cancelled = new AbortController(), empty = join(root, "cancelled"); let probeStarted = false;
  await assert.rejects(installComponent(empty, packed.data, packed.release, event => {
    if (event.includes('"event":"process_start"')) { probeStarted = true; queueMicrotask(() => cancelled.abort()); }
  }, cancelled.signal));
  assert.equal(probeStarted, true);
  assert.equal(await fileHash(managedPath(empty, "project")), null);
  assert.deepEqual((await readdir(empty)).filter(name => name.startsWith(".eska-component")), []);
});

test("reinstall keeps the staging working directory alive through both delayed project probes", {
  skip: !process.env.ESKA_TEST_BINARY || process.platform === "win32", timeout: 30000,
}, async t => {
  const root = await fixture(t), prefix = join(root, "install"), wrapper = join(root, "delayed-project");
  const pythonExecutable = (await run(python, ["-c", "import sys; print(sys.executable)"])).stdout.trim();
  const binary = process.env.ESKA_TEST_BINARY;
  await writeFile(wrapper, `#!${pythonExecutable}\nimport os,sys,time\ntime.sleep(.1)\nos.execv(${JSON.stringify(binary)},[${JSON.stringify(binary)},*sys.argv[1:]])\n`, { mode: 0o755 });
  const contract = JSON.parse((await runProbe(wrapper, ["__tool-contract"], root, 10000, 65536)).stdout);
  const packed = await archive(root, wrapper, contract);
  const first = await installComponent(prefix, packed.data, packed.release, () => {});
  assert.deepEqual(await installComponent(prefix, packed.data, packed.release, () => {}), first);
  assert.deepEqual((await readdir(prefix)).filter(name => name.startsWith(".eska-component")), []);
});

test("real upstream app installs independently and verifies all five notices without replacing project", {
  skip: !process.env.ESKA_TEST_ANALYZER_BINARY,
  timeout: 120_000,
}, async t => {
  const root = await fixture(t), prefix = join(root, "install"), data = await readFile(process.env.ESKA_TEST_ANALYZER_BINARY);
  const version = (await runProbe(process.env.ESKA_TEST_ANALYZER_BINARY, ["--version"], root, 10000, 65536)).stdout.trim().split(" ").at(-1);
  await mkdir(join(prefix, "bin"), { recursive: true }); await writeFile(join(prefix, "bin/eska-project"), "custom project");
  const release = { kind: "analyzer", version, target: hostTarget(), asset: { name: "upstream-fixture", url: "https://example.invalid/analyzer", sha256: createHash("sha256").update(data).digest("hex"), size: data.length } };
  const info = await installAnalyzer(prefix, data, release, join(repository, "resources/analyzer-notices"));
  assert.equal(info.path, managedPath(prefix, "analyzer")); assert.equal(info.version, version);
  assert.equal(await readFile(join(prefix, "bin/eska-project"), "utf8"), "custom project");
  assert.equal(await managedVersion(prefix, "analyzer"), version);
  assert.equal((await installAnalyzer(prefix, data, release, join(repository, "resources/analyzer-notices"))).version, version);
  await writeFile(info.path, "user modification");
  await assert.rejects(installAnalyzer(prefix, data, release, join(repository, "resources/analyzer-notices")), { code: "modified" });
});

/** Exercise the CI entry point under Node, including real installation and its exported environment. */
test("backend preparation installs native tools and exports verified paths for subsequent CI steps", {
  skip: !process.env.ESKA_TEST_BINARY || !process.env.ESKA_TEST_ANALYZER_BINARY,
  timeout: 180_000,
}, async t => {
  const root = await fixture(t), binary = process.env.ESKA_TEST_BINARY;
  const analyzerVersion = (await runProbe(process.env.ESKA_TEST_ANALYZER_BINARY, ["--version"], root, 10000, 65536)).stdout.trim().split(" ").at(-1);
  const contract = JSON.parse((await runProbe(binary, ["__tool-contract"], root, 10_000, 65536)).stdout);
  const packed = await archive(root, binary, contract), githubEnv = join(root, "github-env");
  await writeFile(join(root, "release.json"), JSON.stringify({ version: contract.version, target: contract.target,
    components: { "eska-project": { archive: "component.zip", size: packed.data.length, sha256: packed.release.asset.sha256 } } }));
  const bootstrap = ["components.py", "component_installation.py", "component_package.py"];
  for (const name of bootstrap) await copyFile(join(pythonTools, name), join(root, name));
  const references = join(root, "references");
  await mkdir(join(references, "tests/fixtures/forms"), { recursive: true });
  for (const name of ["catalog.json", "coverage.json"]) {
    await writeFile(join(references, "tests/fixtures/forms", name), "{}\n");
  }
  const { stdout } = await run("node", [join(repository, "scripts/prepare-backends.mjs"), root], {
    cwd: repository, env: { ...process.env, ESKA_TEST_ROOT: root, GITHUB_ENV: githubEnv,
      ESKA_TEST_REFERENCE_ROOT: references }, timeout: 120_000,
  });
  const prepared = JSON.parse(stdout), prefix = join(prepared.root, "installation"), environment = prepared.environment;
  assert.equal(prepared.project, contract.version); assert.equal(prepared.analyzer, analyzerVersion);
  assert.equal(environment.ESKA_TEST_ROOT, root);
  assert.equal(environment.ESKA_TEST_BINARY, managedPath(prefix, "project"));
  assert.equal(environment.ESKA_TEST_ANALYZER_BINARY, managedPath(prefix, "analyzer"));
  assert.equal(environment.ESKA_TEST_LANGUAGE, "1");
  assert.equal(environment.ESKA_TEST_REFERENCE_ROOT, references);
  assert.deepEqual(prepared.references, { path: references, ref: null, commit: null, source: "provided" });
  assert.equal(await managedVersion(prefix, "project"), contract.version);
  assert.equal(await managedVersion(prefix, "analyzer"), analyzerVersion);
  assert.deepEqual(JSON.parse(await readFile(join(prepared.root, "environment.json"), "utf8")), environment);
  assert.equal(await readFile(githubEnv, "utf8"), Object.entries(environment).map(([name, value]) => `${name}=${value}\n`).join(""));
  for (const name of bootstrap) assert.deepEqual(await readFile(join(environment.ESKA_TEST_PYTHON_TOOLS, name)), await readFile(join(root, name)));
});

/** Optional Rust binaries share archive verification and preserve adjacent component ownership. */
for (const [kind, tool, variable] of [["formatter", "eska-fmt", "ESKA_TEST_FMT_BINARY"], ["debugger", "eska-debug", "ESKA_TEST_DEBUG_BINARY"]])
test(`${kind} archive installs alone, round-trips Python ownership and preserves its project sibling`, {
  skip: !process.env[variable] || !process.env.ESKA_TEST_BINARY, timeout: 120_000,
}, async t => {
  const root = await fixture(t), prefix = join(root, "selected");
  const binary = process.env[variable];
  const contract = JSON.parse((await runProbe(binary, ["__tool-contract"], root, 10_000, 65536)).stdout);
  const packed = await archive(root, binary, contract);
  assert.equal(componentPackage(JSON.parse(await readFile(join(root,"package.json"),"utf8")), hostTarget(), tool).tool,tool);
  const info = await installComponent(prefix, packed.data, packed.release, () => {});
  assert.equal(info.kind, kind); assert.equal(info.path, managedPath(prefix,kind));
  assert.equal(await managedVersion(prefix,kind), contract.version);
  assert.equal(await fileHash(join(prefix,"bin/eska-project")),null);
  const receipt = JSON.parse(await readFile(join(prefix,`components/${tool}.json`),"utf8"));
  const prior = await fileHash(info.path), receiptHash = await fileHash(join(prefix,`components/${tool}.json`));
  const project = process.env.ESKA_TEST_BINARY, projectContract = JSON.parse((await runProbe(project,["__tool-contract"],root,10_000,65536)).stdout);
  const sibling = await archive(root,project,projectContract);
  await installComponent(prefix,sibling.data,sibling.release,()=>{});
  assert.equal(await fileHash(info.path),prior); assert.equal(await fileHash(join(prefix,`components/${tool}.json`)),receiptHash);
  await installComponent(prefix,packed.data,packed.release,()=>{});
  assert.deepEqual(JSON.parse(await readFile(join(prefix,`components/${tool}.json`),"utf8")),receipt);
  const inspected = await run(python,["-B",join(pythonTools,"components.py"),"status","--component",tool,"--root",prefix,"--format","json"]);
  assert.deepEqual(JSON.parse(inspected.stdout).contract,contract);
});

/** Missing formatter assets remain a formatter-specific restriction without selecting the analyzer or a bundle. */
test("formatter release selects only the exact independent asset", () => {
  const target=hostTarget(),name=`eska-fmt-0.18.0-${target}.zip`;
  const release={draft:false,prerelease:false,tag_name:"v0.18.0",assets:[]};
  assert.equal(parseRelease("formatter",target,release).restriction,`missing-asset:${name}`);
  release.assets.push({name,size:100,state:"uploaded",digest:"sha256:"+"a".repeat(64),browser_download_url:`https://github.com/odineska/eska/releases/download/v0.18.0/${name}`});
  assert.equal(parseRelease("formatter",target,release).asset.name,name);
});

test("failed verification of a paired update restores both executables and their receipts", async t => {
  const prefix = await fixture(t), stage = await mkdtemp(join(prefix, ".eska-component-"));
  await mkdir(join(prefix, "bin")); await mkdir(join(prefix, "components"));
  const previous = new Map(), incoming = new Map();
  for (const tool of ["eska-project", "eska-vcs"]) {
    for (const name of [`bin/${tool}${process.platform === "win32" ? ".exe" : ""}`, `components/${tool}.json`]) {
      const file = join(prefix, name), staged = join(stage, String(incoming.size));
      await writeFile(file, "old " + name);
      previous.set(name, await fileHash(file));
      await writeFile(staged, "new " + name); incoming.set(name, staged);
    }
  }
  await assert.rejects(publishTransaction(prefix, stage, "project-and-vcs", hostTarget(), previous, incoming, async () => {
    for (const name of previous.keys()) assert.equal(await readFile(join(prefix, name), "utf8"), "new " + name);
    throw new Error("VCS verification failed");
  }), /VCS verification failed/);
  for (const name of previous.keys()) assert.equal(await readFile(join(prefix, name), "utf8"), "old " + name);
});


const nightlyTag = marker => "nightly-" + marker.repeat(40);
const nightlyTarget = "x86_64-unknown-linux-gnu";
function nightlyRelease(tag, date = "2026-12-17T02:01:00Z", asset = {}) {
  const name = "bsl-analyzer-app-linux-amd64";
  return { draft: false, prerelease: true, tag_name: tag, target_commitish: tag.slice(8), published_at: date,
    assets: [{ name, state: "uploaded", size: 10, digest: "sha256:" + "a".repeat(64),
      browser_download_url: `https://github.com/itrous/bsl-analyzer/releases/download/${tag}/${name}`, ...asset }] };
}

test("Nightly selects the newest valid commit-bound release by publication, never an older usable asset", () => {
  const old = nightlyRelease(nightlyTag("a"), "2026-12-16T23:59:59Z");
  const winner = nightlyRelease(nightlyTag("b"));
  const valid = [winner, old, { ...nightlyRelease(nightlyTag("d")), prerelease: false },
    { ...nightlyRelease(nightlyTag("e")), target_commitish: "main" },
    { ...nightlyRelease(nightlyTag("f")), draft: true },
    nightlyRelease(nightlyTag("c"), "2027-02-30T00:00:00Z")];
  const resolved = parseAnalyzerNightly(nightlyTarget, valid);
  assert.equal(resolved.version, winner.tag_name);
  assert.equal(resolved.analyzerChannel, "nightly");
  assert.equal(resolved.asset.sha256, "a".repeat(64));
  assert.equal(resolved.asset.size, 10);
  assert.equal(parseAnalyzerNightly(nightlyTarget, [winner,
    nightlyRelease(nightlyTag("c"))]).version, nightlyTag("c"), "same publication instant ties by ASCII tag");
  for (const asset of [{ digest: null }, { size: 0 }, { browser_download_url: "https://example.invalid/binary" }]) {
    const restricted = parseAnalyzerNightly(nightlyTarget, [old, nightlyRelease(winner.tag_name, winner.published_at, asset)]);
    assert.equal(restricted.version, winner.tag_name);
    assert.equal(restricted.restriction, "asset-integrity");
    assert.equal(restricted.asset, undefined);
  }
  assert.throws(() => parseAnalyzerNightly(nightlyTarget, [nightlyRelease("nightly")]), { code: "releaseUnavailable" });
  assert.throws(() => parseAnalyzerNightly("aarch64-unknown-linux-gnu", [winner]), { code: "unsupportedTarget" });
});

test("the shared official release lookup paginates Nightly and retains the stable source", async t => {
  const calls = [];
  const original = globalThis.fetch;
  deferCleanup(t, () => { globalThis.fetch = original; });
  const latest = nightlyRelease(nightlyTag("e"));
  const name = latest.assets[0].name;
  globalThis.fetch = async (url) => {
    calls.push(url);
    const payload = url.endsWith("/latest")
      ? { ...latest, prerelease: false, tag_name: "v0.4.10", assets: [{ ...latest.assets[0],
        browser_download_url: `https://github.com/itrous/bsl-analyzer/releases/download/v0.4.10/${name}` }] }
      : url.endsWith("page=1") ? Array.from({ length: 100 }, () => null) : [latest];
    const response = new Response(JSON.stringify(payload));
    Object.defineProperty(response, "url", { value: url });
    return response;
  };
  assert.equal((await latestToolRelease("analyzer", nightlyTarget, undefined, "nightly")).version, latest.tag_name);
  assert.equal((await latestToolRelease("analyzer", nightlyTarget)).version, "0.4.10");
  assert.deepEqual(calls.map(url => url.split("/releases")[1]), ["?per_page=100&page=1", "?per_page=100&page=2", "/latest"]);
  await assert.rejects(latestToolRelease("analyzer", "aarch64-unknown-linux-gnu", undefined, "nightly"), { code: "unsupportedTarget" });
  await assert.rejects(latestToolRelease("analyzer", nightlyTarget, AbortSignal.abort(), "nightly"), { code: "cancelled" });
  assert.equal(calls.length, 3);
});

test("Analyzer receipts preserve verified versions and distinguish same-byte Nightlies, consent and Stable downgrades", {
  skip: process.platform === "win32",
}, async t => {
  const root = await fixture(t), prefix = join(root, "channels"), target = hostTarget();
  const notices = join(repository, "resources/analyzer-notices");
  const executable = (version) => Buffer.from(`#!${process.execPath}
`
    + `if(process.argv[2]==="--version") console.log("bsl-analyzer ${version}");
`
    + `else if(process.argv[2]==="contract") console.log(JSON.stringify(${JSON.stringify({ build_version: "VERSION", cli: { commands: [
      { name: "check-config", args: [{ name: "config", required: true, takes_value: true }] },
      { name: "analyze", args: [{ name: "format", takes_value: true, values: ["jsonl"] }] },
      { name: "lsp", args: [{ name: "mode", takes_value: true, values: ["stdio"] }] },
    ] } }).replace('"VERSION"', JSON.stringify(version))}));
else process.exit(2);
`);
  const proposal = (version, bytes, analyzerChannel) => ({ kind: "analyzer", version, target, ...(analyzerChannel ? { analyzerChannel } : {}),
    asset: { name: "verified", url: "https://example.invalid/fixture", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") } });
  const stable = executable("0.4.10"), older = executable("0.4.9");
  const stableCandidate = proposal("0.4.10", stable), olderCandidate = proposal("0.4.9", older);
  await installAnalyzer(prefix, stable, stableCandidate, notices);
  const receiptPath = join(prefix, "analyzer/components/bsl-analyzer-app.json"), bin = managedPath(prefix, "analyzer");
  const { channel, tag, ...stored } = JSON.parse(await readFile(receiptPath, "utf8"));
  assert.equal(channel, "stable"); assert.equal(tag, "v0.4.10");
  // Existing official schema-1 receipts have no channel and are always Stable.
  await writeFile(receiptPath, JSON.stringify({ ...stored, schema_version: 1 }));
  const previous = await managedAnalyzer(prefix);
  assert.equal(previous.channel, "stable"); assert.equal(previous.tag, "v0.4.10");
  const unchanged = await readFile(receiptPath);
  await assert.rejects(installAnalyzer(prefix, older, olderCandidate, notices), { code: "incompatible" });
  assert.deepEqual(await readFile(receiptPath), unchanged);

  const first = proposal(nightlyTag("a"), stable, "nightly"), second = proposal(nightlyTag("b"), stable, "nightly");
  await assert.rejects(installAnalyzer(prefix, stable, first, notices), { code: "incompatible" });
  assert.deepEqual(await readFile(receiptPath), unchanged);
  const firstInfo = await installAnalyzer(prefix, stable, first, notices, undefined, previous);
  assert.equal(firstInfo.version, "0.4.10");
  assert.equal((await managedAnalyzer(prefix)).tag, first.version);
  await installAnalyzer(prefix, stable, second, notices);
  const current = await managedAnalyzer(prefix);
  assert.equal(current.tag, second.version);
  assert.equal(current.version, "0.4.10"); assert.equal(current.channel, "nightly");
  assert.deepEqual(await readFile(bin), stable);
  const replacedDigest = proposal(second.version, older, "nightly");
  await assert.rejects(installAnalyzer(prefix, older, replacedDigest, notices), { code: "incompatible" });
  await assert.rejects(installAnalyzer(prefix, older, olderCandidate, notices, undefined, previous), { code: "incompatible" });
  await assert.rejects(installAnalyzer(prefix, older, olderCandidate, notices, AbortSignal.abort(), current), { code: "cancelled" });
  assert.deepEqual(await managedAnalyzer(prefix), current);
  await installAnalyzer(prefix, older, olderCandidate, notices, undefined, current);
  assert.equal((await managedAnalyzer(prefix)).channel, "stable");
  assert.equal(await managedVersion(prefix, "analyzer"), "0.4.9");
  assert.deepEqual(await readFile(bin), older);
});
