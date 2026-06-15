/**
 * Trusted-folder helpers (pure, unit-testable — like ./yolo.ts).
 *
 * Trusted folders are now managed as SUBCOMMANDS of the `/permissions`
 * command (`dir-add` / `dir-off` / `dir-remove` / `dir-clear`). A tool call
 * whose target is INSIDE a trusted folder is auto-allowed — even when YOLO
 * mode is OFF, and even if `deny` rules would otherwise block it. A trusted
 * folder is treated as a second cwd: `isInTrustedFolder` mirrors the lexical
 * prefix logic of `isInside` in ./resolver.ts.
 *
 * Canonicalization is PURELY LEXICAL (no `realpathSync`): it matches the
 * existing cwd check, which is also lexical. Diverging would make trust
 * stricter than cwd and confuse users. It also eliminates any TOCTOU window
 * between add-time and check-time (no fs race).
 *
 * Session-only: the trusted Set lives in the factory closure (GC'd on unload),
 * exactly like `yoloOverride`. No file is ever written.
 */
import { isAbsolute, resolve, sep } from "node:path";

/**
 * Canonicalize a path for trusted-folder comparison: relative -> absolute
 * (against `cwd`), and a single trailing path separator stripped (so `/a/b/`
 * and `/a/b` dedup and display consistently; root `/` is left alone).
 * LEXICAL ONLY (no realpath) — see module doc for why.
 */
export function canonicalize(rawPath: string, cwd: string): string {
  const abs = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
  if (abs.length > 1 && abs.endsWith(sep)) return abs.slice(0, -1);
  return abs;
}

/**
 * True if `absPath` equals or lives inside ANY trusted folder. Uses the same
 * prefix-with-separator logic as `isInside` (./resolver.ts) so a trusted
 * folder `/a/b` matches `/a/b` and `/a/b/...` but NOT the sibling `/a/bb`.
 */
export function isInTrustedFolder(
  trusted: Iterable<string>,
  absPath: string,
): boolean {
  for (const folder of trusted) {
    if (absPath === folder) return true;
    const prefix = folder.endsWith(sep) ? folder : folder + sep;
    if (absPath.startsWith(prefix)) return true;
  }
  return false;
}

export type DirOp = "summary" | "add" | "remove" | "clear";
export interface DirSubcommand {
  op: DirOp;
  path?: string;
}

/**
 * Parse the raw args string of the `/permissions` command's trusted-folder
 * subcommands (pure).
 *
 *   ""                         -> summary
 *   "dir-add <path>"           -> add <path>
 *   "dir-off <path>"           -> remove <path>     ("dir-remove <path>" is an alias)
 *   "dir-off"                  -> remove (path undefined; handler treats as no-op + summary)
 *   "dir-clear"                -> clear
 *   <anything else / unknown>  -> summary
 *
 * Keyword matching (`dir-add` / `dir-off` / `dir-remove` / `dir-clear`) is
 * case-insensitive on the FIRST whitespace-delimited token only, so a literal
 * folder named `dir-additional` is added, not mistaken for a `dir-add`.
 * Unrecognized leading tokens — including a bare path like `/d` — fall through
 * to `summary` rather than being implicitly added; an add requires an explicit
 * `dir-add`.
 */
export function parseDirSubcommand(args: string): DirSubcommand {
  const s = args.trim();
  if (s === "") return { op: "summary" };

  const spaceIdx = s.indexOf(" ");
  const head = (spaceIdx === -1 ? s : s.slice(0, spaceIdx)).toLowerCase();
  const rest = spaceIdx === -1 ? "" : s.slice(spaceIdx + 1).trim();

  if (head === "dir-add") return { op: "add", path: rest || undefined };
  if (head === "dir-off" || head === "dir-remove") {
    return { op: "remove", path: rest || undefined };
  }
  if (head === "dir-clear") return { op: "clear" };
  return { op: "summary" };
}
