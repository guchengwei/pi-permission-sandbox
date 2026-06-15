/**
 * pi-permission-sandbox
 *
 * Permission extension for the Pi coding agent.
 *   - Inside the current working directory (ctx.cwd): every action is ALLOWED.
 *   - Outside the working directory: configurable allow / deny / ask per tool
 *     and per path/command pattern. See README.md and config/config.example.json.
 *
 * TWO config tiers (precedence: PROJECT explicit rule wins; else GLOBAL):
 *   GLOBAL  : <PI_CONFIG_DIR>/agent/extensions/pi-permission-sandbox/config.json
 *             (defaults to ~/.pi; honors the PI_CONFIG_DIR env var)
 *             On first run, a default config file is generated there.
 *   PROJECT : <cwd>/.pi-permission-sandbox/config.json
 *             Opt-in; never auto-generated; committable for team sharing.
 *
 * Load locally:   pi -e ./src/index.ts
 * Install:        pi install ./
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  loadGlobalConfig,
  loadProjectConfig,
  type LoadedConfig,
  type Rule,
} from "./config";
import { configYolo, effectiveYolo, nextOverride } from "./yolo";
import {
  PATH_TOOLS,
  bashExternalPaths,
  bashTouchesExternal,
  enforce,
  hasParentTraversal,
  isInside,
  resolveBashActionCombined,
  resolvePath,
  resolvePathActionCombined,
  type MinimalCtx,
} from "./resolver";
import { canonicalize, isInTrustedFolder, parseTrustCommand } from "./trust";

export default function (pi: ExtensionAPI) {
  // GLOBAL config is loaded once at factory startup and hot-reloaded via
  // mtime polling (cross-platform; avoids fs.watch quirks).
  let global: LoadedConfig = loadGlobalConfig();
  const RELOAD_INTERVAL_MS = 2000;
  const timer = setInterval(() => {
    try {
      const fresh = loadGlobalConfig();
      if (fresh.mtimeMs !== global.mtimeMs) global = fresh;
    } catch {
      /* ignore transient read failures */
    }
  }, RELOAD_INTERVAL_MS);
  timer.unref?.();

  // YOLO session-only override (null = follow config). A non-null override
  // ALWAYS wins over config in both directions. Set only by the /yolo command;
  // never persisted to either config file.
  let yoloOverride: boolean | null = null;
  // Trusted folders: session-only Set of canonical absolute paths added via the
  // /trust command. A tool call whose target is inside one is auto-allowed —
  // even with YOLO off and even if `deny` rules would block it (cwd-equivalent).
  // Never persisted; GC'd on unload, exactly like yoloOverride. (const: the
  // binding is never reassigned, only mutated via add/delete/clear.)
  const trusted = new Set<string>();
  /** Effective YOLO for the current call: override ?? configYolo(global, project). */
  const effectiveYoloNow = (project: LoadedConfig | null): boolean =>
    effectiveYolo(yoloOverride, configYolo(global, project));

  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI) return;
    if (global.generated) {
      ctx.ui.notify(
        `pi-permission-sandbox: generated default config at ${global.path}. Edit it to customize rules.`,
        "info",
      );
    } else if (!global.exists) {
      ctx.ui.notify(
        `pi-permission-sandbox: could not read config at ${global.path}; using fail-safe (all ask).`,
        "warning",
      );
    }
    if (effectiveYoloNow(loadProjectConfig(ctx.cwd))) {
      ctx.ui.notify(
        "YOLO mode ON — all permission checks bypassed.",
        "warning",
      );
    }
  });

  pi.on("tool_call", async (event, ctx) => {
    const cwd: string = ctx.cwd ?? process.cwd();
    const toolName: string = event.toolName as string;
    const input = (event.input ?? {}) as Record<string, unknown>;

    // PROJECT config is loaded FRESH per call (one stat — cheap) so edits take
    // effect immediately without restart. null when no project file exists.
    const project = loadProjectConfig(cwd);
    // YOLO: bypass ALL permission checks for this call (allow) before any
    // path / bash / ask logic runs.
    if (effectiveYoloNow(project)) return undefined;
    const combined = { global, project, cwd };

    // ---- Path-bearing tools: read/write/edit/find/grep/ls ----
    if (PATH_TOOLS.has(toolName)) {
      const rawPath = typeof input.path === "string" ? input.path : "";
      if (!rawPath) return undefined; // no path -> in-cwd semantics -> allow
      const abs = resolvePath(rawPath, cwd);
      if (isInside(abs, cwd)) return undefined; // inside cwd -> allow
      // Trusted folder (session-only, cwd-equivalent) -> allow, bypassing deny/ask.
      if (isInTrustedFolder(trusted, canonicalize(abs, cwd))) return undefined;
      const decision = resolvePathActionCombined(combined, toolName, [rawPath, abs]);
      return enforce(decision, ctx, toolName, `path ${rawPath}`);
    }

    // ---- bash ----
    if (toolName === "bash") {
      const command = typeof input.command === "string" ? input.command : "";
      if (!bashTouchesExternal(command, cwd)) {
        return undefined; // operates within cwd -> allow
      }
      // Trust short-circuit: allow only if there is no ambiguous `..`
      // traversal, the command contains NO quotes, AND EVERY external
      // absolute path is inside a trusted folder.
      // - Requiring ALL (not ANY) blocks exfiltration like `cp /trusted/x /etc/y`.
      // - The quote guard (`!["']`) closes TRUST_SPEC §10b: ABS_PATH_RE's
      //   leading char class `[\s=;(]` does not treat a quote as a path-start,
      //   so a quoted destination like `"/etc/y"` is invisible to
      //   bashExternalPaths and would otherwise make the `.every` vacuously
      //   true (auto-allowing exfiltration). When quotes are present we can't
      //   safely enumerate paths, so we refuse to auto-allow and fall through
      //   to the resolver. Conservative: only ever makes trust LESS permissive.
      if (
        !hasParentTraversal(command) &&
        !/["']/.test(command) &&
        bashExternalPaths(command, cwd).every((p) =>
          isInTrustedFolder(trusted, canonicalize(p, cwd)),
        )
      ) {
        return undefined;
      }
      const decision = resolveBashActionCombined(combined, command);
      return enforce(decision, ctx, toolName, `\`${command}\``);
    }

    // ---- Non-filesystem tools (mcp/skill/...) -> in-scope -> allow ----
    return undefined;
  });

  // /permissions command (best-effort; signature varies across pi versions).
  try {
    (pi as unknown as {
      registerCommand?: (
        name: string,
        def: {
          description: string;
          handler: (args: unknown, ctx: MinimalCtx) => Promise<void>;
        },
      ) => void;
    }).registerCommand?.("permissions", {
      description: "Show pi-permission-sandbox config summary (global + project)",
      handler: async (_args, ctx) => {
        const lines: string[] = [];
        // Global summary
        const gext = global.config.permission?.external;
        lines.push(
          `Global: ${global.path} (${global.exists ? "loaded" : "defaults"})`,
        );
        if (gext) {
          lines.push(
            `  default=${fmt(gext.default)} read=${fmt(gext.read)} write=${fmt(
              gext.write,
            )} edit=${fmt(gext.edit)}`,
          );
          lines.push(
            `  bash patterns=${
              gext.bash ? Object.keys(gext.bash).length : 0
            }, path patterns=${gext.path ? Object.keys(gext.path).length : 0}`,
          );
        }
        // Project summary
        const cwd: string = ctx.cwd ?? process.cwd();
        const project = loadProjectConfig(cwd);
        if (!project) {
          lines.push(`Project: none (using global only)`);
        } else {
          const pext = project.config.permission?.external;
          lines.push(`Project: ${project.path}`);
          if (pext) {
            lines.push(
              `  default=${fmt(pext.default)} read=${fmt(pext.read)} write=${fmt(
                pext.write,
              )} edit=${fmt(pext.edit)}`,
            );
            lines.push(
              `  bash patterns=${
                pext.bash ? Object.keys(pext.bash).length : 0
              }, path patterns=${pext.path ? Object.keys(pext.path).length : 0}`,
            );
            lines.push(`  (explicit project rules override global)`);
          }
        }
        // Trusted folders + YOLO state (final lines).
        lines.push(
          `Trusted: ${trusted.size} folder${trusted.size === 1 ? "" : "s"}${trusted.size ? " — " + [...trusted].join(", ") : " (none)"}`,
        );
        lines.push(
          `YOLO: ${effectiveYoloNow(project) ? "ON (checks bypassed)" : "off"} (config: ${configYolo(global, project)}, override: ${yoloOverride === null ? "unset" : yoloOverride ? "on" : "off"})`,
        );
        ctx.ui?.notify?.(lines.join("\n"), "info");
      },
    });
  } catch {
    /* registerCommand unavailable in this pi version -> skip */
  }

  // /yolo command (best-effort; signature varies across pi versions).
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
      description:
        "Toggle YOLO mode (bypass ALL permission checks) for this session",
      handler: async (_args, ctx) => {
        const cwd: string = ctx.cwd ?? process.cwd();
        const project = loadProjectConfig(cwd);
        const cfgDefault = configYolo(global, project);
        yoloOverride = nextOverride(yoloOverride, cfgDefault);
        const nowOn = effectiveYolo(yoloOverride, cfgDefault);
        ctx.ui?.notify?.(
          nowOn
            ? "YOLO mode ON — all permission checks bypassed."
            : "YOLO mode OFF — permission checks restored.",
          nowOn ? "warning" : "info",
        );
      },
    });
  } catch {
    /* registerCommand unavailable in this pi version -> skip */
  }

  // /trust command (best-effort; signature varies across pi versions).
  try {
    (pi as unknown as {
      registerCommand?: (
        name: string,
        def: {
          description: string;
          handler: (args: unknown, ctx: MinimalCtx) => Promise<void>;
        },
      ) => void;
    }).registerCommand?.("trust", {
      description:
        "Manage trusted folders (auto-allowed this session, even with YOLO off)",
      handler: async (args, ctx) => {
        const argStr = typeof args === "string" ? args : "";
        const cwd: string = ctx.cwd ?? process.cwd();
        const { op, path } = parseTrustCommand(argStr);

        if (op === "add" && path) {
          trusted.add(canonicalize(path, cwd));
        } else if (op === "remove" && path) {
          trusted.delete(canonicalize(path, cwd));
        } else if (op === "clear") {
          trusted.clear();
        }
        // list / remove-without-path -> no mutation; fall through to summary.

        const project = loadProjectConfig(cwd);
        const yoloOn = effectiveYoloNow(project);
        const count = trusted.size;
        const folders = count ? [...trusted].join(", ") : "(none)";
        const yoloNote = yoloOn
          ? " (YOLO is ON — trust is moot; all checks bypassed)"
          : "";
        ctx.ui?.notify?.(
          `Trusted folder${count === 1 ? "" : "s"}: ${count} — ${folders}${yoloNote}`,
          yoloOn ? "warning" : "info",
        );
      },
    });
  } catch {
    /* registerCommand unavailable in this pi version -> skip */
  }
}

/** Format a Rule for the /permissions summary. */
function fmt(r: Rule | undefined): string {
  if (!r) return "(unset)";
  if (typeof r === "string") return r;
  return r.action;
}
