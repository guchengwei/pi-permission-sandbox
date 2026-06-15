/**
 * Unit test for two-tier (global + project) config precedence.
 *
 * Isolated: uses a FRESH tmp PI_CONFIG_DIR. NEVER touches ~/.pi.
 * Builds CombinedConfig objects manually from two LoadedConfig objects
 * (no real file IO needed for the resolver assertions) and ALSO tests
 * loadProjectConfig / projectConfigPath against an isolated tmp cwd.
 *
 * Run: bun test <this-file>
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";

import {
  loadGlobalConfig,
  loadProjectConfig,
  projectConfigPath,
  type CombinedConfig,
  type LoadedConfig,
  type SandboxConfig,
} from "./config";
import { resolveBashActionCombined, resolvePathActionCombined } from "./resolver";

// ---------------------------------------------------------------------------
// Helpers — build LoadedConfig objects in-memory (no file IO for resolver tests)
// ---------------------------------------------------------------------------

function loaded(cfg: SandboxConfig, tag: string): LoadedConfig {
  return {
    config: cfg,
    path: `<mem:${tag}>`,
    exists: true,
    generated: false,
    mtimeMs: 0,
  };
}

function combined(
  global: LoadedConfig,
  project: LoadedConfig | null,
  cwd = "/cwd",
): CombinedConfig {
  return { global, project, cwd };
}

// ---------------------------------------------------------------------------
// Resolver precedence tests (a)–(g)
// ---------------------------------------------------------------------------

test("(a) project allow wins over global ask: project per-tool read=allow", () => {
  const global = loaded(
    { permission: { external: { read: "ask", default: "ask" } } },
    "global",
  );
  const project = loaded(
    { permission: { external: { read: "allow" } } }, // explicit per-tool field, NO default
    "project",
  );
  const d = resolvePathActionCombined(combined(global, project), "read", ["/etc/x"]);
  expect(d.action).toBe("allow");
  expect(d.matched).toBe("tool:read");
  expect(d.explicit).toBe(true);
});

test("(b) project deny wins over global allow: bash cat*", () => {
  const global = loaded(
    { permission: { external: { bash: { "cat *": "allow" } } } },
    "global",
  );
  const project = loaded(
    { permission: { external: { bash: { "cat *": "deny" } } } },
    "project",
  );
  const d = resolveBashActionCombined(combined(global, project), "cat /etc/x");
  expect(d.action).toBe("deny");
  expect(d.matched).toBe("bash:cat *");
  expect(d.explicit).toBe(true);
});

test("(c) project path pattern wins for matched path; falls through for others", () => {
  const global = loaded(
    { permission: { external: { path: { "*": "ask" } } } },
    "global",
  );
  const project = loaded(
    { permission: { external: { path: { "/safe/*": "allow" } } } }, // no default
    "project",
  );
  // matched by project pattern -> project wins
  const dSafe = resolvePathActionCombined(combined(global, project), "read", ["/safe/y"]);
  expect(dSafe.action).toBe("allow");
  expect(dSafe.matched).toBe("path:/safe/*");
  expect(dSafe.explicit).toBe(true);
  // not matched by project, no project default -> project non-explicit -> global
  const dEtc = resolvePathActionCombined(combined(global, project), "read", ["/etc/y"]);
  expect(dEtc.action).toBe("ask");
  expect(dEtc.matched).toBe("path:*"); // came from global
});

test("(d) no project file -> global entirely", () => {
  const global = loaded(
    { permission: { external: { read: "deny", default: "ask" } } },
    "global",
  );
  const d = resolvePathActionCombined(combined(global, null), "read", ["/etc/y"]);
  expect(d.action).toBe("deny");
  expect(d.matched).toBe("tool:read");
  expect(d.explicit).toBe(true);
});

test("(e) project exists but no applicable rule -> global", () => {
  const global = loaded(
    { permission: { external: { read: "ask", default: "ask" } } },
    "global",
  );
  const project = loaded(
    { permission: { external: { path: { "/safe/*": "allow" } } } }, // no default, no per-tool
    "project",
  );
  const d = resolvePathActionCombined(combined(global, project), "read", ["/etc/y"]);
  // project path doesn't match /etc/y, no per-tool read, no default -> non-explicit
  // -> fall through to global per-tool read=ask
  expect(d.action).toBe("ask");
  expect(d.matched).toBe("tool:read");
});

test("(f) project explicit default wins over everything", () => {
  const global = loaded(
    { permission: { external: { default: "allow", read: "allow" } } },
    "global",
  );
  const project = loaded(
    { permission: { external: { default: "deny" } } }, // explicit default -> deny all
    "project",
  );
  const dPath = resolvePathActionCombined(combined(global, project), "read", ["/etc/y"]);
  expect(dPath.action).toBe("deny");
  expect(dPath.matched).toBe("external.default");
  const dBash = resolveBashActionCombined(combined(global, project), "anything");
  expect(dBash.action).toBe("deny");
  expect(dBash.matched).toBe("external.default");
});

test("(g) project with NO default falls through to global", () => {
  const global = loaded(
    { permission: { external: { default: "allow", read: "allow" } } },
    "global",
  );
  const project = loaded(
    { permission: { external: { path: { "/safe/*": "allow" } } } }, // default undefined
    "project",
  );
  const d = resolvePathActionCombined(combined(global, project), "read", ["/etc/y"]);
  // project: no path match, no per-tool, no default -> non-explicit -> global read=allow
  expect(d.action).toBe("allow");
  expect(d.matched).toBe("tool:read");
});

// ---------------------------------------------------------------------------
// loadProjectConfig / projectConfigPath tests (h)–(i) — ISOLATED tmp IO
// ---------------------------------------------------------------------------

test("(i) projectConfigPath(cwd) === join(cwd, .pi-permission-sandbox, config.json)", () => {
  const cwd = "/some/project/dir";
  expect(projectConfigPath(cwd)).toBe(join(cwd, ".pi-permission-sandbox", "config.json"));
});

test("(h) loadProjectConfig returns null when absent; loads when present", () => {
  // Use a fresh tmp cwd so we never touch a real project.
  const cwd = mkdtempSync(join(tmpdir(), "piperm-test-"));
  try {
    // (1) absent -> null
    expect(loadProjectConfig(cwd)).toBeNull();

    // (2) present -> LoadedConfig with parsed config
    mkdirSync(join(cwd, ".pi-permission-sandbox"), { recursive: true });
    const cfg: SandboxConfig = {
      permission: { external: { default: "deny", read: "allow" } },
    };
    writeFileSync(
      join(cwd, ".pi-permission-sandbox", "config.json"),
      JSON.stringify(cfg),
      "utf8",
    );
    const loadedCfg = loadProjectConfig(cwd);
    expect(loadedCfg).not.toBeNull();
    if (loadedCfg) {
      expect(loadedCfg.exists).toBe(true);
      expect(loadedCfg.generated).toBe(false);
      expect(loadedCfg.config.permission?.external?.default).toBe("deny");
      expect(loadedCfg.config.permission?.external?.read).toBe("allow");
      expect(loadedCfg.mtimeMs).toBeGreaterThan(0);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Sanity: loadGlobalConfig uses isolated PI_CONFIG_DIR (never ~/.pi)
// ---------------------------------------------------------------------------

test("loadGlobalConfig honors isolated PI_CONFIG_DIR and generates template", () => {
  const tmpPiDir = mkdtempSync(join(tmpdir(), "piperm-global-"));
  const prev = process.env.PI_CONFIG_DIR;
  process.env.PI_CONFIG_DIR = tmpPiDir;
  try {
    const g = loadGlobalConfig();
    expect(g.generated).toBe(true);
    expect(g.exists).toBe(true);
    expect(g.config.permission?.external?.default).toBeDefined();
    expect(g.path.startsWith(tmpPiDir)).toBe(true);
  } finally {
    process.env.PI_CONFIG_DIR = prev;
    rmSync(tmpPiDir, { recursive: true, force: true });
  }
});
