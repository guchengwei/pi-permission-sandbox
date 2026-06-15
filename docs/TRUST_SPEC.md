# Trusted Folders (`/permissions dir-*`) — Spec

Status: **Implemented** (`src/trust.ts`, wired into the `tool_call` handler in
`src/index.ts`; covered by `src/trust.test.ts`). The trusted-folder feature was
originally a standalone `/trust` command and has since been **merged into the
`/permissions` command as `dir-*` subcommands** (`dir-add` / `dir-off` /
`dir-remove` / `dir-clear`); `/trust` is deleted. See §11 for the merge record.
Scope: manage trusted folders via `/permissions dir-*` subcommands. A tool call whose target is **inside** a trusted folder is
auto-allowed — even when YOLO mode is OFF, and even if `deny` rules would
otherwise block it. Session-only, in-memory, never persisted. Mirrors the
existing `/yolo` override pattern.

This document is the design of record. Line numbers cite the tree as of this
spec; verify with `grep` before editing.

---

## 0. Design philosophy — "trusted = cwd-equivalent"

The sandbox already has one auto-allow region: the current working directory.
`isInside(abs, cwd)` in `src/resolver.ts` short-circuits to allow **before**
any resolver/deny/ask logic, so inside-cwd ops bypass even explicit `deny`
rules. The trusted-folder feature generalizes this to **additional, user-chosen
folders** for the session.

A trusted folder is treated as a *second cwd*: a path inside it is allowed
exactly as if it were inside cwd. That means:

- **`deny` rules are bypassed inside trusted folders.** This is deliberate and
  matches the user requirement ("auto-approved"). It is also consistent with
  how cwd already behaves. *Security note:* the user is responsible for which
  folders they trust — trusting a folder that contains secrets (`*.env`)
  disables `deny` protection there, just as cwd would. This is documented, not
  a bug.
- **YOLO still wins.** The YOLO short-circuit (`src/index.ts` line ~93) runs
  before the trust check, so when YOLO is on, trust is irrelevant.
- **Session-only.** The trusted set lives in the factory closure (a `Set`),
  GC'd on unload — exactly like `yoloOverride`. No file is ever written.

---

## 1. Command name & argument syntax

**Surface: `/permissions` `dir-*` subcommands.** The trusted-folder feature is
reached through `/permissions` (not a separate command). `/trust` was deleted
in the merge (see §11); `/yolo` remains standalone.

```
/permissions                 show summary (config + trusted folders + YOLO state)
/permissions dir-add <p>     add a folder to the trusted set (idempotent)
/permissions dir-off <p>     remove one folder from the trusted set (alias: dir-remove <p>)
/permissions dir-clear       remove ALL trusted folders
```

- `<path>` may be relative (resolved against the command's `ctx.cwd`) or
  absolute. It is canonicalized once at add-time (see §3) and stored as an
  absolute path.
- `args` arrives as a **string** per the confirmed `registerCommand` signature
  (`handler: (args: string, ctx) => Promise<void>` — see
  `node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:798`).
  The `/permissions` handler defensively coerces it (`typeof args === "string"
  ? args : ""`) and parses it.
- **Empty args or an unrecognized leading token → `summary`** (no implicit
  add). An add requires an explicit `dir-add`; a bare path like `/d` is treated
  as unknown and shows the summary rather than being added. This differs from
  the former `/trust` parser, which treated any unrecognized input as an add.
- After any subcommand (including `dir-clear`), the handler **always falls
  through to the summary**, so the user sees the resulting state.

**Parsing rules (pure function `parseDirSubcommand`, renamed from
`parseTrustCommand` — see §11):**

| input (trimmed)                 | op        | path     |
|---------------------------------|-----------|----------|
| `""` / unknown / bare path      | `summary` | —        |
| `dir-add <p>`                   | `add`     | `<p>`    |
| `dir-off <p>` / `dir-remove <p>`| `remove`  | `<p>`    |
| `dir-off` (no path)             | `remove`  | _undef_  |
| `dir-clear`                     | `clear`   | —        |

Keyword matching is case-insensitive on the **first whitespace-delimited token
only**, so a literal folder named `dir-additional` is parsed as `summary`, not
mistaken for `dir-add`. Bare `/permissions` shows the summary.

---

## 2. Where trusted-folder state lives

Closure-scoped inside the factory, mirroring `yoloOverride` (`src/index.ts:56`):

```ts
// inside `export default function (pi: ExtensionAPI) { ... }`
let trusted = new Set<string>(); // session-only; never persisted
```

- One factory invocation per extension load ⇒ one session ⇒ one `trusted` set.
  No module-global, no cross-session leakage.
- Cleared automatically on unload (closure GC). **No `session_shutdown` hook
  is needed** — `yoloOverride` has none either, for the same reason.
- Mutated only by the `/permissions dir-*` subcommands; read by the `tool_call` handler.

---

## 3. Path canonicalization (the only normalization layer)

`canonicalize(rawPath, cwd): string` — a pure helper in `src/trust.ts`:

1. `isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath)` — make absolute.
2. Strip a single trailing path separator (so `/a/b/` and `/a/b` dedup and
   display consistently; root `/` is left alone).
3. **No `realpathSync`.** Canonicalization is purely lexical. This is
   deliberate — see §7 (symlink parity with the cwd check).

This is applied at **add-time** (storing canonical absolute folders in the
set) and at **check-time** (canonicalizing the queried path before
`isInTrustedFolder`). Both sides use the same function ⇒ symmetric comparison.

---

> ⚠️ **§4–§9 are the ORIGINAL implementation plan, superseded by the as-built
> review (§10) and the `/trust` → `/permissions dir-*` merge (§11).** Retained
> for design rationale; where they conflict with §10/§11, **§10/§11 win**.
> Concretely: the shipped parser is `parseDirSubcommand` (not
> `parseTrustCommand`), `/trust` is **deleted** (not registered), and the
> command surface is `/permissions dir-add|dir-off|dir-clear` (see §11a).

## 4. Files to CREATE / MODIFY

### CREATE

| Path               | Purpose                                                                 |
|--------------------|-------------------------------------------------------------------------|
| `src/trust.ts`     | Pure helpers: `canonicalize`, `isInTrustedFolder`, `parseTrustCommand`. |
| `src/trust.test.ts`| Unit tests for the pure helpers + integration tests driving the factory.|

### MODIFY

| Path            | Change                                                                                         |
|-----------------|------------------------------------------------------------------------------------------------|
| `src/index.ts`  | Import trust helpers; add closure `trusted` set; insert trust checks in path & bash branches; register `/trust`; extend `/permissions` summary with trusted count. |
| `src/resolver.ts`| Extract `bashExternalPaths(command, cwd): string[]` and `hasParentTraversal(command): boolean` from the current `bashTouchesExternal` body; refactor `bashTouchesExternal` to call them (zero behavior change); export both. |
| `README.md`     | Add a `/trust` section (Chinese, matching existing `/yolo` docs).                              |

(`docs/TRUST_SPEC.md` — this file — is already created.)

---

## 5. Exact changes to the permission decision

### 5a. `src/index.ts` — `tool_call` handler

**Current path-tools branch (lines 95–103):**
```ts
if (PATH_TOOLS.has(toolName)) {
  const rawPath = typeof input.path === "string" ? input.path : "";
  if (!rawPath) return undefined;                       // no path -> allow
  const abs = resolvePath(rawPath, cwd);
  if (isInside(abs, cwd)) return undefined;             // inside cwd -> allow
  const decision = resolvePathActionCombined(combined, toolName, [rawPath, abs]);
  return enforce(decision, ctx, toolName, `path ${rawPath}`);
}
```
**Insert one line after the `isInside(abs, cwd)` check:**
```ts
  if (isInside(abs, cwd)) return undefined;
  if (isInTrustedFolder(trusted, canonicalize(abs, cwd))) return undefined; // [NEW] trusted -> allow
```

**Current bash branch (lines 105–113):**
```ts
if (toolName === "bash") {
  const command = typeof input.command === "string" ? input.command : "";
  if (!bashTouchesExternal(command, cwd)) {
    return undefined;                                   // operates within cwd -> allow
  }
  const decision = resolveBashActionCombined(combined, command);
  return enforce(decision, ctx, toolName, `\`${command}\``);
}
```
**Insert a trust short-circuit after the `bashTouchesExternal` gate:**
```ts
  if (!bashTouchesExternal(command, cwd)) return undefined;
  // [NEW] trust short-circuit: allow only if EVERY external absolute path is
  // inside a trusted folder AND there is no ambiguous `..` traversal.
  if (
    !hasParentTraversal(command) &&
    bashExternalPaths(command, cwd).every((p) => isInTrustedFolder(trusted, canonicalize(p, cwd)))
  ) {
    return undefined;
  }
  const decision = resolveBashActionCombined(combined, command);
```

> Cited locations are verified accurate as of this spec. `bashTouchesExternal`
> currently lives at `src/resolver.ts:173–183` (the `absRe` regex + the
> `../` test). Extracting `bashExternalPaths`/`hasParentTraversal` is a pure
> refactor of that one function.

### 5b. `src/index.ts` — new imports & closure state

```ts
import { canonicalize, isInTrustedFolder, parseTrustCommand } from "./trust";
// plus from resolver: add bashExternalPaths, hasParentTraversal to the import block
```
```ts
let yoloOverride: boolean | null = null;  // existing (line 56)
let trusted = new Set<string>();          // [NEW]
```

### 5c. `src/index.ts` — register `/trust` (mirror the `/yolo` block at lines 184–210)

Same try/catch + `registerCommand` shape, with `handler: (args: string, ctx) => Promise<void>`:

```ts
try {
  (pi as unknown as { registerCommand?: (name: string, def: {...}) => void })
    .registerCommand?.("trust", {
      description: "Manage trusted folders (auto-allowed this session, even with YOLO off)",
      handler: async (args: unknown, ctx) => {
        const argStr = typeof args === "string" ? args : "";
        const cwd = ctx.cwd ?? process.cwd();
        const { op, path } = parseTrustCommand(argStr);
        // dispatch: add -> trusted.add(canonicalize(path, cwd));
        //           remove -> trusted.delete(canonicalize(path, cwd));
        //           clear -> trusted.clear();
        //           list -> (fall through to summary)
        // then always notify the resulting list + YOLO state.
      },
    });
} catch { /* registerCommand unavailable -> skip */ }
```

### 5d. `src/index.ts` — extend `/permissions` summary

Append one line before the YOLO line (so the trusted state is visible from
`/permissions` too):
```ts
lines.push(`Trusted: ${trusted.size} folder${trusted.size===1?"":"s"}${
  trusted.size ? " — " + [...trusted].join(", ") : " (none)"}`);
```

---

## 6. Pure module `src/trust.ts`

```ts
/** Trusted-folder helpers (pure, unit-testable — like ./yolo.ts). */
import { isAbsolute, resolve, sep } from "node:path";

/**
 * Canonicalize a path for trusted-folder comparison: relative -> absolute,
 * trailing separator stripped. LEXICAL ONLY (no realpath) — see spec §7 for
 * why this must match the cwd check's behavior.
 */
export function canonicalize(rawPath: string, cwd: string): string {
  const abs = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
  if (abs.length > 1 && abs.endsWith(sep)) return abs.slice(0, -1);
  return abs;
}

/** True if absPath equals or lives inside ANY trusted folder. */
export function isInTrustedFolder(trusted: Iterable<string>, absPath: string): boolean {
  for (const folder of trusted) {
    if (absPath === folder) return true;
    const prefix = folder.endsWith(sep) ? folder : folder + sep;
    if (absPath.startsWith(prefix)) return true;
  }
  return false;
}

export type TrustOp = "add" | "list" | "clear" | "remove";
export interface TrustCommand { op: TrustOp; path?: string; }

/** Parse the raw args string of the /trust command (pure). */
export function parseTrustCommand(args: string): TrustCommand {
  const s = args.trim();
  if (s === "" || s === "list") return { op: "list" };
  if (s === "clear") return { op: "clear" };
  const lower = s.toLowerCase();
  if (lower === "off" || lower.startsWith("off ") || lower.startsWith("remove ")) {
    const path = s.slice(s.indexOf(" ") + 1).trim();
    return { op: "remove", path: path || undefined };
  }
  return { op: "add", path: s };
}
```

---

## 7. Edge cases & security

| # | Case | Resolution |
|---|------|------------|
| 1 | **Relative path arg** | Resolved against the command's `ctx.cwd` once, at add-time. Stored absolute. |
| 2 | **Subfolder of a trusted folder** | ALLOWED. `isInTrustedFolder` uses `isInside` prefix semantics, so any depth under a trusted folder is trusted. Matches "execute inside that folder." |
| 3 | **Trailing slash / dupes** | `canonicalize` strips trailing sep ⇒ `Set` dedups; `/trust /a/b` twice = one entry. |
| 4 | **`/trust off <path>`** | Canonicalizes the arg the same way; `Set.delete`. Removing a non-member = no-op. |
| 5 | **`/trust clear`** | `trusted.clear()`. |
| 6 | **Trusting cwd or an ancestor of cwd** | Harmless — those paths already allow via `isInside(abs, cwd)`. No special-casing. |
| 7 | **Symlinks** | **Lexical matching, no realpath.** A symlink inside a trusted folder pointing outside is treated as inside (auto-allowed). This is **identical to the existing cwd check**, which is also lexical — a symlink under cwd pointing to `/etc` is already allowed today. Consistency with cwd is the design goal; diverging would make trust *stricter* than cwd and confuse users. (If realpath parity is ever wanted for cwd *and* trust together, that's a separate, codebase-wide change.) |
| 8 | **`deny` rules inside trusted folders** | BYPASSED (trusted = cwd-equivalent). Documented; user's responsibility. See §0. |
| 9 | **YOLO interaction** | YOLO short-circuit (`index.ts:93`) runs first. YOLO on ⇒ trust irrelevant (all allowed). YOLO off ⇒ trust applies. No ordering conflict. |
| 10 | **Genuinely external folder** (not trusted) | Unchanged — falls through to `resolvePathActionCombined`/`resolveBashActionCombined` → enforce. |
| 11 | **Bash mixing trusted + untrusted paths** (`cp /trusted/x /etc/y`) | **BLOCKED.** Bash trust gate requires ALL external paths trusted; `/etc/y` isn't ⇒ falls to resolver. This is the safe choice (prevents exfiltration). |
| 12 | **Bash with `..` traversal and no absolute path** | **Not auto-allowed.** `hasParentTraversal` true ⇒ skip trust short-circuit ⇒ resolver decides. We can't reliably map a bare `../x` to a trusted folder, so we don't guess. |
| 13 | **Non-existent folder arg** | `canonicalize` is lexical (no fs), so it succeeds; stored as-is. Later matches work lexically. |
| 14 | **Session end / reload** | Closure GC ⇒ set vanishes. Reload recreates empty set. Mirrors `/yolo`. |
| 15 | **TOCTOU** | None: canonicalization is pure string ops (no `realpathSync`), so there's no fs race between add-time and check-time. |
| 16 | **`ctx.cwd` differing between `/trust` and `tool_call`** | Relative paths resolved once at add-time (against command cwd) ⇒ stored absolute ⇒ matches regardless of later cwd. Absolute paths unaffected. |
| 17 | **`find`/`grep`/`ls` input shape** | These are in `PATH_TOOLS`; if `input.path` is absent, existing code sets `rawPath=""` ⇒ allow (unchanged). Trust check only runs when a non-empty external path is present. |

---

## 8. Test plan

### 8a. `src/trust.test.ts` — pure helpers (no IO)

- **`canonicalize`**: relative→absolute against cwd; absolute kept; trailing
  sep stripped (`/a/b/` → `/a/b`); root `/` preserved; `.`/`..` resolution via
  `resolve`.
- **`isInTrustedFolder`**: empty set → false; exact match → true; direct child
  → true; deep descendant → true; sibling (`/a/b` vs `/a/c`) → false; prefix
  trap (`/a/bb` vs `/a/b`) → false (the `sep` guard); multiple folders (any).
- **`parseTrustCommand`**: every row of the table in §1, plus whitespace
  trimming, `off`/`remove` aliases, case-insensitive keyword, missing path
  after `off`.

### 8b. `src/trust.test.ts` — integration (drive the factory)

Reuse the `makeHarness` pattern from `src/yolo.test.ts` (isolated tmp
`PI_CONFIG_DIR`; fresh closure per `factory(pi)` ⇒ empty `trusted`).
Add a `trust(args)` driver that invokes the registered `/trust` handler.

| Case | Setup / Action | Expect |
|------|----------------|--------|
| T1 | config `external.default:"deny"`; `/trust /d`; `read /d/file` | allowed (undefined) |
| T2 | same; `read /d` (exact trusted root) | allowed |
| T3 | same; `read /d/sub/deep` | allowed (subfolder) |
| T4 | same; `read /etc/hosts` (not trusted) | blocked (`{block:true}`) |
| T5 | config `external.path:{"*":"deny"}`; `/trust /d`; `read /d/file` | allowed — proves trust bypasses `deny` (§0, case 8) |
| T6 | `/trust /d` then `/trust off /d`; `read /d/file` | blocked again |
| T7 | `/trust /d` `/trust /e` then `/trust off /d`; `read /e/file` | allowed (only /d removed) |
| T8 | `/trust /d` then `/trust clear`; `read /d/file` | blocked |
| T9 | `read /d/file` BEFORE any `/trust` | blocked (baseline) |
| T10 | YOLO on (`yolo:true`); no trust; `read /etc/hosts` | allowed (YOLO still wins; trust irrelevant) |
| T11 | config `deny`; `/trust /d`; bash `ls /d/x` | allowed (single trusted external path) |
| T12 | `/trust /d`; bash `cp /d/a /etc/b` | blocked (mixed trusted+untrusted ⇒ ALL fails, case 11) |
| T13 | `/trust /d`; bash `cat ../sibling` | blocked (parent traversal ⇒ no trust short-circuit, case 12) |
| T14 | `/trust /d` then bare `/trust` | notify lists `/d` |
| T15 | `/permissions` after `/trust /d` | summary line includes `Trusted: 1 folder — /d` |
| T16 | `/trust /d` then `/trust /d` (dup) | idempotent; list shows one entry |

### 8c. Extend `src/two-tier.test.ts` — resolver refactor parity

Add cases for the extracted helpers to lock the no-behavior-change guarantee:
- `bashExternalPaths("ls /etc/x", cwd)` → `["/etc/x"]` (and `[]` when in-cwd).
- `bashExternalPaths("cat /cwd/x", cwd)` → `[]`.
- `hasParentTraversal("cat ../x")` → true; `hasParentTraversal("ls /x")` → false.
- `bashTouchesExternal(...)` unchanged for the cases already implied.

### 8d. Type & existing-test regressions

- `npm run typecheck` (`tsc --noEmit`) must pass.
- `npm test` (`bun test`) must pass — existing 19 tests unaffected by the
  `bashTouchesExternal` refactor (verified by the parity cases above).

---

## 9. Open questions / deferred (non-blocking)

- **`getArgumentCompletions`**: the `RegisteredCommand` type supports optional
  path tab-completion (`types.d.ts:796`). Could offer filesystem completion for
  `/trust <TAB>`. Out of scope for v1; file as a follow-up.
- **Persisting trusted folders to the PROJECT config** (so a team can share a
  trusted set) is explicitly **out of scope** — the requirement is "for the
  current session, until turned off / cleared." A future `/trust` config field
  could reuse `SandboxConfig` if ever wanted.
- **Quoted paths with spaces** in `parseTrustCommand`: v1 treats the whole
  post-keyword remainder as one path (so `/trust /a b c` adds `/a/b/c` via
  `resolve`? No — `resolve(cwd, "/a b c")` → `/a b c` absolute). Acceptable.
  Robust shell-style tokenization is a follow-up.

---

## 10. Addendum — as-built verification (post-implementation review)

> 📌 **Snapshot from the first implementation review.** The “19/19, zero trust
> coverage” state below was the situation at that point; it has since been
> fully addressed — the suite now has **58 passing tests** (incl. T1–T29 for
> trust) and typecheck is clean. See §11 for the subsequent merge.

The feature is **implemented** in the working tree (uncommitted): `src/trust.ts`,
`src/index.ts`, `src/resolver.ts` (plus this doc). Verification as of review:

- `bun run typecheck` (`tsc --noEmit`): **PASS**.
- `bun test`: **19/19 PASS** — but these are ALL pre-existing tests
  (`two-tier.test.ts` + `yolo.test.ts`). **The trust feature has ZERO test
  coverage**: `src/trust.test.ts` does not exist, and `src/two-tier.test.ts` was
  NOT extended with `bashExternalPaths`/`hasParentTraversal` parity cases.
  `README.md` also has no `/trust` section. These are the implementation-phase
  gaps (see refined plan in §8 — it is still accurate and implementation-ready).

### 10a. `parseTrustCommand` diverged from §6 (and is better)

> ℹ️ **Superseded by §11b** — the parser was renamed to `parseDirSubcommand`
> (types `DirOp`/`DirSubcommand`) during the `/trust` → `/permissions` merge.
> The tokenization approach described below is **unchanged**; only the names
> and keyword surface (`dir-*`) changed.

§6's pseudocode used `lower.startsWith("off ")`. The shipped `src/trust.ts`
tokenizes on the first whitespace run and lowercases **only the head token**:

```ts
const spaceIdx = s.indexOf(" ");
const head = (spaceIdx === -1 ? s : s.slice(0, spaceIdx)).toLowerCase();
if (head === "off" || head === "remove") { ... }
```

This is strictly more correct: it treats arbitrary leading whitespace and
mixed case uniformly, and never misclassifies a folder literally named `off`
(a bare `/trust off` is still `remove`-no-path, but `/trust offsite` is `add`).
The §1 table remains accurate; §6's pseudocode is superseded by the file.

### 10b. ✅ RESOLVED — quoted external paths no longer bypass the bash trust gate

> **Resolution (applied):** the quote guard `!/"']/.test(command)` was added
> to the bash trust short-circuit in `src/index.ts`. A quoted command now
> always falls through to the resolver (deny/ask) instead of being
> auto-allowed, because `bashExternalPaths` cannot safely enumerate quoted
> paths. Covered by tests **T24** (double-quote), **T25** (single-quote),
> and **T26** (conservative: even all-trusted quoted commands fall through)
> in `src/trust.test.ts`. The analysis below is preserved as the design
> rationale; the "Recommended fix" code block is the one that shipped.

The bash trust short-circuit relies on `bashExternalPaths` to enumerate every
external absolute path so the `every(... trusted)` check can enforce "ALL
paths trusted" (§0 case 11). But `ABS_PATH_RE`'s leading char class is
`[\s=;(]` — it does **not** treat a quote as a path-start trigger. A
quoted external path is therefore **not enumerated**:

```
command: cp /trusted/x "/etc/y"
bashExternalPaths ⇒ ["/trusted/x"]          // "/etc/y" is MISSED
gate every(...)      ⇒ true (vacuously, only /trusted/x seen)
result               ⇒ AUTO-ALLOW  ← exfiltration into /etc/y succeeds
```

Empirically confirmed for both `"..."` and `'...'` (double- and
single-quoted). Single-quoted-only (`cp /trusted/x '/etc/y'`) bypasses too.

**This is trust-introduced, not merely pre-existing.** Without trust, the same
command still trips `bashTouchesExternal` via the *unquoted* `/trusted/x`, so
the baseline resolver (deny/ask) gates it. After `/permissions dir-add /trusted`, the trust
short-circuit runs first, sees an under-counted path list, and auto-allows —
so trust converts a previously-gated command into an auto-allowed one.

**Recommended fix (scoped, does not change baseline externality detection):**
add a quote-guard to the trust short-circuit so any quoted token disables the
trust auto-allow and falls through to the resolver:

```ts
if (
  !hasParentTraversal(command) &&
  !/["']/.test(command) &&                       // [NEW] quotes ⇒ can't trust-enumerate
  bashExternalPaths(command, cwd).every((p) => isInTrustedFolder(trusted, canonicalize(p, cwd)))
) {
  return undefined;
}
```

This closes the hole for the trust path without altering which commands the
*baseline* considers external (a broader change, tracked separately). A test
case for this must be added to the plan (see §8 addendum below).

**Alternative (broader):** tighten `ABS_PATH_RE`'s leading class to
`[\s=;("'(]` so quoted paths are enumerated everywhere. This also "fixes" the
baseline (quoted external paths would newly be gated) — a behavior change that
should be its own decision, not smuggled into the trust feature.

### 10c. §8 test-plan refinement

Add to §8b integration table (the §10b fix is **now applied**; these are
**T24/T25/T26** in `src/trust.test.ts`):

| Case | Setup / Action | Expect |
|------|----------------|--------|
| T24 | `/permissions dir-add /d`; bash `cp /d/a "/etc/b"` | **blocked** (quoted untrusted dest slips enumeration ⇒ quote-guard catches it) |
| T25 | `/permissions dir-add /d`; bash `cp /d/a '/etc/b'` | **blocked** (single-quote variant) |
| T26 | `/permissions dir-add /d` + `dir-add /e`; bash `cp /d/a "/e/b"` | **blocked** (conservative: even all-trusted quoted commands fall through to resolver) |

Add to §8a parser cases (now `parseDirSubcommand` per §11b; reflects the §10a tokenization):
- `/trust "OFF /d"` → `{op:"remove", path:"/d"}` (head-token lowercasing).
- `/trust offsite` → `{op:"add", path:"offsite"}` (not misread as bare `off`).
- `/trust   off   /d` (multi-space) → `{op:"remove", path:"/d"}`.

---

## 11. Addendum — `/trust` → `/permissions dir-*` merge (as-built)

The trusted-folder feature was **merged into the `/permissions` command** and
the standalone `/trust` command was **deleted** (not aliased). This section is
the record of that change; everything above is the original design and is
superseded ONLY where §11 says so. The security analysis (§7, §10b) is
**unchanged and still fully applies**.

### 11a. Command surface (final)

```
/permissions                 show summary (UNCHANGED: global + project + trusted + YOLO)
/permissions dir-add <path>  add a trusted folder
/permissions dir-off <path>  remove one trusted folder   (alias: dir-remove <path>)
/permissions dir-clear       remove ALL trusted folders
```

- Empty args / unknown args / bare path → **summary** (no implicit add).
- `dir-off` with no path → no-op + summary (mirrors the former `/trust off`).
- Any subcommand **always falls through to the summary** afterward.
- `/yolo` stays standalone (NOT merged). `/trust` is gone entirely.

### 11b. What changed in code

| File             | Change                                                                                         |
|------------------|------------------------------------------------------------------------------------------------|
| `src/trust.ts`   | `parseTrustCommand` → **`parseDirSubcommand`**; types `TrustOp`/`TrustCommand` → **`DirOp`/`DirSubcommand`**. New op vocabulary: `summary` (was `list`), `add`, `remove`, `clear`. Keywords: `dir-add` / `dir-off` / `dir-remove` / `dir-clear`. **`canonicalize` and `isInTrustedFolder` are byte-for-byte unchanged.** This supersedes the §6 pseudocode and the §10a note (which described the old parser's tokenization; the new parser keeps the same head-token-lowercasing approach). |
| `src/index.ts`   | The entire `registerCommand("trust", …)` try/catch block is **deleted**. The `/permissions` handler parses args with `parseDirSubcommand`, mutates the `trusted` Set (`add`/`delete`/`clear` via `canonicalize`) for add/remove/clear, then **always** runs the existing summary. This supersedes §5c (which described registering a separate `/trust`). |
| `src/trust.test.ts` | Parser unit tests renamed to `parseDirSubcommand` with `dir-*` keywords; harness `trust(args)` → `permissions(args)`; all T-cases drive `/permissions dir-add`/`dir-off`/`dir-clear`; **T18** now asserts `/permissions` + `/yolo` are registered **and `/trust` is NOT** (catches a leftover). All security tests (T19 prefix-trap; T24/T25/T26 quote-guard) still pass end-to-end through the new path. |
| `README.md`      | The `/trust` section became a `受信文件夹` section; the `/permissions` section now documents the `dir-*` subcommands. |

### 11c. What did NOT change (still load-bearing)

- **Closure state**: the `trusted` Set declaration and its session-only
  semantics (§2) are unchanged.
- **`tool_call` decision path** (§5a): the path-branch trust check
  (`isInTrustedFolder(trusted, canonicalize(abs, cwd))`) and the bash-branch
  trust short-circuit (the `.every(...)` ALL-paths gate) are unchanged.
- **The §10b quote guard** (`!/"']/.test(command)`) in the bash trust
  short-circuit is unchanged and remains the fix for the quoted-destination
  exfiltration hole. T24/T25/T26 still lock it in.
- **Canonicalization & matching semantics** (§3, §7): purely lexical,
  `realpathSync`-free, prefix-with-separator — unchanged.
- **Two-tier config resolution** in `src/resolver.ts` — untouched.
