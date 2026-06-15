/**
 * Configuration types, loading, and PI_CONFIG_DIR resolution for
 * pi-permission-sandbox. Supports TWO config tiers:
 *
 *   GLOBAL  : <PI_CONFIG_DIR>/agent/extensions/pi-permission-sandbox/config.json
 *             (PI_CONFIG_DIR defaults to ~/.pi; honors the env var.)
 *             Generated from the template on first run.
 *
 *   PROJECT : <cwd>/.pi-permission-sandbox/config.json
 *             (NOTE: `.pi-permission-sandbox`, NOT `.pi` — avoids pi trust-prompt
 *             entanglement. Chosen to be committable for team sharing.)
 *             NEVER auto-generated; loaded only if it exists.
 *
 * Design: NO code-side default rules are merged at runtime. On first run
 * the template (defaultConfigTemplate) is written to disk for the GLOBAL
 * config; after that ALL rules come from the file(s). Only an unrecoverable
 * GLOBAL read failure falls back to a minimal fail-safe (all ask).
 *
 * The PROJECT config is opt-in: a missing project file is the NORMAL case
 * (not an error) and means "use global entirely".
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type Action = "allow" | "deny" | "ask";

/** A deny may carry a human-readable reason. */
export interface DenyWithReason {
  action: "deny";
  reason?: string;
}

export type Rule = Action | DenyWithReason;

/** Normalize any Rule into a { action, reason? } pair. */
export function normalizeRule(rule: Rule): { action: Action; reason?: string } {
  if (typeof rule === "string") return { action: rule };
  return { action: rule.action, reason: rule.reason };
}

/** Bash rules: a `default` plus any number of command-pattern entries. */
export interface BashRules {
  default?: Rule;
  [pattern: string]: Rule | undefined;
}

/** Path rules: pattern -> action, applied to path-bearing tools. */
export interface PathRules {
  [pattern: string]: Rule;
}

export interface ExternalRules {
  /** Fallback action for any external op not matched by a more specific rule. */
  default?: Rule;
  /** Per-tool defaults for path-bearing tools (read/write/edit). */
  read?: Rule;
  write?: Rule;
  edit?: Rule;
  /** Bash command-pattern rules plus their default. */
  bash?: BashRules;
  /** Path-pattern rules applied to path-bearing tools. */
  path?: PathRules;
}

export interface PermissionConfig {
  external?: ExternalRules;
}

export interface SandboxConfig {
  $schema?: string;
  permission?: PermissionConfig;
  /** Optional: write a debug log under logs/. Default false. */
  debugLog?: boolean;
  /**
   * YOLO mode: bypass ALL permission checks (every tool_call short-circuits
   * to allow), including cwd-external ops and deny rules. Top-level so it is
   * evaluated per-file — global AND project may each declare it; the session
   * starts in YOLO if EITHER tier is true. Deliberately NOT part of
   * defaultConfigTemplate() or failSafeConfig(); flows through the existing
   * loaders with no loader changes.
   */
  yolo?: boolean;
}

/** Resolve the pi config dir (~/.pi by default; honors PI_CONFIG_DIR). */
export function piConfigDir(): string {
  const env = process.env.PI_CONFIG_DIR;
  if (env && env.trim()) return env;
  return join(homedir(), ".pi");
}

/** Path to the GLOBAL config file (formerly configFilePath). */
export function globalConfigPath(): string {
  return join(
    piConfigDir(),
    "agent",
    "extensions",
    "pi-permission-sandbox",
    "config.json",
  );
}

/** Path to the PROJECT config file for a given cwd. */
export function projectConfigPath(cwd: string): string {
  return join(cwd, ".pi-permission-sandbox", "config.json");
}

/**
 * Initial config file template. Written to disk on first run ONLY (global).
 * After generation, ALL rules come from the file — no code-side defaults
 * are merged in at runtime.
 *
 * Ordering note (last-match-wins): within each map, catch-all wildcards
 * come before the specific rules that should override them, e.g.
 * `"git *": "ask"` before `"git status": "allow"`.
 */
export function defaultConfigTemplate(): SandboxConfig {
  return {
    yolo: false,
    debugLog: false,
    permission: {
      external: {
        default: "ask",
        read: "ask",
        write: "deny",
        edit: "ask",
        bash: {
          default: "ask",
          "git *": "ask",
          "git status": "allow",
          "git diff": "allow",
          "git log": "allow",
          "git show": "allow",
          "git push": "deny",
          "git push *": "deny",
          "ls *": "allow",
          "cat *": "allow",
          "rm *": "deny",
        },
        path: {
          "*": "ask",
          "*.env": "deny",
          "*.env.*": "deny",
          "/tmp/*": "allow",
        },
      },
    },
  };
}

/**
 * Minimal fail-safe used ONLY when the GLOBAL config file cannot be read or
 * parsed (disk error, invalid JSON). This is error handling, NOT a rule
 * source for normal operation — normal operation always reads from disk.
 */
function failSafeConfig(): SandboxConfig {
  return { permission: { external: { default: "ask" } } };
}

export interface LoadedConfig {
  config: SandboxConfig;
  path: string;
  /** File was present and parseable on disk. */
  exists: boolean;
  /** We created the file this call (first run). */
  generated: boolean;
  mtimeMs: number;
}

/**
 * Load the GLOBAL config from disk. On first run, generate the file from the
 * template. Rules are NEVER merged with code-side defaults — what's in the
 * file is what's enforced. An unrecoverable read failure falls back to
 * fail-safe (all ask).
 */
export function loadGlobalConfig(): LoadedConfig {
  const path = globalConfigPath();

  // 1) First run: generate the file from the template.
  let generated = false;
  if (!existsSync(path)) {
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(
        path,
        JSON.stringify(defaultConfigTemplate(), null, 2) + "\n",
        "utf8",
      );
      generated = true;
    } catch {
      /* read-only fs etc. → fall through to fail-safe */
    }
  }

  // 2) Load whatever is now on disk — NO merging with code defaults.
  let exists = false;
  let mtimeMs = 0;
  let config: SandboxConfig;
  try {
    const st = statSync(path);
    exists = true;
    mtimeMs = st.mtimeMs;
    config = JSON.parse(readFileSync(path, "utf8")) as SandboxConfig;
  } catch {
    config = failSafeConfig();
  }
  return { config, path, exists, generated, mtimeMs };
}

/**
 * Load the PROJECT config for a given cwd. Returns null when no project
 * config file exists (the NORMAL case — not an error). A missing project
 * config means "use global entirely".
 *
 * The project file is NEVER auto-generated; it is opt-in (the user creates
 * it, often committing it for team sharing).
 */
export function loadProjectConfig(cwd: string): LoadedConfig | null {
  const path = projectConfigPath(cwd);
  try {
    const st = statSync(path);
    const config = JSON.parse(readFileSync(path, "utf8")) as SandboxConfig;
    return { config, path, exists: true, generated: false, mtimeMs: st.mtimeMs };
  } catch {
    // Missing or unreadable → no project config. This is normal, not fail-safe.
    return null;
  }
}

/** A combined view used by the two-tier resolvers. */
export interface CombinedConfig {
  global: LoadedConfig;
  project: LoadedConfig | null;
  cwd: string;
}

/** Backward-compat alias: loadGlobalConfig was previously named loadConfig. */
export { loadGlobalConfig as loadConfig };
