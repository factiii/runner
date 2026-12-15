// Plain query pieces the server's vault queries and the runner's own SQL
// both use (.specs/vault-router.md).

/** `text` with LIKE's metacharacters escaped, so a query containing % or _
 *  matches those characters instead of acting as a wildcard. */
export const likeEscape = (text: string): string =>
  text.replace(/[\\%_]/g, (c) => `\\${c}`);

/** The ILIKE pattern of "contains `query`", taken literally. */
export const containsPattern = (query: string): string =>
  `%${likeEscape(query)}%`;
