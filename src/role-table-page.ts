export const MIN_ROLE_PAGE = 8;
export const MAX_ROLE_PAGE = 32;

export function limitRolePage(size: number): number {
  return Math.max(MIN_ROLE_PAGE, Math.min(MAX_ROLE_PAGE, Math.floor(size)));
}
