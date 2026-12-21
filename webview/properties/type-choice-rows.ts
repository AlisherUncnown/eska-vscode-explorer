import type { TypeChoiceGroup } from "../../src/property-type-group.js";

export interface Choice { index: number; label: string; detail: string; name?: string; picked: boolean; group?: TypeChoiceGroup }
export interface ChoiceRows { standalone: Choice[]; grouped: { group: TypeChoiceGroup; choices: Choice[] }[] }

const comparable = (text: string) => text.toLocaleLowerCase().replaceAll("ё", "е");

/** Index labels once per response. Keep group and choice order as supplied by ESKA. */
export function searchableTypeChoices(choices: readonly Choice[]) {
  const searchable = choices.map(choice => ({
    choice, haystack: comparable(`${choice.group?.label ?? ""} ${choice.label} ${choice.detail} ${choice.name ?? ""}`),
  }));
  return (query: string): ChoiceRows => {
    const tokens = comparable(query.trim()).split(/\s+/).filter(Boolean);
    const standalone: Choice[] = [];
    const groups = new Map<string, ChoiceRows["grouped"][number]>();
    for (const {choice, haystack} of searchable) {
      if (!tokens.every(token => haystack.includes(token))) continue;
      if (!choice.group) { standalone.push(choice); continue; }
      let result = groups.get(choice.group.id);
      if (!result) {
        result = { group: choice.group, choices: [] };
        groups.set(choice.group.id, result);
      }
      result.choices.push(choice);
    }
    return { standalone, grouped: [...groups.values()] };
  };
}
