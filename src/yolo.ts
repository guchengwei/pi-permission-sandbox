/**
 * YOLO mode precedence model (pure, unit-testable — like resolver.ts).
 *
 * YOLO mode BYPASSES ALL permission checks: every tool_call short-circuits to
 * "allow" before path / bash / ask logic runs. Two activation sources, combined
 * by a session-only override:
 *
 *   CONFIG   : the top-level `yolo` boolean in the global and/or project
 *              config file. OR of the two tiers — EITHER being true starts the
 *              session (or hot-reloads it) into YOLO. A missing/undefined flag
 *              counts as false. Deliberately NOT part of the auto-generated
 *              default template or the fail-safe config.
 *
 *   OVERRIDE : an in-memory toggle set by the `/yolo` command. Session-only;
 *              never written to either config file. When non-null it ALWAYS
 *              wins over config (in both directions).
 *
 * Precedence (effective = override ?? configYolo):
 *
 *   override | configYolo | effective
 *   ---------+------------+----------
 *   null     | false      | false
 *   null     | true       | true
 *   true     | any        | true
 *   false    | any        | false
 *
 * A session starts with override=null, so effective equals configYolo.
 * Hot-reload recomputes configYolo live from disk; a non-null override is
 * untouched by reload and remains in effect until the session ends.
 */
import type { LoadedConfig } from "./config";

/**
 * OR of the two config tiers' `yolo` flags: global.yolo || project.yolo.
 * Either tier being true means the session starts in (or hot-reloads into)
 * YOLO mode. A missing/undefined flag counts as false; a null project config
 * (no project file) contributes false.
 */
export function configYolo(
  global: LoadedConfig,
  project: LoadedConfig | null,
): boolean {
  return global.config.yolo === true || project?.config.yolo === true;
}

/**
 * effective = override ?? configYolo. A non-null override ALWAYS wins over
 * config (in both directions); a null override falls through to config.
 */
export function effectiveYolo(
  override: boolean | null,
  cfgYolo: boolean,
): boolean {
  return override ?? cfgYolo;
}

/**
 * Compute the next override value when the user toggles `/yolo`.
 *
 * - No override yet (null): set it to the OPPOSITE of the config default, so
 *   the toggle always visibly changes behavior (turn YOLO on when config is
 *   off; turn it off when config already has it on).
 * - Override already set: flip it.
 */
export function nextOverride(
  override: boolean | null,
  cfgYolo: boolean,
): boolean {
  return override === null ? !cfgYolo : !override;
}
