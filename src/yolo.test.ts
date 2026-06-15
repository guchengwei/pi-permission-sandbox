/**
 * Unit test for the YOLO precedence model.
 *
 * Pure: NO file IO. Builds LoadedConfig objects in memory, mirroring the
 * conventions of two-tier.test.ts.
 *
 * Run: bun test <this-file>
 */
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import factory from "./index";
import type { MinimalCtx } from "./resolver";
import type { LoadedConfig, SandboxConfig } from "./config";
import { configYolo, effectiveYolo, nextOverride } from "./yolo";

// ---------------------------------------------------------------------------
// Helpers — build LoadedConfig objects in memory (no file IO)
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

const NO_YOLO: SandboxConfig = {
  permission: { external: { default: "ask" } },
};

// yolo ON + deny-everything rules — proves YOLO ignores even deny rules.
const YOLO_ON: SandboxConfig = {
  yolo: true,
  permission: {
    external: { default: "deny", read: "deny", path: { "*": "deny" } },
  },
};

// ---------------------------------------------------------------------------
// configYolo — OR of the two tiers
// ---------------------------------------------------------------------------

test("(a) configYolo true ⇒ effectiveYolo true even with deny rules", () => {
  const global = loaded(YOLO_ON, "global");
  expect(configYolo(global, null)).toBe(true);
  // effective must be true regardless of the deny rules in the config.
  expect(effectiveYolo(null, configYolo(global, null))).toBe(true);
});

test("configYolo OR-semantics: global-only / project-only / both-absent", () => {
  // global-only
  expect(configYolo(loaded(YOLO_ON, "g"), loaded(NO_YOLO, "p"))).toBe(true);
  // project-only
  expect(configYolo(loaded(NO_YOLO, "g"), loaded(YOLO_ON, "p"))).toBe(true);
  // both absent
  expect(configYolo(loaded(NO_YOLO, "g"), loaded(NO_YOLO, "p"))).toBe(false);
  // both absent + no project file (the normal case)
  expect(configYolo(loaded(NO_YOLO, "g"), null)).toBe(false);
  // both on (still true — OR, not XOR)
  expect(configYolo(loaded(YOLO_ON, "g"), loaded(YOLO_ON, "p"))).toBe(true);
});

test("(d) default config (no yolo field) ⇒ configYolo === false", () => {
  const defaults: SandboxConfig = {
    debugLog: false,
    permission: { external: { default: "ask" } },
  };
  expect(configYolo(loaded(defaults, "global"), null)).toBe(false);
});

// ---------------------------------------------------------------------------
// nextOverride — toggle behavior
// ---------------------------------------------------------------------------

test("(b) nextOverride null → !cfg, then flips", () => {
  // cfg off: null -> true (turn YOLO on)
  expect(nextOverride(null, false)).toBe(true);
  // override=true, cfg off: flip -> false
  expect(nextOverride(true, false)).toBe(false);
  // override=false, cfg off: flip -> true
  expect(nextOverride(false, false)).toBe(true);

  // cfg on: null -> false (turn it off, since config already has it on)
  expect(nextOverride(null, true)).toBe(false);
  // override=false, cfg on: flip -> true
  expect(nextOverride(false, true)).toBe(true);
});

// ---------------------------------------------------------------------------
// effectiveYolo — override beats config in both directions; null falls through
// ---------------------------------------------------------------------------

test("(c) override beats config in both directions; null falls through", () => {
  // null falls through to config (both directions)
  expect(effectiveYolo(null, false)).toBe(false);
  expect(effectiveYolo(null, true)).toBe(true);
  // explicit override wins over config (both directions)
  expect(effectiveYolo(true, false)).toBe(true);
  expect(effectiveYolo(false, true)).toBe(false);
  // override matches config (idempotent)
  expect(effectiveYolo(true, true)).toBe(true);
  expect(effectiveYolo(false, false)).toBe(false);
});

// ===========================================================================
// Integration: drive the factory's `tool_call` + `/yolo` command handlers.
//
// Key insight: the factory's `yoloOverride` is CLOSURE-scoped (a `let` local to
// each `factory(pi)` invocation), NOT module-scoped. Every fresh `factory(pi)`
// call therefore yields an independent override state — no separate child
// processes or import-cache busting is required. Config-derived yolo is driven
// by writing an isolated GLOBAL config under a fresh tmp PI_CONFIG_DIR BEFORE
// invoking the factory (it calls loadGlobalConfig() at startup).
//
// All IO is isolated under mkdtemp tmp dirs; ~/.pi is NEVER touched.
// ===========================================================================

type ToolHandler = (event: unknown, ctx: MinimalCtx) => Promise<unknown>;
interface CommandDef {
  description: string;
  handler: (args: unknown, ctx: MinimalCtx) => Promise<void>;
}

interface Harness {
  toolCall: (toolName: string, input: Record<string, unknown>) => Promise<unknown>;
  yolo: () => Promise<void>;
  ctx: MinimalCtx;
  notifies: Array<{ msg: string; level: "info" | "warning" | "error" }>;
  cleanup: () => void;
}

/**
 * Build an isolated factory instance backed by a given GLOBAL config.
 * Fresh closure each call => fresh `yoloOverride = null`.
 */
function makeHarness(globalCfg: SandboxConfig): Harness {
  const tmpPiDir = mkdtempSync(join(tmpdir(), "piperm-yolo-"));
  const prevEnv = process.env.PI_CONFIG_DIR;
  process.env.PI_CONFIG_DIR = tmpPiDir;

  const cfgPath = join(
    tmpPiDir,
    "agent",
    "extensions",
    "pi-permission-sandbox",
    "config.json",
  );
  mkdirSync(dirname(cfgPath), { recursive: true });
  writeFileSync(cfgPath, JSON.stringify(globalCfg, null, 2), "utf8");
  if (!existsSync(cfgPath)) throw new Error("setup: global config not written");

  const handlers: Record<string, ToolHandler> = {};
  const commands: Record<string, CommandDef> = {};
  const mockPi = {
    on: (event: string, handler: ToolHandler) => {
      handlers[event] = handler;
    },
    registerCommand: (name: string, def: CommandDef) => {
      commands[name] = def;
    },
  } as unknown as ExtensionAPI;

  factory(mockPi); // fresh closure-scoped yoloOverride = null

  const notifies: Array<{ msg: string; level: "info" | "warning" | "error" }> =
    [];
  // hasUI:false => a `deny` decision does NOT emit a notify (keeps `notifies`
  // clean for the /yolo toggle assertions). The /yolo handler only checks
  // `ctx.ui?.notify`, not `hasUI`, so its messages are still captured.
  const ctx: MinimalCtx = {
    cwd: tmpPiDir, // /etc/hosts is outside this tmp dir
    hasUI: false,
    ui: {
      notify: (msg, level) => notifies.push({ msg, level }),
    },
  };

  return {
    ctx,
    notifies,
    toolCall: (toolName, input) =>
      handlers["tool_call"]({ toolName, input }, ctx),
    yolo: async () => {
      const cmd = commands["yolo"];
      if (!cmd) throw new Error("setup: /yolo command not registered");
      await cmd.handler({}, ctx);
    },
    cleanup: () => {
      if (prevEnv === undefined) delete process.env.PI_CONFIG_DIR;
      else process.env.PI_CONFIG_DIR = prevEnv;
      rmSync(tmpPiDir, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------------------
// Case 1 — config yolo:true bypasses even explicit deny rules.
// ---------------------------------------------------------------------------
test("(1) config yolo:true → tool_call allows cwd-external read + destructive bash", async () => {
  const h = makeHarness({
    yolo: true,
    permission: { external: { default: "deny", path: { "*": "deny" } } },
  });
  try {
    // read /etc/hosts: cwd-external, config denies it — YOLO must bypass → allow.
    const readRes = await h.toolCall("read", { path: "/etc/hosts" });
    expect(readRes).toBeUndefined();
    // destructive bash touching /etc — YOLO must bypass → allow.
    const bashRes = await h.toolCall("bash", { command: "rm -rf /etc/x" });
    expect(bashRes).toBeUndefined();
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Case 2 — config yolo absent (false) → normal gating blocks cwd-external read.
// ---------------------------------------------------------------------------
test("(2) config yolo:false (default) → read /etc/hosts is blocked", async () => {
  const h = makeHarness({ permission: { external: { default: "deny" } } });
  try {
    const res = await h.toolCall("read", { path: "/etc/hosts" });
    expect(res).not.toBeUndefined();
    expect(res).toEqual(expect.objectContaining({ block: true }));
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Case 3 — /yolo toggles the live session override.
// ---------------------------------------------------------------------------
test("(3) /yolo toggles live: OFF→ON allows, ON→OFF blocks again", async () => {
  const h = makeHarness({ permission: { external: { default: "deny" } } });
  try {
    // baseline: blocked (not undefined)
    expect(await h.toolCall("read", { path: "/etc/hosts" })).toEqual(
      expect.objectContaining({ block: true }),
    );

    // toggle ON
    await h.yolo();
    const onMsg = h.notifies[h.notifies.length - 1];
    expect(onMsg.level).toBe("warning");
    expect(onMsg.msg).toMatch(/ON/);
    // now allowed
    expect(await h.toolCall("read", { path: "/etc/hosts" })).toBeUndefined();

    // toggle OFF
    await h.yolo();
    const offMsg = h.notifies[h.notifies.length - 1];
    expect(offMsg.level).toBe("info");
    expect(offMsg.msg).toMatch(/OFF/);
    // blocked again
    expect(await h.toolCall("read", { path: "/etc/hosts" })).toEqual(
      expect.objectContaining({ block: true }),
    );
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Case 4 — /yolo override beats config yolo:true (precedence).
// ---------------------------------------------------------------------------
test("(4) precedence — /yolo override beats config yolo:true", async () => {
  const h = makeHarness({
    yolo: true,
    permission: { external: { default: "deny" } },
  });
  try {
    // baseline: config yolo:true → allowed
    expect(await h.toolCall("read", { path: "/etc/hosts" })).toBeUndefined();

    // /yolo once: cfgDefault=true → nextOverride(null,true)=false → effective OFF
    await h.yolo();
    expect(h.notifies[h.notifies.length - 1].msg).toMatch(/OFF/);
    expect(await h.toolCall("read", { path: "/etc/hosts" })).toEqual(
      expect.objectContaining({ block: true }),
    );

    // /yolo again: nextOverride(false,true)=true → effective ON
    await h.yolo();
    expect(h.notifies[h.notifies.length - 1].msg).toMatch(/ON/);
    expect(await h.toolCall("read", { path: "/etc/hosts" })).toBeUndefined();
  } finally {
    h.cleanup();
  }
});
