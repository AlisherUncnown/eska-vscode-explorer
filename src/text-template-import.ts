import type * as vscode from "vscode";
import { basename } from "node:path";
import { ApplyReview } from "./apply-review.js";
import { resourceDigest, selectedBytes, transferResource } from "./local-resource-import.js";
import { ExplorerError, isRecord, isToken, isWirePath } from "./protocol.js";
import { existingSource, hasDirtySource, nativePath, resolveSourcePath } from "./source.js";
import { textTemplateExcerpts } from "./text-template-preview.js";
import type { MetadataTree, TreeEntry } from "./tree.js";
import { isExternalTemplateTarget } from "./spreadsheet-cell-editor.js";
import type { WsImportLimits } from "./ws-import-protocol.js";

type Language = "ru-RU" | "en-US";
type T = (ru: string, en: string) => string;
type Mode = "documentTextCreate" | "documentBinaryCreate" | "documentBinary" | "documentText" | "reportBinary" | "reportBinaryCreate" | "reportText" | "reportTextCreate" | "dataProcessorText" | "dataProcessorTextCreate" | "dataProcessorBinary" | "dataProcessorBinaryCreate" | "dataProcessorHtml" | "dataProcessorHtmlCreate" | "create" | "replace" | "restore" | "html" | "htmlCreate" | "htmlPageAdd" | "binary" | "binaryCreate" | "spreadsheet" | "spreadsheetCreate" | "documentSpreadsheet" | "documentSpreadsheetCreate" | "reportSpreadsheet" | "reportSpreadsheetCreate" | "dataProcessorSpreadsheet" | "dataProcessorSpreadsheetCreate" | "externalSpreadsheet" | "externalSpreadsheetCreate" | "externalText" | "externalTextCreate" | "externalBinary" | "externalBinaryCreate" | "externalHtml" | "externalHtmlCreate";
type Receipt = { projectId: string; objectId: string; snapshot: string; bytes: Buffer };
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const eol = { cr: "CR", lf: "LF", crLf: "CRLF" } as const;

function templateFacts(value: unknown, bytes: Buffer, t: T): string {
  if (!isRecord(value) || value.byteLength !== bytes.length || value.snapshot !== resourceDigest(bytes)
    || typeof value.bom !== "boolean" || !isRecord(value.lineEndings)) throw new ExplorerError("protocolInvalid");
  const { lf, crLf, cr, finalEol } = value.lineEndings;
  if (!count(lf) || !count(crLf) || !count(cr) || lf + 2 * crLf + cr > bytes.length
    || !(finalEol === "none" || finalEol === "cr" || finalEol === "lf" || finalEol === "crLf"))
    throw new ExplorerError("protocolInvalid");
  const last = finalEol === "none" ? t("нет", "none") : eol[finalEol];
  return [
    t("Байты: ", "Bytes: ") + value.byteLength,
    t("BOM: ", "BOM: ") + (value.bom ? t("есть", "present") : t("нет", "none")),
    "LF: " + lf + " · CRLF: " + crLf + " · CR: " + cr,
    t("Перевод строки в конце: ", "Final line ending: ") + last,
  ].join("\n");
}

function binaryFacts(value: unknown, bytes: Buffer, t: T): string {
  if (!isRecord(value) || value.byteLength !== bytes.length || value.sha256 !== resourceDigest(bytes))
    throw new ExplorerError("protocolInvalid");
  return t("Байты: ", "Bytes: ") + value.byteLength + "\nSHA-256: " + value.sha256;
}

function htmlLanguageChoices(languages: unknown) {
  if (!Array.isArray(languages)) throw new ExplorerError("protocolInvalid");
  return languages.map((value: unknown) => {
    if (!isRecord(value) || typeof value.name !== "string" || typeof value.object !== "string"
      || !value.object.startsWith("language:") || typeof value.code !== "string"
      || !/^[A-Za-z0-9_-]{2,32}$/.test(value.code)) throw new ExplorerError("protocolInvalid");
    return { label: value.name, description: value.code, object: value.object };
  });
}

export function isExternalTemplateOwner(entry: TreeEntry): boolean {
  const { node, project } = entry;
  if (node.parent !== null || node.id.kind !== "object") return false;
  const kind = project.info.type === "processing" ? "data-processor" : project.info.type === "report" ? "report" : undefined;
  return !!kind && node.metadataKind === kind && new RegExp(`^${kind}:[^/]+$`).test(node.id.objectId);
}

export class TextTemplateEditor {
  private active = false;
  private revision = 0;
  // Only confirmed replacements are restorable, and only in the current connection.
  private receipt: Receipt | undefined;
  private readonly review: ApplyReview;
  constructor(private readonly api: typeof vscode, private readonly readOnly: (uri: vscode.Uri) => boolean) {
    this.review = new ApplyReview(api);
  }

  stale(): void { this.revision++; this.receipt = undefined; this.review.dispose(); }
  dispose(): void { this.stale(); }

  async run(tree: MetadataTree, entry: TreeEntry, mode: Mode, limits: WsImportLimits, current: () => boolean, language: Language): Promise<void> {
    const node = entry.node;
    const addingPage = mode === "htmlPageAdd";
    const creatingDocument = mode === "documentSpreadsheetCreate";
    const creatingDocumentText = mode === "documentTextCreate";
    const creatingDocumentBinary = mode === "documentBinaryCreate";
    const creatingDocumentResource = creatingDocumentText || creatingDocumentBinary;
    const creatingReportBinary = mode === "reportBinaryCreate";
    const reportBinary = mode === "reportBinary" || creatingReportBinary;
    const creatingReportText = mode === "reportTextCreate";
    const reportText = mode === "reportText" || creatingReportText;
    const creatingProcessorText = mode === "dataProcessorTextCreate";
    const creatingProcessorBinary = mode === "dataProcessorBinaryCreate";
    const creatingProcessorHtml = mode === "dataProcessorHtmlCreate";
    const creatingNestedResource = creatingDocumentResource || creatingReportBinary || creatingReportText || creatingProcessorText || creatingProcessorBinary || creatingProcessorHtml;
    const creatingReport = mode === "reportSpreadsheetCreate";
    const creatingProcessor = mode === "dataProcessorSpreadsheetCreate";
    const creatingExternalText = mode === "externalTextCreate";
    const creatingExternalSpreadsheet = mode === "externalSpreadsheetCreate";
    const creatingExternalBinary = mode === "externalBinaryCreate";
    const creatingExternalHtml = mode === "externalHtmlCreate";
    const creatingExternal = creatingExternalText || creatingExternalSpreadsheet || creatingExternalBinary || creatingExternalHtml;
    const creatingNested = creatingDocument || creatingNestedResource || creatingReport || creatingProcessor || creatingExternal;
    const reportSpreadsheet = mode === "reportSpreadsheet" || creatingReport;
    const processorSpreadsheet = mode === "dataProcessorSpreadsheet" || creatingProcessor;
    const processorText = mode === "dataProcessorText" || creatingProcessorText;
    const processorBinary = mode === "dataProcessorBinary" || creatingProcessorBinary;
    const processorHtml = mode === "dataProcessorHtml" || creatingProcessorHtml;
    const processorResource = processorText || processorBinary || processorHtml;
    const ownerField = creatingExternal ? "externalObject" : (processorSpreadsheet || processorResource) ? "dataProcessor" : (reportSpreadsheet || reportText || reportBinary) ? "report" : "document";
    const ownerKind = (processorSpreadsheet || processorResource) ? "data-processor" : ownerField;
    const ownerPattern = new RegExp(`^${ownerKind}:[^/]+$`);
    const templatePattern = new RegExp(`^${ownerKind}:[^/]+/template:[^/]+$`);
    const creatingSpreadsheet = mode === "spreadsheetCreate" || (creatingNested && !creatingNestedResource && !creatingExternalText && !creatingExternalBinary && !creatingExternalHtml);
    const creating = creatingExternal || creatingSpreadsheet || creatingNestedResource || mode === "create" || mode === "htmlCreate" || mode === "binaryCreate";
    const documentText = mode === "documentText" || creatingDocumentText;
    const documentBinary = mode === "documentBinary" || creatingDocumentBinary;
    const nestedResource = reportBinary || reportText || documentText || documentBinary || processorResource;
    const externalText = mode === "externalText" || creatingExternalText;
    const externalSpreadsheet = mode === "externalSpreadsheet" || creatingExternalSpreadsheet;
    const externalBinary = mode === "externalBinary" || creatingExternalBinary;
    const externalHtml = mode === "externalHtml" || creatingExternalHtml;
    const externalTemplate = externalSpreadsheet || externalText || externalBinary || externalHtml;
    const nestedSpreadsheet = mode === "documentSpreadsheet" || reportSpreadsheet || processorSpreadsheet || creatingDocument || externalSpreadsheet;
    const validScope = creatingExternal ? isExternalTemplateOwner(entry) && (!creatingExternalHtml || entry.project.info.type === "processing") : externalTemplate ? isExternalTemplateTarget(entry) && (!externalHtml || entry.project.info.type === "processing") : entry.project.info.type === "configuration";
    if (this.active || !this.api.workspace.isTrusted || !validScope || node.id.kind !== "object"
      || (creatingExternal ? false : creatingNested ? node.metadataKind !== ownerKind || !ownerPattern.test(node.id.objectId)
        : creating ? node.parent !== null : node.metadataKind !== (nestedResource || nestedSpreadsheet || externalTemplate ? "template" : "common-template"))
      || (!creating && (nestedResource || nestedSpreadsheet) && !externalSpreadsheet && !templatePattern.test(node.id.objectId))) return;
    this.active = true;
    const t: T = (ru, en) => language === "ru-RU" ? ru : en;
    const revision = this.revision, root = entry.project.info.sourcePath;
    const html = addingPage || mode === "html" || mode === "htmlCreate" || externalHtml || processorHtml;
    const binary = mode === "binary" || mode === "binaryCreate" || externalBinary || documentBinary || reportBinary || processorBinary;
    const spreadsheet = mode === "spreadsheet" || creatingSpreadsheet || nestedSpreadsheet;
    const facts = binary ? binaryFacts : templateFacts;
    const title = creatingReportBinary ? t("Создать двоичный макет отчёта", "Create a report binary template") : creatingReportText ? t("Создать текстовый макет отчёта", "Create a report text template") : creatingProcessorHtml ? t("Создать HTML-макет обработки", "Create a data processor HTML template") : creatingProcessorBinary ? t("Создать двоичный макет обработки", "Create a data processor binary template") : creatingProcessorText ? t("Создать текстовый макет обработки", "Create a data processor text template") : creatingDocumentText ? t("Создать текстовый макет документа", "Create a document text template") :
      creatingDocumentBinary ? t("Создать двоичный макет документа", "Create a document binary template") : addingPage ? t("Добавить языковую страницу", "Add a language page") : creatingExternalHtml ? t("Создать HTML-макет внешней обработки", "Create an external processor HTML template") : creatingExternalBinary ? t("Создать двоичный макет внешнего объекта", "Create a binary template for an external object") : creatingExternalText ? t("Создать текстовый макет внешнего объекта", "Create a text template for an external object") : creatingExternalSpreadsheet ? t("Создать табличный макет внешнего объекта", "Create a spreadsheet template for an external object") : creatingProcessor ? t("Создать табличный макет обработки", "Create a data processor spreadsheet template") : creatingReport ? t("Создать табличный макет отчёта", "Create a report spreadsheet template") : creatingDocument ? t("Создать табличный макет документа", "Create a document spreadsheet template") : creatingSpreadsheet ? t("Создать общий табличный макет", "Create a common spreadsheet template") : spreadsheet ? t("Заменить XML табличного макета", "Replace spreadsheet template XML") : mode === "binaryCreate" ? t("Создать общий двоичный макет", "Create common binary template") : binary ? t("Заменить содержимое двоичного макета", "Replace binary template contents") : mode === "htmlCreate" ? t("Создать общий HTML-макет", "Create common HTML template") : html ? t("Заменить страницу HTML-макета", "Replace HTML template page") : mode === "create" ? t("Создать общий текстовый макет", "Create common text template")
      : mode === "restore" ? t("Восстановить содержимое текстового макета", "Restore text template contents")
      : t("Заменить содержимое текстового макета", "Replace text template contents");
    const receipt = this.receipt?.projectId === entry.project.info.projectId && this.receipt.objectId === node.id.objectId
      ? this.receipt : undefined;
    const check = () => {
      if (!current() || !this.api.workspace.isTrusted || this.revision !== revision) throw new ExplorerError("cancelled");
    };
    const request = (method: string, args: Record<string, unknown> = {}) => tree.request(entry.project, method, args);
    const prefix = processorHtml ? "metadata/dataProcessorHtmlTemplateImport" : processorBinary ? "metadata/dataProcessorBinaryTemplateImport" : reportBinary ? "metadata/reportBinaryTemplateImport" : reportText ? "metadata/reportTextTemplateImport" : processorText ? "metadata/dataProcessorTextTemplateImport" : documentBinary ? "metadata/documentBinaryTemplateImport" : documentText ? "metadata/documentTextTemplateImport" : addingPage ? "metadata/htmlPageAdd" : creatingExternalHtml ? "metadata/externalHtmlTemplateCreate" : externalHtml ? "metadata/externalHtmlTemplateImport" : creatingExternalBinary ? "metadata/externalBinaryTemplateCreate" : externalBinary ? "metadata/externalBinaryTemplateImport" : creatingExternalText ? "metadata/externalTextTemplateCreate" : externalText ? "metadata/externalTextTemplateImport" : creatingExternal ? "metadata/externalSpreadsheetTemplateCreate" : externalSpreadsheet ? "metadata/externalSpreadsheetTemplateImport" : processorSpreadsheet ? "metadata/dataProcessorSpreadsheetTemplateImport" : reportSpreadsheet ? "metadata/reportSpreadsheetTemplateImport" : nestedSpreadsheet ? "metadata/documentSpreadsheetTemplateImport" : spreadsheet ? "metadata/spreadsheetTemplateImport" : binary ? "metadata/binaryTemplateImport" : html ? "metadata/htmlTemplateImport" : "metadata/textTemplateImport";
    const upload = (action: string, args: Record<string, unknown>) => request(prefix + action, args);
    let paths: string[] = [], targets: string[] = [], listed: string[] = [];
    let uploadId: string | undefined, writing = false;
    const guard = async (input?: string) => {
      check();
      if (targets.some(path => this.readOnly(this.api.Uri.file(path)))) throw new ExplorerError("requestFailed", "property_read_only");
      if (await hasDirtySource(input ? [...paths, input] : paths, this.api.workspace.textDocuments))
        throw new ExplorerError("requestFailed", "template_dirty");
      check();
    };
    try {
      check();
      if (mode === "restore" && !receipt) {
        void this.api.window.showInformationMessage(t("В этой сессии нет сохранённой замены для этого макета.",
          "There is no saved replacement for this template in this session."));
        return;
      }
      let destination: Record<string, string>, old: Buffer | undefined, pageLanguage: string | undefined;
      if (addingPage) {
        const objectId = node.id.objectId;
        const model = await upload("Info", { objectId });
        check();
        if (!hash(model.snapshot) || typeof model.writable !== "boolean") throw new ExplorerError("protocolInvalid");
        if (!model.writable) throw new ExplorerError("requestFailed", "property_read_only");
        const choices = htmlLanguageChoices(model.languages);
        if (!choices.length) {
          void this.api.window.showInformationMessage(t("Нет доступных языков для новой страницы.", "No languages are available for a new page."));
          return;
        }
        const selected = await this.api.window.showQuickPick(choices, {
          title, placeHolder: t("Выбери язык новой страницы", "Choose the new page language"), ignoreFocusOut: true,
        });
        check();
        if (!selected) return;
        pageLanguage = selected.description;
        destination = { objectId, snapshot: model.snapshot, language: pageLanguage, languageObject: selected.object };
      } else if (creating) {
        const name = (await this.api.window.showInputBox({ title, prompt: creatingExternal ? t("Имя макета во внешнем объекте", "Template name in the external object") : t("Имя макета в конфигурации 1С", "Template name in the 1C configuration"), ignoreFocusOut: true }))?.trim();
        check();
        if (!name) return;
        destination = creatingNested ? { name, [ownerField]: node.id.objectId } : { name };
        if (creatingExternalHtml) {
          const selected = await this.api.window.showQuickPick([{ label: t("Русский", "Russian"), description: "ru" }], {
            title, placeHolder: t("Выбери язык первой страницы", "Choose the first page language"), ignoreFocusOut: true,
          });
          check();
          if (!selected) return;
          pageLanguage = selected.description;
          destination.language = pageLanguage;
        } else if (html) {
          const result = await request("metadata/htmlTemplateCreateLanguages");
          check();
          const choices = htmlLanguageChoices(result.languages);
          if (choices.length === 0) throw new ExplorerError("requestFailed", "template_no_languages");
          const selected = await this.api.window.showQuickPick(choices, {
            title, placeHolder: t("Выбери язык конфигурации для первой страницы", "Choose a configuration language for the first page"),
            ignoreFocusOut: true,
          });
          check();
          if (!selected) return;
          pageLanguage = selected.description;
          destination = { ...destination, language: pageLanguage, languageObject: selected.object };
        }
      } else {
        const objectId = node.id.objectId;
        const method = processorHtml ? "metadata/dataProcessorHtmlTemplate" : processorBinary ? "metadata/dataProcessorBinaryTemplate" : reportBinary ? "metadata/reportBinaryTemplate" : reportText ? "metadata/reportTextTemplate" : processorText ? "metadata/dataProcessorTextTemplate" : documentBinary ? "metadata/documentBinaryTemplate" : documentText ? "metadata/documentTextTemplate" : externalHtml ? "metadata/externalHtmlTemplate" : externalBinary ? "metadata/externalBinaryTemplate" : externalText ? "metadata/externalTextTemplate" : externalSpreadsheet ? "metadata/externalSpreadsheetTemplate" : processorSpreadsheet ? "metadata/dataProcessorSpreadsheetTemplate" : reportSpreadsheet ? "metadata/reportSpreadsheetTemplate" : nestedSpreadsheet ? "metadata/documentSpreadsheetTemplate" : spreadsheet ? "metadata/commonSpreadsheetTemplate" : binary ? "metadata/commonBinaryTemplate" : html ? "metadata/commonHtmlTemplate" : "metadata/commonTextTemplate";
        if (html) {
          const { languages } = await request(method, { objectId });
          check();
          if (!Array.isArray(languages) || languages.length < 1 || languages.length > 32
            || !languages.every((value): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{2,32}$/.test(value))
            || new Set(languages.map(value => value.toLowerCase())).size !== languages.length) throw new ExplorerError("protocolInvalid");
          pageLanguage = await this.api.window.showQuickPick(languages, {
            title, placeHolder: t("Выбери код языка из манифеста макета", "Choose a language code from the template manifest"), ignoreFocusOut: true,
          });
          check();
          if (pageLanguage === undefined) return;
          if (!languages.includes(pageLanguage)) throw new ExplorerError("protocolInvalid");
        }
        const model = await request(method, { objectId, ...(html ? { language: pageLanguage } : {}) });
        check();
        if (html && model.language !== pageLanguage) throw new ExplorerError("protocolInvalid");
        if (!hash(model.snapshot) || typeof model.writable !== "boolean" || !Array.isArray(model.paths)
          || model.paths.length !== (processorHtml ? 5 : html || nestedResource || (nestedSpreadsheet && !externalSpreadsheet) ? 4 : 3) || !model.paths.every(isWirePath)) throw new ExplorerError("protocolInvalid");
        if (mode === "restore" && receipt && model.snapshot !== receipt.snapshot) {
          this.receipt = undefined;
          throw new ExplorerError("requestFailed", "template_restore_stale");
        }
        if (!model.writable) throw new ExplorerError("requestFailed", "property_read_only");
        paths = model.paths.map(path => resolveSourcePath(root, path));
        const payloadPath = model.paths[2];
        if (!payloadPath) throw new ExplorerError("protocolInvalid");
        const payload = await existingSource(root, payloadPath);
        targets = [payload];
        await guard();
        old = await selectedBytes(payload, limits.maxBytes);
        facts(binary ? model.payload : model.text, old, t);
        destination = { objectId, snapshot: model.snapshot, ...(pageLanguage ? { language: pageLanguage } : {}) };
        if (html || binary || spreadsheet || externalText || documentText || reportText || processorText) listed = [nativePath(payloadPath)];
      }
      let candidate: Buffer, input: string | undefined;
      if (mode === "restore" && receipt) {
        candidate = receipt.bytes;
      } else {
        const selected = (await this.api.window.showOpenDialog({ title, openLabel: binary ? t("Выбрать файл", "Choose file") : spreadsheet ? t("Выбрать XML табличного макета", "Choose spreadsheet template XML") : html ? t("Выбрать HTML-файл", "Choose HTML file") : t("Выбрать текстовый файл", "Choose text file"),
          canSelectFiles: true, canSelectFolders: false, canSelectMany: false, ...(binary ? {} : { filters: { "UTF-8": html ? ["html", "htm"] : spreadsheet ? ["xml"] : ["txt"] } }) }))?.[0];
        check();
        if (!selected) return;
        if (selected.scheme !== "file") throw new ExplorerError("requestFailed", "resource_file");
        input = selected.fsPath;
        await guard(input);
        candidate = await selectedBytes(input, limits.maxBytes);
      }
      check();
      const digest = resourceDigest(candidate);
      const begun = await upload("Begin", { ...destination, bytes: candidate.length, digest });
      if (!isToken(begun.uploadId) || begun.uploadId === "0") throw new ExplorerError("protocolInvalid");
      uploadId = begun.uploadId;
      await transferResource(request, prefix + "Chunk", uploadId, candidate, limits, check);
      const preview = await upload("Preview", { uploadId });
      check();
      if (!hash(preview.outputSnapshot) || typeof preview.changed !== "boolean" || (html && preview.language !== pageLanguage)) throw new ExplorerError("protocolInvalid");
      if (addingPage) {
        if (preview.snapshot !== destination.snapshot || !preview.changed || !Array.isArray(preview.paths)
          || preview.paths.length !== 2 || !preview.paths.every(isWirePath)
          || !Array.isArray(preview.inputs) || !preview.inputs.every(isWirePath)) throw new ExplorerError("protocolInvalid");
        targets = preview.paths.map(path => resolveSourcePath(root, path));
        paths = [...targets, ...preview.inputs.map(path => resolveSourcePath(root, path))];
        listed = preview.paths.map(nativePath);
      } else if (creating) {
        if (typeof preview.objectId !== "string" || !preview.changed || !Array.isArray(preview.paths)
          || preview.paths.length !== (html ? 4 : 3) || !preview.paths.every(isWirePath)) throw new ExplorerError("protocolInvalid");
        paths = preview.paths.map(path => resolveSourcePath(root, path));
        targets = paths;
        if (html || creatingNested) {
          if (!Array.isArray(preview.inputs) || !preview.inputs.every(isWirePath)) throw new ExplorerError("protocolInvalid");
          paths = [...paths, ...preview.inputs.map(path => resolveSourcePath(root, path))];
        }
        listed = preview.paths.map(nativePath);
      } else if (preview.snapshot !== destination.snapshot || !hash(preview.resultSnapshot) || !old) throw new ExplorerError("protocolInvalid");
      if ((spreadsheet || externalTemplate || nestedResource) && !creating && (!Array.isArray(preview.paths)
        || (preview.changed ? preview.paths.length !== 1 || preview.paths[0] !== listed[0] : preview.paths.length !== 0))) {
        throw new ExplorerError("protocolInvalid");
      }
      const summary = facts(preview.after, candidate, t);
      if (!preview.changed) {
        if (!old || !old.equals(candidate)) throw new ExplorerError("protocolInvalid");
        void this.api.window.showInformationMessage(t("Байты макета уже совпадают с выбранным файлом.", "Template bytes already match the selected file."));
        return;
      }
      await guard(input);
      let descriptions: string[];
      if (binary) {
        if (!creating && !old) throw new ExplorerError("protocolInvalid");
        descriptions = [
          t("Файл не распаковывается и не выполняется.", "The file is not unpacked or executed."),
          "",
          ...(old ? [t("До", "Before"), facts(preview.before, old, t), ""] : []),
          t("После", "After"), summary,
        ];
      } else {
        const excerpts = textTemplateExcerpts(old, candidate);
        const before = !old || !excerpts.before ? "" : [
          versionSummary(t("До", "Before"), facts(preview.before, old, t), excerpts.before, t), "",
        ].join("\n\n");
        descriptions = [before + versionSummary(t("После", "After"), summary, excerpts.after, t)];
      }
      const detail = [
        creatingNested ? `${destination[ownerField]} / ${destination.name}` : creating ? destination.name : destination.objectId,
        input ? basename(input) : t("Предыдущие байты из этой сессии", "Previous bytes from this session"),
        ...((creatingReport || creatingReportBinary || creatingReportText) ? [t("Основная схема компоновки отчёта не меняется.", "The report’s main data composition schema is unchanged.")] : []),
        ...(creatingProcessor ? [t("Формы, модули и соседние макеты не меняются.", "Forms, modules, and other templates are unchanged.")] : []),
        ...((creatingDocument || creatingDocumentResource) ? [t("Команда печати не создаётся.", "No print command is created.")] : []),
        ...(creatingSpreadsheet ? [t("В новый макет записывается исходный XML без отрисовки или выполнения.", "The new template stores the original XML without rendering or execution.")]
          : spreadsheet ? [t("Заменяется XML целиком. Табличный документ не открывается и не выполняется.", "This replaces the whole XML. It does not open or execute the spreadsheet.")] : []),
        ...(externalTemplate ? [t("Меняются только файлы выгрузки. Файл EPF или ERF не пересобирается.", "Only files in the export change. The EPF or ERF file is not rebuilt.")] : []),
        ...(addingPage ? [t("Существующие страницы не меняются.", "Existing pages are unchanged.")] : []),
        ...(pageLanguage ? [t("Язык страницы: ", "Page language: ") + pageLanguage,
          t("Предпросмотр исходного HTML, без отрисовки.", "HTML source preview, without rendering.")] : []),
        ...listed,
        "",
        ...descriptions,
      ].join("\n");
      const action = addingPage ? t("Добавить", "Add") : creating ? t("Создать", "Create")
        : mode === "restore" ? t("Восстановить", "Restore") : t("Заменить", "Replace");
      if (!await this.review.show(title, detail, action, t("Отмена", "Cancel"))) return;
      await guard(input);
      if (input && resourceDigest(await selectedBytes(input, limits.maxBytes)) !== digest) throw new ExplorerError("sourceChanged");
      await guard(input);
      // Do not keep a replayable receipt for a potentially committed write.
      if (receipt) this.receipt = undefined;
      writing = true;
      const saved = await upload("Apply", { uploadId, outputSnapshot: preview.outputSnapshot });
      if (saved.changed !== true || saved.outputSnapshot !== preview.outputSnapshot || (html && saved.language !== pageLanguage)
        || (addingPage ? saved.snapshot !== preview.snapshot : creating ? saved.objectId !== preview.objectId : saved.resultSnapshot !== preview.resultSnapshot))
        throw new ExplorerError("protocolInvalid");
      if (current() && this.revision === revision) {
        if (mode === "replace" && old && hash(saved.resultSnapshot)) {
          this.receipt = { projectId: entry.project.info.projectId, objectId: node.id.objectId, snapshot: saved.resultSnapshot, bytes: old };
        }
        void this.api.window.showInformationMessage(mode === "htmlCreate"
          ? t("Общий HTML-макет создан. Язык страницы: ", "Common HTML template created. Page language: ") + pageLanguage
          : mode === "binaryCreate" ? t("Двоичный макет создан.", "Binary template created.")
          : mode === "create" ? t("Текстовый макет создан.", "Text template created.")
          : creatingDocumentText ? t("Текстовый макет документа создан.", "Document text template created.")
          : creatingProcessorText ? t("Текстовый макет обработки создан.", "Data processor text template created.")
          : creatingReportBinary ? t("Двоичный макет отчёта создан.", "Report binary template created.")
          : creatingProcessorBinary ? t("Двоичный макет обработки создан.", "Data processor binary template created.")
          : creatingDocumentBinary ? t("Двоичный макет документа создан.", "Document binary template created.")
          : creatingProcessorHtml ? t("HTML-макет обработки создан. Язык страницы: ", "Data processor HTML template created. Page language: ") + pageLanguage
          : binary ? t("Содержимое двоичного макета заменено.", "Binary template contents replaced.")
          : creatingExternalHtml ? t("HTML-макет внешней обработки создан. Язык страницы: ", "External processor HTML template created. Page language: ") + pageLanguage
          : addingPage ? t("Добавлена страница: ", "Added page: ") + pageLanguage
          : html ? t("Страница HTML-макета заменена: ", "HTML template page replaced: ") + pageLanguage
          : creatingExternalBinary ? t("Двоичный макет внешнего объекта создан.", "External object binary template created.")
          : creatingExternalText ? t("Текстовый макет внешнего объекта создан.", "External object text template created.")
          : creatingExternalSpreadsheet ? t("Табличный макет внешнего объекта создан.", "External object spreadsheet template created.")
          : creatingReport ? t("Табличный макет отчёта создан.", "Report spreadsheet template created.")
          : creatingProcessor ? t("Табличный макет обработки создан.", "Data processor spreadsheet template created.")
          : creatingDocument ? t("Табличный макет документа создан.", "Document spreadsheet template created.")
          : creatingSpreadsheet ? t("Общий табличный макет создан.", "Common spreadsheet template created.")
          : spreadsheet ? t("XML табличного макета заменён.", "Spreadsheet template XML replaced.")
          : documentText ? t("Текст макета документа заменён.", "Document template text replaced.")
          : reportText ? t("Текст макета отчёта заменён.", "Report template text replaced.")
          : processorText ? t("Текст макета обработки заменён.", "Data processor template text replaced.")
          : externalText ? t("Текст внешнего макета заменён.", "External template text replaced.")
          : mode === "restore" ? t("Прежнее содержимое макета восстановлено.", "Previous template contents restored.")
          : t("Содержимое макета заменено. Предыдущую версию можно восстановить из меню макета.",
            "Template contents replaced. Restore the previous version from the template menu."));
      }
    } catch (problem) {
      if (problem instanceof ExplorerError && ["cancelled", "obsolete"].includes(problem.code) && !writing) return;
      const code = problem instanceof ExplorerError ? problem.domain ?? problem.code : undefined;
      const reason = problem instanceof ExplorerError && isRecord(problem.details) ? problem.details.reason : undefined;
      const notice = reason === "invalid_spreadsheet_xml"
        ? t("Нужен корректный XML SpreadsheetDocument без DTD.", "Use valid SpreadsheetDocument XML without a DTD.")
        : reason === "unsupported_type" || reason === "unsupported_layout"
        ? processorHtml ? t("Нужен HTML-макет обработки с манифестом и объявленными страницами.", "A data processor HTML template with a manifest and declared pages is required.")
          : externalHtml ? t("Нужен HTML-макет внешней обработки с объявленными страницами.", "An external processor HTML template with declared pages is required.")
          : externalBinary ? t("Нужен внешний макет BinaryData с одним файлом содержимого.", "An external BinaryData template with a single payload is required.")
          : reportBinary ? t("Нужен двоичный макет отчёта с одним файлом содержимого.", "A report BinaryData template with a single payload is required.")
          : processorBinary ? t("Нужен двоичный макет обработки с одним файлом содержимого.", "A data processor BinaryData template with a single payload is required.")
          : documentBinary ? t("Нужен двоичный макет документа с одним файлом содержимого.", "A document BinaryData template with a single payload is required.")
          : binary ? t("Нужен общий макет BinaryData с одним файлом содержимого.", "A common BinaryData template with a single payload is required.")
          : externalText ? t("Нужен внешний текстовый макет с одним файлом содержимого.", "An external TextDocument template with a single payload is required.")
          : reportText ? t("Нужен текстовый макет отчёта с одним файлом содержимого.", "A report TextDocument template with a single payload is required.")
          : processorText ? t("Нужен текстовый макет обработки с одним файлом содержимого.", "A data processor TextDocument template with a single payload is required.")
          : documentText ? t("Нужен текстовый макет документа с одним файлом содержимого.", "A document TextDocument template with a single payload is required.")
          : nestedSpreadsheet ? t("Нужен вложенный табличный макет с одним XML-файлом.", "A nested spreadsheet template with one XML file is required.")
          : spreadsheet ? t("Нужен общий табличный макет с одним XML-файлом.", "A common spreadsheet template with one XML file is required.")
          : html ? t("Нужен общий HTML-макет с манифестом и объявленными страницами.",
          "A common HTML template with a manifest and declared pages is required.")
          : t("Поддерживается общий текстовый макет с одним файлом содержимого.", "Only a common text template with a single payload is supported.")
        : reason === "unsupported_version" ? externalHtml ? t("Для HTML-макета внешней обработки нужна выгрузка XML 2.20.", "External processor HTML templates require an XML 2.20 export.")
          : externalTemplate ? t("Нужна выгрузка внешнего объекта в XML 2.20, 2.21 или 2.22 с совпадающими дескрипторами.", "External templates require matching Designer XML 2.20, 2.21, or 2.22 descriptors.")
          : mode === "binaryCreate" ? t("Этот бэкенд не поддерживает создание двоичных макетов в версии XML этой выгрузки.", "The backend does not support creating binary templates in this export’s XML version.")
          : reportBinary ? t("Для двоичного макета отчёта нужна выгрузка XML 2.20–2.21 с совпадающими дескрипторами.", "Report BinaryData templates require matching XML 2.20–2.21 descriptors.")
          : processorBinary ? t("Для двоичного макета обработки нужна выгрузка XML 2.20–2.21 с совпадающими дескрипторами.", "Data processor BinaryData templates require matching XML 2.20–2.21 descriptors.")
          : documentBinary ? t("Для двоичного макета документа нужна выгрузка XML 2.20–2.22 с совпадающими дескрипторами.", "Document BinaryData templates require matching XML 2.20–2.22 descriptors.")
          : binary ? t("Этот бэкенд не поддерживает версию XML двоичного макета или версии дескрипторов расходятся.", "The backend does not support this binary template XML version, or descriptor versions do not match.")
          : spreadsheet ? t("Этот бэкенд не поддерживает версию XML табличного макета или версии дескрипторов расходятся.", "The backend does not support this spreadsheet template XML version, or descriptor versions do not match.")
          : reportText ? t("Для текстового макета отчёта нужна выгрузка XML 2.20–2.21 с совпадающими дескрипторами.", "Report TextDocument templates require matching XML 2.20–2.21 descriptors.")
          : processorText ? t("Для текстового макета обработки нужна выгрузка XML 2.20–2.22 с совпадающими дескрипторами.", "Data processor TextDocument templates require matching XML 2.20–2.22 descriptors.")
          : documentText ? t("Для текстового макета документа нужна выгрузка XML 2.20 или 2.21 с совпадающими дескрипторами.", "Document TextDocument templates require matching XML 2.20 or 2.21 descriptors.")
          : html ? t("Этот бэкенд не поддерживает версию XML HTML-макета или версии дескрипторов расходятся.", "The backend does not support this HTML template XML version, or descriptor versions do not match.")
          : t("Этот бэкенд не поддерживает версию XML текстового макета или версии дескрипторов расходятся.", "The backend does not support this text template XML version, or descriptor versions do not match.")
        : code === "template_no_languages" ? t("В конфигурации нет языка с подходящим кодом для HTML-макета.",
          "The configuration has no language with a supported code for an HTML template.")
        : reason === "ambiguous_language" ? t("В конфигурации есть совпадающие языки или коды языков.",
          "The configuration contains conflicting languages or language codes.")
        : reason === "undeclared_language" ? t("Список языков изменился. Выбери страницу заново.", "The language list changed. Select a page again.")
        : code === "creation_collision" ? t("Макет с таким именем уже существует или его папка занята.", "A template with this name exists or its folder is occupied.")
        : code === "creation_invalid_name" ? t("Укажи допустимое имя объекта 1С.", "Enter a valid 1C object name.")
        : binary && (reason === "invalid_binary_size" || code === "resource_empty" || code === "resource_size")
          ? t("Выбери непустой файл размером до 4 МиБ.", "Choose a non-empty file up to 4 MiB.")
        : reason === "invalid_text" || code === "resource_empty" ? t("Нужен непустой текст UTF-8 без нулевых символов.", "Choose non-empty UTF-8 text without NUL characters.")
        : code === "resource_size" || reason === "too_large" ? t("Текстовый файл слишком большой.", "The text file exceeds the size limit.")
        : code === "template_dirty" ? t("Сохрани исходники и выбранный файл перед записью.", "Save the sources and selected file before applying.")
        : code === "property_read_only" ? t("Макет доступен только для чтения.", "The template is read-only.")
        : code === "template_restore_stale" ? t("Исходники макета изменились после замены. Восстановление ничего не записало.",
          "The template sources changed after replacement. Restore did not write anything.")
        : code === "template_upload_stale" || code === "property_conflict" || code === "sourceChanged" ? t("Файл изменился. Повтори предпросмотр.", "A file has changed. Preview the operation again.")
        : writing ? t("Запись не подтверждена. Обнови дерево и проверь макет.", "Write not confirmed. Refresh the tree and check the template.")
        : binary ? t("Не удалось подготовить двоичный макет.", "Could not prepare the binary template.")
        : html ? t("Не удалось подготовить страницу HTML-макета.", "Could not prepare the HTML template page.")
          : t("Не удалось подготовить текстовый макет.", "Could not prepare the text template.");
      if (current()) void this.api.window.showErrorMessage(notice);
    } finally {
      if (uploadId && current()) await upload("Close", { uploadId }).catch(() => undefined);
      this.active = false;
    }
  }
}

function versionSummary(label: string, info: string, excerpt: ReturnType<typeof textTemplateExcerpts>["after"], t: T): string {
  const { text, start, end, size } = excerpt;
  const note = start === 0 && end === size ? "" : t(
    `[Фрагмент: байты ${start + 1}–${end} из ${size} без BOM. Остальной текст не показан.]`,
    `[Excerpt: bytes ${start + 1}–${end} of ${size} excluding BOM. The rest is not shown.]`,
  );
  return [label, info, "", ...note ? [note] : [], text].join("\n");
}
