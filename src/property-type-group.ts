import { kindLabel } from "./kind-labels.js";

export interface TypeChoiceGroup { id: string; label: string }

const referenceTypeLabels: Readonly<Record<string, string>> = {
  CatalogRef: "СправочникСсылка",
  DocumentRef: "ДокументСсылка",
  EnumRef: "ПеречислениеСсылка",
  ChartOfCharacteristicTypesRef: "ПланВидовХарактеристикСсылка",
  ChartOfAccountsRef: "ПланСчетовСсылка",
  ChartOfCalculationTypesRef: "ПланВидовРасчетаСсылка",
  BusinessProcessRef: "БизнесПроцессСсылка",
  TaskRef: "ЗадачаСсылка",
  ExchangePlanRef: "ПланОбменаСсылка",
};

/** Visual grouping only. ESKA supplies every allowed type and its metadata kind. */
export function typeChoiceGroup(
  metadataKind: unknown, keyName: string, language: "ru-RU" | "en-US",
): TypeChoiceGroup | undefined {
  if (typeof metadataKind !== "string" || !metadataKind) return;
  const family = keyName.split(".", 1)[0]!;
  const kind = kindLabel(metadataKind, language);
  if (Object.hasOwn(referenceTypeLabels, family)) {
    return { id: family, label: language === "ru-RU" ? referenceTypeLabels[family]! : `${kind} reference` };
  }
  if (/(?:Object|Manager|RecordSet)$/.test(family)) return { id: family, label: `${kind} · ${family}` };
  return { id: metadataKind, label: kind };
}
