# Connect a project to ESKA Explorer

After opening the folder containing `eska.toml`, drag **ESKA: 1C Explorer** to
the top of the Explorer sidebar and collapse the other sections. Then expand
the metadata tree. [Silent setup screencast (Russian UI)](https://odineska.tech/eska/docs/#demo-setup).

## Install components

Install the VSIX through **Extensions → Install from VSIX…**. Its extension ID is
`1c-tooling.eska-explorer`; the minimum VS Code API version is **1.109.0**.
The project repositories and downloads belong to **odineska**.
[Packaging](https://github.com/odineska/eska-vscode-explorer/blob/main/docs/packaging.md) · [ESKA installation](https://odineska.tech/eska/).

The default backend is `eska-project serve --stdio`. The tree needs only Explorer
and `eska-project`. Git, the full facade, the 1C platform and Analyzer are optional.
Install a compatible `bsl-analyzer-app` for language services and `eska-fmt` for
formatting. Use **Prepare project, formatter and language components** to check
and prepare these tools. Available assets depend on the selected release and
host architecture. [Component setup](https://github.com/odineska/eska-vscode-explorer/blob/main/docs/component-setup.md).

For a local ESKA checkout, build `cargo build -p eska-project` and select the
resulting executable. The three paths are independent:

```json
{
  "eska.explorer.executable": "/path/to/eska-project",
  "eska.explorer.analyzerExecutable": "/path/to/bsl-analyzer-app",
  "eska.explorer.formatterExecutable": "/path/to/eska-fmt"
}
```

Use absolute paths on the workspace host. Default discovery checks the managed
installation first, then absolute PATH entries. An explicit path has no fallback.
For Remote SSH, WSL and Dev Containers, tools run on the workspace host.
Virtual workspaces, browser-only hosts and untrusted workspaces are unsupported.

## Connect existing Designer XML

When an existing export has no manifest:

```sh
eska-project init ./my-project --source src
eska-project --project-dir ./my-project validate --format json
```

Use `--source .` when XML is at the root. Supported project types are configuration,
extension, processing and report; the root XML normally determines the type.
This init command does not initialize Git, start 1C or generate XML/forms.
Do not run it over an existing manifest. For an external report/data processor,
`eska add ssl_3_1` links BSP; its user-wide installation lives in `~/.eska/lib`.
[Projects and applications](https://odineska.tech/eska/docs/#workspace).

Open the manifest folder and expand **ESKA: 1C Explorer**. With multiple independent
folders, use **Select Project and Connect**. Restart the connection after changing
the backend executable. Manifest changes are watched automatically.

## Language and formatting

BSL/SDBL syntax highlighting works without Analyzer. Opening BSL starts Explorer's
language client. Set `eska.explorer.languageFeatures = false` to disable that client
while keeping the tree. Resolve conflicts with other BSL extensions explicitly.
[Language service, config and leases](https://github.com/odineska/eska-vscode-explorer/blob/main/docs/language-service.md).

In a BSL editor, **Enter** continues a comment with `// ` or a string literal
with `|`. **Ctrl+Enter** (**Cmd+Enter** on macOS) inserts a new line below the
current one with the current line's indentation and no continuation prefix.
Multiple cursors on the same line merge before insertion. Enter after a block
header with an inline comment increases the indentation of the continued comment.

Use Format Document / Format Selection and ESKA as the formatter. Configure style
in `[format]` in `eska.toml`; editor indentation does not override it.
`eska.explorer.formatOnSave` is disabled by default. A missing `eska-fmt` is never
replaced with Analyzer formatting. [All options](https://odineska.tech/eska/docs/formatting/).

API 1.34 aligns multiline string argument continuations using the editor font
for related parameter labels and transparent offsets. Independent single-line
hints keep their usual appearance. Alignment requires `editor.inlayHints.enabled = "on"`.
Conditional modes, explicit accessibility support and actionable hints use native
rendering. [Alignment details](https://github.com/odineska/eska-vscode-explorer/blob/main/docs/language-service.md#многострочные-аргументы-и-подсказки-параметров).

## Capabilities and workspace activity

The current Metadata API is **1.35**, while the minimum tree contract is **1.12**.
Query sessions, BSL literals, advanced constructor operations, formatting,
alignment and project activity require their respective negotiated capabilities.
An older tree connection does not provide every current feature.
[Capability matrix](https://github.com/odineska/eska-vscode-explorer/blob/main/docs/cli-management.md#версии-пользовательских-возможностей).

Disable unused workspace projects to release their indexes and watchers.
A disabled dependency stays in the semantic context while an active consumer
needs its sources. The single
selected language context stays alive while it has an active consumer; the
show/hide inactive filter affects presentation independently.
[Activity](https://github.com/odineska/eska-vscode-explorer/blob/main/docs/usage.md#активность-подпроектов).

## Run, apply and debug

Right-click **Project Settings** and choose **Configure Project**. Switching between `test` and
`prod` keeps separate drafts until the settings tab is closed. **Save Profile**
and **Discard Changes** affect only the open profile. Clearing **Configure this
profile** removes its local declaration when you save.

**Check Settings** uses the current draft with an `eska-build` that supports
`probe --stdin`. It checks the platform, the file infobase or configured TCP
endpoints without opening a 1C session. The project settings file belongs in
the local Git ignore.

The **ESKA: Run 1C** section in the standard **Run and Debug** panel starts a
normal test client or previews the changes for a test infobase. Apply requires confirmation for the displayed base
and files. The first import and unsupported partial changes require a separate
full-import preview. To update an installed `InfoBase` extension, open the ESKA
workspace root and select the extension project. ESKA uses the main project's
`test` profile. The confirmation identifies the extension by name and UUID.
Changes to existing BSL files can be applied partially.

To install a Designer XML extension in the main project's test profile, run
**ESKA Explorer: Install Extension in Test Infobase** from the Command Palette.
The plan lists the target, extension UUID, files and installed dependencies.
A matching name or UUID in the infobase blocks installation.

To remove an installed extension, run **ESKA Explorer: Remove Extension from
Test Infobase** from the Command Palette. Choose the extension project and
review the test infobase, extension name and UUID. Confirm explicitly. Deletion
can permanently remove data owned by the extension. An installed dependent
from the selected workspace application blocks removal.

The same menu offers **Update Test Infobase and Launch 1C** and **Update Test
Infobase and Launch 1C with Debugging**. Confirm the update to launch against the
reviewed test target. If it is already up to date, the client starts immediately.
A cancelled or unsuccessful update stops the sequence. For an extension, the
client uses the main configuration's test profile.

The Explorer view menu also offers **Update Application in Test**, with optional
ordinary launch or debugging. Select the workspace application. The preview shows
the main configuration and installed extensions in dependency order. If a
component fails, the result lists what was applied and what is still pending.
Review a fresh plan to continue. An application update and launch opens the
client only after all planned components have succeeded.

For HTTP debugging, build the optional Rust executable with
`cargo build --release -p eska-debug` in the ESKA repository. Use **Launch with Debugger** or **Attach
Debugger** in the same menu. A VS Code launch configuration can use
`"type": "eska-debug"`, `"request": "launch"` or `"attach"`, and
`"profile": "test"` or `"prod"`. Set `eska.explorer.debugExecutable` to the path of the resulting executable.
Start the configured external HTTP debug server before attaching or launching.

For an ESKA external processing project, set **Built EPF file** in its local
runtime profile. Keep the build manifest beside the artifact. For attach, set
**Deployed EPF URL for attach** to the exact URL reported by the 1C debugger.
[EPF deployment and source verification](https://github.com/odineska/eska/blob/main/docs/1c-http-debug.md#epf-в-проекте-explorer)
For a file infobase, **Start a local debug server** lets ESKA start and stop
its own server and show the address in Debug Console. The port is optional.
For an existing client, choose its target after attaching. The
**Select 1C Debug Target** command refreshes the list in an active session.
Use **Select 1C Auto-Attach Types** to change which new targets join the
active session automatically. To set the initial types for future sessions,
enable **Customize automatic attachment** in the profile's Project Settings.
An empty custom list allows manual selection only.
In a workspace, breakpoints and stack navigation use the selected project's
application from `eska.toml`, including its configuration and extensions.
Production prompts for a source decision after checking the
configured Git remote. Evaluate can modify infobase data.

## Offline use and troubleshooting

Installed compatible tools work without network access. Disable `checkForUpdates`,
`checkForAnalyzerUpdates` and `checkForFormatterUpdates` to stop background checks.
Clicking the ESKA status item updates all managed components; use **Manage Components**
for individual actions. Connection errors appear in the connection log, language
errors in Output. Legacy `eska ide` must be selected explicitly using
`backend = "legacy"` and an `eska` executable.
[Updates and recovery](https://github.com/odineska/eska-vscode-explorer/blob/main/docs/component-setup.md) · [Backend selection](https://github.com/odineska/eska-vscode-explorer/blob/main/docs/cli-management.md).

## Creating attributes and tabular sections

With a Metadata API 1.48 backend, select an owner in the tree and choose
**Add Attribute or Tabular Section…**. The command palette also uses the selected
owner. Choose the data types and qualifiers, optionally enter a synonym and
comment, then inspect the native XML diff. Choose **Create** in the notification
to write the reviewed changes and reveal the new object in the tree.

Catalogs, documents, data processors and reports (including external EPF/ERF)
support attributes and tabular sections; tabular sections support attributes.
Configuration extensions are not supported yet. Cancelling leaves sources
unchanged. The wizard preserves unsaved XML and support restrictions, and does
not update the infobase. Changed sources require a new preview. If the write
acknowledgement is lost, inspect the tree and XML before retrying. Creation has
no automatic undo yet. Editing form elements is outside this feature.


## Creating objects and forms

Choose **Add…** in a collection's context menu. The collection determines the
kind and owner; enter a name and any required properties. The object opens in
its property panel, or in the viewer for a form. Use **Copy metadata object…**
to create from an existing object. Copy and delete operations show affected
files and references for confirmation. These operations require Metadata API 1.49.

Metadata API 1.50 adds missing modules for their owner. A document can have one
object module and one manager module. Roles determine paths and filenames;
existing BSL or binary modules cannot be replaced. A new module opens in the editor.
Metadata API 1.53 enables editing form elements and conditional appearance from
the main form tab. The same changes are available through CLI `metadata form-edit`.
Apply infobase updates separately.
[Workflow and limitations (Russian)](usage.md#создание-копирование-и-удаление-объектов).


During long builds and infobase updates, Explorer displays the current phase,
recognized platform step, elapsed time and time since the last platform message.
The clock describes waiting; it does not estimate database progress. The last
300 phase changes and observed database-file changes are available in **Output → ESKA Operations**. Running 1C
sessions appear in the status bar without adding a cancellation action.

Observed database-file changes show their own age and do not reset native-message silence or imply a completed restructuring step.


### BSL Analyzer release channel

The managed analyzer uses the latest **Stable** release by default. To choose
official Nightly builds, set `eska.explorer.analyzerReleaseChannel` to
`nightly` in User Settings for the local or remote extension host. Workspace
settings cannot choose the channel. Run **Check for BSL Analyzer Updates** (or
the all-components update) to apply the choice. Switching either way requires
confirmation, including back to Stable when that binary reports an older
version. Nightly builds are tracked by release tag even if their executable
reports the same version. Both channels require a matching platform asset,
exact size, and a published SHA-256 digest; no other channel is substituted.
An explicit `analyzerExecutable` is never overwritten.
