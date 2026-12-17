type SearchItem<T> = { entry: T; text: string };

export function indexNavigation<T>(entries: readonly T[], caption: (entry: T) => string, language: string): SearchItem<T>[] {
  return entries.map(entry => ({ entry, text: caption(entry).toLocaleLowerCase(language) }));
}

/** Find one extra entry to decide whether there is another page, without collecting every match. */
export function filterNavigation<T>(entries: readonly SearchItem<T>[], term: string, limit: number): T[] {
  const page: T[] = [];
  for (const { entry, text } of entries) if (text.includes(term)) {
    page.push(entry);
    if (page.length === limit + 1) break;
  }
  return page;
}
