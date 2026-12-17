export const permissions = [
  ["Read", "Чтение", "Read"], ["Insert", "Добавление", "Insert"], ["Update", "Изменение", "Update"],
  ["Delete", "Удаление", "Delete"], ["View", "Просмотр", "View"], ["InteractiveInsert", "Интер. добавление", "Interactive insert"],
  ["Edit", "Редактирование", "Edit"], ["InteractiveDelete", "Интер. удаление", "Interactive delete"],
] as const;
export const additionalPermissions = [
  ["TotalsControl", "Управление итогами", "Totals control"],
  ["InputByString", "Ввод по строке", "Input by string"],
  ["Start", "Старт", "Start"], ["InteractiveStart", "Интер. старт", "Interactive start"],
  ["Execute", "Выполнение", "Execute"], ["InteractiveExecute", "Интер. выполнение", "Interactive execute"],
  ["Use", "Использование", "Use"],
  ["InteractiveSetDeletionMark", "Интер. пометка удаления", "Interactive set deletion mark"],
  ["InteractiveClearDeletionMark", "Интер. снятие пометки удаления", "Interactive clear deletion mark"],
  ["InteractiveDeleteMarked", "Интер. удаление помеченных", "Interactive delete marked"],
  ["Posting", "Проведение", "Posting"],
  ["UndoPosting", "Отмена проведения", "Undo posting"],
  ["InteractivePosting", "Интер. проведение", "Interactive posting"],
  ["InteractivePostingRegular", "Интер. неоперативное проведение", "Interactive regular posting"],
  ["InteractiveUndoPosting", "Интер. отмена проведения", "Interactive undo posting"],
  ["InteractiveChangeOfPosted", "Интер. изменение проведённых", "Interactive change of posted"],
] as const;
export function ordinaryRoleRightLabel(name: string, language: "ru-RU" | "en-US"): string {
  const match = permissions.find(column => column[0] === name) ?? additionalPermissions.find(column => column[0] === name);
  return match?.[language === "ru-RU" ? 1 : 2] ?? name;
}
