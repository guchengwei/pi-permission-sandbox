# YOLO Mode — Implementation Spec

Status: **Design / spec (not yet implemented).**
Scope: add a "YOLO mode" that, when on, bypasses ALL permission checks so every `tool_call` is allowed. Two activation paths: config file (`"yolo": true`) and a `/yolo` slash command (in-memory toggle, session-only).

---

## 1. Config schema (`src/config.ts`)

Add an optional **top-level** field to `SandboxConfig` (NOT inside `permission`):

```ts
export interface SandboxConfig {
  $schema?: string;
  permission?: PermissionConfig;
  debugLog?: boolean;
  /** YOLO: when true, ALL permission checks are bypassed for this config tier. */
  yolo?: boolean;
}
```

- Default `false` (field absent ⇒ not YOLO).
- Evaluated **per config file**: both the GLOBAL file and the PROJECT file may independently declare `"yolo": true`.
- Do **not** add it to `defaultConfigTemplate()` — the generated file must keep YOLO off by default. Do **not** add it to `failSafeConfig()` either.

No change to `loadGlobalConfig` / `loadProjectConfig` — they already return the parsed `SandboxConfig`, so `config.yolo` is available with zero loader changes.

---

## 2. Precedence & effective-state model (new pure helpers — recommend `src/yolo.ts`)

To keep the logic unit-testable (mirroring how `resolver.ts` exports pure functions tested by `two-tier.test.ts`), extract three **pure** functions. The factory closure wires them to its mutable state.

```ts
// src/yolo.ts
import type { LoadedConfig } from "./config";

/** Config-derived YOLO: ON if EITHER tier declares yolo:true. */
export function configYolo(global: LoadedConfig, project: LoadedConfig | null): boolean {
  return Boolean(global.config?.yolo) || Boolean(project?.config?.yolo);
}

/**
 * Effective YOLO state.
 *  - override === null  => use config default (configYolo)
 *  - override !== null  => override wins (true or false)
 */
export function effectiveYolo(override: boolean | null, cfgYolo: boolean): boolean {
  return override ?? cfgYolo;
}

/**
 * Apply a /yolo toggle to the override flag.
 *  - First toggle (override === null): flip FROM the config default.
 *  - Subsequent toggles: flip the current override.
 * Returns the new override value (never null).
 */
export function nextOverride(override: boolean | null, cfgYolo: boolean): boolean {
  return override === null ? !cfgYolo : !override;
}
```

**Semantics (definitive):**

| `override` (in-memory) | `configYolo` (global‖project) | effective YOLO |
| ---------------------- | ----------------------------- | -------------- |
| `null` (not toggled)   | false                         | **false**      |
| `null`                 | true                          | **true**       |
| `true`                 | any                           | **true**       |
| `false`                | any                           | **false**      |

- **Session start**: `override = null` → effective = `configYolo(global, project)`.
- **`/yolo`**: `override = nextOverride(override, configYolo(global, project))`; effective then follows the new override.
- **Hot-reload**: when `global` is replaced on mtime change, `configYolo` is recomputed live; if `override === null` the effective state tracks the file. A non-null `override` is untouched by reload (it is the user's explicit session choice).
- `/yolo` is **session-only**: it mutates the in-memory `override` only and never writes either config file.

---

## 3. Factory closure state (`src/index.ts`)

Alongside the existing `let global: LoadedConfig = loadGlobalConfig();`, add the in-memory override:

```ts
let global: LoadedConfig = loadGlobalConfig();
let yoloOverride: boolean | null = null; // null = "use config default"
```

Define an in-closure helper that reads current state (closes over `global` + `yoloOverride`):

```ts
function effectiveYoloNow(project: LoadedConfig | null): boolean {
  return effectiveYolo(yoloOverride, configYolo(global, project));
}
```

(`effectiveYolo` / `configYolo` imported from `./yolo`.)

---

## 4. `tool_call` short-circuit (`src/index.ts`)

Insert **immediately after** `const project = loadProjectConfig(cwd);` (i.e. before `const combined = …` and before any `PATH_TOOLS` / `bash` branch — before all path/bash resolution):

```ts
pi.on("tool_call", async (event, ctx) => {
  const cwd = ctx.cwd ?? process.cwd();
  const toolName = event.toolName as string;
  const input = (event.input ?? {}) as Record<string, unknown>;
  const project = loadProjectConfig(cwd);

  // >>> YOLO: bypass every check. <<<
  if (effectiveYoloNow(project)) return undefined;

  const combined = { global, project, cwd };
  // …existing PATH_TOOLS / bash / fallback branches unchanged…
});
```

- `return undefined` == allow (no `{ block: true }`). This is the whole point: no rule consultation, no `enforce`, no ask prompt.
- Rationale for placement after the project load rather than before it: `project.yolo` is a valid YOLO source (§1/§2), so we need the project tier to compute the effective state. The one-stat project load is already the established per-call pattern and is cheap. **Optional micro-optimization** (not required): if `Boolean(global.config?.yolo)` is already true, return `undefined` before the stat — but keep the post-load `effectiveYoloNow(project)` check as the source of truth so `project.yolo` and the override still work.

---

## 5. `session_start` warning (`src/index.ts`)

In the existing `pi.on("session_start", …)` handler, after the current `generated`/`exists` notifies, compute the start-time effective state and warn when ON:

```ts
pi.on("session_start", (_event, ctx) => {
  if (!ctx.hasUI) return;
  // …existing generated / exists notifies…
  const project = loadProjectConfig(ctx.cwd ?? process.cwd());
  if (effectiveYoloNow(project)) {
    ctx.ui.notify(
      "YOLO mode ON — all permission checks bypassed.",
      "warning",
    );
  }
});
```

(At session start `yoloOverride === null`, so `effectiveYoloNow` == `configYolo(global, project)` — exactly requirement #2's start rule.)

---

## 6. `/yolo` command (`src/index.ts`)

Register alongside `/permissions` using the **same** structural-cast + `try/catch` pattern (pi version-tolerant):

```ts
try {
  (pi as unknown as {
    registerCommand?: (
      name: string,
      def: {
        description: string;
        handler: (args: unknown, ctx: MinimalCtx) => Promise<void>;
      },
    ) => void;
  }).registerCommand?.("yolo", {
    description: "Toggle YOLO mode (bypass ALL permission checks) for this session",
    handler: async (_args, ctx) => {
      const cwd = ctx.cwd ?? process.cwd();
      const project = loadProjectConfig(cwd);
      const cfg = configYolo(global, project);
      yoloOverride = nextOverride(yoloOverride, cfg);
      const on = yoloOverride; // effective === override once set
      if (on) {
        ctx.ui?.notify?.(
          "YOLO mode ON — ALL permission checks bypassed for this session. (config file not modified)",
          "warning",
        );
      } else {
        ctx.ui?.notify?.(
          "YOLO mode OFF — normal permission gating restored.",
          "info",
        );
      }
    },
  });
} catch {
  /* registerCommand unavailable in this pi version -> skip */
}
```

Behavior summary:
- First invocation: `yoloOverride` goes `null → !configYolo`.
- Subsequent invocations: flips `yoloOverride`.
- Always reports the **new effective** state; level is `warning` when turning ON, `info` when turning OFF.
- Returns nothing. Does **not** touch either config file.

---

## 7. `/permissions` summary includes YOLO (`src/index.ts`)

In the existing `/permissions` handler, after building the global/project summary lines, append one line showing the current effective YOLO state. Since the handler already loads `project` via `loadProjectConfig(cwd)`, reuse it:

```ts
lines.push(`YOLO: ${effectiveYoloNow(project) ? "ON (checks bypassed)" : "off"}`);
```

Place it as the final line of the `lines` array, just before `ctx.ui?.notify?.(lines.join("\n"), "info");`.

---

## 8. JSON Schema (`schemas/permissions.schema.json`)

Add `yolo` to the top-level `properties` (sibling of `permission` / `debugLog`):

```jsonc
"properties": {
  "$schema": { "type": "string" },
  "debugLog": { "type": "boolean", "default": false },
  "yolo": { "type": "boolean", "default": false,
            "description": "YOLO mode: bypass ALL permission checks for this config tier." },
  "permission": { … }
}
```

The top-level object already has `"additionalProperties": false`, so adding the property is required for config files using the schema to validate once they set `"yolo": true`.

Also add a one-line example to `config/config.example.json` (commented-out style is not valid JSON; instead show it disabled):

```jsonc
{
  "$schema": "../schemas/permissions.schema.json",
  "debugLog": false,
  "yolo": false,
  "permission": { … }
}
```

---

## 9. README (`README.md`)

Add a new top-level section `## YOLO 模式` (Chinese, matching the rest of the doc). Cover:

- **What it does**: when ON, every `tool_call` is allowed — cwd checks, path/bash rules, and `ask` prompts are all skipped.
- **Two ways to activate**:
  1. Config file — add top-level `"yolo": true` to either the GLOBAL config (`<PI_CONFIG_DIR>/agent/extensions/pi-permission-sandbox/config.json`) or the PROJECT config (`<cwd>/.pi-permission-sandbox/config.json`). If **either** declares it, the session **starts** in YOLO mode.
  2. `/yolo` slash command — toggles YOLO at runtime, takes effect immediately, and is **session-only** (the config file is NOT modified; the toggle is lost when the session ends).
- **Precedence** (match the §2 table in prose): once `/yolo` is used, the in-memory override decides the effective state and overrides whatever the config files say, in either direction, until toggled again or the session ends. Before any `/yolo`, effective state = `global.yolo || project.yolo`.
- **Security implication** (call out prominently): YOLO disables the entire permission gate, including the fail-safe `ask → deny` behavior in headless/non-UI runs. Use only in throwaway/trusted environments. Prefer per-rule `allow` over YOLO whenever possible.
- Cross-link to `/permissions` (it now reports the YOLO state).

---

## 10. Tests (`src/yolo.test.ts`, new file — follow `two-tier.test.ts` conventions)

Use `bun:test`, build `LoadedConfig` in memory via the same `loaded(cfg, tag)` helper pattern, no real file IO for the pure-function tests.

**(a) Config `yolo:true` → handler allows everything without consulting rules.**
- Build a `combined`-style fixture where rules would otherwise `deny` (e.g. `external.default: "deny"`, `path."*": "deny"`). Assert `effectiveYolo(null, configYolo(globalYoloTrue, null)) === true`. (Integration assertion that the handler short-circuits is covered by (b)/(c) via the pure helpers; a full factory test is optional and requires mocking `ExtensionAPI`.)

**(b) `/yolo` toggles in-memory and flips behavior live.**
- `nextOverride(null, false) === true` (first toggle from default-off → ON).
- `nextOverride(true, false) === false` (toggle again → OFF).
- `nextOverride(false, false) === true`.

**(c) Precedence: in-memory override beats config.**
- `effectiveYolo(true, false) === true` (override ON forces ON even when config is off).
- `effectiveYolo(false, true) === false` (override OFF forces OFF even when config is on).
- `effectiveYolo(null, true) === true` and `effectiveYolo(null, false) === false` (no override ⇒ config decides).

**(d) `yolo:false` (default) → normal gating intact.**
- `configYolo(globalNoYolo, projectNull) === false`.
- `effectiveYolo(null, false) === false` ⇒ existing resolver/enforce path runs unchanged (covered by the existing `two-tier.test.ts` suite; add one assertion that `configYolo` is false for a default-template config so YOLO never accidentally engages).

**Extra (recommended):**
- `configYolo` OR semantics: global-only-true ⇒ true; project-only-true ⇒ true; both false ⇒ false; both absent (`yolo` field missing) ⇒ false.

---

## 11. Files touched (checklist)

| File | Change |
| --- | --- |
| `src/yolo.ts` | **NEW** — pure `configYolo`, `effectiveYolo`, `nextOverride`. |
| `src/config.ts` | Add `yolo?: boolean` to `SandboxConfig`. |
| `src/index.ts` | Closure `yoloOverride` + `effectiveYoloNow`; tool_call short-circuit; session_start warning; `/yolo` command; `/permissions` YOLO line. |
| `schemas/permissions.schema.json` | Add top-level `yolo` property. |
| `config/config.example.json` | Add `"yolo": false`. |
| `src/yolo.test.ts` | **NEW** — tests (a)–(d) + OR semantics. |
| `README.md` | New `## YOLO 模式` section. |

No changes to `src/resolver.ts` or `src/matcher.ts`.

---

## 12. Out of scope / non-goals

- Persisting the `/yolo` toggle to disk (explicitly forbidden by the requirement).
- Per-tool or per-path YOLO granularity (YOLO is all-or-nothing by design).
- A `yolo` field nested under `permission` (rejected: it is a top-level switch).
- Changing the hot-reload mechanism (it already re-reads `global`, which is all YOLO needs).
