import { RoleRightsEditor, roleRightsTarget } from "./role-rights-editor.js";
import { SpreadsheetCellEditor, isDataProcessorSpreadsheetCellTarget, isDocumentTemplateTarget, isExternalTemplateTarget, isReportSpreadsheetCellTarget } from "./spreadsheet-cell-editor.js";
import { TextTemplateEditor, isExternalTemplateOwner } from "./text-template-import.js";
import { PictureImportEditor, pictureImportTarget } from "./picture-import.js";
import { WsImportEditor } from "./ws-import.js";
import { XdtoEditor } from "./xdto-editor.js";
import { StyleColorOverrideEditor, styleColorOverrideTarget } from "./style-color-override.js";
import { verifyCommittedSource } from "./metadata-object-review.js";
import { MetadataObjects, objectCreationLocation, type CommittedObject } from "./metadata-objects.js";
import { LegacyModuleCollections, isModuleCollection } from "./metadata-module-collections.js";
import type { ObjectOperation } from "./metadata-object-protocol.js";
import { MetadataCreation } from "./metadata-creation.js";
import { creationSchema, type CreationSchema } from "./metadata-creation-protocol.js";
import { configuredReadOnly, configuredReadOnlyResource } from "./editor-policy.js";
import { revealHit, revealNode } from "./search.js";
import { FormPreviewService } from "./form-preview/service.js";
import { FormattingService } from "./formatting/service.js";
import { QueryDesigner } from "./query/designer.js";
import { SupportContexts } from "./support-contexts.js";
import { SupportController } from "./support.js";
import { PROTECTED_SOURCE_SCHEME, ProtectedSources } from "./protected-source.js";
import { ProtectedLanguageFeatures } from "./protected-language.js";
import * as vscode from "vscode";
import { BackendSetup } from "./backend-setup.js";
import { ToolingSetup } from "./tooling/setup.js";
import { managedPath } from "./tooling/install.js";
import { findTool } from "./tooling/inspect.js";
import { ToolFailure } from "./tooling/contracts.js";
import { LanguageService } from "./language/service.js";
import { QueryLanguage } from "./query/language.js";
import { GitDecorations } from "./decorations.js";
import { GitRepositories, type ScmMode } from "./git-api.js";
import { MetadataChanges } from "./scm.js";
import { registerScmHistory } from "./scm-history.js";
import { revealFile, relativeFile } from "./reveal.js";
import { iconName } from "./icons.js";
import { SearchView } from "./search-view.js";
import { Connection, type ConnectionState } from "./connection.js";
import { assertHost } from "./host.js";
import { message, type MessageKey } from "./messages.js";
import { ExplorerError, type BackendKind } from "./protocol.js";
import { propertyChoices, type PropertyChoice } from "./properties.js";
import { PropertyTabs } from "./properties-view.js";
import { MetadataTree, nodeKey, type TreeEntry, type ProjectTree } from "./tree.js";
import { ProjectSorting, type SortOrder } from "./sorting.js";
import { ProjectFilters, isHiddenSection, supportsRootFilter } from "./filter.js";
import { nativePath, isCommonModule, directModuleRole, isModuleLeaf, isForm, resolveSource, resolveTreeSource, resolvePropertySource, type SourceTarget } from "./source.js";
import { FormSources, type FormSource } from "./forms.js";
import { QueryTabs } from "./query/tabs.js";
import { SourceAccess } from "./source-access.js";
import { isXmlQueryOwner } from "./query/owner.js";
import { queryBranches, queryLabel, queryLeaf, type QueryEntry } from "./query/tree.js";
import { WorkspaceFiles, fileName, isWorkspaceXmlFile, type WorkspaceEntry } from "./workspace-files.js";
import { ProjectWatcher, watchManifests, watchDirectory } from "./watch.js";
import { basename, dirname, relative } from "node:path";
import { projectEnabled, parseWorkspace, isRecord } from "./protocol.js";
import { ProjectGroups, type ProjectGroup } from "./project-groups.js";
import { withProjectTreeProgress } from "./view-progress.js";
import { ProjectSettings } from "./project-settings.js";
import { ProjectBuild } from "./project-build.js";
import { ProjectCheck } from "./project-check.js";
import type { AnalyzerSettingsHost } from "./project-file-settings.js";
import { registerProjectOnboarding } from "./project-onboarding.js";
import { ProjectRuntime, type RuntimeProject } from "./project-runtime.js";
import { WorkspaceProjects } from "./workspace-projects.js";
import { RunDebugView } from "./run-debug-view.js";
import { registerBslEnterRules } from "./language/bsl-newline.js";
import { watchScmLineStageContext } from "./scm-line-staging.js";

const collectionContexts = { standardAttributes: "eskaGroup", metadata: "eskaMetadataGroup", modules: "eskaModulesGroup", common: "eskaGroup", unsupported: "eskaGroup" } as const;

interface Notice { label: string; inactive?: boolean; loading?: boolean; supportFailure?: boolean; project?: ProjectTree; parent?: Element }
type Element = TreeEntry | Notice | FormSource | WorkspaceEntry | QueryEntry | ProjectGroup;

let active: Explorer | undefined;

/** Activation starts workspace protection independently of whether the tree is expanded. */
export function activate(context: vscode.ExtensionContext): unknown {
  active = new Explorer(context);
  context.subscriptions.push(active, registerProjectOnboarding(context), registerBslEnterRules(vscode));
  return context.extensionMode === vscode.ExtensionMode.Test ? active : undefined;
}

/** VS Code awaits this promise before unloading the extension host. */
export async function deactivate(): Promise<void> {
  await active?.shutdown();
  active = undefined;
}

/** A connection view intentionally has no XML parsing or metadata schema. */
class Explorer implements vscode.TreeDataProvider<Element>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<Element | Element[] | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly git = new GitRepositories(() => this.formPreview?.pendingWritePaths() ?? []);
  private readonly decorations = new GitDecorations(this.git);
  private readonly scm: MetadataChanges;
  private scmGeneration = 0;
  private readonly output = vscode.window.createOutputChannel("ESKA Explorer", { log: true });
  private readonly connection: Connection;
  private readonly setup: BackendSetup;
  private readonly tooling: ToolingSetup;
  private readonly language: LanguageService;
  private readonly formatting: FormattingService;
  private readonly queryDesigner: QueryDesigner;
  private readonly formPreview: FormPreviewService;
  private readonly projectSettings: ProjectSettings;
  private readonly projectCheck: ProjectCheck;
  private readonly projectRuntime: ProjectRuntime;
  private readonly projects = new WorkspaceProjects();
  private readonly roleRightsEditor: RoleRightsEditor;
  private readonly runDebug = new RunDebugView(this.projects);
  private readonly legacyNotices = new Set<string>();
  private readonly view: vscode.TreeView<Element>;
  private readonly treeReads = new Set<Promise<Element[]>>();
  private publishedTree: MetadataTree | undefined;
  private readonly rootWaiters = new Set<() => void>();
  private readonly status = vscode.window.createStatusBarItem("eska.explorer.connection", vscode.StatusBarAlignment.Right, 0);
  private readonly disposables: vscode.Disposable[] = [];
  readonly support: SupportController;
  private readonly protectedSources = new ProtectedSources(source => this.readProtectedSource(source), error =>
    this.output.warn(JSON.stringify({ event: "protected_source_read_failed", code: error instanceof ExplorerError ? error.code : "requestFailed",
      domain: error instanceof ExplorerError ? error.domain : undefined })));
  private readonly supportContexts: SupportContexts;
  private tree: MetadataTree | undefined;
  private projectGroups: ProjectGroups | undefined;
  private files: WorkspaceFiles | undefined;
  private searchView: SearchView | undefined;
  private watchers: vscode.Disposable[] = [];
  private readonly projectWatchers = new Map<ProjectTree, ProjectWatcher>();
  private activityQueue: Promise<void> = Promise.resolve();
  private readonly iconPaths = new Map<string, vscode.Uri>();
  private readonly filters: ProjectFilters;
  private readonly sorting: ProjectSorting;
  private readonly expanded = new Map<string, boolean>();
  private readonly forms = new FormSources();
  private readonly legacyModuleCollections = new LegacyModuleCollections();
  private readonly propertiesTabs: PropertyTabs;
  private readonly metadataCreation = new MetadataCreation(vscode, configuredReadOnly);
  private readonly textTemplateEditor = new TextTemplateEditor(vscode, configuredReadOnlyResource);
  private readonly spreadsheetCellEditor = new SpreadsheetCellEditor(vscode, configuredReadOnlyResource);
  private readonly pictureImportEditor = new PictureImportEditor(vscode, configuredReadOnlyResource);
  private readonly wsImportEditor = new WsImportEditor(vscode, configuredReadOnlyResource);
  private readonly styleColorEditor: StyleColorOverrideEditor;
  private readonly xdtoEditor = new XdtoEditor(vscode, configuredReadOnlyResource);
  private readonly metadataObjects = new MetadataObjects(vscode, configuredReadOnlyResource);
  private readonly queries: QueryTabs;
  private readonly recovering = new Set<ProjectTree>();
  private treeLanguage = this.resolveTreeLanguage();
  private opening = 0;
  private selected: vscode.WorkspaceFolder | undefined;
  private attempted = false;
  private prepared = false;
  private selecting = false;
  private connecting: AbortController | undefined;
  private connectionAttempt: Promise<void> = Promise.resolve();
  private disposed = false;
  private stopping: Promise<void> | undefined;
  private supportSelection: { tree: MetadataTree; entry: TreeEntry } | undefined;
  private languagePolicyRoots: readonly string[] = [];
  private additionalPolicyTrees: MetadataTree[] = [];
  private supportContextsKey: string | undefined;
  private supportContextsPending: Promise<void> = Promise.resolve();

  constructor(private readonly context: vscode.ExtensionContext) {
    this.styleColorEditor = new StyleColorOverrideEditor(vscode, configuredReadOnlyResource, context.extensionUri);
    this.roleRightsEditor = new RoleRightsEditor(vscode, configuredReadOnlyResource, context.extensionUri);
    this.git.configureScm(context, (key, ...values) => this.text(key, ...values), text => this.output.warn(text));
    this.scm = new MetadataChanges(context, this.git, () => this.treeLanguage, async () => {
      await this.projects.settled();
      if (!this.projects.folders.length || this.tree) return;
      const folder = await this.chooseFolder(this.projects.folders, "choose");
      if (!folder || this.tree) return;
      this.selected = folder;
      await this.connect(false);
    }, text => this.output.warn(text));
    this.support = new SupportController(context, entries => this.supportRepaint(entries), text => this.output.warn(text));
    this.supportContexts = new SupportContexts(String(context.extension.packageJSON.version), (trees, pending) => {
      this.additionalPolicyTrees = trees; this.support.setAdditionalTrees(trees, pending);
      this.scm.setTrees([...(this.tree ? [this.tree] : []), ...trees]);
    }, () => { this.support.invalidate(); this.scm.invalidate(); }, text => this.output.info(text));
    this.status.name = "ESKA Explorer";
    this.status.command = "eska.explorer.updateTools";
    this.disposables.push(this.status, this.scm, this.decorations, this.protectedSources, this.projects, this.runDebug,
      registerScmHistory(context.extensionUri, this.git, (key, ...values) => this.text(key, ...values)),
      watchScmLineStageContext(this.git, text => this.output.warn(text)),
      vscode.window.registerTreeDataProvider("eska.explorer.runDebug", this.runDebug));
    this.disposables.push(new ProtectedLanguageFeatures(error => this.output.warn(String(error))));
    this.filters = new ProjectFilters(context.workspaceState);
    this.sorting = new ProjectSorting(context.workspaceState);
    this.propertiesTabs = new PropertyTabs(context, () => this.treeLanguage, () => this.tree,
      (entry, choice) => this.open(entry, "xml", choice));
    this.disposables.push(this.propertiesTabs, this.metadataCreation, this.metadataObjects, this.xdtoEditor, this.styleColorEditor, this.wsImportEditor, this.pictureImportEditor, this.textTemplateEditor, this.spreadsheetCellEditor);
    this.connection = new Connection(String(context.extension.packageJSON.version),
      (state) => this.update(state), (text, level) => this.output[level ?? "info"](text));
    this.disposables.push(this.connection.onSourceChange(() => this.protectedSources.refresh()));
    this.tooling = new ToolingSetup(context, (text, level) => { if (!this.disposed) this.output[level ?? "info"](text); },
      () => this.renderProjectStatus(), async kind => {
        if (kind === "project") { await this.formatting.stop(); await this.disconnect(); }
        else if (kind === "formatter") await this.formatting.stop();
        else if (kind === "debugger") { if (this.projectRuntime.debugging) throw new ToolFailure("busy", "eska-debug"); }
        else await this.language.stop();
      }, async kind => {
        if (kind === "project") { await this.connect(false); this.git.retryScm(); }
        else if (kind === "formatter") await this.formatting.stop();
        else if (kind === "analyzer") await this.language.restart(false);
      }, (path, install) => this.git.withPausedVcs(path, install));
    this.disposables.push(this.tooling);
    this.language = new LanguageService(context, this.connection, this.tooling, this.output, (text, level) => this.output[level ?? "info"](text),
      this.support, roots => this.registerLanguagePolicyRoots(roots));
    this.disposables.push(this.language);
    this.queries = new QueryTabs(context, this.connection, () => this.tree, () => this.language.selectedApplication,
      entry => { if (!this.disposed) this.changed.fire(entry); }, value => this.output.warn(value),
      uri => this.support.settleWorkspaceReadonlyRule(uri));
    this.formatting = new FormattingService(String(context.extension.packageJSON.version), this.queries, this.tooling, (text, level) => this.output[level ?? "info"](text));
    this.language.attachQueries(new QueryLanguage(this.queries, value => this.output.warn(value)));
    this.queryDesigner = new QueryDesigner(context, this.queries, value => this.output.warn(value));
    this.formPreview = new FormPreviewService(context, this.connection, () => this.tree, async () => { if (!this.tree) await this.connect(false); return this.tree; },
      () => this.language.selectedApplication, () => this.treeLanguage, path => this.support.resolveUri(path),
      uri => this.support.settleWorkspaceReadonlyRule(uri), value => this.output.warn(value));
    this.setup = new BackendSetup(context, (text, level) => { if (!this.disposed) this.output[level ?? "info"](text); },
      () => this.connection.disconnect(), () => this.connect(false));
    this.disposables.push(this.setup);
    this.view = vscode.window.createTreeView("eska.explorer.projects", { treeDataProvider: this });
    const analyzerHost: AnalyzerSettingsHost = {
      executable: () => this.tooling.findAnalyzerExecutable(),
      application: root => {
        const state = this.connection.state;
        if (state.kind === "ready" && (relative(state.target.path, root) === "" || relativeFile(state.target.path, root))) {
          return this.language.selectedApplication;
        }
      },
      release: root => this.language.releaseForSettings(root),
    };
    this.projectCheck = new ProjectCheck(analyzerHost);
    this.projectSettings = new ProjectSettings(context, analyzerHost, this.projectCheck, {
      formatter: async (root, signal) => {
        const configured = vscode.workspace.getConfiguration("eska.explorer", vscode.Uri.file(root)).get("formatterExecutable", "eska-fmt");
        return (await this.tooling.ensureFormatter(signal, true, configured))?.path;
      },
    });
    const projectBuild = new ProjectBuild();
    this.projectRuntime = new ProjectRuntime((root, folder) => this.runtimeProject(undefined, root, folder));
    this.disposables.push(this.projectSettings, this.projectRuntime, vscode.commands.registerCommand("eska.explorer.configureProject",
      (entry?: Element) => this.configureProject(entry)));
    this.disposables.push(this.projectCheck, projectBuild,
      vscode.commands.registerCommand("eska.explorer.checkProject", (entry?: Element) => this.checkProject(entry)),
      vscode.commands.registerCommand("eska.explorer.buildArtifact", async (entry?: Element) => {
        const project = await this.runtimeProject(entry);
        if (project) await projectBuild.run(project);
      }));
    for (const [name, action] of [
      ["runTest", (project: RuntimeProject) => this.projectRuntime.run(project)],
      ["applyTest", (project: RuntimeProject) => this.projectRuntime.apply(project)],
      ["applyAndRunTest", (project: RuntimeProject) => this.projectRuntime.apply(project, "run")],
      ["applyAndDebugTest", (project: RuntimeProject) => this.projectRuntime.apply(project, "debug")],
      ["debugLaunch", (project: RuntimeProject) => this.projectRuntime.startDebug(project, "launch")],
      ["debugAttach", (project: RuntimeProject) => this.projectRuntime.startDebug(project, "attach")],
    ] as const) this.disposables.push(vscode.commands.registerCommand(`eska.explorer.${name}`, async (entry?: Element) => {
      const project = await this.runtimeProject(entry);
      if (project) await action(project);
    }));
    for (const [name, operation] of [["installExtensionTest", "install"], ["removeExtensionTest", "remove"]] as const) {
      this.disposables.push(vscode.commands.registerCommand(`eska.explorer.${name}`, async () => {
        const project = await this.runtimeProject(undefined, undefined, undefined, "extension");
        if (project) await this.projectRuntime.changeExtension(project, operation);
      }));
    }
    for (const [command, after] of [
      ["applyApplicationTest", undefined],
      ["applyApplicationAndRunTest", "run"],
      ["applyApplicationAndDebugTest", "debug"],
    ] as const) {
      this.disposables.push(vscode.commands.registerCommand(`eska.explorer.${command}`, async () => {
        if (!this.tree) await this.connect(false);
        const state = this.connection.state;
        if (state.kind !== "ready" || state.target.backend !== "project" || !vscode.workspace.isTrusted
          || !this.tree?.projects.some(item => item.info.scope.kind === "member")) {
          void vscode.window.showErrorMessage(this.text("runtimeApplicationRequired"));
          return;
        }
        await this.projectRuntime.applyApplication({
          root: state.target.path, executable: state.target.executable, externalProcessing: false,
        }, after, this.language.selectedApplication);
      }));
    }
    for (const [name, action] of [
      ["connect", () => this.connect(true)],
      ["restart", () => this.connect(false)],
      ["disconnect", () => this.disconnect()],
      ["showLog", () => this.output.show(true)],
      ["components", () => this.tooling.showComponents()],
      ["updateTools", () => this.tooling.updateAll()],
      ["checkUpdates", () => this.backendKind() === "legacy" ? this.setup.check(true, "legacy") : this.tooling.check("project")],
      ["checkAnalyzerUpdates", () => this.tooling.check("analyzer")],
      ["checkFormatterUpdates", () => this.tooling.check("formatter")],
      ["checkDebuggerUpdates", () => this.tooling.check("debugger")],
      ["prepareTools", () => this.tooling.prepare(vscode.workspace.getConfiguration("eska.explorer", this.selected?.uri).get<string>("executable", "eska-project"), new AbortController().signal).catch(error => this.tooling.report(error))],
      ["recoverProjectInstallation", () => this.tooling.recover("project")],
      ["recoverAnalyzerInstallation", () => this.tooling.recover("analyzer")],
      ["recoverFormatterInstallation", () => this.tooling.recover("formatter")],
      ["recoverDebuggerInstallation", () => this.tooling.recover("debugger")],
      ["restartLanguage", () => this.language.restart()],
      ["selectAnalysisContext", () => this.language.selectContext()],
      ["refresh", () => withProjectTreeProgress(vscode.window, () => this.refresh())],
      ["search", () => this.search()],
      ["revealActiveFile", () => withProjectTreeProgress(vscode.window, () => this.revealActiveFile())],
    ] as const) {
      this.disposables.push(vscode.commands.registerCommand(`eska.explorer.${name}`, action));
    }
    // Context actions accept the native tree element; palette refresh has no argument.
    this.disposables.push(this.connection.onNotification((method) => {
      if (method === "workspace/activityChanged") this.activityChanged();
    }));
    for (const [name, enabled] of [["disableProject", false], ["enableProject", true]] as const) {
      this.disposables.push(vscode.commands.registerCommand(`eska.explorer.${name}`, (entry?: Element) => this.setProjectActivity(entry, enabled)));
    }
    for (const [name, hidden] of [["hideDisabledProjects", true], ["showDisabledProjects", false]] as const) {
      this.disposables.push(vscode.commands.registerCommand(`eska.explorer.${name}`, () => this.setActivityFilter(hidden)));
    }
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.refreshNode", (entry: Element) =>
      withProjectTreeProgress(vscode.window, () => this.refresh(entry))));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.openSource", (entry: TreeEntry) => this.open(entry)));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.openInNewTab", (entry: Element) => this.openInNewTab(entry)));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.openXml", (entry?: TreeEntry | WorkspaceEntry) => {
      if (!entry) return;
      if ("fileKind" in entry) { if (isWorkspaceXmlFile(entry)) return this.openFile(entry, undefined, true); }
      else return this.open(entry, "xml");
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.createMetadata", (entry?: Element) => this.createMetadata(entry)));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.editXdto", (selected?: Element) => {
      const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
      if (!tree || state.kind !== "ready" || !state.xdtoEditing || !entry || !("node" in entry)
        || entry.project.info.type !== "configuration" || !tree.projects.includes(entry.project)) return;
      return this.xdtoEditor.run(tree, entry, () => this.tree === tree && !this.disposed, this.treeLanguage);
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.editStyleColorOverride", (selected?: Element) => {
      const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
      if (!tree || state.kind !== "ready" || !state.styleColorOverrides || !entry || !("node" in entry)
        || !styleColorOverrideTarget(entry) || !tree.projects.includes(entry.project)) return;
      this.opening++;
      return this.styleColorEditor.run(tree, entry, () => this.tree === tree && !this.disposed, this.treeLanguage, state.styleColorOverride === true, state.styleFontHeightOverride === true);
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.importWsdl", (selected?: Element) => {
      const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
      if (!tree || state.kind !== "ready" || !state.wsImport || !entry || !("node" in entry)
        || entry.project.info.type !== "configuration" || !tree.projects.includes(entry.project)) return;
      return this.wsImportEditor.run(tree, entry, state.wsImport, () => this.tree === tree && !this.disposed, this.treeLanguage);
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.importCommonPicture", (selected?: Element) => {
      const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
      if (!tree || state.kind !== "ready" || !state.pictureImport || !entry || !("node" in entry)
        || !tree.projects.includes(entry.project) || !pictureImportTarget(entry, state.pictureImport)) return;
      return this.pictureImportEditor.run(tree, entry, state.pictureImport, () => this.tree === tree && !this.disposed, this.treeLanguage);
    }));
    for (const mode of ["create", "replace", "restore"] as const) {
      this.disposables.push(vscode.commands.registerCommand(`eska.explorer.${mode}TextTemplate`, (selected?: Element) => {
        const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
        if (!tree || state.kind !== "ready" || !entry || !("node" in entry)
          || !tree.projects.includes(entry.project)) return;
        const external = mode === "replace" && isExternalTemplateTarget(entry);
        const document = mode === "replace" && entry.project.info.type === "configuration" && isDocumentTemplateTarget(entry);
        const report = mode === "replace" && entry.project.info.type === "configuration" && isReportSpreadsheetCellTarget(entry);
        const processor = mode === "replace" && entry.project.info.type === "configuration" && isDataProcessorSpreadsheetCellTarget(entry);
        const limits = external ? state.externalTextTemplateImport : report ? state.reportTextTemplateImport : processor ? state.dataProcessorTextTemplateImport : document ? state.documentTextTemplateImport : entry.project.info.type === "configuration" ? state.textTemplateImport : undefined;
        if (!limits) return;
        return this.textTemplateEditor.run(tree, entry, external ? "externalText" : report ? "reportText" : processor ? "dataProcessorText" : document ? "documentText" : mode, limits,
          () => this.tree === tree && !this.disposed, this.treeLanguage);
      }));
    }
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.templateContents", (selected?: Element) => {
      const entry = selected ?? this.view.selection[0];
      if (entry && "node" in entry) return this.chooseTemplateContents(entry);
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.roleRights", (selected?: Element) => {
      const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
      if (!tree || state.kind !== "ready" || !state.roleRightsEditor || !entry || !("node" in entry)
        || !roleRightsTarget(entry, state.extensionRoleRights) || !tree.projects.includes(entry.project)) return;
      return this.roleRightsEditor.run(tree, entry, () => this.tree === tree && !this.disposed, this.treeLanguage, state.extensionRoleRights, state.roleRestrictionsRead, state.roleDirectRelations);
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.editSpreadsheetCell", (selected?: Element) => {
      const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
      if (!tree || state.kind !== "ready" || !entry || !("node" in entry)
        || !tree.projects.includes(entry.project)) return;
      if (!this.canEditSpreadsheetCell(entry, state)) return;
      const nested = entry.node.metadataKind !== "common-template";
      return this.spreadsheetCellEditor.run(tree, entry, () => this.tree === tree && !this.disposed, this.treeLanguage, nested || state.spreadsheetCells);
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.replaceSpreadsheetTemplate", (selected?: Element) => {
      const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
      if (!tree || state.kind !== "ready" || !entry || !("node" in entry)
        || !tree.projects.includes(entry.project)) return;
      const replacement = this.spreadsheetReplacement(entry, state);
      if (!replacement?.limits) return;
      return this.textTemplateEditor.run(tree, entry, replacement.mode, replacement.limits,
        () => this.tree === tree && !this.disposed, this.treeLanguage);
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.replaceBinaryTemplate", (selected?: Element) => {
      const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
      if (!tree || state.kind !== "ready" || !entry || !("node" in entry)
        || !tree.projects.includes(entry.project)) return;
      const external = isExternalTemplateTarget(entry);
      const document = entry.project.info.type === "configuration" && isDocumentTemplateTarget(entry);
      const report = entry.project.info.type === "configuration" && isReportSpreadsheetCellTarget(entry);
      const processor = entry.project.info.type === "configuration" && isDataProcessorSpreadsheetCellTarget(entry);
      const limits = external ? state.externalBinaryTemplateImport : document ? state.documentBinaryTemplateImport : report ? state.reportBinaryTemplateImport : processor ? state.dataProcessorBinaryTemplateImport : entry.project.info.type === "configuration" ? state.binaryTemplateImport : undefined;
      if (!limits) return;
      return this.textTemplateEditor.run(tree, entry, external ? "externalBinary" : document ? "documentBinary" : report ? "reportBinary" : processor ? "dataProcessorBinary" : "binary", limits,
        () => this.tree === tree && !this.disposed, this.treeLanguage);
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.addHtmlTemplatePage", (selected?: Element) => {
      const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
      if (!tree || state.kind !== "ready" || !state.htmlPageAdd || !entry || !("node" in entry)
        || entry.project.info.type !== "configuration" || entry.node.metadataKind !== "common-template"
        || !tree.projects.includes(entry.project)) return;
      return this.textTemplateEditor.run(tree, entry, "htmlPageAdd", state.htmlPageAdd,
        () => this.tree === tree && !this.disposed, this.treeLanguage);
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.replaceHtmlTemplate", (selected?: Element) => {
      const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
      if (!tree || state.kind !== "ready" || !entry || !("node" in entry)
        || !tree.projects.includes(entry.project)) return;
      const external = entry.project.info.type === "processing" && isExternalTemplateTarget(entry);
      const processor = entry.project.info.type === "configuration" && isDataProcessorSpreadsheetCellTarget(entry);
      const limits = external ? state.externalHtmlTemplateImport : processor ? state.dataProcessorHtmlTemplateImport : entry.project.info.type === "configuration" ? state.htmlTemplateImport : undefined;
      if (!limits) return;
      return this.textTemplateEditor.run(tree, entry, external ? "externalHtml" : processor ? "dataProcessorHtml" : "html", limits,
        () => this.tree === tree && !this.disposed, this.treeLanguage);
    }));
    for (const [command, mode, capability, upload] of [
      ["createDocumentTextTemplate", "documentTextCreate", "documentTextTemplateCreate", "documentTextTemplateImport"],
      ["createDocumentBinaryTemplate", "documentBinaryCreate", "documentBinaryTemplateCreate", "documentBinaryTemplateImport"],
      ["createDataProcessorHtmlTemplate", "dataProcessorHtmlCreate", "dataProcessorHtmlTemplateCreate", "dataProcessorHtmlTemplateImport"],
      ["createDataProcessorBinaryTemplate", "dataProcessorBinaryCreate", "dataProcessorBinaryTemplateCreate", "dataProcessorBinaryTemplateImport"],
      ["createReportBinaryTemplate", "reportBinaryCreate", "reportBinaryTemplateCreate", "reportBinaryTemplateImport"],
      ["createReportTextTemplate", "reportTextCreate", "reportTextTemplateCreate", "reportTextTemplateImport"],
      ["createDataProcessorTextTemplate", "dataProcessorTextCreate", "dataProcessorTextTemplateCreate", "dataProcessorTextTemplateImport"],
    ] as const) {
      this.disposables.push(vscode.commands.registerCommand(`eska.explorer.${command}`, (selected?: Element) => {
        const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
        if (!tree || state.kind !== "ready" || !state[capability] || !state[upload]
          || !entry || !("node" in entry) || entry.project.info.type !== "configuration"
          || !tree.projects.includes(entry.project)) return;
        return this.textTemplateEditor.run(tree, entry, mode, state[upload],
          () => this.tree === tree && !this.disposed, this.treeLanguage);
      }));
    }
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.createDocumentSpreadsheetTemplate", (selected?: Element) => {
      const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
      if (!tree || state.kind !== "ready" || !state.documentSpreadsheetTemplateCreate || !state.documentSpreadsheetTemplateImport
        || !entry || !("node" in entry) || entry.project.info.type !== "configuration"
        || !tree.projects.includes(entry.project)) return;
      return this.textTemplateEditor.run(tree, entry, "documentSpreadsheetCreate", state.documentSpreadsheetTemplateImport,
        () => this.tree === tree && !this.disposed, this.treeLanguage);
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.createReportSpreadsheetTemplate", (selected?: Element) => {
      const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
      if (!tree || state.kind !== "ready" || !state.reportSpreadsheetTemplateImport
        || !entry || !("node" in entry) || entry.project.info.type !== "configuration"
        || !tree.projects.includes(entry.project)) return;
      return this.textTemplateEditor.run(tree, entry, "reportSpreadsheetCreate", state.reportSpreadsheetTemplateImport,
        () => this.tree === tree && !this.disposed, this.treeLanguage);
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.createExternalSpreadsheetTemplate", (selected?: Element) => {
      const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
      if (!tree || state.kind !== "ready" || !state.externalSpreadsheetTemplateCreate
        || !entry || !("node" in entry) || !isExternalTemplateOwner(entry)
        || !tree.projects.includes(entry.project)) return;
      return this.textTemplateEditor.run(tree, entry, "externalSpreadsheetCreate", state.externalSpreadsheetTemplateCreate,
        () => this.tree === tree && !this.disposed, this.treeLanguage);
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.createExternalTextTemplate", (selected?: Element) => {
      const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
      if (!tree || state.kind !== "ready" || !state.externalTextTemplateCreate
        || !entry || !("node" in entry) || !isExternalTemplateOwner(entry)
        || !tree.projects.includes(entry.project)) return;
      return this.textTemplateEditor.run(tree, entry, "externalTextCreate", state.externalTextTemplateCreate,
        () => this.tree === tree && !this.disposed, this.treeLanguage);
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.createExternalBinaryTemplate", (selected?: Element) => {
      const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
      if (!tree || state.kind !== "ready" || !state.externalBinaryTemplateCreate
        || !entry || !("node" in entry) || !isExternalTemplateOwner(entry)
        || !tree.projects.includes(entry.project)) return;
      return this.textTemplateEditor.run(tree, entry, "externalBinaryCreate", state.externalBinaryTemplateCreate,
        () => this.tree === tree && !this.disposed, this.treeLanguage);
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.createExternalHtmlTemplate", (selected?: Element) => {
      const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
      if (!tree || state.kind !== "ready" || !state.externalHtmlTemplateCreate
        || !entry || !("node" in entry) || !isExternalTemplateOwner(entry)
        || entry.project.info.type !== "processing" || !tree.projects.includes(entry.project)) return;
      return this.textTemplateEditor.run(tree, entry, "externalHtmlCreate", state.externalHtmlTemplateCreate,
        () => this.tree === tree && !this.disposed, this.treeLanguage);
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.createDataProcessorSpreadsheetTemplate", (selected?: Element) => {
      const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
      if (!tree || state.kind !== "ready" || !state.dataProcessorSpreadsheetTemplateImport
        || !entry || !("node" in entry) || entry.project.info.type !== "configuration"
        || !tree.projects.includes(entry.project)) return;
      return this.textTemplateEditor.run(tree, entry, "dataProcessorSpreadsheetCreate", state.dataProcessorSpreadsheetTemplateImport,
        () => this.tree === tree && !this.disposed, this.treeLanguage);
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.createSpreadsheetTemplate", (selected?: Element) => {
      const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
      if (!tree || state.kind !== "ready" || !state.spreadsheetTemplateCreate || !state.spreadsheetTemplateImport
        || !entry || !("node" in entry) || entry.project.info.type !== "configuration"
        || !tree.projects.includes(entry.project)) return;
      return this.textTemplateEditor.run(tree, entry, "spreadsheetCreate", state.spreadsheetTemplateImport,
        () => this.tree === tree && !this.disposed, this.treeLanguage);
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.createBinaryTemplate", (selected?: Element) => {
      const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
      if (!tree || state.kind !== "ready" || !state.binaryTemplateCreate || !state.binaryTemplateImport || !entry || !("node" in entry)
        || entry.project.info.type !== "configuration" || !tree.projects.includes(entry.project)) return;
      return this.textTemplateEditor.run(tree, entry, "binaryCreate", state.binaryTemplateImport,
        () => this.tree === tree && !this.disposed, this.treeLanguage);
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.createHtmlTemplate", (selected?: Element) => {
      const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
      if (!tree || state.kind !== "ready" || !state.htmlTemplateCreate || !state.htmlTemplateImport || !entry || !("node" in entry)
        || entry.project.info.type !== "configuration" || !tree.projects.includes(entry.project)) return;
      return this.textTemplateEditor.run(tree, entry, "htmlCreate", state.htmlTemplateImport,
        () => this.tree === tree && !this.disposed, this.treeLanguage);
    }));
    for (const operation of ["create", "copy", "delete"] as const) this.disposables.push(vscode.commands.registerCommand(`eska.explorer.${operation}Object`, (entry?: Element) => this.authorObject(operation, entry)));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.properties", (entry: TreeEntry) => this.showProperties(entry)));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.openFormSource", (entry: FormSource) =>
      entry.target === "form" ? this.openForm(entry.owner) : this.open(entry.owner, entry.target)));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.previewForm", (entry?: TreeEntry | FormSource | vscode.Uri) => this.openForm(entry)));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.openFormXml", (entry: TreeEntry | FormSource) => this.open("owner" in entry ? entry.owner : entry, "form")));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.openQuery", async (entry: QueryEntry) => {
      if (!this.tree || entry?.queryKind !== "query") return;
      try { await this.queries.show(this.tree, entry.owner, entry.header.identity); }
      catch (error) { this.queries.explain(error); }
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.editBslQuery", async () => {
      const editor = vscode.window.activeTextEditor;
      try { if (!this.tree) await this.connect(false); await this.queries.showBsl(editor); }
      catch (error) { this.queries.explain(error); }
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.queryConstructor", async (uri?: vscode.Uri) => {
      try { await this.queryDesigner.show(uri); }
      catch (error) { this.queries.explain(error); }
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.placeQueryComments", async () => {
      try { await this.queries.placeComments(); }
      catch (error) { this.queries.explain(error); }
    }));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.openFile", (entry: WorkspaceEntry) => this.openFile(entry)));
    for (const name of ["hideEmptyGroups", "showEmptyGroups", "resetRootFilter"] as const) {
      this.disposables.push(vscode.commands.registerCommand(`eska.explorer.${name}`, (entry: Element) =>
        this.setRootFilter(entry, name === "resetRootFilter" ? undefined : name === "hideEmptyGroups")));
    }
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.sortObjects", (entry: Element) => this.toggleSortOrder(entry)));
    this.disposables.push(vscode.commands.registerCommand("eska.explorer.resetSortOrder", (entry: Element) => this.toggleSortOrder(entry)));
    this.disposables.push(vscode.window.onDidChangeActiveColorTheme(() => this.changed.fire(undefined)));
    this.disposables.push(this.view.onDidExpandElement(({ element }) => {
      if ("key" in element) this.expanded.set(element.key, true);
    }));
    this.disposables.push(this.view.onDidCollapseElement(({ element }) => {
      if ("key" in element) this.expanded.set(element.key, false);
    }));
    this.disposables.push(this.view.onDidChangeVisibility(({ visible }) => {
      // Restoring a visible Explorer in an unrelated folder must remain as cheap as startup.
      if (visible) void this.projects.settled().then(() => this.startProject());
    }));
    this.disposables.push(vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (this.selected && !this.folders().some((folder) => folder.uri.toString() === this.selected?.uri.toString())) {
        this.selected = undefined;
        void this.disconnect();
      } else if (this.connection.state.kind === "ready") {
        void this.refreshSupportContexts();
      }
    }));
    this.disposables.push(this.projects.onDidChange(() => {
      this.syncScmProjects();
      this.startProject();
    }), vscode.workspace.onDidGrantWorkspaceTrust(() => this.syncScmProjects()));
    this.disposables.push(vscode.workspace.onDidOpenTextDocument(document => this.startDocument(document)));
    this.disposables.push(vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("eska.explorer.scm.mode") || event.affectsConfiguration("eska.explorer.executable")
        || event.affectsConfiguration("eska.explorer.backend")) this.syncScmProjects();
      if (event.affectsConfiguration("eska.explorer.analyzerExecutable")) {
        void this.language.restart(false);
      }
      if (event.affectsConfiguration("eska.explorer.languageFeatures")) void this.language.restart(false);
      if (event.affectsConfiguration("eska.explorer.executable", this.selected?.uri)
        || event.affectsConfiguration("eska.explorer.backend", this.selected?.uri)) {
        void this.disconnect();
      }
      if (event.affectsConfiguration("eska.explorer.supportPolicy")) {
        this.support.invalidate();
        const state = this.connection.state;
        if (state.kind === "ready") {
          void this.refreshSupportContexts();
        } else void this.supportContexts.stop();
      }
      if (event.affectsConfiguration("eska.explorer.hideEmptyRootGroups")) {
        void this.repaint(this.tree?.projects.flatMap((project) => project.root ? [project.root] : []));
      }
      if (event.affectsConfiguration("eska.explorer.treeLanguage")) {
        this.treeLanguage = this.resolveTreeLanguage();
        this.searchView?.refreshLabels();
        this.propertiesTabs.relabel();
        this.styleColorEditor.relabel(this.treeLanguage);
        // Labels already contain both translations; reuse nodes and their expansion state.
        this.changed.fire(undefined);
      }
    }));
    this.disposables.push(vscode.window.onDidChangeActiveTextEditor(() => this.updateKeyboardContext()));
    this.renderProjectStatus();
    // onStartupFinished registers providers, but only roots or existing language/view triggers start tools.
    for (const document of vscode.workspace.textDocuments) this.startDocument(document);
  }

  private syncScmProjects(): void {
    const generation = ++this.scmGeneration;
    const folders = this.projects.folders.filter(folder => folder.uri.scheme === "file");
    const fallback = managedPath(this.tooling.root, "project");
    const targets = folders.map(async folder => {
      const config = vscode.workspace.getConfiguration("eska.explorer", folder.uri);
      const selected = config.get<string>("scm.mode", "vscode");
      const mode: ScmMode = selected === "both" || selected === "eska" ? selected : "vscode";
      const root = folder.uri.fsPath;
      // A restored ESKA diff can still need the configured executable in native Git mode.
      if (!vscode.workspace.isTrusted) return { root, projectExecutable: fallback, mode };
      const backend = config.get<string>("backend", "project");
      const name = backend === "legacy" ? "eska" : "eska-project";
      const configured = config.get<string>("executable", "eska-project");
      const executable = await findTool(configured === "eska-project" ? name : configured, name, dirname(fallback)).catch(() => undefined);
      return { root, projectExecutable: executable ?? fallback, mode };
    });
    void Promise.all(targets).then(projects => {
      if (this.disposed || generation !== this.scmGeneration) return;
      this.git.setScmProjects(projects);
      this.scm.setProjects(projects);
    }).catch(error => { if (!this.disposed) this.output.warn(String(error)); });
  }

  private startProject(): void {
    if (this.disposed || this.attempted || this.projects.folders.length !== 1) return;
    this.selected = this.projects.folders[0];
    void this.connect(false);
  }

  private startDocument(document: vscode.TextDocument): void {
    if (this.disposed || this.attempted || !["bsl", "sdbl"].includes(document.languageId)) return;
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    if (!folder) return;
    this.selected = folder;
    void this.connect(false);
  }

  /** Discovery is cheap; component probes belong to an actual project/language connection. */
  private prepareTools(): void {
    if (this.prepared) return;
    this.prepared = true;
    void this.tooling.ensureFormatter(undefined, false).catch(() => {});
    void this.tooling.ensureDebugger(undefined, false).catch(() => {});
    void this.tooling.ensureAnalyzer(undefined, false).catch(error => this.tooling.report(error));
  }

  /** Resolve the active host locale without changing the workspace's language providers. */
  private text(key: MessageKey, ...values: string[]): string { return message(vscode.env.language, key, ...values); }

  /** Metadata labels and their editor tabs use this override; commands and errors retain the editor's language. */
  private resolveTreeLanguage(): "ru-RU" | "en-US" {
    const language = vscode.workspace.getConfiguration("eska.explorer").get<string>("treeLanguage", "auto");
    return language === "ru-RU" || language === "en-US" ? language
      : vscode.env.language.toLowerCase().startsWith("ru") ? "ru-RU" : "en-US";
  }

  /** Discard filesystem and metadata results after disconnect or a session replacement. */
  getChildren(entry?: Element): Promise<Element[]> {
    const tree = this.tree;
    const reading = this.loadChildren(entry).then(children => !this.disposed && tree === this.tree ? children : []);
    this.treeReads.add(reading);
    void reading.finally(() => { this.treeReads.delete(reading); }).catch(() => {});
    void reading.then(children => {
      if (!entry && tree && tree === this.tree && children.some(child => "projectGroup" in child || ("node" in child && !child.node.parent))) {
        this.publishedTree = tree;
        for (const resolve of this.rootWaiters) resolve();
        this.rootWaiters.clear();
      }
    }).catch(() => {});
    return reading;
  }

  /** Query only roots or the expanded branch; errors stay next to their owning project/object. */
  private async loadChildren(entry?: Element): Promise<Element[]> {
    const tree = this.tree;
    if (tree) {
      try {
        if (entry && "projectGroup" in entry) {
          if (!this.projectGroups?.contains(entry)) return [];
          return Promise.all(entry.projects.map(project => this.projectRoot(tree, project, entry)));
        }
        if (entry && "queryKind" in entry) return entry.queryKind === "branch" ? [queryLeaf(entry)] : [];
        if (entry && "fileKind" in entry) {
          const children = await this.files?.children(entry) ?? [];
          return tree === this.tree ? children : [];
        }
        if (entry && (!("node" in entry) || isModuleLeaf(entry))) return [];
        if (entry && isModuleCollection(entry) && entry.node.state === "empty") return [];
        const children: Element[] = [];
        if (entry) {
          const all = await tree.children(entry);
          const state = this.connection.state;
          const legacy = state.kind === "ready" && state.metadataObjects && !state.emptyModuleCollections
            ? await this.legacyModuleCollections.get(tree, entry, all) : undefined;
          const visible = legacy ? [legacy, ...all] : all;
          if (isForm(entry)) {
            const rows = await this.forms.children(tree, entry);
            const queries = await this.queryRows(tree, entry);
            const module = rows.some(row => row.target === "form") && !rows.some(row => row.target === "form-module")
              ? visible.find(row => isModuleCollection(row) && row.node.objectCreation !== false) : undefined;
            return tree === this.tree ? [...this.sorting.rows(entry.project, rows, this.treeLanguage,
              row => message(this.treeLanguage, row.target === "form" ? "formSource" : "formModule")),
              ...(module ? [module] : []), ...queries] : [];
          }
          const hide = this.hideEmptyGroups(entry.project);
          children.push(...this.sorting.children(entry.project, visible, this.treeLanguage).filter((child) =>
            !isHiddenSection(child, hide) && !(directModuleRole(entry) && isModuleCollection(child) && child.node.state !== "empty")));
          children.push(...await this.queryRows(tree, entry));
        }
        else for (const row of this.projectGroups?.roots ?? tree.projects) {
          children.push("projectGroup" in row ? row : await this.projectRoot(tree, row));
        }
        if (!entry || !entry.node.parent) {
          children.push(...await this.files?.groups(entry?.project) ?? []);
        }
        return tree === this.tree ? children : [];
      } catch (error) {
        if (tree !== this.tree) return [];
        const failure = error instanceof ExplorerError ? error : new ExplorerError("branchInvalid");
        this.output.info(`tree_error code=${failure.code} kind=${failure.domain ?? "none"}`);
        const fileBranch = entry && "fileKind" in entry;
        if (fileBranch) this.output.warn(`file_tree_error ${error instanceof Error ? error.message : String(error)}`);
        return [{ label: this.text(fileBranch ? "filesUnavailable" : failure.code),
          ...(entry ? { parent: entry } : {}), ...(entry && "node" in entry ? { project: entry.project } : {}) }];
      }
    }
    const state = this.connection.state;
    if (state.kind === "disconnected" && !this.projects.folders.length) return [];
    return entry ? [] : [{ label: this.text(state.kind === "error" ? state.error.code : state.kind === "ready" ? "connecting" : state.kind) }];
  }

  /** A broken member remains beside its own group, without hiding healthy siblings. */
  private async projectRoot(tree: MetadataTree, project: ProjectTree, parent?: ProjectGroup): Promise<TreeEntry | Notice> {
    if (!projectEnabled(project.info)) return { inactive: true, label: project.info.displayName ?? (project.info.scope.kind === "member" ? project.info.scope.name : ""), project, ...(parent ? { parent } : {}) };
    try { return await tree.root(project); }
    catch (error) { return { label: this.text(error instanceof ExplorerError ? error.code : "branchInvalid"), project, ...(parent ? { parent } : {}) }; }
  }

  /** Discover persisted query identities through the backend while leaving unsupported template payloads alone. */
  private async queryRows(tree: MetadataTree, entry: TreeEntry): Promise<QueryEntry[]> {
    if (!isXmlQueryOwner(entry) || this.connection.state.kind !== "ready" || !this.connection.state.queryEditing) return [];
    try { return queryBranches(entry, await this.queries.discover(tree, entry)); }
    catch (error) {
      if (error instanceof ExplorerError && error.domain === "query_failed" && error.details?.reason === "unsupported_structure") return [];
      throw error;
    }
  }

  /** Native TreeItems inherit zoom, keyboard navigation, themes and accessible text from VS Code. */
  getTreeItem(entry: Element): vscode.TreeItem {
    if ("projectGroup" in entry) {
      const keys = { extension: "projectExtensions", report: "projectReports", processing: "projectProcessors" } as const;
      const item = new vscode.TreeItem(message(this.treeLanguage, keys[entry.projectGroup]), this.expanded.get(entry.key)
        ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
      item.id = entry.key; item.contextValue = "eskaProjectGroup"; item.iconPath = vscode.ThemeIcon.Folder;
      return item;
    }
    if ("queryKind" in entry) {
      const item = new vscode.TreeItem(entry.queryKind === "branch" ? queryLabel(entry.header.identity) : this.text("queryText"),
        entry.queryKind === "branch" ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
      item.id = entry.key;
      item.contextValue = entry.queryKind === "branch" ? "eskaQueryDataSet" : "eskaQuery";
      item.iconPath = new vscode.ThemeIcon(entry.queryKind === "branch" ? "database" : "code");
      if (entry.queryKind === "query") item.command = { command: "eska.explorer.openQuery", title: this.text("queryOpen"), arguments: [entry] };
      return item;
    }
    if ("fileKind" in entry) {
      const label = entry.fileKind === "group" ? message(this.treeLanguage, entry.kind) : fileName(entry);
      const item = new vscode.TreeItem(label, entry.fileKind === "entry" && !entry.directory ? vscode.TreeItemCollapsibleState.None
        : this.expanded.get(entry.key)
          ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
      item.id = entry.key;
      const xml = isWorkspaceXmlFile(entry);
      item.contextValue = entry.fileKind === "group" && entry.kind === "settings" ? "eskaProjectSettings"
        : xml ? "eskaFilesXmlFile" : entry.fileKind === "entry" && !entry.directory ? "eskaFilesFile" : "eskaFiles";
      if (entry.fileKind === "entry") {
        item.resourceUri = vscode.Uri.file(entry.path);
        item.tooltip = entry.path;
        item.iconPath = entry.directory ? vscode.ThemeIcon.Folder : vscode.ThemeIcon.File;
        if (!entry.directory) item.command = { command: "eska.explorer.openFile", title: this.text(xml ? "workspaceXmlOpen" : "openSource"), arguments: [entry] };
      } else {
        const icons = { settings: "settings-gear", documentation: "book", other: "folder" };
        item.iconPath = new vscode.ThemeIcon(icons[entry.kind]);
        item.tooltip = entry.scope.path;
      }
      return item;
    }
    if ("owner" in entry) {
      const item = new vscode.TreeItem(message(this.treeLanguage, entry.target === "form" ? "formSource" : "formModule"));
      item.id = `${entry.owner.key}:source:${entry.target}`;
      item.contextValue = entry.target === "form" ? "eskaFormSourceFile" : "eskaFormModuleFile";
      item.resourceUri = this.decorations.resource(entry);
      item.tooltip = message(this.treeLanguage, entry.target === "form" ? "formSource" : "formModule");
      item.iconPath = this.metadataIcon(entry.owner, entry.target === "form" ? "form" : "module");
      item.command = { command: "eska.explorer.openFormSource", title: this.text("openSource"), arguments: [entry] };
      return item;
    }
    if (!("node" in entry)) {
      const item = new vscode.TreeItem(entry.label);
      if (entry.inactive && entry.project) {
        item.id = `${entry.project.key}:${nodeKey(entry.project.info.root)}`;
        item.iconPath = new vscode.ThemeIcon("circle-slash");
        item.contextValue = "eskaInactiveProject";
        item.description = `${this.text(entry.project.info.type)} · ${this.text("projectDisabled")}`;
        const consumers = entry.project.info.activity?.requiredBy.map(consumer => `${consumer.application}/${consumer.project}`).join(", ");
        item.tooltip = consumers ? `${entry.label}\n${this.text("projectRequiredBy", consumers)}` : `${entry.label}\n${this.text("projectDisabled")}`;
        item.command = { command: "eska.explorer.enableProject", title: this.text("enableProject"), arguments: [entry] };
        return item;
      }
      item.id = `${entry.parent && "key" in entry.parent ? entry.parent.key : "connection"}:${entry.project?.key ?? ""}:notice`;
      item.iconPath = new vscode.ThemeIcon(entry.loading ? "loading~spin" : "warning");
      if (entry.loading) return item;
      if (entry.supportFailure) {
        item.command = { command: "eska.explorer.refresh", title: this.text("refresh") };
        return item;
      }
      item.command = { command: this.tree ? "eska.explorer.refreshNode" : "eska.explorer.connect",
        title: this.text(this.tree ? "refresh" : "select"), arguments: [entry] };
      return item;
    }
    const node = entry.node;
    const label = node.label.kind === "name" ? node.label.text
      : node.label.translations[this.treeLanguage];
    const commonModule = isCommonModule(entry);
    const formBranch = isForm(entry);
    const expanded = this.expanded.get(entry.key) ?? (node.parent ? node.expandedByDefault
      : this.tree?.projects.length === 1 && entry.project.info.scope.kind === "standalone");
    const item = new vscode.TreeItem(label, isModuleLeaf(entry) || (node.parent && node.state === "empty" && !formBranch
      && !(isXmlQueryOwner(entry) && this.connection.state.kind === "ready" && this.connection.state.queryEditing)) ? vscode.TreeItemCollapsibleState.None
      : expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
    item.id = entry.key;
    item.resourceUri = this.decorations.resource(entry);
    const support = this.support.object(entry);
    item.tooltip = support ? `${label}\n${this.support.explanation(entry)}` : label;
    item.contextValue = !node.parent
      ? supportsRootFilter(entry.project)
        ? this.hideEmptyGroups(entry.project) ? "eskaRootFiltered" : "eskaRootUnfiltered"
        : "eskaRoot"
      : node.id.kind === "collection"
        ? node.id.collection.kind === "modules" && node.objectCreation === false ? "eskaGroup" : collectionContexts[node.id.collection.kind]
        : node.id.kind === "standardAttribute" ? "eskaStandardAttribute" : commonModule ? "eskaCommonModule" : directModuleRole(entry) ? "eskaModuleObject" : formBranch ? "eskaForm" : "eskaMetadata";
    if (!node.parent && this.sorting.order(entry.project) === "alphabetical") item.contextValue += "Sorted";
    const creation = node.parent && node.id.kind === "object" ? objectCreationLocation(entry) : undefined;
    if (creation && (node.objectCreation || creation.kind === "collection")
      && this.connection.state.kind === "ready" && this.connection.state.metadataObjects) item.contextValue += "Parent";
    else if (node.creationKinds?.length && this.connection.state.kind === "ready" && this.connection.state.metadataCreation) item.contextValue += "Creatable";
    if (node.id.kind === "module" || directModuleRole(entry)) item.contextValue += "File";
    if (node.metadataKind === "xdto-package" && entry.project.info.type === "configuration"
      && this.connection.state.kind === "ready" && this.connection.state.xdtoEditing) item.contextValue += "Xdto";
    if (node.metadataKind === "ws-reference" && entry.project.info.type === "configuration"
      && this.connection.state.kind === "ready" && this.connection.state.wsImport) item.contextValue += "Wsdl";
    if (this.connection.state.kind === "ready" && this.connection.state.pictureImport
      && pictureImportTarget(entry, this.connection.state.pictureImport)) item.contextValue += "Png";
    if (entry.project.info.type === "configuration" && this.connection.state.kind === "ready" && this.connection.state.textTemplateImport) {
      if (!node.parent) item.contextValue += "NewTextTemplate";
      else if (node.metadataKind === "common-template") item.contextValue += "TextTemplate";
    }
    if (!node.parent && entry.project.info.type === "configuration"
      && this.connection.state.kind === "ready" && this.connection.state.htmlTemplateCreate && this.connection.state.htmlTemplateImport) {
      item.contextValue += "NewHtmlTemplate";
    }
    if (node.metadataKind === "common-template" && entry.project.info.type === "configuration"
      && this.connection.state.kind === "ready" && this.connection.state.htmlTemplateImport) {
      item.contextValue += "HtmlTemplate";
    }
    if (!node.parent && entry.project.info.type === "configuration"
      && this.connection.state.kind === "ready" && this.connection.state.binaryTemplateCreate && this.connection.state.binaryTemplateImport) {
      item.contextValue += "NewBinaryTemplate";
    }
    if (!node.parent && entry.project.info.type === "configuration"
      && this.connection.state.kind === "ready" && this.connection.state.spreadsheetTemplateCreate
      && this.connection.state.spreadsheetTemplateImport) {
      item.contextValue += "NewSpreadsheetTemplate";
    }
    if (node.metadataKind === "common-template" && entry.project.info.type === "configuration"
      && this.connection.state.kind === "ready" && this.connection.state.binaryTemplateImport) {
      item.contextValue += "BinaryTemplate";
    }
    if (node.metadataKind === "common-template" && entry.project.info.type === "configuration"
      && this.connection.state.kind === "ready" && this.connection.state.spreadsheetTemplateImport) {
      item.contextValue += this.connection.state.spreadsheetCellEditing ? "SpreadsheetTemplateCellEdit" : "SpreadsheetTemplate";
    }
    if (node.metadataKind === "document" && node.id.kind === "object" && /^document:[^/]+$/.test(node.id.objectId)
      && entry.project.info.type === "configuration" && this.connection.state.kind === "ready"
      && this.connection.state.documentSpreadsheetTemplateCreate && this.connection.state.documentSpreadsheetTemplateImport) {
      item.contextValue += "NewDocumentSpreadsheetTemplate";
    }
    if (node.metadataKind === "document" && node.id.kind === "object" && /^document:[^/]+$/.test(node.id.objectId)
      && entry.project.info.type === "configuration" && this.connection.state.kind === "ready") {
      const state = this.connection.state;
      if (state.documentTextTemplateCreate && state.documentTextTemplateImport) item.contextValue += "NewDocumentTextTemplate";
      if (state.documentBinaryTemplateCreate && state.documentBinaryTemplateImport) item.contextValue += "NewDocumentBinaryTemplate";
    }
    if (node.metadataKind === "report" && node.id.kind === "object" && /^report:[^/]+$/.test(node.id.objectId)
      && entry.project.info.type === "configuration" && this.connection.state.kind === "ready") {
      const state = this.connection.state;
      if (state.reportSpreadsheetTemplateImport) item.contextValue += "NewReportSpreadsheetTemplate";
      if (state.reportTextTemplateCreate && state.reportTextTemplateImport) item.contextValue += "NewReportTextTemplate";
      if (state.reportBinaryTemplateCreate && state.reportBinaryTemplateImport) item.contextValue += "NewReportBinaryTemplate";
    }
    if (node.metadataKind === "data-processor" && node.id.kind === "object" && /^data-processor:[^/]+$/.test(node.id.objectId)
      && entry.project.info.type === "configuration" && this.connection.state.kind === "ready") {
      const state = this.connection.state;
      if (state.dataProcessorSpreadsheetTemplateImport) item.contextValue += "NewDataProcessorSpreadsheetTemplate";
      if (state.dataProcessorTextTemplateCreate && state.dataProcessorTextTemplateImport) item.contextValue += "NewDataProcessorTextTemplate";
      if (state.dataProcessorBinaryTemplateCreate && state.dataProcessorBinaryTemplateImport) item.contextValue += "NewDataProcessorBinaryTemplate";
      if (state.dataProcessorHtmlTemplateCreate && state.dataProcessorHtmlTemplateImport) item.contextValue += "NewDataProcessorHtmlTemplate";
    }
    if (node.metadataKind === "template" && node.id.kind === "object" && /^document:[^/]+\/template:[^/]+$/.test(node.id.objectId)
      && entry.project.info.type === "configuration" && this.connection.state.kind === "ready"
      && this.connection.state.documentSpreadsheetTemplateImport) {
      item.contextValue += "SpreadsheetTemplate";
    }
    if (this.connection.state.kind === "ready" && isExternalTemplateOwner(entry)) {
      if (this.connection.state.externalSpreadsheetTemplateCreate) item.contextValue += "NewExternalSpreadsheetTemplate";
      if (this.connection.state.externalTextTemplateCreate) item.contextValue += "NewExternalTextTemplate";
      if (this.connection.state.externalBinaryTemplateCreate) item.contextValue += "NewExternalBinaryTemplate";
      if (entry.project.info.type === "processing" && this.connection.state.externalHtmlTemplateCreate) item.contextValue += "NewExternalHtmlTemplate";
    }
    if (this.canChooseTemplateContents(entry)) item.contextValue += "TemplateContents";
    const rightsTarget = this.connection.state.kind === "ready" && this.connection.state.roleRightsEditor
      ? roleRightsTarget(entry, this.connection.state.extensionRoleRights) : undefined;
    if (rightsTarget) item.contextValue += "RoleRights";
    const styleEditor = this.connection.state.kind === "ready" && this.connection.state.styleColorOverrides && styleColorOverrideTarget(entry);
    if (styleEditor) {
      item.contextValue += "StyleColorOverride";
    }
    item.accessibilityInformation = { label: support ? `${label}. ${this.support.explanation(entry)}` : label };
    item.iconPath = node.state === "error" ? new vscode.ThemeIcon("warning") : this.metadataIcon(entry);
    if (!node.parent) item.description = entry.project.info.scope.kind === "member"
      ? `${entry.project.info.scope.name} · ${this.text(entry.project.info.type)}` : this.text(entry.project.info.type);
    // A command on the form branch would limit native expansion to the chevron.
    if (node.id.kind === "standardAttribute") item.command = { command: "eska.explorer.properties", title: this.text("properties"), arguments: [entry] };
    else if (rightsTarget && "roleId" in rightsTarget && vscode.workspace.isTrusted) {
      item.command = { command: "eska.explorer.roleRights", title: this.text("roleRights"), arguments: [entry] };
    } else if (node.metadataKind === "style" && node.id.kind === "object") {
      item.command = styleEditor
        ? { command: "eska.explorer.editStyleColorOverride", title: this.text("properties"), arguments: [entry] }
        : { command: "eska.explorer.properties", title: this.text("properties"), arguments: [entry] };
    } else if (node.id.kind !== "collection" && !formBranch) item.command = { command: "eska.explorer.openSource", title: this.text("openSource"), arguments: [entry] };
    return item;
  }

  private canEditSpreadsheetCell(entry: TreeEntry, state: Extract<ConnectionState, { kind: "ready" }>): boolean {
    if (isExternalTemplateTarget(entry)) return state.externalSpreadsheetCellEditing === true;
    if (entry.project.info.type !== "configuration") return false;
    if (isDataProcessorSpreadsheetCellTarget(entry)) return state.dataProcessorSpreadsheetCellEditing === true;
    if (isReportSpreadsheetCellTarget(entry)) return state.reportSpreadsheetCellEditing === true;
    if (isDocumentTemplateTarget(entry)) return state.documentSpreadsheetCellEditing === true;
    return entry.node.metadataKind === "common-template" && state.spreadsheetCellEditing === true;
  }

  private spreadsheetReplacement(entry: TreeEntry, state: Extract<ConnectionState, { kind: "ready" }>) {
    if (isExternalTemplateTarget(entry))
      return { mode: "externalSpreadsheet", limits: state.externalSpreadsheetTemplateImport } as const;
    if (entry.project.info.type !== "configuration") return;
    if (isDataProcessorSpreadsheetCellTarget(entry))
      return { mode: "dataProcessorSpreadsheet", limits: state.dataProcessorSpreadsheetTemplateImport } as const;
    if (isReportSpreadsheetCellTarget(entry))
      return { mode: "reportSpreadsheet", limits: state.reportSpreadsheetTemplateImport } as const;
    if (isDocumentTemplateTarget(entry))
      return { mode: "documentSpreadsheet", limits: state.documentSpreadsheetTemplateImport } as const;
    if (entry.node.metadataKind === "common-template")
      return { mode: "spreadsheet", limits: state.spreadsheetTemplateImport } as const;
  }

  private canChooseTemplateContents(entry: TreeEntry): boolean {
    const state = this.connection.state, node = entry.node;
    if (state.kind !== "ready" || !vscode.workspace.isTrusted || node.id.kind !== "object") return false;
    if (entry.project.info.type !== "configuration")
      return (isExternalTemplateTarget(entry) && !!(state.externalTextTemplateImport || state.externalBinaryTemplateImport || (entry.project.info.type === "processing" && state.externalHtmlTemplateImport))) || !!this.spreadsheetReplacement(entry, state)?.limits || this.canEditSpreadsheetCell(entry, state);
    return node.metadataKind === "common-template"
      ? !!(state.textTemplateImport || state.htmlTemplateImport || state.htmlPageAdd || state.binaryTemplateImport || state.spreadsheetTemplateImport)
      : !!(isDocumentTemplateTarget(entry) && (state.documentTextTemplateImport || state.documentBinaryTemplateImport))
        || !!(isReportSpreadsheetCellTarget(entry) && (state.reportTextTemplateImport || state.reportBinaryTemplateImport))
        || !!(isDataProcessorSpreadsheetCellTarget(entry) && (state.dataProcessorTextTemplateImport || state.dataProcessorBinaryTemplateImport || state.dataProcessorHtmlTemplateImport))
        || !!this.spreadsheetReplacement(entry, state)?.limits || this.canEditSpreadsheetCell(entry, state);
  }

  private async chooseTemplateContents(entry: TreeEntry): Promise<void> {
    const tree = this.tree, state = this.connection.state;
    const t = (ru: string, en: string) => this.treeLanguage === "ru-RU" ? ru : en;
    if (!tree || state.kind !== "ready" || !tree.projects.includes(entry.project)
      || entry.node.id.kind !== "object" || !this.canChooseTemplateContents(entry)) return;
    try {
      const properties = await tree.request(entry.project, "metadata/properties", { objectId: entry.node.id.objectId });
      if (tree !== this.tree || this.disposed || !vscode.workspace.isTrusted) return;
      const type = propertyChoices(properties, this.treeLanguage).find(choice => choice.key.name === "TemplateType"
        && choice.key.namespace === "http://v8.1c.ru/8.3/MDClasses")?.value;
      const actions: { label: string; command: string }[] = [];
      const add = (command: string, ru: string, en: string) => actions.push({ command, label: t(ru, en) });
      const common = entry.node.metadataKind === "common-template";
      if (type?.kind === "text") switch (type.text) {
        case "TextDocument":
          if (common && state.textTemplateImport) {
            add("replaceTextTemplate", "Заменить текст из файла", "Replace text from file");
            add("restoreTextTemplate", "Восстановить предыдущий текст", "Restore previous text");
          } else if ((isExternalTemplateTarget(entry) && state.externalTextTemplateImport)
            || (entry.project.info.type === "configuration" && ((isDocumentTemplateTarget(entry) && state.documentTextTemplateImport)
              || (isReportSpreadsheetCellTarget(entry) && state.reportTextTemplateImport)
              || (isDataProcessorSpreadsheetCellTarget(entry) && state.dataProcessorTextTemplateImport)))) {
            add("replaceTextTemplate", "Заменить текст из файла", "Replace text from file");
          }
          break;
        case "HTMLDocument":
          if ((common && state.htmlTemplateImport) || (entry.project.info.type === "processing" && isExternalTemplateTarget(entry) && state.externalHtmlTemplateImport)
            || (entry.project.info.type === "configuration" && isDataProcessorSpreadsheetCellTarget(entry) && state.dataProcessorHtmlTemplateImport))
            add("replaceHtmlTemplate", "Заменить HTML-страницу из файла", "Replace HTML page from file");
          if (common && entry.project.info.type === "configuration" && state.htmlPageAdd)
            add("addHtmlTemplatePage", "Добавить языковую страницу из файла", "Add language page from file");
          break;
        case "BinaryData":
          if ((common && state.binaryTemplateImport) || (isExternalTemplateTarget(entry) && state.externalBinaryTemplateImport)
            || (entry.project.info.type === "configuration" && ((isDocumentTemplateTarget(entry) && state.documentBinaryTemplateImport)
              || (isReportSpreadsheetCellTarget(entry) && state.reportBinaryTemplateImport)
              || (isDataProcessorSpreadsheetCellTarget(entry) && state.dataProcessorBinaryTemplateImport))))
            add("replaceBinaryTemplate", "Заменить двоичное содержимое", "Replace binary contents");
          break;
        case "SpreadsheetDocument":
          if (this.spreadsheetReplacement(entry, state)?.limits)
            add("replaceSpreadsheetTemplate", "Заменить табличный макет из XML", "Replace spreadsheet template from XML");
          if (this.canEditSpreadsheetCell(entry, state))
            add("editSpreadsheetCell", "Изменить текст ячейки", "Edit cell text");
          break;
      }
      if (!actions.length) {
        void vscode.window.showInformationMessage(t("Для этого типа макета нет доступных действий.", "No content actions are available for this template type."));
        return;
      }
      const choice = await vscode.window.showQuickPick(actions, { title: t("Содержимое макета", "Template Contents"), ignoreFocusOut: true });
      if (choice && tree === this.tree && !this.disposed && vscode.workspace.isTrusted)
        await vscode.commands.executeCommand(`eska.explorer.${choice.command}`, entry);
    } catch (problem) {
      if (tree === this.tree && !this.disposed && (!(problem instanceof ExplorerError) || !["cancelled", "obsolete"].includes(problem.code)))
        void vscode.window.showErrorMessage(t("Не удалось определить тип макета.", "Could not determine the template type."));
    }
  }

  /** Resolve bundled SVGs once per theme/type without file IO or backend requests while painting. */
  private metadataIcon(entry: TreeEntry, sourceIcon?: "form" | "module"): vscode.Uri {
    const kind = vscode.window.activeColorTheme.kind;
    const theme = kind === vscode.ColorThemeKind.HighContrast ? "contrast"
      : kind === vscode.ColorThemeKind.HighContrastLight ? "contrast-light"
      : "dark"; // Ordinary light and dark share identical artwork.
    const name = sourceIcon ?? iconName(entry.node, entry.project.info.type, this.tree?.parent(entry)?.node);
    const support = this.support.icon(entry);
    const key = support ? `support/generated/${theme}/${name}-${support}.svg` : `${theme}/${name}.svg`;
    let uri = this.iconPaths.get(key);
    if (!uri) {
      uri = vscode.Uri.joinPath(this.context.extensionUri, "resources", "icons", key);
      this.iconPaths.set(key, uri);
    }
    return uri;
  }

  /** Native reveal uses backend-provided ancestry already present in the lazy tree. */
  getParent(entry: Element): Element | undefined {
    if ("projectGroup" in entry) return undefined;
    if ("queryKind" in entry) return entry.queryKind === "query" ? entry.parent : entry.owner;
    if ("fileKind" in entry) {
      if (entry.fileKind === "entry") return entry.parent;
      return entry.scope.project?.info.scope.kind === "member" ? entry.scope.project.root : undefined;
    }
    if ("owner" in entry) return entry.owner;
    if (!("node" in entry)) return entry.parent;
    return entry.node.parent ? this.tree?.parent(entry) : this.projectGroups?.parent(entry.project);
  }

  /** Limit shortcut overrides to files in the connected projects, including multi-root workspaces. */
  private updateKeyboardContext(): void {
    const uri = vscode.window.activeTextEditor?.document.uri;
    const source = uri && ProtectedSources.sourceUri(uri);
    const activeProject = !!source && source.scheme === "file" && !!this.files?.scopes.some(scope =>
      relativeFile(scope.path, source.fsPath) !== undefined);
    void vscode.commands.executeCommand("setContext", "eska.explorer.activeProject", activeProject);
    void vscode.commands.executeCommand("setContext", "eska.explorer.connected", !!this.tree);
    void vscode.commands.executeCommand("setContext", "eska.explorer.metadataCreation",
      this.connection.state.kind === "ready" && this.connection.state.metadataCreation === true);
    void vscode.commands.executeCommand("setContext", "eska.explorer.metadataObjects",
      this.connection.state.kind === "ready" && this.connection.state.metadataObjects === true);
  }

  /** Reveal the active source without replacing the document or changing unsaved text. */
  private async revealActiveFile(): Promise<void> {
    const uri = vscode.window.activeTextEditor?.document.uri;
    if (!uri || (uri.scheme !== "file" && uri.scheme !== PROTECTED_SOURCE_SCHEME)) return;
    const source = ProtectedSources.sourceUri(uri);
    if (!this.tree) await this.connect(false);
    const tree = this.tree;
    if (!tree) return;
    try {
      const entry = await revealFile(tree, source.fsPath) ?? await this.files?.reveal(source.fsPath);
      if (this.tree !== tree || this.disposed) return;
      if (!entry) { void vscode.window.showInformationMessage(this.text("fileNotInTree")); return; }
      await vscode.commands.executeCommand("eska.explorer.projects.focus");
      // A cold Windows view can still be loading its expanded root when descendant reveal arrives.
      const owner = "node" in entry ? entry : "owner" in entry ? entry.owner : undefined;
      if (owner) {
        await this.expandRootForReveal(tree, owner.project);
      }
      if (this.tree === tree && !this.disposed) await this.revealInView(tree, entry, { select: true, focus: true });
    } catch (error) {
      if (this.tree === tree && !this.disposed) this.showError(error instanceof ExplorerError ? error : new ExplorerError("sourceMissing"));
    }
  }

  /** A hidden Windows tree can reject its root while the initial native refresh is still loading. */
  private async expandRootForReveal(tree: MetadataTree, project: ProjectTree): Promise<void> {
    if (this.tree !== tree || this.disposed) throw new ExplorerError("obsolete");
    if (this.publishedTree !== tree) await new Promise<void>(resolve => this.rootWaiters.add(resolve));
    await Promise.allSettled(this.treeReads);
    if (this.tree !== tree || this.disposed) throw new ExplorerError("obsolete");
    const root = await tree.root(project);
    if (this.tree !== tree || this.disposed) throw new ExplorerError("obsolete");
    // A default-expanded native root loads these rows before it becomes revealable.
    // Read only this shallow level; a collapsed root must not wait for a future native expansion.
    await this.getChildren(root);
    const group = this.projectGroups?.parent(project);
    if (group) {
      await this.getChildren(group);
      this.expanded.set(group.key, true);
    }
    await this.revealInView(tree, root, { expand: true, select: false, focus: false });
  }

  /** Native lazy reads can temporarily hide either a root or one of its descendants. */
  private async revealInView(tree: MetadataTree, entry: Element, options: { select: boolean; focus: boolean; expand?: boolean }, check?: () => void,
    beforeSelect?: () => Promise<void>): Promise<void> {
    if (options.select && "node" in entry) {
      const ancestors: TreeEntry[] = [];
      for (let parent = tree.parent(entry); parent; parent = tree.parent(parent)) ancestors.unshift(parent);
      // Native caches may still be loading a collapsed intermediate ancestor.
      for (const parent of ancestors) {
        this.expanded.set(parent.key, true);
        await this.getChildren(parent);
        await this.revealInView(tree, parent, { expand: true, select: false, focus: false }, check);
      }
    }
    const retryUntil = performance.now() + 5000;
    for (;;) {
      if (this.tree !== tree || this.disposed) throw new ExplorerError("obsolete");
      try {
        if (options.select && beforeSelect) await beforeSelect();
        check?.();
        await this.view.reveal(entry, options);
        return;
      } catch (error) {
        // Retry only the native cold-view miss; source lookup and mutations are never replayed.
        if (performance.now() >= retryUntil || (!isRecord(error) || typeof error.message !== "string") || !(error.message.startsWith("TreeError [eska.explorer.projects] Tree element not found:")
          || (error.message.startsWith("Cannot resolve tree item for element ")
            && error.message.endsWith(" from extension 1c-tooling.eska-explorer")))) throw error;
        // The workbench cannot resolve the next ancestor until its pending provider reads return.
        await Promise.allSettled(this.treeReads);
        await new Promise<void>(resolve => setTimeout(resolve, 50));
      }
    }
  }

  /** Release pending navigation when its model is disconnected or the extension is stopped. */
  private clearRootPublication(): void {
    this.publishedTree = undefined;
    for (const resolve of this.rootWaiters) resolve();
    this.rootWaiters.clear();
  }

  /** Search reuses the current backend context and reveals only the chosen branch. */
  private async search(): Promise<void> {
    if (!this.tree) await this.connect(false);
    const tree = this.tree;
    if (!tree || this.disposed) return;
    if (this.searchView) { this.searchView.show(); return; }
    this.searchView = new SearchView(tree, () => this.treeLanguage, async (entry) => {
      try {
        if (this.tree !== tree) throw new ExplorerError("obsolete");
        await vscode.commands.executeCommand("eska.explorer.projects.focus");
        if (this.tree !== tree) throw new ExplorerError("obsolete");
        // Focusing a cold Windows view does not await its initial root expansion.
        await this.expandRootForReveal(tree, entry.project);
        if (this.tree !== tree || this.disposed) throw new ExplorerError("obsolete");
        // Support updates can repaint ancestors before native expansion events reach the extension host.
        for (let parent = tree.parent(entry); parent; parent = tree.parent(parent)) this.expanded.set(parent.key, true);
        await this.revealInView(tree, entry, { select: true, focus: true });
      } catch (error) { this.showError(error instanceof ExplorerError ? error : new ExplorerError("sourceMissing")); }
    }, () => { this.searchView = undefined; });
  }

  /** Resolve standard VS Code settings at the project folder, then apply its saved explicit choice. */
  private hideEmptyGroups(project: ProjectTree): boolean {
    const uri = vscode.Uri.file(nativePath(project.info.rootPath));
    const fallback = vscode.workspace.getConfiguration("eska.explorer", uri).get<boolean>("hideEmptyRootGroups", true);
    return this.filters.enabled(project, fallback);
  }

  /** A descendant of a hidden section also needs its selection moved to the project root. */
  private hiddenAncestor(entry: TreeEntry, tree: MetadataTree, hide: boolean): boolean {
    for (let current: TreeEntry | undefined = entry; current; current = tree.parent(current)) {
      if (isHiddenSection(current, hide)) return true;
    }
    return false;
  }

  /** Preserve native selection while the support preloader temporarily replaces the roots. */
  private supportRepaint(entries?: TreeEntry[]): void {
    if (entries) {
      if (entries.length) this.changed.fire(entries);
      return;
    }
    const selected = this.view?.selection[0];
    if (this.support.loading && !this.supportSelection && this.tree && selected && "node" in selected) {
      this.supportSelection = { tree: this.tree, entry: selected };
    }
    this.decorations.invalidate();
    this.changed.fire(undefined);
    if (this.support.loading || this.support.failed) return;
    const saved = this.supportSelection;
    this.supportSelection = undefined;
    if (saved && saved.tree === this.tree && (!selected || !("node" in selected))) {
      void this.restoreSupportSelection(saved.tree, saved.entry);
    }
  }

  /** Resolve the surviving selection without focusing an editor or a stale session. */
  private async restoreSupportSelection(tree: MetadataTree, entry: TreeEntry): Promise<void> {
    try {
      const root = await tree.root(entry.project);
      await tree.children(root);
      const target = this.hiddenAncestor(entry, tree, this.hideEmptyGroups(entry.project)) ? root : entry;
      if (this.tree === tree && !this.support.loading && !this.disposed) {
        await this.view.reveal(target, { select: true, focus: false });
      }
    } catch { /* Deleted selections and broken branches have no surviving native target. */ }
  }

  /** Restore a disappearing selection after the native refresh has discarded the hidden row. */
  private async repaint(entries?: TreeEntry[], selected = this.view.selection[0]): Promise<void> {
    if (this.support.loading) return;
    const tree = this.tree;
    let hidden: TreeEntry | undefined;
    if (tree && selected && "node" in selected && supportsRootFilter(selected.project)
      && this.hideEmptyGroups(selected.project)) {
      try {
        const root = await tree.root(selected.project);
        await tree.children(root);
        // Common child summaries can be invalidated while Common itself remains non-empty.
        // Refresh only the selected ancestry before deciding whether selection will disappear.
        for (let ancestor = tree.parent(selected); ancestor; ancestor = tree.parent(ancestor)) {
          if (ancestor.node.id.kind === "collection" && ancestor.node.id.collection.kind === "common") {
            if (ancestor.node.state !== "empty") await tree.children(ancestor);
            break;
          }
        }
        if (this.hiddenAncestor(selected, tree, true)) hidden = selected;
      } catch { /* A broken branch still needs its normal error row rendered. */ }
    }
    if (this.tree === tree) {
      this.changed.fire(entries);
      if (hidden && tree) await this.selectRoot(hidden.project, tree, hidden);
    }
  }

  /** Do not steal focus from an editor when an empty selected section disappears. */
  private async selectRoot(project: ProjectTree, tree: MetadataTree, selected: TreeEntry): Promise<void> {
    try {
      const root = await tree.root(project);
      const current = this.view.selection[0];
      if (this.tree === tree && (!current || current === selected)) await this.view.reveal(root, { select: true, focus: false });
    } catch (error) {
      this.output.info(`filter_selection_error code=${error instanceof ExplorerError ? error.code : "requestFailed"}`);
    }
  }

  /** Change only view state; retain cached branches, expansion state and the backend search index. */
  private async setRootFilter(entry: Element, value: boolean | undefined): Promise<void> {
    const tree = this.tree;
    if (!tree || !entry || !("node" in entry) || entry.node.parent
      || !tree.projects.includes(entry.project) || !supportsRootFilter(entry.project)) return;
    const selected = this.view.selection[0];
    try {
      await this.filters.set(entry.project, value);
      if (this.tree === tree) await this.repaint([entry], selected);
    } catch {
      void vscode.window.showErrorMessage(this.text("filterSaveFailed"));
    }
  }

  /** Reorder one project's visible branches without changing backend data or triggering eager loads. */
  private async toggleSortOrder(entry: Element): Promise<void> {
    const tree = this.tree;
    if (!tree || !entry || !("node" in entry) || entry.node.parent || !tree.projects.includes(entry.project)) return;
    await this.applySortOrder(entry, this.sorting.order(entry.project) === "alphabetical" ? "original" : "alphabetical");
  }

  /** Persist before repainting; a failed save leaves the existing order intact. */
  private async applySortOrder(entry: TreeEntry, order: SortOrder): Promise<void> {
    const tree = this.tree;
    try {
      await this.sorting.set(entry.project, order);
      if (this.tree !== tree || this.disposed) return;
      const selected = this.view.selection[0];
      this.changed.fire(entry);
      if (selected && "node" in selected && selected.project === entry.project) {
        try { await this.view.reveal(selected, { select: true, focus: false }); }
        catch (error) { this.output.info(`sort_selection_error code=${error instanceof ExplorerError ? error.code : "requestFailed"}`); }
      }
    } catch {
      void vscode.window.showErrorMessage(this.text("sortSaveFailed"));
    }
  }

  /** A manual refresh can recover a single descriptor or all current projects. */
  private async refresh(entry?: Element): Promise<void> {
    const tree = this.tree;
    if (!tree) return;
    const selected = this.view.selection[0];
    this.files?.refresh();
    this.changed.fire(undefined);
    if (entry && "fileKind" in entry) return;
    if (entry && "parent" in entry && entry.parent && "fileKind" in entry.parent) {
      await this.refresh(entry.parent);
      return;
    }
    const parent = entry && "parent" in entry ? entry.parent : undefined;
    const node = entry && "owner" in entry ? entry.owner : entry && "node" in entry ? entry
      : parent && "node" in parent ? parent : undefined;
    const project = node?.project ?? (entry && "project" in entry ? entry.project : undefined);
    const projects = entry && "projectGroup" in entry ? entry.projects : project ? [project] : tree.projects;
    for (const project of projects) {
      this.recovering.add(project);
      try { await tree.refresh(project, project.info.requiresRefresh ? undefined : node); }
      catch (error) {
        if (tree === this.tree) this.showError(error instanceof ExplorerError ? error : new ExplorerError("branchInvalid"));
      } finally { this.recovering.delete(project); }
    }
    const current = this.view.selection[0];
    if (this.tree === tree && selected && "node" in selected && (!current || current === selected)
      && selected.project.nodes.get(nodeKey(selected.node.id)) === selected) {
      try {
        await this.expandRootForReveal(tree, selected.project);
        const target = this.hiddenAncestor(selected, tree, this.hideEmptyGroups(selected.project)) ? await tree.root(selected.project) : selected;
        const current = this.view.selection[0];
        if (!current || current === selected) await this.revealInView(tree, target, { select: true, focus: false });
      } catch (error) { this.output.info(`refresh_selection_error code=${error instanceof ExplorerError ? error.code : "requestFailed"}`); }
    }
  }

  /** Manifest membership changes can move a surviving node into or out of a virtual group. */
  private async reconnectWorkspace(): Promise<void> {
    const selected = this.view.selection[0], previous = this.tree;
    const path: TreeEntry[] = [];
    if (previous && selected && "node" in selected) {
      for (let entry: TreeEntry | undefined = selected; entry; entry = previous.parent(entry)) path.unshift(entry);
    }
    await this.connect(false);
    const tree = this.tree, saved = path[0];
    if (!tree || !saved || this.disposed) return;
    const project = tree.projects.find(candidate => candidate.key === saved.project.key);
    if (!project) return;
    try {
      await this.expandRootForReveal(tree, project);
      let target = await tree.root(project);
      for (const old of path.slice(1)) {
        const child = (await tree.children(target)).find(entry => nodeKey(entry.node.id) === nodeKey(old.node.id));
        if (!child) break;
        target = child;
      }
      if (this.tree === tree && !this.disposed) await this.revealInView(tree, target, { select: true, focus: false });
    } catch (error) { this.output.info(`group_selection_error code=${error instanceof ExplorerError ? error.code : "requestFailed"}`); }
  }

  /** Automatic recovery is bounded to one attempt; a failed XML stays visible until corrected. */
  private recover(project: ProjectTree, reopen: boolean): void {
    const tree = this.tree;
    if (!tree || this.recovering.has(project)) return;
    if (reopen) { void this.connect(false); return; }
    this.recovering.add(project);
    void tree.refresh(project).catch((error: unknown) => {
      this.output.info(`refresh_error code=${error instanceof ExplorerError ? error.code : "requestFailed"}`);
    }).finally(() => this.recovering.delete(project));
  }

  /** Activate properties or a resolved source, preserving unsaved buffers and rejecting stale positions. */
  private async open(entry: TreeEntry, target: SourceTarget = "default", property?: PropertyChoice, preview = true): Promise<void> {
    if (target === "default" && entry && isForm(entry)) { await this.openForm(entry); return; }
    const tree = this.tree;
    if (!tree || !entry || !("node" in entry) || !tree.projects.includes(entry.project)) return;
    const opening = ++this.opening;
    try {
      const source = property ? await resolvePropertySource(tree, entry, property)
        : target === "default" ? await resolveTreeSource(tree, entry) : await resolveSource(tree, entry, target);
      if (opening !== this.opening || tree !== this.tree) return;
      if (!source) {
        await this.showProperties(entry);
        return;
      }
      const uri = await this.support.resolveUri(source.path);
      if (opening !== this.opening || tree !== this.tree) return;
      const document = await vscode.workspace.openTextDocument(uri);
      if (opening !== this.opening || tree !== this.tree) return;
      if (source.position && (document.isDirty || document.getText() !== source.position.text)) throw new ExplorerError("sourceChanged");
      const editor = await vscode.window.showTextDocument(document, { preview, preserveFocus: false });
      if (source.position) {
        editor.selection = new vscode.Selection(document.positionAt(source.position.start), document.positionAt(source.position.end));
        editor.revealRange(editor.selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      }
    } catch (error) {
      if (opening === this.opening && tree === this.tree) {
        this.showError(error instanceof ExplorerError ? error : new ExplorerError("sourceMissing"));
      }
    }
  }

  private async openForm(value?: TreeEntry | FormSource | vscode.Uri): Promise<void> {
    if (!this.tree) await this.connect(false);
    const tree = this.tree; if (!tree) return;
    try {
      const source = value instanceof vscode.Uri ? (value.scheme === "file" ? await revealFile(tree, value.fsPath) : undefined)
        : value ?? (vscode.window.activeTextEditor?.document.uri.scheme === "file" ? await revealFile(tree, vscode.window.activeTextEditor.document.uri.fsPath) : undefined);
      const entry = source && "owner" in source ? source.owner : source;
      if (entry && isForm(entry)) await this.formPreview.show(entry);
    } catch (error) { this.showError(error instanceof ExplorerError ? error : new ExplorerError("requestFailed")); }
  }

  private async configureProject(entry?: Element): Promise<void> {
    if (entry && "fileKind" in entry && entry.fileKind === "group" && entry.kind === "settings" && !entry.scope.project) {
      const state = this.connection.state;
      if (state.kind === "ready" && state.target.backend === "project" && vscode.workspace.isTrusted
        && this.files?.scopes.includes(entry.scope)) this.projectSettings.show(entry.scope.path, state.target.executable, false, "workspace");
      return;
    }
    const project = await this.runtimeProject(entry);
    if (project) {
      const member = this.tree?.projects.some(item => item.info.scope.kind === "member"
        && relative(nativePath(item.info.rootPath), project.root) === "");
      this.projectSettings.show(project.root, project.executable, project.externalProcessing, member ? "member" : "project");
    }
  }

  private async checkProject(entry?: Element): Promise<void> {
    const target = await this.runtimeProject(entry);
    if (!target) return;
    const result = await this.projectCheck.run(target);
    if (result?.error) void vscode.window.showErrorMessage(result.text);
    else if (result) void vscode.window.showInformationMessage(result.text);
  }

  private async runtimeProject(entry?: Element, root?: string, folder?: string, type?: "extension"): Promise<RuntimeProject | undefined> {
    const explicit = entry && "fileKind" in entry && entry.fileKind === "group" && entry.kind === "settings" ? entry.scope.project
      : entry && "node" in entry && !entry.node.parent ? entry.project : undefined;
    const fromTree = explicit || entry && "fileKind" in entry && entry.fileKind === "group" && entry.kind === "settings";
    if (fromTree) { if (!this.tree) await this.connect(false); }
    else if (!await this.runtimeWorkspace(root ?? folder)) return;
    const state = this.connection.state, tree = this.tree;
    if (state.kind !== "ready" || state.target.backend !== "project" || !tree || !vscode.workspace.isTrusted) return;
    let project = root ? tree.projects.find(item => relative(nativePath(item.info.rootPath), root) === "") : explicit;
    if (root && !project) return undefined;
    if (!project) {
      const projects = this.visibleProjects(tree).filter(item => projectEnabled(item.info) && (!type || item.info.type === type)
        && (folder === undefined || relative(folder, nativePath(item.info.rootPath)) === ""
          || relativeFile(folder, nativePath(item.info.rootPath)) !== undefined));
      if (projects.length === 1) project = projects[0];
      else if (projects.length > 1) {
        const selected = await vscode.window.showQuickPick(projects.map(item => ({
          label: basename(nativePath(item.info.rootPath)), description: nativePath(item.info.rootPath), item,
        })), { placeHolder: this.text("runtimeChooseProject") });
        project = selected?.item;
      }
    }
    if (!project || state !== this.connection.state || !tree.projects.includes(project) || !projectEnabled(project.info)) return;
    return { root: nativePath(project.info.rootPath), executable: state.target.executable, externalProcessing: project.info.type === "processing" };
  }

  /** Creation shares the live metadata process and backend-defined owner/type schema. */
  private async createMetadata(selected?: Element, offered?: CreationSchema): Promise<void> {
    const tree = this.tree, state = this.connection.state, entry = selected ?? this.view.selection[0];
    if (!tree || state.kind !== "ready" || !state.metadataCreation || !vscode.workspace.isTrusted) return;
    if (!entry || !("node" in entry) || (!offered && !entry.node.creationKinds?.length) || !tree.projects.includes(entry.project)) {
      void vscode.window.showInformationMessage(this.text("creationSelectOwner")); return;
    }
    const objectId = await this.metadataCreation.run(tree, entry, () => this.tree, this.treeLanguage, offered?.kinds.includes("resource") ? "resource" : offered && "attribute", offered);
    if (!objectId || this.tree !== tree || this.disposed) return;
    try {
      const created = await revealHit(tree, entry.project, { objectId, node: { kind: "object", objectId } });
      if (created && this.tree === tree && !this.disposed) {
        await this.expandRootForReveal(tree, entry.project);
        await this.revealInView(tree, created, { select: true, focus: true });
      }
    } catch (error) {
      this.output.warn(JSON.stringify({ event: "creation_reveal_failed", code: error instanceof ExplorerError ? error.code : "requestFailed" }));
    }
  }

  /** Context actions retain the chosen project; palette creation asks when several projects are active. */
  private async authorObject(operation: ObjectOperation, selected?: Element, regular = false): Promise<void> {
    if (!this.tree) await this.connect(false);
    const tree = this.tree, state = this.connection.state;
    if (!tree || state.kind !== "ready" || !state.metadataObjects || !vscode.workspace.isTrusted) return;
    let entry = selected ?? this.view.selection[0];
    if (!entry || !("node" in entry)) {
      if (operation !== "create") { void vscode.window.showInformationMessage(this.text("objectSelectObject")); return; }
      const projects = this.visibleProjects(tree).filter(project => projectEnabled(project.info));
      const project = projects.length === 1 ? projects[0] : (await vscode.window.showQuickPick(projects.map(project => ({
        label: project.info.displayName ?? basename(nativePath(project.info.rootPath)), description: nativePath(project.info.rootPath), project,
      })), { title: this.text("runtimeChooseProject") }))?.project;
      if (!project || this.tree !== tree) return;
      entry = await tree.root(project);
    }
    if (!("node" in entry) || entry.node.id.kind === "module" || !tree.projects.includes(entry.project)) return;
    const project = entry.project;
    const location = !regular && operation === "create" && (state.definedStringCreation || state.definedResourceCreation) && state.metadataCreation && project.info.type === "configuration"
      ? objectCreationLocation(entry) : undefined;
    const namedResource = state.definedResourceCreation && location?.kind === "collection"
      && location.metadataKind === "resource" && /^information-register:[^/]+$/.test(location.owner);
    const typedOwner = location && (namedResource || state.definedStringCreation && (
      (location.kind === "collection" && location.metadataKind === "attribute" && /^(?:catalog|document):[^/]+$/.test(location.owner))
      || ((location.kind === "direct" || (location.kind === "collection" && location.metadataKind === "attribute"))
        && /^(?:catalog|document):[^/]+\/tabular-section:[^/]+$/.test(location.owner)))
    ) ? location.owner : undefined;
    if (typedOwner) {
      const offered = creationSchema(await withProjectTreeProgress(vscode.window, () =>
        tree.request(project, "metadata/creationSchema", { owner: typedOwner })), typedOwner);
      if (this.tree !== tree || this.disposed) return;
      // Ordinary attributes need the typed wizard even when this configuration has
      // no defined types. A named resource still requires an available named choice.
      const typedCreation = namedResource
        ? offered.kinds.includes("resource") && offered.references.some(choice => choice.kind === "DefinedType")
        : offered.kinds.includes("attribute");
      if (offered.writable && typedCreation) {
        if (namedResource) {
          const named = this.text("creationNamedResource");
          const type = await vscode.window.showQuickPick([named, this.text("creationRegularResource")]);
          if (!type || this.tree !== tree || this.disposed) return;
          if (type !== named) return this.authorObject(operation, entry, true);
        }
        const owner = await revealNode(tree, project, { kind: "object", objectId: typedOwner });
        if (this.tree === tree && !this.disposed) await this.createMetadata(owner, offered);
        return;
      }
    }
    const identity = () => JSON.stringify([project.info.projectId, project.info.root.objectId,
      project.info.scope, project.info.rootPath, project.info.sourcePath]);
    const originalIdentity = identity();
    const connection = this.connection.state;
    const receipt = await this.metadataObjects.run(tree, entry, operation, () => this.tree, this.treeLanguage,
      connection.kind === "ready" && connection.documentFormWizard === true);
    if (!receipt || this.disposed) return;
    const current = () => {
      if (this.tree !== tree || this.disposed || !tree.projects.includes(project) || !projectEnabled(project.info)
        || project.info.requiresReopen || identity() !== originalIdentity) throw new ExplorerError("obsolete");
    };
    try {
      const target = await this.selectCommittedObject(tree, project, receipt, current);
      current();
      if ("owner" in target) await this.open(target.owner, target.target);
      else if (receipt.node.kind === "module") await this.open(target);
      else if (isForm(target)) await this.openForm(target); else await this.showProperties(target);
    } catch (error) {
      this.output.warn(JSON.stringify({ event: "object_reveal_failed", code: error instanceof ExplorerError ? error.code : "requestFailed" }));
      if (!this.disposed) void vscode.window.showWarningMessage(this.text("objectRevealFailed"));
    }
  }

  /** Only navigation can be retried after the backend acknowledged the mutation. */
  private async selectCommittedObject(tree: MetadataTree, project: ProjectTree, receipt: CommittedObject,
    current: () => void): Promise<TreeEntry | FormSource> {
    const node = receipt.node;
    for (let attempt = 0; ; attempt++) {
      current();
      await tree.synchronizeInputs();
      current();
      const { generation, eventSequence } = project.info;
      const check = () => {
        current();
        if (generation !== project.info.generation || eventSequence !== project.info.eventSequence)
          throw new ExplorerError("sourceChanged");
      };
      try {
        const created = await revealNode(tree, project, node);
        check();
        const owner = node.kind === "module" ? project.nodes.get(nodeKey({ kind: "object", objectId: node.owner })) : undefined;
        const target: TreeEntry | FormSource = owner && isForm(owner) ? { owner, target: "form-module" }
          : owner && directModuleRole(owner) ? owner : created;
        await this.expandRootForReveal(tree, project);
        await this.revealInView(tree, target, { select: true, focus: true }, check,
          () => verifyCommittedSource(tree, created, receipt, check));
        check();
        return target;
      } catch (error) {
        current();
        // A follow-up file notification can evict a lazy child between reveal and source lookup.
        // Rehydrate its ancestry only on an observed revision change; never repeat the write.
        if (attempt >= 2 || !(error instanceof ExplorerError)
          || !["sourceChanged", "sourceMissing"].includes(error.code)
          || (generation === project.info.generation && eventSequence === project.info.eventSequence)) throw error;
      }
    }
  }

  /** Palette/debug-view actions choose among marker roots, never the first unrelated workspace folder. */
  private async runtimeWorkspace(path?: string): Promise<boolean> {
    await this.projects.settled();
    const folders = this.projects.folders.filter(folder => path === undefined || relative(folder.uri.fsPath, path) === ""
      || relativeFile(folder.uri.fsPath, path) !== undefined);
    const folder = await this.chooseFolder(folders, "runtimeChooseProject");
    if (!folder || this.disposed) return false;
    await this.projects.settled();
    if (!this.projects.folders.some(item => item.uri.toString() === folder.uri.toString())) return false;
    await this.connectionAttempt;
    await this.projects.settled();
    if (this.disposed || !this.projects.folders.some(item => item.uri.toString() === folder.uri.toString())) return false;
    const state = this.connection.state;
    if (state.kind !== "ready" || state.target.path !== folder.uri.fsPath) {
      this.selected = folder;
      await this.connect(false);
    }
    return !this.disposed && this.connection.state.kind === "ready" && this.connection.state.target.path === folder.uri.fsPath
      && this.projects.folders.some(item => item.uri.toString() === folder.uri.toString());
  }

  /** Open a dedicated settings-style editor tab for this metadata object. */
  private async showProperties(entry: TreeEntry): Promise<void> {
    const tree = this.tree;
    if (!tree || !entry || !["object", "standardAttribute"].includes(entry.node?.id.kind) || !tree.projects.includes(entry.project)) return;
    // A context-menu or property-tab activation supersedes an earlier asynchronous source open.
    this.opening++;
    try {
      await this.propertiesTabs.show(tree, entry);
    } catch (error) {
      if (tree === this.tree) this.showError(error instanceof ExplorerError ? error : new ExplorerError("requestFailed"));
    }
  }

  /** Open forms visually and pin file-backed text through ordinary source checks. */
  private async openInNewTab(entry: Element): Promise<void> {
    if (!entry) return;
    if ("fileKind" in entry) { await this.openFile(entry, false); return; }
    if ("owner" in entry && "target" in entry) {
      if (entry.target === "form") await this.openForm(entry.owner);
      else await this.open(entry.owner, entry.target, undefined, false);
      return;
    }
    if ("node" in entry && (entry.node.id.kind === "module" || directModuleRole(entry))) {
      await this.open(entry, "default", undefined, false);
    }
  }

  /** A physical XML row opens its known metadata UI; only the context action opens bytes. */
  private async openWorkspaceXml(path: string): Promise<void> {
    const tree = this.tree, opening = ++this.opening;
    const current = () => tree === this.tree && opening === this.opening && !this.disposed;
    try {
      const row = tree && await revealFile(tree, path);
      if (!current()) return;
      if (row && ("owner" in row || isForm(row))) { await this.openForm(row); return; }
      if (row) {
        const action = this.getTreeItem(row).command;
        if (action?.command === "eska.explorer.roleRights" || action?.command === "eska.explorer.editStyleColorOverride") {
          await vscode.commands.executeCommand(action.command, ...(action.arguments ?? []));
          return;
        }
        await this.showProperties(row);
        return;
      }
    } catch (error) {
      if (!current()) return;
      if (error instanceof ExplorerError && ["cancelled", "obsolete"].includes(error.code)) return;
    }
    if (current()) void vscode.window.showInformationMessage(this.text("workspaceXmlUnavailable"));
  }

  /** File groups use the same protected route as metadata nodes. */
  private async openFile(entry: WorkspaceEntry, preview?: boolean, explicitXml = false): Promise<void> {
    if (entry?.fileKind !== "entry" || entry.directory || !this.files?.scopes.some(scope =>
      relativeFile(scope.path, entry.path) !== undefined)) return;
    if (!explicitXml && isWorkspaceXmlFile(entry)) { await this.openWorkspaceXml(entry.path); return; }
    const uri = await this.support.resolveUri(entry.path);
    if (uri.scheme === "file") {
      if (preview === undefined) await vscode.commands.executeCommand("vscode.open", uri);
      else await vscode.commands.executeCommand("vscode.open", uri, { preview });
    }
    else await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: preview ?? true });
  }

  /** Restoration waits for the existing process; unclassified views remain rooted read-only previews owned by ESKA. */
  private async readProtectedSource(source: vscode.Uri): Promise<Awaited<ReturnType<SourceAccess['read']>>> {
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.connectionAttempt;
      await this.supportContextsPending;
      if (this.disposed) throw new ExplorerError("obsolete");
      try {
        const view = await this.support.readSource(source.fsPath);
        if (view) return view;
      } catch (error) {
        if (error instanceof ExplorerError && error.domain === "source_view_failed" && error.details?.reason === "unknown_source") break;
        if (!(error instanceof ExplorerError) || attempt === 2
          || (error.domain !== "stale_generation" && error.code !== "sourceChanged")) throw error;
        // Ordered metadata/native events can supersede a readonly capture; retry only that read under its new context.
        await new Promise(resolve => setTimeout(resolve, 0));
        continue;
      }
      break;
    }
    const endpoint = this.connection.sources, target = this.connection.target;
    if (!endpoint || !target) throw new ExplorerError("incompatible");
    const path = relativeFile(target.path, source.fsPath);
    if (!path) throw new ExplorerError("sourceMissing");
    return new SourceAccess(endpoint).preview({ value: path, encoding: "utf-8" });
  }

  /** Invalidate preflight as well as the protocol connection so late probes cannot reconnect. */
  private async disconnect(): Promise<void> {
    this.connecting?.abort();
    this.selecting = false;
    await this.language.stop();
    await this.connection.disconnect();
  }

  /** Connect reuses a single-folder session or its handshake; restart explicitly replaces it. */
  private connect(choose: boolean): Promise<void> {
    if (this.selecting || (choose && ["connecting", "ready"].includes(this.connection.state.kind)
      && this.folders().length === 1 && this.selected?.uri.toString() === this.folders()[0]?.uri.toString())) {
      return this.connectionAttempt;
    }
    this.connectionAttempt = this.openConnection(choose);
    return this.connectionAttempt;
  }

  /** Selection is explicit for unrelated multi-root folders; workspace members are opened by eska. */
  private async openConnection(choose: boolean): Promise<void> {
    if (this.disposed || this.selecting) return;
    this.connecting?.abort();
    const controller = new AbortController();
    this.connecting = controller;
    this.attempted = true;
    this.selecting = true;
    try {
      if (!vscode.workspace.isTrusted) throw new ExplorerError("untrusted");
      const folders = this.folders();
      if (!folders.length) throw new ExplorerError("noFolder");
      let folder = choose ? undefined : this.selected;
      if (!folder) folder = await this.chooseFolder(folders, "choose");
      if (!folder || this.disposed || controller.signal.aborted) return;
      if (!this.folders().some((value) => value.uri.toString() === folder.uri.toString())) return;
      assertHost(vscode.workspace.isTrusted, folder.uri.scheme, vscode.env.remoteName);
      this.selected = folder;
      this.prepareTools();
      const backend = this.backendKind();
      const configured = vscode.workspace.getConfiguration("eska.explorer", folder.uri).get<string>("executable", "eska-project");
      const executable = backend === "project" ? await this.tooling.ensureProject(controller.signal, configured)
        : await this.setup.ensure(controller.signal, configured, backend);
      if (!executable || this.disposed || controller.signal.aborted) return;
      if (!this.folders().some(value => value.uri.toString() === folder.uri.toString())) return;
      // Release the picker guard before the asynchronous handshake, allowing disconnect/restart.
      this.selecting = false;
      const { uri, name } = folder;
      await withProjectTreeProgress(vscode.window, async () => {
        await this.language.stop();
        if (controller.signal.aborted || this.disposed) return;
        await this.connection.connect({ executable, backend, path: uri.fsPath, name,
          locale: vscode.env.language.toLowerCase().startsWith("ru") ? "ru-RU" : "en-US" });
      });
    } catch (error) {
      if (!controller.signal.aborted && !this.disposed) {
        if (error instanceof ToolFailure) this.tooling.report(error);
        else this.showError(error instanceof ExplorerError ? error : new ExplorerError("spawnFailed"));
      }
    } finally { if (this.connecting === controller) this.selecting = false; }
  }

  /** Read workspace folders afresh after pickers or asynchronous lifecycle operations. */
  private folders(): readonly vscode.WorkspaceFolder[] { return vscode.workspace.workspaceFolders ?? []; }

  private async chooseFolder(folders: readonly vscode.WorkspaceFolder[], placeholder: MessageKey): Promise<vscode.WorkspaceFolder | undefined> {
    if (folders.length <= 1) return folders[0];
    return (await vscode.window.showQuickPick(
      folders.map(folder => ({ label: folder.name, description: folder.uri.fsPath, folder })),
      { placeHolder: this.text(placeholder), ignoreFocusOut: true },
    ))?.folder;
  }

  /** Policy follows backend-resolved application roots without delaying analysis on unrelated folder sessions. */
  private registerLanguagePolicyRoots(roots: readonly string[]): void {
    const next = [...new Set(roots)].sort();
    if (JSON.stringify(next) === JSON.stringify(this.languagePolicyRoots)) return;
    this.languagePolicyRoots = next;
    // Let an existing folder open finish first: its actual projects may already cover the requested member roots.
    void this.supportContextsPending.then(() => this.refreshSupportContexts()).catch(() => {});
  }

  /** Reuse established project scopes; a language edit still fails closed until the targeted backend policy is ready. */
  private refreshSupportContexts(): Promise<void> {
    const state = this.connection.state;
    if (this.disposed || state.kind !== "ready") return this.supportContextsPending;
    const mainRoots = new Set(state.session.projects.map(project => nativePath(project.rootPath)));
    const targets = new Map(this.folders().filter(folder => folder.uri.fsPath !== state.target.path)
      .map(folder => [folder.uri.fsPath, { ...state.target, path: folder.uri.fsPath, name: folder.name }]));
    for (const root of this.languagePolicyRoots) {
      const covered = mainRoots.has(root) || this.additionalPolicyTrees.some(tree => {
        const origin = tree.connection.target?.path;
        return origin !== undefined && targets.has(origin) && tree.projects.some(project => nativePath(project.info.rootPath) === root);
      });
      if (!covered && !targets.has(root)) targets.set(root, { ...state.target, path: root, name: basename(root) });
    }
    if (!this.support.enabled) for (const path of targets.keys()) if (!this.languagePolicyRoots.includes(path)) targets.delete(path);
    const key = JSON.stringify([state.session.sessionId, this.support.enabled, [...targets.keys()].sort()]);
    if (this.supportContextsKey === key) return this.supportContextsPending;
    this.supportContextsKey = key;
    this.supportContextsPending = this.supportContexts.start([...targets.values()], this.languagePolicyRoots.length > 0).catch(error => {
      if (!this.disposed) this.output.warn(JSON.stringify({ event: "support_context_failed", code: error instanceof ExplorerError ? error.code : "requestFailed" }));
    });
    return this.supportContextsPending;
  }

  /** Backend selection changes process arguments and negotiated identity without rewriting a custom path. */
  private backendKind(): BackendKind {
    const value = vscode.workspace.getConfiguration("eska.explorer", this.selected?.uri).get<string>("backend", "project");
    if (value !== "project" && value !== "legacy") throw new ExplorerError("incompatible");
    return value;
  }

  private visibleProjects(tree: MetadataTree): ProjectTree[] {
    return tree.projects.filter(project => !tree.session.activity?.hideDisabled || projectEnabled(project.info));
  }

  private syncProjectWatchers(tree: MetadataTree): void {
    for (const [project, watcher] of this.projectWatchers) {
      if (!projectEnabled(project.info) || !tree.projects.includes(project)) { watcher.dispose(); this.projectWatchers.delete(project); }
    }
    for (const project of tree.projects) if (projectEnabled(project.info) && !this.projectWatchers.has(project)) {
      this.projectWatchers.set(project, new ProjectWatcher(tree, project,
        error => this.output.info(`watch_error code=${error instanceof ExplorerError ? error.code : "requestFailed"}`),
        path => this.language.sourceChanged(path)));
    }
  }

  private updateActivityContexts(): void {
    void vscode.commands.executeCommand("setContext", "eska.explorer.workspaceActivity", !!this.tree?.session.activity);
    void vscode.commands.executeCommand("setContext", "eska.explorer.workspaceApplication",
      this.tree?.projects.some(item => item.info.scope.kind === "member") ?? false);
    void vscode.commands.executeCommand("setContext", "eska.explorer.hideDisabled", !!this.tree?.session.activity?.hideDisabled);
  }

  private activityChanged(): void {
    const tree = this.tree;
    if (!tree) return;
    // MetadataTree receives the same ordered notification and retires its member's reads.
    queueMicrotask(() => {
      if (this.tree !== tree || this.disposed) return;
      this.projectGroups?.update(this.visibleProjects(tree));
      this.syncProjectWatchers(tree); this.files?.activityChanged();
      this.support.invalidate(); this.updateActivityContexts(); this.updateKeyboardContext(); this.changed.fire(undefined);
    });
  }

  private activityOperation(action: (tree: MetadataTree) => Promise<void>): Promise<void> {
    const tree = this.tree;
    const pending = this.activityQueue.then(async () => {
      if (!tree || this.tree !== tree || !tree.session.activity) return;
      try { await action(tree); } catch (error) { this.showError(error instanceof ExplorerError ? error : new ExplorerError("requestFailed")); }
    });
    this.activityQueue = pending;
    return pending;
  }

  private setProjectActivity(entry: Element | undefined, enabled: boolean): Promise<void> {
    return this.activityOperation(async tree => {
      let project = entry && "project" in entry ? entry.project : undefined;
      if (!project) {
        const items = tree.projects.filter(project => projectEnabled(project.info) !== enabled).map(project => ({ label: project.info.scope.kind === "member" ? project.info.scope.name : project.info.displayName ?? "", project }));
        project = (await vscode.window.showQuickPick(items, { placeHolder: this.text(enabled ? "enableProject" : "disableProject"), ignoreFocusOut: true }))?.project;
      }
      if (!project || !tree.projects.includes(project) || project.info.scope.kind !== "member") return;
      if (projectEnabled(project.info) === enabled) return;
      if (!enabled) tree.cancelProject(project);
      this.language.prepareActivityChange();
      try {
        parseWorkspace(await this.connection.request(tree.session.sessionId, "workspace/activitySet", {
          revision: tree.session.activity!.revision, projectId: project.info.projectId, enabled,
        }));
        await this.language.activityChanged();
      } catch (error) { await this.language.activityChangeFailed(); throw error; }
    });
  }

  private setActivityFilter(hideDisabled: boolean): Promise<void> {
    return this.activityOperation(async tree => {
      parseWorkspace(await this.connection.request(tree.session.sessionId, "workspace/activityFilter", {
        revision: tree.session.activity!.revision, hideDisabled,
      }));
    });
  }

  /** Process logs never become the view's labels or user-facing error text. */
  private update(state: ConnectionState): void {
    if (this.disposed) return;
    this.metadataCreation.stale();
    this.metadataObjects.stale();
    this.xdtoEditor.stale();
    this.styleColorEditor.stale();
    this.wsImportEditor.stale();
    this.pictureImportEditor.stale();
    this.textTemplateEditor.stale();
    this.spreadsheetCellEditor.stale();
    this.roleRightsEditor.stale();
    this.queries.stale();
    this.formPreview.changed(undefined);
    this.supportContextsPending = this.supportContexts.stop(); this.supportContextsKey = undefined;
    if (state.kind !== "ready") this.languagePolicyRoots = [];
    this.searchView?.dispose();
    this.propertiesTabs.stale();
    this.tree?.dispose();
    this.files?.dispose();
    this.files = undefined;
    this.tree = undefined;
    this.projectGroups?.update([]);
    this.clearRootPublication();
    for (const watcher of this.watchers) watcher.dispose();
    this.watchers = [];
    for (const watcher of this.projectWatchers.values()) watcher.dispose(); this.projectWatchers.clear();
    this.opening++;
    if (state.kind === "ready") {
      this.syncScmProjects();
      const tree = new MetadataTree(this.connection, state.session,
        (entries, declarations) => { this.support.invalidate(); this.decorations.invalidate(); this.scm.invalidate(); this.propertiesTabs.changed(tree, entries);
          this.protectedSources.refresh(); this.formPreview.changed(tree, declarations); this.roleRightsEditor.changed(tree);
          void this.repaint(entries); }, (project, reopen) => this.recover(project, reopen), async () => {
          if (this.tree !== tree) return;
          for (const watcher of this.projectWatchers.values()) await watcher.flush();
        });
      this.tree = tree;
      this.formPreview.changed(tree);
      if (this.projectGroups?.workspace !== state.target.path) this.projectGroups = new ProjectGroups(state.target.path);
      this.projectGroups.update(this.visibleProjects(tree));
      this.files = new WorkspaceFiles(tree.projects, state.target.path, watchDirectory, entry => {
        if (this.tree !== tree) return;
        this.changed.fire(entry && ("fileKind" in entry ? entry : entry.root));
      });
      try {
        this.syncProjectWatchers(tree);
        this.watchers.push(watchManifests(state.target.path, tree.projects, () => { void this.reconnectWorkspace(); }, () => this.language.manifestChanged()));
      } catch (error) { this.showError(error instanceof ExplorerError ? error : new ExplorerError("unsupportedPath")); }
    }
    this.support.setTree(this.tree, state.kind === "ready" && state.supportPolicy, state.kind === "disconnected" || state.kind === "stopping", state.kind === "ready" && state.supportFiles);
    this.protectedSources.refresh();
    if (state.kind === "ready") {
      void this.refreshSupportContexts();
    }
    this.decorations.setTree(this.tree);
    this.scm.setTrees([...(this.tree ? [this.tree] : []), ...this.additionalPolicyTrees]);
    this.updateKeyboardContext();
    this.changed.fire(undefined);
    this.updateActivityContexts();
    this.tooling.projectConnection(state);
    this.language.connectionChanged(state);
    if (state.kind === "ready") {
      void this.setup.background(state.target.backend ?? "project");
      if (state.target.backend === "legacy" && !this.legacyNotices.has(state.target.executable)) {
        this.legacyNotices.add(state.target.executable);
        void vscode.window.showWarningMessage(this.text("legacyBackendSelected"));
      }
    }
    if (state.kind === "error") this.showError(state.error);
  }

  /** A disconnected component remains visible without claiming a connected or offered version. */
  private renderProjectStatus(): void {
    if (this.disposed) return;
    const state = this.connection.state;
    const operation = Object.values(this.tooling.states).find(tool => tool.activity)?.activity;
    const activity = operation ? ` · ${this.text(`toolPhase_${operation}`)}` : "";
    this.status.text = state.kind === "ready"
      ? this.text(state.target.backend === "legacy" ? "legacyStatus" : "projectStatus", state.version) + activity
      : `ESKA · ${this.text(state.kind === "error" ? "toolPhase_error" : "toolPhase_disconnected")}${activity}`;
    this.status.tooltip = state.kind === "ready" && state.target.backend === "legacy"
      ? `${this.text("statusTooltip", state.version, state.target.executable)}\n\n${this.tooling.summary()}` : this.tooling.summary();
    this.status.show();
  }

  /** Setup instructions are a packaged document, not an automatic init or executable installer. */
  private showError(error: ExplorerError): void {
    const setup = error.code === "manifestMissing" || error.code === "executableMissing" || error.code === "incompatible" || error.code === "handshakeFailed" || error.code === "legacyBackend";
    void vscode.window.showErrorMessage(this.text(error.code), this.text(setup ? "initialization" : "log"))
      .then((choice) => {
        if (!choice || this.disposed) return;
        if (setup) {
          const name = vscode.env.language.toLowerCase().startsWith("ru") ? "setup.ru.md" : "setup.md";
          void vscode.commands.executeCommand("markdown.showPreview", vscode.Uri.joinPath(this.context.extensionUri, "docs", name));
        } else this.output.show(true);
      });
  }

  /** Keep the output alive while the final child exit is logged. */
  shutdown(): Promise<void> {
    if (!this.stopping) {
      this.disposed = true;
      this.clearRootPublication();
      this.connecting?.abort();
      void vscode.commands.executeCommand("setContext", "eska.explorer.activeProject", false);
      void vscode.commands.executeCommand("setContext", "eska.explorer.connected", false);
      const release = this.git.releaseScm().finally(() => this.git.dispose());
      for (const disposable of this.disposables) disposable.dispose();
      this.searchView?.dispose();
      this.tree?.dispose();
      this.files?.dispose();
      for (const watcher of this.watchers) watcher.dispose();
      for (const watcher of this.projectWatchers.values()) watcher.dispose(); this.projectWatchers.clear();
      this.view.dispose();
      this.changed.dispose();
      this.roleRightsEditor.dispose();
      const other = Promise.allSettled([release, this.formPreview.shutdown(), this.formatting.shutdown(), this.supportContexts.stop(), this.support.shutdown(), this.setup.shutdown(), this.tooling.shutdown()]);
      const queries = this.queryDesigner.shutdown().then(() => Promise.allSettled([this.queries.shutdown()]));
      this.stopping = (async () => {
        const language = await Promise.allSettled([this.language.shutdown()]);
        const queryResults = await queries;
        const metadata = await Promise.allSettled([this.connection.dispose()]);
        for (const result of [...language, ...queryResults, ...metadata, ...await other]) if (result.status === "rejected") throw result.reason;
      })().finally(() => this.output.dispose());
    }
    return this.stopping;
  }

  /** The synchronous subscription hook shares cleanup with the awaited deactivate hook. */
  dispose(): void { void this.shutdown(); }
}
