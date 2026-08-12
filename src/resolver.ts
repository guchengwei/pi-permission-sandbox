/**
 * Path externality checks, action resolution, and ask execution.
 *
 * Two-tier resolution: a call is first evaluated against the PROJECT config;
 * if the project yields an EXPLICIT rule (matched pattern, per-tool field,
 * explicit bash/external default), that decision wins. Otherwise we fall
 * through to the GLOBAL config. See CombinedConfig in ./config.
 */
import { homedir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import {
  compilePatternMap,
  matchLastWins,
  type CompiledPatternWithAction,
} from "./matcher";
import {
  normalizeRule,
  type Action,
  type BashRules,
  type CombinedConfig,
  type LoadedConfig,
  type PathRules,
  type Rule,
} from "./config";

/** Minimal ctx shape this extension relies on (structural; framework-agnostic). */
export interface MinimalCtx {
  cwd?: string;
  hasUI: boolean;
  ui?: {
    confirm?: (title: string, message: string) => Promise<boolean>;
    notify?: (message: string, level: "info" | "warning" | "error") => void;
  };
}

/** True if absolute `target` equals `cwd` or lives inside it. */
export function isInside(target: string, cwd: string): boolean {
  if (target === cwd) return true;
  const prefix = cwd.endsWith(sep) ? cwd : cwd + sep;
  return target.startsWith(prefix);
}

/**
 * Expand common current-user home shorthands for path-bearing tools.
 * Tool inputs are not shell-expanded before this extension sees them.
 */
export function expandHomePath(rawPath: string): string {
  const home = process.env.HOME?.trim() || homedir();

  if (rawPath === "~" || rawPath === "$HOME" || rawPath === "${HOME}") {
    return home;
  }

  const prefixes = ["~/", "~\\", "$HOME/", "$HOME\\", "${HOME}/", "${HOME}\\"];
  for (const prefix of prefixes) {
    if (rawPath.startsWith(prefix)) {
      return resolve(home, rawPath.slice(prefix.length));
    }
  }

  return rawPath;
}

/** Resolve a path (relative or absolute) against cwd to an absolute form. */
export function resolvePath(rawPath: string, cwd: string): string {
  const expanded = expandHomePath(rawPath);
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

/** Path-bearing tools whose input.path we inspect. */
export const PATH_TOOLS = new Set(["read", "write", "edit", "find", "grep", "ls"]);

/**
 * A resolution result. `explicit` is true when the decision came from an
 * APPLICABLE rule in this config (matched pattern, per-tool field, or an
 * explicitly-declared external/bash default). It is false when this config
 * contributed no applicable rule (no config, no match, default undefined),
 * which signals the caller to fall through to the other tier.
 */
export interface Decision {
  action: Action;
  reason?: string;
  matched?: string;
  explicit: boolean;
}

/**
 * Resolve action for an EXTERNAL path-bearing tool call against a SINGLE
 * config tier. Sets `explicit` precisely (see Decision).
 *
 * A pattern rule matches if it matches ANY of `forms` (typically the raw
 * path form + the cwd-normalized absolute form). Across the whole rule set,
 * LAST-MATCH-WINS by declaration order.
 */
export function resolvePathAction(
  file: LoadedConfig,
  toolName: string,
  forms: string[],
): Decision {
  const ext = file.config.permission?.external;
  if (!ext) return { action: "ask", matched: "no-config", explicit: false };

  // 1) path patterns (last-match-wins across forms)
  if (ext.path) {
    const compiled = compilePatternMap<Rule>(ext.path as PathRules);
    let hit: CompiledPatternWithAction<Rule> | undefined;
    for (const entry of compiled) {
      if (forms.some((f) => entry.regex.test(f))) hit = entry;
    }
    if (hit) {
      const n = normalizeRule(hit.action);
      return {
        action: n.action,
        reason: n.reason,
        matched: `path:${hit.pattern}`,
        explicit: true,
      };
    }
  }

  // 2) per-tool field (read/write/edit/...)
  const perTool = (ext as Record<string, Rule | undefined>)[toolName];
  if (perTool !== undefined) {
    const n = normalizeRule(perTool);
    return { action: n.action, reason: n.reason, matched: `tool:${toolName}`, explicit: true };
  }

  // 3) explicitly-declared external.default
  if (ext.default !== undefined) {
    const n = normalizeRule(ext.default);
    return { action: n.action, reason: n.reason, matched: "external.default", explicit: true };
  }

  // 4) nothing applicable in this tier
  return { action: "ask", matched: "no-rule", explicit: false };
}

/** Resolve action for an EXTERNAL bash command against a SINGLE config tier. */
export function resolveBashAction(file: LoadedConfig, command: string): Decision {
  const ext = file.config.permission?.external;
  if (!ext) return { action: "ask", matched: "no-config", explicit: false };

  const bash = ext.bash as BashRules | undefined;
  if (bash) {
    const { default: _ignored, ...patterns } = bash;
    const compiled = compilePatternMap<Rule>(patterns as Record<string, Rule>);
    const hit = matchLastWins(compiled, command);
    if (hit) {
      const n = normalizeRule(hit.action);
      return { action: n.action, reason: n.reason, matched: `bash:${hit.pattern}`, explicit: true };
    }
    if (bash.default !== undefined) {
      const n = normalizeRule(bash.default);
      return { action: n.action, reason: n.reason, matched: "bash.default", explicit: true };
    }
  }

  if (ext.default !== undefined) {
    const n = normalizeRule(ext.default);
    return { action: n.action, reason: n.reason, matched: "external.default", explicit: true };
  }

  return { action: "ask", matched: "no-rule", explicit: false };
}

/**
 * Two-tier combination: the effective decision is the STRICTEST applicable
 * rule across both tiers. Strictness: deny > ask > allow. A project config
 * may tighten the global policy but can never loosen it; a tier with no
 * applicable rule contributes nothing.
 */
const STRICTNESS: Record<Action, number> = { deny: 2, ask: 1, allow: 0 };

function combineTiers(project: Decision | null, global: Decision): Decision {
  const applicable: Decision[] = [];
  if (project?.explicit) applicable.push(project);
  if (global.explicit) applicable.push(global);
  if (applicable.length === 0) {
    return { action: "ask", matched: "no-rule", explicit: false };
  }
  let strictest = applicable[0];
  for (const d of applicable) {
    if (STRICTNESS[d.action] > STRICTNESS[strictest.action]) strictest = d;
  }
  return strictest;
}

/** Two-tier path resolution: strictest applicable rule across tiers wins. */
export function resolvePathActionCombined(
  c: CombinedConfig,
  toolName: string,
  forms: string[],
): Decision {
  const project = c.project ? resolvePathAction(c.project, toolName, forms) : null;
  return combineTiers(project, resolvePathAction(c.global, toolName, forms));
}

/** Two-tier bash resolution: strictest applicable rule across tiers wins. */
export function resolveBashActionCombined(c: CombinedConfig, command: string): Decision {
  const project = c.project ? resolveBashAction(c.project, command) : null;
  return combineTiers(project, resolveBashAction(c.global, command));
}

/**
 * Regex for absolute path tokens in a bash command (`/...` or `C:\...`).
 * Hoisted to module scope; carries `lastIndex` state because of the `g` flag,
 * so callers MUST reset `ABS_PATH_RE.lastIndex = 0` before scanning
 * (see bashExternalPaths). The literal TAB in the negated class is redundant
 * with `\s` but preserved verbatim from the original implementation.
 */

/**
 * Home-relative path tokens expanded by bash/zsh before execution.
 * Leading quotes are accepted so `cat "$HOME/file"` is detected.
 */
const HOME_PATH_RE =
  /(?:^|[\s=;("'])((?:~|\$HOME(?![A-Za-z0-9_])|\$\{HOME\})(?:[\\/][^\t\s'"&|;<>]*)?)/g;

const ABS_PATH_RE =
  /(?:^|[\s=;("'])(\/[^	\s'"&|;<>]*|[A-Za-z]:[\\/][^	\s'"&|;<>]*)/g;

/** True if `command` contains a parent-dir (`..`) traversal segment. */
const PARENT_TRAVERSAL_RE = /(?:^|[\s;"'])\.\.[\\/]/;

/**
 * Extract the absolute path tokens (`/...` or `C:\...`) from a bash command
 * that resolve OUTSIDE `cwd`. Empty when the command touches nothing external
 * (or has no absolute paths at all). Hoisted regex state is reset on entry.
 */
export function bashExternalPaths(command: string, cwd: string): string[] {
  ABS_PATH_RE.lastIndex = 0;
  HOME_PATH_RE.lastIndex = 0;
  const paths = new Set<string>();

  const addIfExternal = (p: string) => {
    if (!isInside(p, cwd)) paths.add(p);
  };

  let m: RegExpExecArray | null;
  while ((m = ABS_PATH_RE.exec(command)) !== null) {
    addIfExternal(m[1]);
  }
  while ((m = HOME_PATH_RE.exec(command)) !== null) {
    addIfExternal(expandHomePath(m[1]));
  }
  return [...paths];
}

/** True if `command` references a parent-dir traversal (`../` or `..\`). */
export function hasParentTraversal(command: string): boolean {
  return PARENT_TRAVERSAL_RE.test(command);
}

/**
 * Quick scan of a bash command for path tokens that escape cwd.
 * Detects absolute paths, home shorthands, and parent-dir traversal (../).
 * Pure delegation to bashExternalPaths + hasParentTraversal (zero behavior
 * change from the original inline implementation).
 */
export function bashTouchesExternal(command: string, cwd: string): boolean {
  return bashExternalPaths(command, cwd).length > 0 || hasParentTraversal(command);
}

/** Run an ask prompt; FAIL-SAFE to deny when no UI is available. */
export async function runAsk(
  ctx: MinimalCtx,
  title: string,
  message: string,
): Promise<"allow" | "deny"> {
  if (!ctx.hasUI || !ctx.ui || typeof ctx.ui.confirm !== "function") {
    return "deny";
  }
  try {
    return (await ctx.ui.confirm(title, message)) ? "allow" : "deny";
  } catch {
    return "deny";
  }
}

export type ToolCallBlockResult = { block: true; reason?: string } | undefined;

/** Enforce a Decision: allow -> pass; deny -> block; ask -> prompt or fail-safe. */
export async function enforce(
  decision: Decision,
  ctx: MinimalCtx,
  toolName: string,
  detail: string,
): Promise<ToolCallBlockResult> {
  if (decision.action === "allow") return undefined;

  if (decision.action === "deny") {
    const reason =
      decision.reason ??
      `[pi-permission-sandbox] Blocked ${toolName}: ${detail}`;
    if (ctx.hasUI && ctx.ui?.notify) ctx.ui.notify(reason, "warning");
    return { block: true, reason };
  }

  // ask
  const result = await runAsk(ctx, `Allow ${toolName} (outside cwd)?`, detail);
  if (result === "allow") return undefined;
  const reason = `[pi-permission-sandbox] Blocked by user: ${toolName} ${detail}`;
  return { block: true, reason };
}
