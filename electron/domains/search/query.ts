const QUERY_MAX_CHARS = 500
const QUERY_MAX_TOKENS = 20

/**
 * Extracts Unicode alphanumeric search tokens from arbitrary user input.
 * Strips all FTS5 operators, quotes, wildcards, column filters, and punctuation.
 */
export function extractSearchTerms(raw: string): string[] {
  const trimmed = raw.trim().slice(0, QUERY_MAX_CHARS)
  if (!trimmed) return []
  const matches = trimmed.match(/[\p{L}\p{N}]+/gu)
  if (!matches || matches.length === 0) return []
  return matches.slice(0, QUERY_MAX_TOKENS)
}

/**
 * Builds a safe SQLite FTS5 MATCH expression using quoted prefix tokens (`"term"*`).
 * Because every token is strictly alphanumeric and wrapped in double quotes,
 * characters like `"`, `*`, `-`, `:`, `(` and keywords like `AND`, `OR`, `NOT`, `NEAR`
 * can never trigger an SQLite FTS5 syntax error.
 */
export function sanitizeFtsQuery(raw: string): string {
  const terms = extractSearchTerms(raw)
  if (terms.length === 0) return ''
  return terms.map((term) => `"${term}"*`).join(' ')
}
