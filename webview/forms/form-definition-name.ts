/** Match the backend's identifier shape while editing a form definition. */
export function validFormDefinitionName(name: string): boolean {
  return name.length <= 80 && /^[\p{L}_][\p{L}\p{Nd}_]*$/u.test(name)
    && !/[\u{10000}-\u{10FFFF}]/u.test(name);
}
