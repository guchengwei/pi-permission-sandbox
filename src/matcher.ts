/**
 * Wildcard pattern matching with last-match-wins semantics.
 *
 * Semantics mirror pi-permission-system configuration rules:
 * - `*` matches zero or more of ANY character, INCLUDING path separators
 *   (equivalent to `.*` in regex).
 * - Patterns are anchored as a full match: `^...$`.
 * - Literal characters other than `*` are regex-escaped.
 * - `**` is NOT a special token; it behaves identically to `*`.
 */

export interface CompiledPatternWithAction<T> {
  pattern: string;
  regex: RegExp;
  action: T;
}

/** Compile a single wildcard pattern into an anchored RegExp. */
export function compilePattern(pattern: string): RegExp {
  // Escape every regex-special char except '*', then turn '*' into '.*'.
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

/** Compile a { pattern: action } map into an ordered list (declaration order). */
export function compilePatternMap<T>(
  map: Record<string, T>,
): CompiledPatternWithAction<T>[] {
  return Object.entries(map).map(([pattern, action]) => ({
    pattern,
    regex: compilePattern(pattern),
    action,
  }));
}

/**
 * Find the action for `value` using LAST-MATCH-WINS semantics.
 * Iterates compiled patterns in declaration order; the last one whose regex
 * matches `value` wins. Returns { action, pattern } or undefined if none match.
 */
export function matchLastWins<T>(
  compiled: CompiledPatternWithAction<T>[],
  value: string,
): { action: T; pattern: string } | undefined {
  let hit: { action: T; pattern: string } | undefined;
  for (const entry of compiled) {
    if (entry.regex.test(value)) {
      hit = { action: entry.action, pattern: entry.pattern };
    }
  }
  return hit;
}
