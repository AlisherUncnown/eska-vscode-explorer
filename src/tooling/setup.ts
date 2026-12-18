import * as vscode from "vscode";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { compareVersions, latestRelease } from "../installation.js";
import { ExplorerError } from "../protocol.js";
import { message, type MessageKey } from "../messages.js";
import type { ConnectionState } from "../connection.js";
import type { DiagnosticLog } from "../diagnostics.js";
import { TOOL_NAMES, ToolFailure, assertCurrent, type ToolKind } from "./contracts.js";
import { findTool, inspectAnalyzer, inspectDebugger, inspectFormatter, type ToolInfo } from "./inspect.js";
import { analyzerReleaseAction, installAnalyzer, installComponent, managedAnalyzer, managedPath, managedVersion, recoverInstallation, type ManagedAnalyzer } from "./install.js";
import { downloadAsset, latestToolRelease, type AnalyzerChannel, type ToolRelease } from "./releases.js";
import { cancellableChoice } from "./choice.js";
import { bootstrapBundle, inspectBundle, installBundle, type BundleUpdate } from "./bundle.js";
import { runUpdateTask } from "./update-task.js";

export interface ToolState {
  info?: ToolInfo;
  phase: "missing" | "ready" | "verified" | "starting" | "checking" | "installing" | "error" | "disconnected" | "suspended" | "suspended-conflict";
  activity?: "checking" | "installing";
  available?: string;
  detail?: string;
}
const DAY = 24 * 60 * 60 * 1000;

/** Own independent setup/update state while project metadata and language lifecycles remain separate consumers. */
export class ToolingSetup implements vscode.Disposable {
  readonly root = join(homedir(), ".eska");
  readonly states: Record<ToolKind, ToolState> = { project: { phase: "disconnected" }, analyzer: { phase: "missing" }, formatter: { phase: "missing" }, debugger: { phase: "missing" } };
  private readonly checking = new Set<ToolKind>();
  private readonly installing = new Set<ToolKind>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly lifetime = new AbortController();
  private disposed = false;
  private analyzerProbe: AbortController | undefined;
  private updating: Promise<void> | undefined;
  private updateRevision = 0;

  constructor(private readonly context: vscode.ExtensionContext, private readonly log: DiagnosticLog,
    private readonly repaint: () => void, private readonly stop: (kind: ToolKind) => Promise<void>,
    private readonly restart: (kind: ToolKind) => Promise<void>,
    private readonly withPausedVcs: <T>(path: string, action: () => Promise<T>) => Promise<T>) {}

  /** Component names are stable identities; all surrounding instructions use the editor locale. */
  private text(key: MessageKey, ...values: string[]): string { return message(vscode.env.language, key, ...values); }

  /** An actual connection owns the project version; release metadata cannot replace it. */
  projectConnection(state: ConnectionState): void {
    const previous = this.states.project;
    this.states.project = state.kind === "ready"
      ? { ...previous, info: { kind: "project", path: state.target.executable, version: state.version }, phase: "ready" }
      : { ...(previous.available ? { available: previous.available } : {}), ...(previous.activity ? { activity: previous.activity } : {}), phase: state.kind === "error" ? "error" : "disconnected", detail: state.kind === "error" ? state.error.code : state.kind };
    if (!this.disposed) this.repaint();
    if (state.kind === "ready" && state.target.backend !== "legacy") void this.background("project");
  }

  /** Preserve status identity while a later language controller supplies running/suspended/error state. */
  analyzerState(phase: ToolState["phase"], detail?: string): void {
    this.states.analyzer.phase = phase;
    if (detail) this.states.analyzer.detail = detail; else delete this.states.analyzer.detail;
    this.render();
  }

  /** Default discovery prefers the shared component install; explicit binaries never fall back. */
  async ensureProject(signal: AbortSignal, configured: string): Promise<string | undefined> {
    signal = AbortSignal.any([signal, this.lifetime.signal]);
    const path = await this.track(findTool(configured, TOOL_NAMES.project, dirname(managedPath(this.root, "project"))));
    assertCurrent(signal);
    if (path) {
      if (configured === TOOL_NAMES.project) this.terminalPath(path);
      return path;
    }
    if (configured !== TOOL_NAMES.project) throw new ExplorerError("executableMissing");
    const installed = await this.offerInstall("project", signal);
    return installed?.path;
  }

  /** Resolve the configured analyzer without changing the current language session or offering installation. */
  findAnalyzerExecutable(): Promise<string | undefined> {
    const configured = vscode.workspace.getConfiguration("eska.explorer").get<string>("analyzerExecutable", TOOL_NAMES.analyzer);
    return findTool(configured, TOOL_NAMES.analyzer, dirname(managedPath(this.root, "analyzer")));
  }

  /** Inspect language binaries independently; missing analysis never prevents a metadata connection. */
  async ensureAnalyzer(signal = this.lifetime.signal, offer = true): Promise<ToolInfo | undefined> {
    this.analyzerProbe?.abort();
    this.analyzerProbe = new AbortController();
    signal = AbortSignal.any([signal, this.lifetime.signal, this.analyzerProbe.signal]);
    if (!vscode.workspace.isTrusted || this.disposed) return undefined;
    const configured = vscode.workspace.getConfiguration("eska.explorer").get<string>("analyzerExecutable", TOOL_NAMES.analyzer);
    const path = await this.track(this.findAnalyzerExecutable());
    assertCurrent(signal);
    if (!path) {
      delete this.states.analyzer.info;
      if (!this.states.analyzer.phase.startsWith("suspended")) this.states.analyzer = { phase: "missing" };
      this.render();
      if (offer && configured === TOOL_NAMES.analyzer) return this.offerInstall("analyzer", signal);
      if (offer) throw new ExplorerError("executableMissing");
      return undefined;
    }
    try {
      const info = await this.track(inspectAnalyzer(path, homedir(), signal));
      assertCurrent(signal);
      this.states.analyzer = { ...this.states.analyzer, info, phase: this.states.analyzer.phase.startsWith("suspended") ? this.states.analyzer.phase : "verified" }; this.render();
      void this.background("analyzer");
      return info;
    } catch (error) {
      if (!signal.aborted && !this.disposed) {
        delete this.states.analyzer.info;
        if (!this.states.analyzer.phase.startsWith("suspended")) this.states.analyzer = { phase: "error" };
        this.render();
      }
      throw error;
    }
  }

  /** Formatter discovery has its own contract, installation and status; no analyzer is queried or started. */
  async ensureFormatter(signal = this.lifetime.signal, offer = true,
    configured = vscode.workspace.getConfiguration("eska.explorer").get<string>("formatterExecutable", TOOL_NAMES.formatter)): Promise<ToolInfo | undefined> {
    return this.ensureNativeTool("formatter", configured, inspectFormatter, signal, offer);
  }

  async ensureDebugger(signal = this.lifetime.signal, offer = true): Promise<ToolInfo | undefined> {
    const configured = vscode.workspace.getConfiguration("eska.explorer").get<string>("debugExecutable", TOOL_NAMES.debugger);
    return this.ensureNativeTool("debugger", configured, inspectDebugger, signal, offer);
  }

  private async ensureNativeTool(kind: "formatter" | "debugger", configured: string,
    inspect: (path: string, cwd: string, signal?: AbortSignal) => Promise<ToolInfo>, signal: AbortSignal, offer: boolean): Promise<ToolInfo | undefined> {
    signal = AbortSignal.any([signal, this.lifetime.signal]);
    if (!vscode.workspace.isTrusted || this.disposed) return undefined;
    if (kind === "formatter" && configured !== TOOL_NAMES[kind] && !isAbsolute(configured)) throw new ExplorerError("invalidExecutable");
    const path = await this.track(findTool(configured, TOOL_NAMES[kind], dirname(managedPath(this.root, kind))));
    assertCurrent(signal);
    if (!path) {
      this.states[kind] = { phase: "missing" }; this.render();
      if (offer && configured === TOOL_NAMES[kind]) return this.offerInstall(kind, signal);
      if (offer) throw new ExplorerError("executableMissing");
      return undefined;
    }
    try {
      const info = await this.track(inspect(path, homedir(), signal));
      assertCurrent(signal);
      this.states[kind] = { ...this.states[kind], info, phase: "verified" }; this.render();
      void this.background(kind); return info;
    } catch (error) {
      if (!signal.aborted && !this.disposed) { this.states[kind] = { phase: "error" }; this.render(); }
      throw error;
    }
  }

  /** One explicit preparation command exposes both selected versions before installing missing components. */
  async prepare(configured: string, signal: AbortSignal): Promise<void> {
    if (!vscode.workspace.isTrusted || this.disposed) return;
    const project = await this.ensureProject(signal, configured);
    assertCurrent(signal);
    if (project) { await this.ensureFormatter(signal); await this.ensureDebugger(signal); await this.ensureAnalyzer(signal); }
  }

  /** Channel selection belongs to the user on this host, not to the opened repository. */
  private analyzerChannel(): AnalyzerChannel {
    return vscode.workspace.getConfiguration("eska.explorer").inspect<string>("analyzerReleaseChannel")?.globalValue === "nightly"
      ? "nightly" : "stable";
  }

  private assertAnalyzerChannel(release: ToolRelease): void {
    if (release.kind === "analyzer" && (release.analyzerChannel ?? "stable") !== this.analyzerChannel()) throw new ToolFailure("cancelled");
  }

  private confirmAnalyzerSwitch(current: ManagedAnalyzer, next: ToolRelease, signal: AbortSignal): Promise<string | undefined> {
    return cancellableChoice(vscode.window.showWarningMessage(this.text("toolAnalyzerChannelSwitch",
      current.tag, next.analyzerChannel ? next.version : `v${next.version}`), this.text("toolInstall")), signal);
  }

  /** Background timestamps and in-flight flags belong to each component on this workspace host. */
  async background(kind: ToolKind): Promise<void> {
    const setting = kind === "project" || kind === "debugger" ? "checkForUpdates" : kind === "analyzer" ? "checkForAnalyzerUpdates" : "checkForFormatterUpdates";
    if (this.disposed || this.updating || this.checking.has(kind) || this.installing.has(kind)
      || !vscode.workspace.getConfiguration("eska.explorer").get<boolean>(setting, true)) return;
    const channel = kind === "analyzer" ? this.analyzerChannel() : "stable";
    const key = `toolUpdateChecked.${kind}.${vscode.env.remoteName ?? "local"}.${process.platform}.${process.arch}${channel === "nightly" ? ".nightly" : ""}`;
    if (Date.now() - this.context.globalState.get<number>(key, 0) < DAY) return;
    // Claim the daily slot synchronously before awaiting persistent storage or the network.
    this.checking.add(kind);
    try {
      await this.context.globalState.update(key, Date.now());
      if (kind !== "analyzer" || channel === this.analyzerChannel()) await this.check(kind, false, true);
    }
    finally { this.checking.delete(kind); }
  }

  private async needsVcsUpdate(kind: ToolKind, version: string): Promise<boolean> {
    if (kind !== "project") return false;
    const installed = await managedVersion(this.root, "vcs");
    return installed !== undefined && compareVersions(installed, version) < 0;
  }

  /** Manual checks ignore the daily interval; neither component shares a busy flag with its peer. */
  async check(kind: ToolKind, manual = true, claimed = false): Promise<void> {
    if (this.disposed || this.updating || !vscode.workspace.isTrusted || this.installing.has(kind) || (!claimed && this.checking.has(kind))) return;
    this.checking.add(kind);
    const state = this.states[kind];
    const controller = new AbortController(), signal = AbortSignal.any([controller.signal, this.lifetime.signal]);
    const revision = this.updateRevision;
    state.activity = "checking"; this.render();
    try {
      const channel = kind === "analyzer" ? this.analyzerChannel() : "stable";
      const load = async (): Promise<{ bootstrap: true } | { bundle: BundleUpdate }
        | { release: ToolRelease; installed: string | undefined; analyzer: ManagedAnalyzer | undefined }> => {
        const analyzer = kind === "analyzer" ? await managedAnalyzer(this.root) : undefined;
        const installed = kind === "analyzer" ? analyzer?.version : await managedVersion(this.root, kind);
        assertCurrent(signal);
        const bundle = kind !== "analyzer" && !installed ? await inspectBundle(this.root, signal) : undefined;
        if (bundle) return { bundle };
        if (kind === "project" && !installed && !state.info) return { bootstrap: true };
        return { release: await latestToolRelease(kind, undefined, signal, channel), installed, analyzer };
      };
      const result = await this.track(manual
        ? vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, cancellable: true, title: this.text("toolChecking", TOOL_NAMES[kind]) }, async (_progress, token) => {
          const subscription = token.onCancellationRequested(() => controller.abort());
          try { if (token.isCancellationRequested) controller.abort(); return await load(); }
          finally { subscription.dispose(); }
        }) : load());
      assertCurrent(signal);
      if (revision !== this.updateRevision) return;
      if ("bootstrap" in result) {
        if (manual && await this.offerBundle(signal)) await this.restart("project");
        return;
      }
      if ("bundle" in result) {
        const update = result.bundle;
        state.available = update.available;
        if (compareVersions(update.available, update.version) <= 0) {
          if (manual) void vscode.window.showInformationMessage(this.text("toolCurrent", "ESKA", update.version));
          return;
        }
        const choice = await cancellableChoice(vscode.window.showInformationMessage(this.text("toolBundleUpdateOffer", update.version, update.available,
          update.cli, state.info ? `${state.info.version} · ${state.info.path}` : this.text("toolMissing")), this.text("toolInstall")), signal);
        if (choice && !this.disposed && !signal.aborted && revision === this.updateRevision) await this.performBundle(update);
        return;
      }
      const { release, installed, analyzer } = result;
      this.assertAnalyzerChannel(release);
      state.available = release.version;
      const restricted = release.restriction || !release.asset;
      const action = kind === "analyzer" ? analyzerReleaseAction(analyzer, release) : undefined;
      if (!(release.analyzerChannel && restricted) && (action === "current" || action === undefined
        && installed && compareVersions(release.version, installed) <= 0 && !(await this.needsVcsUpdate(kind, release.version)))) {
        if (manual) void vscode.window.showInformationMessage(this.text(release.analyzerChannel ? "toolNightlyCurrent" : "toolCurrent", TOOL_NAMES[kind], release.analyzerChannel ? release.version : installed!));
        return;
      }
      if (restricted) {
        if (manual || installed) void vscode.window.showWarningMessage(this.text(release.analyzerChannel ? "toolNightlyRestricted" : "toolReleaseRestricted",
          TOOL_NAMES[kind], release.version, this.restriction(release)));
        return;
      }
      const choice = action === "switch" ? await this.confirmAnalyzerSwitch(analyzer!, release, signal)
        : await cancellableChoice(vscode.window.showInformationMessage(this.text(release.analyzerChannel ? "toolNightlyOffer" : "toolUpdateOffer",
          TOOL_NAMES[kind], (release.analyzerChannel ? analyzer?.tag : installed) ?? this.text("toolMissing"), release.version,
          state.info ? `${state.info.version} · ${state.info.path}` : this.text("toolMissing")), this.text("toolInstall")), signal);
      if (!choice || this.disposed || revision !== this.updateRevision) return;
      await this.perform(release, this.lifetime.signal, true, action === "switch" ? analyzer : undefined);
    } catch (error) { if (manual && !this.disposed && !signal.aborted) this.report(error); }
    finally {
      delete this.states[kind].activity;
      this.checking.delete(kind); this.render();
    }
  }

  /** One status-bar action updates the owned installation; repeated clicks share its operation. */
  updateAll(): Promise<void> {
    if (this.updating) return this.updating;
    if (this.disposed || !vscode.workspace.isTrusted) return Promise.resolve();
    this.updateRevision++;
    const operation = this.track(this.updateTools());
    this.updating = operation;
    void operation.finally(() => { if (this.updating === operation) this.updating = undefined; }).catch(() => {});
    return operation;
  }

  /** Keep bundle ownership intact, continue independent components after failures, and honour cancellation. */
  private async updateTools(): Promise<void> {
    if (this.installing.size) { this.report(new ToolFailure("busy", "update")); return; }
    const controller = new AbortController(), signal = AbortSignal.any([controller.signal, this.lifetime.signal]);
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, cancellable: true,
      title: this.text("toolUpdatingAll") }, async (_progress, token) => {
      const subscription = token.onCancellationRequested(() => controller.abort());
      let completeBundle = false, failed = false;
      /** A failed channel must not prevent an independent Analyzer update. */
      const attempt = async (action: () => Promise<unknown>): Promise<void> => {
        if (signal.aborted) return;
        try { await action(); } catch (error) { failed = true; if (!signal.aborted) this.report(error); }
      };
      try {
        if (token.isCancellationRequested) controller.abort();
        await attempt(async () => {
          this.states.project.activity = "checking"; this.render();
          try {
            if (await managedVersion(this.root, "project")) return await this.updateLatest("project", signal);
            completeBundle = true;
            const update = await inspectBundle(this.root, signal);
            assertCurrent(signal);
            if (update) {
              this.states.project.available = update.available;
              if (compareVersions(update.available, update.version) > 0) await this.performBundle(update);
            } else {
              const selected = this.states.project.info?.path;
              const installed = await this.offerBundle(signal, true);
              if (installed && (!selected || resolve(selected) === resolve(installed.path))) await this.restart("project");
            }
          } finally { delete this.states.project.activity; this.render(); }
        });
        if (!completeBundle) {
          await attempt(() => this.updateLatest("formatter", signal));
          await attempt(() => this.updateLatest("debugger", signal));
        } else {
          await attempt(() => this.ensureFormatter(signal, false));
          await attempt(() => this.ensureDebugger(signal, false));
        }
        let analyzerUpdated = false;
        await attempt(async () => { analyzerUpdated = await this.updateLatest("analyzer", signal); });
        if (analyzerUpdated && !failed && !signal.aborted && !this.disposed) void vscode.window.showInformationMessage(this.text("toolUpdatesComplete"));
      } finally { subscription.dispose(); }
    });
  }

  /** Manual updates resolve the selected channel afresh, independently of daily background checks. */
  private async updateLatest(kind: ToolKind, signal: AbortSignal): Promise<boolean> {
    this.states[kind].activity = "checking"; this.render();
    try {
      const channel = kind === "analyzer" ? this.analyzerChannel() : "stable";
      const analyzer = kind === "analyzer" ? await managedAnalyzer(this.root) : undefined;
      const installed = kind === "analyzer" ? analyzer?.version : await managedVersion(this.root, kind);
      const release = await latestToolRelease(kind, undefined, signal, channel);
      assertCurrent(signal);
      this.assertAnalyzerChannel(release);
      this.states[kind].available = release.version;
      const restricted = release.restriction || !release.asset;
      const action = kind === "analyzer" ? analyzerReleaseAction(analyzer, release) : undefined;
      if (!(release.analyzerChannel && restricted) && (action === "current" || action === undefined
        && installed && compareVersions(release.version, installed) <= 0 && !(await this.needsVcsUpdate(kind, release.version)))) return true;
      if (restricted) throw new ToolFailure("releaseUnavailable", this.restriction(release));
      if (action === "switch" && !await this.confirmAnalyzerSwitch(analyzer!, release, signal)) return false;
      await this.perform(release, signal, true, action === "switch" ? analyzer : undefined);
      return true;
    } finally { delete this.states[kind].activity; this.render(); }
  }

  /** A cargo-dist bundle owns all ESKA commands; only its selected project session is restarted. */
  private async performBundle(update: BundleUpdate): Promise<void> {
    if (this.installing.has("project")) throw new ToolFailure("busy", "project");
    this.installing.add("project");
    this.states.project.activity = "installing"; this.render();
    const selected = this.states.project.info?.path;
    const used = !selected || resolve(selected) === resolve(update.project);
    let reconnect = false;
    try {
      const info = await this.track(vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
        title: this.text("toolInstalling", "ESKA", update.available) }, async () => {
        await this.stop("debugger");
        if (used && selected) { await this.stop("project"); reconnect = true; }
        return installBundle(this.root, update, (cli, args) => {
          this.log(JSON.stringify({ event: "bundle_update_start", executable: cli, args }));
          return runUpdateTask(cli, args, this.text("toolInstalling", "ESKA", update.available), this.lifetime.signal);
        }, this.log, this.lifetime.signal);
      }));
      if (used) { this.states.project = { info, phase: "disconnected" }; reconnect = true; }
      this.log(JSON.stringify({ event: "bundle_update_completed", path: info.path, version: info.version }));
      if (!this.disposed) void vscode.window.showInformationMessage(this.text("toolInstalled", "ESKA", info.version));
    } finally {
      try { if (reconnect && !this.disposed) await this.restart("project"); }
      finally { this.installing.delete("project"); delete this.states.project.activity; this.render(); }
    }
  }

  /** Preserve full-bundle ownership when adding a newly introduced native tool. */
  private async offerInstall(kind: ToolKind, signal: AbortSignal): Promise<ToolInfo | undefined> {
    if (kind === "project") return this.offerBundle(signal);
    if (kind !== "analyzer" && await this.track(inspectBundle(this.root, signal))) {
      await this.check("project");
      return kind === "debugger" ? this.ensureDebugger(signal, false) : this.ensureFormatter(signal, false);
    }
    const release = await this.track(latestToolRelease(kind, undefined, signal, kind === "analyzer" ? this.analyzerChannel() : "stable"));
    assertCurrent(signal);
    this.assertAnalyzerChannel(release);
    if (release.restriction || !release.asset) {
      void vscode.window.showWarningMessage(this.text(release.analyzerChannel ? "toolNightlyRestricted" : "toolReleaseRestricted",
        TOOL_NAMES[kind], release.version, this.restriction(release)));
      return undefined;
    }
    const other = this.states.project.info;
    const choice = await cancellableChoice(vscode.window.showWarningMessage(this.text(release.analyzerChannel ? "toolNightlyInstall" : "toolInstallOffer", TOOL_NAMES[kind], release.version,
      other ? `${TOOL_NAMES[other.kind]} v${other.version}` : this.text("toolMissing")), this.text("toolInstall")), signal);
    if (!choice || signal.aborted || this.disposed) return undefined;
    return this.perform(release, signal, false);
  }

  /** First-time project setup installs all ESKA commands, while Analyzer remains independently selected. */
  private async offerBundle(signal: AbortSignal, automatic = false): Promise<ToolInfo | undefined> {
    const release = await this.track(latestRelease(signal));
    assertCurrent(signal);
    if (!automatic) {
      const choice = await cancellableChoice(vscode.window.showWarningMessage(this.text("toolBundleInstallOffer", release.version), this.text("cliInstall")), signal);
      if (!choice || signal.aborted || this.disposed) return undefined;
    }
    assertCurrent(signal);
    const selected = this.states.project.info;
    if (this.installing.has("project")) throw new ToolFailure("busy", "project");
    this.installing.add("project"); this.states.project.activity = "installing"; this.render();
    try {
      const title = this.text("cliInstalling");
      const info = await this.track(vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, () =>
        bootstrapBundle(this.root, release, command => runUpdateTask(command.executable, command.args, title, signal,
          { cwd: command.cwd, ...(command.env ? { env: command.env } : {}) }), this.log, signal)));
      assertCurrent(signal);
      if (!automatic || !selected || resolve(selected.path) === resolve(info.path)) this.states.project = { info, phase: "disconnected" };
      this.terminalPath(info.path);
      void vscode.window.showInformationMessage(this.text("toolInstalled", "ESKA", info.version));
      return info;
    } finally { this.installing.delete("project"); delete this.states.project.activity; this.render(); }
  }

  /** Existing editor processes retain their old environment; new integrated terminals need the selected bin. */
  private terminalPath(project: string): void {
    this.context.environmentVariableCollection.prepend("PATH", `${dirname(project)}${delimiter}`);
  }

  /** Download before stopping the selected service, then verify the staged and installed executable. */
  private async perform(release: ToolRelease, signal: AbortSignal, reconnect = true, confirmedSwitch?: ManagedAnalyzer): Promise<ToolInfo> {
    this.assertAnalyzerChannel(release);
    const kind = release.kind;
    if (this.installing.has(kind) || !release.asset) throw new ToolFailure("busy", kind);
    this.installing.add(kind);
    const state = this.states[kind], prior = state.phase;
    state.activity = "installing"; this.render();
    const selected = state.info?.path, path = managedPath(this.root, kind, release.target);
    const used = !selected || (process.platform === "win32" ? resolve(selected).toLowerCase() === resolve(path).toLowerCase() : selected === path);
    let stopped = false;
    try {
      return await this.track(vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, cancellable: true, title: this.text(release.analyzerChannel ? "toolNightlyInstalling" : "toolInstalling", TOOL_NAMES[kind], release.version) }, async (_progress, token) => {
        const cancelled = new AbortController(), subscription = token.onCancellationRequested(() => cancelled.abort());
        const combined = AbortSignal.any([signal, this.lifetime.signal, cancelled.signal]);
        try {
          if (token.isCancellationRequested) cancelled.abort();
          const data = await downloadAsset(release.asset!, combined);
          assertCurrent(combined);
          const paired = kind === "project" && await managedVersion(this.root, "vcs") !== undefined;
          if (paired && !release.vcsAsset) throw new ToolFailure("releaseUnavailable", "eska-vcs");
          const vcsData = paired ? await downloadAsset(release.vcsAsset!, combined) : null;
          const install = async () => {
            if (kind === "debugger" || used && selected) { await this.stop(kind); stopped = true; }
            assertCurrent(combined);
            this.assertAnalyzerChannel(release);
            return kind !== "analyzer" ? installComponent(this.root, data, release, this.log, combined, kind === "project" ? vcsData : undefined)
              : installAnalyzer(this.root, data, release, join(this.context.extensionPath, "resources", "analyzer-notices"), combined, confirmedSwitch);
          };
          const info = paired ? await this.withPausedVcs(managedPath(this.root, "vcs", release.target), install) : await install();
          assertCurrent(combined);
          if (used) {
            const current = this.states[kind];
            this.states[kind] = { info, phase: kind === "project" ? "disconnected" : current.phase.startsWith("suspended") ? current.phase : prior === "suspended" ? "suspended" : "verified",
              ...(kind === "analyzer" && current.phase.startsWith("suspended") && current.detail ? { detail: current.detail } : {}) };
            if (reconnect) await this.restart(kind);
          }
          void vscode.window.showInformationMessage(this.text("toolInstalled", TOOL_NAMES[kind], info.version));
          return info;
        } finally { subscription.dispose(); }
      }));
    } catch (error) {
      if (stopped && !this.lifetime.signal.aborted) await this.restart(kind);
      throw error;
    } finally {
      this.installing.delete(kind);
      delete this.states[kind].activity;
      this.render();
    }
  }

  /** Explain release restrictions in both locales while preserving exact asset names as identifiers. */
  private restriction(release: ToolRelease): string {
    const reason = release.restriction ?? "asset-integrity";
    if (reason.startsWith("missing-asset:")) return this.text("toolMissingAsset", reason.slice("missing-asset:".length));
    return this.text("toolAssetIntegrity");
  }

  /** Explicit recovery uses the same verified journal as the CLI; user-modified files remain blocked. */
  async recover(kind: ToolKind): Promise<void> {
    if (!vscode.workspace.isTrusted || this.installing.has(kind) || this.disposed) return;
    try { await this.track(recoverInstallation(this.root, kind)); void vscode.window.showInformationMessage(this.text("toolRecovered", TOOL_NAMES[kind])); }
    catch (error) { this.report(error); }
  }

  /** Keep technical details in logs and a concise translated action in notifications. */
  report(error: unknown): void {
    const code = error instanceof ToolFailure ? error.code : error instanceof ExplorerError ? error.code : "io";
    const detail = error instanceof ToolFailure ? error.detail : "";
    this.log(JSON.stringify({ event: "tool_setup_failed", code, detail }), "error");
    if (!this.disposed && code !== "cancelled") void vscode.window.showErrorMessage(this.text("toolFailed", code, detail));
  }

  /** Tooltip always distinguishes the selected executable from the separately managed installation. */
  tooltip(kind: ToolKind): string {
    const state = this.states[kind];
    return this.text("toolTooltip", TOOL_NAMES[kind], state.info?.version ?? this.text("toolMissing"), state.info?.path ?? "—",
      this.text(`toolPhase_${state.phase}`), managedPath(this.root, kind), state.available ?? "—")
      + (state.activity ? `\n${this.text(`toolPhase_${state.activity}`)}` : "") + (state.detail ? `\n${state.detail}` : "");
  }

  /** All component facts stay available under the single ESKA status item. */
  summary(): string {
    return (["project", "formatter", "debugger", "analyzer"] as const).map(kind => this.tooltip(kind)).join("\n\n")
      + `\n\n${this.text("toolUpdateAll")}`;
  }

  /** Selecting a component exposes its existing actions without starting an update on menu open. */
  async showComponents(): Promise<void> {
    if (this.disposed) return;
    const choices = (["project", "formatter", "debugger", "analyzer"] as const).map(component => {
      const state = this.states[component];
      return { component, label: TOOL_NAMES[component],
        description: `${state.info ? `v${state.info.version} · ` : ""}${this.text(`toolPhase_${state.phase}`)}${state.activity ? ` · ${this.text(`toolPhase_${state.activity}`)}` : ""}`,
        detail: state.info?.path ?? managedPath(this.root, component) };
    });
    const selected = await vscode.window.showQuickPick(choices, {
      title: "ESKA", placeHolder: this.text("toolSelectComponent"), matchOnDescription: true, matchOnDetail: true,
    });
    if (!selected || this.disposed) return;
    const commands = {
      project: ["checkUpdates", "recoverProjectInstallation"],
      formatter: ["checkFormatterUpdates", "recoverFormatterInstallation"],
      debugger: ["checkDebuggerUpdates", "recoverDebuggerInstallation"],
      analyzer: ["checkAnalyzerUpdates", "recoverAnalyzerInstallation"],
    } as const;
    const [check, recover] = commands[selected.component];
    const action = await vscode.window.showQuickPick([
      { label: this.text("toolCheckAction"), command: check },
      { label: this.text("toolRecoverAction"), command: recover },
      { label: this.text("log"), command: "showLog" },
    ], { title: `ESKA › ${selected.label}`, placeHolder: selected.description });
    if (action && !this.disposed) await vscode.commands.executeCommand(`eska.explorer.${action.command}`);
  }

  /** Repaint the single ESKA item whenever any independent component changes. */
  private render(): void { if (!this.disposed) this.repaint(); }

  /** Track only owned work, so an open user dialog cannot prevent extension shutdown. */
  private track<T>(operation: PromiseLike<T>): Promise<T> {
    const result = Promise.resolve(operation);
    this.pending.add(result);
    void result.finally(() => this.pending.delete(result)).catch(() => {});
    return result;
  }

  /** Reap probes, abort downloads and finish rollback before unloading runtime dependencies. */
  async shutdown(): Promise<void> { this.dispose(); while (this.pending.size) await Promise.allSettled([...this.pending]); }

  /** Disposal never terminates a user or foreign analyzer process. */
  dispose(): void { if (!this.disposed) { this.disposed = true; this.lifetime.abort(); } }
}
