const SEGMENT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[A-Za-z0-9]+/gu;
const WHITESPACE_RE = /\s+/;

/**
 * Splits text into ordered space-separated tokens: individual CJK characters and whole Latin/digit words.
 * Preserves exact position and repetition counts so FTS5 phrase queries (`"北 京 东"`) never false-match.
 */
export function tokenizeForFts(text: string | null | undefined): string {
  const clean = (text ?? "").trim();
  if (!clean) return "";
  const tokens = clean.match(SEGMENT_RE);
  return tokens ? tokens.join(" ") : "";
}

/**
 * Builds an exact, punctuation-safe FTS5 MATCH query.
 * Each whitespace-separated clause becomes an ordered FTS5 phrase (`"tok1 tok2 ..."`),
 * combined with AND across clauses. Returns null when no searchable tokens exist.
 */
export function buildFtsMatchQuery(rawQuery: string): string | null {
  const clauses = rawQuery
    .trim()
    .split(WHITESPACE_RE)
    .map((part) => part.match(SEGMENT_RE) ?? [])
    .filter((tokens) => tokens.length > 0);
  if (clauses.length === 0) return null;

  return clauses.map((tokens) => `"${tokens.join(" ")}"`).join(" AND ");
}
