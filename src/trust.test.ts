/**
 * Unit + integration tests for the trusted-folders (`/trust`) feature.
 *
 * Pure: the helper section builds no files. The integration section drives the
 * real factory via a mock ExtensionAPI, mirroring the harness in yolo.test.ts.
 * Fresh closure per `factory(pi)` => fresh `trusted = new Set()`. All IO is
 * isolated under a fresh tmp PI_CONFIG_DIR; ~/.pi is NEVER touched.
 *
 * Run: bun test <this-file>
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import factory from "./index";
import type { MinimalCtx } from "./resolver";
import type { SandboxConfig } from "./config";
import { canonicalize, isInTrustedFolder, parseTrustCommand } from "./trust";

// ===========================================================================
// PART 1 — pure helpers (no IO)
// ===========================================================================

// --- canonicalize ----------------------------------------------------------

test("canonicalize: relative -> absolute against cwd; absolute kept", () => {
  expect(canonicalize("foo", "/cwd")).toBe("/cwd/foo");
  expect(canonicalize("/abs/path", "/cwd")).toBe("/abs/path");
  expect(canonicalize(".", "/cwd")).toBe("/cwd");
  expect(canonicalize("..", "/a/b")).toBe("/a");
});

test("canonicalize: trailing separator stripped (except root)", () => {
  expect(canonicalize("/a/b/", "/cwd")).toBe("/a/b");
  expect(canonicalize("/a/b", "/cwd")).toBe("/a/b"); // idempotent
  expect(canonicalize("/", "/cwd")).toBe("/"); // root preserved
});

// --- isInTrustedFolder -----------------------------------------------------

test("isInTrustedFolder: empty set -> false", () => {
  expect(isInTrustedFolder(new Set(), "/anything")).toBe(false);
});

test("isInTrustedFolder: exact match / child / deep descendant -> true", () => {
  const t = new Set(["/d"]);
  expect(isInTrustedFolder(t, "/d")).toBe(true); // exact
  expect(isInTrustedFolder(t, "/d/file")).toBe(true); // direct child
  expect(isInTrustedFolder(t, "/d/sub/deep")).toBe(true); // deep
});

test("isInTrustedFolder: sibling + prefix-trap -> false", () => {
  const t = new Set(["/a/b"]);
  expect(isInTrustedFolder(t, "/a/c")).toBe(false); // sibling
  expect(isInTrustedFolder(t, "/a/bb")).toBe(false); // prefix trap (no sep)
  expect(isInTrustedFolder(t, "/a")).toBe(false); // ancestor is NOT trusted
});

test("isInTrustedFolder: multiple folders — any match wins", () => {
  const t = new Set(["/d", "/e"]);
  expect(isInTrustedFolder(t, "/d/x")).toBe(true);
  expect(isInTrustedFolder(t, "/e/y")).toBe(true);
  expect(isInTrustedFolder(t, "/f/z")).toBe(false);
});

// --- parseTrustCommand -----------------------------------------------------

test("parseTrustCommand: list / clear", () => {
  expect(parseTrustCommand("")).toEqual({ op: "list" });
  expect(parseTrustCommand("list")).toEqual({ op: "list" });
  expect(parseTrustCommand("LIST")).toEqual({ op: "list" }); // case-insensitive
  expect(parseTrustCommand("clear")).toEqual({ op: "clear" });
  expect(parseTrustCommand("  CLEAR ")).toEqual({ op: "clear" }); // trimmed
});

test("parseTrustCommand: add (bare path)", () => {
  expect(parseTrustCommand("/d")).toEqual({ op: "add", path: "/d" });
  expect(parseTrustCommand("  /d  ")).toEqual({ op: "add", path: "/d" }); // trimmed
  // a literal folder named "offsite" is NOT mistaken for bare "off"
  expect(parseTrustCommand("offsite")).toEqual({ op: "add", path: "offsite" });
});

test("parseTrustCommand: remove (off / remove aliases, case-insensitive)", () => {
  expect(parseTrustCommand("off /d")).toEqual({ op: "remove", path: "/d" });
  expect(parseTrustCommand("remove /d")).toEqual({ op: "remove", path: "/d" });
  expect(parseTrustCommand("OFF /d")).toEqual({ op: "remove", path: "/d" });
  expect(parseTrustCommand("remove  /e")).toEqual({ op: "remove", path: "/e" }); // extra space
  // bare keyword (no path) -> remove with undefined path (handler no-ops + lists)
  expect(parseTrustCommand("off")).toEqual({ op: "remove", path: undefined });
  expect(parseTrustCommand("remove")).toEqual({ op: "remove", path: undefined });
});

// ===========================================================================
// PART 2 — integration: drive the factory's `tool_call` + `/trust` + `/permissions`
//
// Mirrors yolo.test.ts: trusted is CLOSURE-scoped (a `let` per factory(pi)
// invocation). A fresh factory() call yields an empty trusted set. The GLOBAL
// config is driven via an isolated tmp PI_CONFIG_DIR written BEFORE factory().
// ctx.cwd is the tmp dir, so /d, /e, /etc/hosts are all cwd-external.
// ===========================================================================

type ToolHandler = (event: unknown, ctx: MinimalCtx) => Promise<unknown>;
interface CommandDef {
  description: string;
  handler: (args: unknown, ctx: MinimalCtx) => Promise<void>;
}

interface Harness {
  toolCall: (toolName: string, input: Record<string, unknown>) => Promise<unknown>;
  trust: (args: string) => Promise<void>;
  yolo: () => Promise<void>;
  permissions: () => Promise<void>;
  /** True if the factory registered a slash-command of this name. */
  isRegistered: (name: string) => boolean;
  ctx: MinimalCtx;
  notifies: Array<{ msg: string; level: "info" | "warning" | "error" }>;
  cleanup: () => void;
}

function makeHarness(globalCfg: SandboxConfig): Harness {
  const tmpPiDir = mkdtempSync(join(tmpdir(), "piperm-trust-"));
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

  factory(mockPi); // fresh closure-scoped trusted = new Set()

  const notifies: Array<{ msg: string; level: "info" | "warning" | "error" }> =
    [];
  // hasUI:false keeps a deny decision quiet (so notifies only carries the
  // /trust + /permissions + /yolo messages we assert on).
  const ctx: MinimalCtx = {
    cwd: tmpPiDir,
    hasUI: false,
    ui: { notify: (msg, level) => notifies.push({ msg, level }) },
  };

  const drive = async (name: string, args: unknown) => {
    const cmd = commands[name];
    if (!cmd) throw new Error(`setup: /${name} command not registered`);
    await cmd.handler(args, ctx);
  };

  return {
    ctx,
    notifies,
    toolCall: (toolName, input) =>
      handlers["tool_call"]({ toolName, input }, ctx),
    trust: (args) => drive("trust", args),
    yolo: () => drive("yolo", {}),
    permissions: () => drive("permissions", {}),
    isRegistered: (name) => Object.prototype.hasOwnProperty.call(commands, name),
    cleanup: () => {
      if (prevEnv === undefined) delete process.env.PI_CONFIG_DIR;
      else process.env.PI_CONFIG_DIR = prevEnv;
      rmSync(tmpPiDir, { recursive: true, force: true });
    },
  };
}

const DENY_ALL: SandboxConfig = {
  permission: { external: { default: "deny" } },
};

// Helper: assert a tool_call result is an allow (undefined).
async function expectAllowed(
  h: Harness,
  toolName: string,
  input: Record<string, unknown>,
) {
  expect(await h.toolCall(toolName, input)).toBeUndefined();
}
// Helper: assert a tool_call result is a block ({ block: true }).
async function expectBlocked(
  h: Harness,
  toolName: string,
  input: Record<string, unknown>,
) {
  expect(await h.toolCall(toolName, input)).toEqual(
    expect.objectContaining({ block: true }),
  );
}

// --- Path-tool trust behavior (T1–T9) --------------------------------------

test("(T9) baseline — no /trust: read /d/file is blocked (deny config)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await expectBlocked(h, "read", { path: "/d/file" });
  } finally {
    h.cleanup();
  }
});

test("(T1) /trust /d -> read /d/file is allowed", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.trust("/d");
    await expectAllowed(h, "read", { path: "/d/file" });
  } finally {
    h.cleanup();
  }
});

test("(T2) /trust /d -> read exact root /d is allowed", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.trust("/d");
    await expectAllowed(h, "read", { path: "/d" });
  } finally {
    h.cleanup();
  }
});

test("(T3) /trust /d -> read deep subfolder /d/sub/deep is allowed", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.trust("/d");
    await expectAllowed(h, "read", { path: "/d/sub/deep" });
  } finally {
    h.cleanup();
  }
});

test("(T4) /trust /d -> read unrelated /etc/hosts is still blocked", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.trust("/d");
    await expectBlocked(h, "read", { path: "/etc/hosts" });
  } finally {
    h.cleanup();
  }
});

test("(T5) trust bypasses an explicit deny pattern (cwd-equivalent)", async () => {
  const h = makeHarness({
    permission: { external: { default: "deny", path: { "*": "deny" } } },
  });
  try {
    await h.trust("/d");
    await expectAllowed(h, "read", { path: "/d/file" }); // deny:* bypassed
  } finally {
    h.cleanup();
  }
});

test("(T6) /trust off /d removes the trust", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.trust("/d");
    await expectAllowed(h, "read", { path: "/d/file" });
    await h.trust("off /d");
    await expectBlocked(h, "read", { path: "/d/file" });
  } finally {
    h.cleanup();
  }
});

test("(T7) /trust off /d leaves /e trusted", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.trust("/d");
    await h.trust("/e");
    await h.trust("off /d");
    await expectBlocked(h, "read", { path: "/d/file" });
    await expectAllowed(h, "read", { path: "/e/file" });
  } finally {
    h.cleanup();
  }
});

test("(T8) /trust clear removes all", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.trust("/d");
    await h.trust("/e");
    await h.trust("clear");
    await expectBlocked(h, "read", { path: "/d/file" });
    await expectBlocked(h, "read", { path: "/e/file" });
  } finally {
    h.cleanup();
  }
});

// --- YOLO interaction (T10) ------------------------------------------------

test("(T10) YOLO on + no trust -> /etc/hosts allowed (YOLO wins; trust moot)", async () => {
  const h = makeHarness({
    yolo: true,
    permission: { external: { default: "deny" } },
  });
  try {
    await expectAllowed(h, "read", { path: "/etc/hosts" });
  } finally {
    h.cleanup();
  }
});

// --- Bash trust behavior (T11–T13) -----------------------------------------

test("(T11) /trust /d -> bash ls /d/x allowed (single trusted external path)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.trust("/d");
    await expectAllowed(h, "bash", { command: "ls /d/x" });
  } finally {
    h.cleanup();
  }
});

test("(T12) /trust /d -> bash cp /d/a /etc/b BLOCKED (ALL not satisfied)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.trust("/d");
    await expectBlocked(h, "bash", { command: "cp /d/a /etc/b" });
  } finally {
    h.cleanup();
  }
});

test("(T13) /trust /d -> bash cat ../sibling BLOCKED (parent traversal)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.trust("/d");
    await expectBlocked(h, "bash", { command: "cat ../sibling" });
  } finally {
    h.cleanup();
  }
});

// --- Command UX (T14–T16) --------------------------------------------------

test("(T14) /trust /d then bare /trust -> notify lists /d", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.trust("/d");
    await h.trust(""); // bare list
    const last = h.notifies[h.notifies.length - 1];
    expect(last.msg).toMatch(/\/d/);
    expect(last.msg).toMatch(/1/);
  } finally {
    h.cleanup();
  }
});

test("(T15) /permissions after /trust /d -> summary includes trusted line", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.trust("/d");
    await h.permissions();
    const last = h.notifies[h.notifies.length - 1];
    expect(last.msg).toContain("Trusted: 1 folder — /d");
  } finally {
    h.cleanup();
  }
});

test("(T16) /trust /d twice is idempotent (one entry)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.trust("/d");
    await h.trust("/d");
    await h.trust("");
    const last = h.notifies[h.notifies.length - 1];
    // "Trusted folder: 1 — /d" (singular "folder" for count 1)
    expect(last.msg).toBe("Trusted folder: 1 — /d");
  } finally {
    h.cleanup();
  }
});

test("(T17) trailing-slash dedup: /trust /d/ == /trust /d", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.trust("/d/"); // trailing slash
    await h.trust("/d"); // no trailing slash
    await h.trust("");
    const last = h.notifies[h.notifies.length - 1];
    expect(last.msg).toBe("Trusted folder: 1 — /d"); // deduped, canonicalized
    // and the canonical entry still matches a non-slash path
    await expectAllowed(h, "read", { path: "/d/file" });
  } finally {
    h.cleanup();
  }
});

// ===========================================================================
// PART 3 — registration + security-boundary coverage gaps
//
// The pure-helper tests above prove canonicalize/isInTrustedFolder behave
// correctly in isolation. The tests below prove the FACTORY wires those
// helpers into the real `tool_call` decision path correctly — so a regression
// in src/index.ts (e.g. forgetting to call canonicalize on the incoming path,
// or wiring the wrong argument) is caught end-to-end.
// ===========================================================================

// --- (a) Command registration / dispatch ----------------------------------

test("(T18) factory registers /trust, /yolo, and /permissions commands", () => {
  const h = makeHarness(DENY_ALL);
  try {
    // The /trust command must be registered by name (the whole feature is
    // unreachable if registration silently no-ops). Siblings are asserted too
    // so a registration-ordering regression that drops one is caught.
    expect(h.isRegistered("trust")).toBe(true);
    expect(h.isRegistered("yolo")).toBe(true);
    expect(h.isRegistered("permissions")).toBe(true);
    // An unregistered name must report false (sanity for the helper itself).
    expect(h.isRegistered("does-not-exist")).toBe(false);
  } finally {
    h.cleanup();
  }
});

test("(T18b) /trust dispatch: add then remove via the command handler mutates state", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    // add through the registered command handler -> state changes
    await h.trust("/d");
    await expectAllowed(h, "read", { path: "/d/file" });
    // remove through the registered command handler -> state reverts
    await h.trust("off /d");
    await expectBlocked(h, "read", { path: "/d/file" });
  } finally {
    h.cleanup();
  }
});

// --- (d) Subfolder matching: security-boundary end-to-end ------------------
//
// These are the properties the design calls out as load-bearing and which the
// pure-helper tests canNOT catch if the factory mis-wires the helpers.

test("(T19) prefix-trap: /trust /a/b does NOT allow sibling /a/bb (end-to-end)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.trust("/a/b");
    // /a/b/file is inside the trusted folder -> allowed
    await expectAllowed(h, "read", { path: "/a/b/file" });
    // /a/bb/file shares the string prefix "/a/b" but is a SIBLING -> blocked.
    // A naive startsWith-without-separator check would wrongly allow this.
    await expectBlocked(h, "read", { path: "/a/bb/file" });
  } finally {
    h.cleanup();
  }
});

test("(T20) ancestor is NOT trusted: /trust /a/b does NOT allow bare /a", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.trust("/a/b");
    // Trusting a child must not implicitly trust its parent.
    await expectBlocked(h, "read", { path: "/a" });
    await expectBlocked(h, "read", { path: "/a/other" });
  } finally {
    h.cleanup();
  }
});

test("(T21) relative path is canonicalized against cwd in the handler", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    // A relative folder is resolved against ctx.cwd and stored as absolute.
    // Verifying via the /trust list output (not permission effect, since a
    // subfolder of cwd is already allowed by the cwd check).
    await h.trust("sub");
    await h.trust(""); // list
    const last = h.notifies[h.notifies.length - 1];
    // Stored canonical form is <cwd>/sub (absolute), proving relative->abs.
    expect(last.msg).toBe(`Trusted folder: 1 — ${h.ctx.cwd}/sub`);
  } finally {
    h.cleanup();
  }
});

// --- Bash: ALL-paths-trusted positive with multiple folders ----------------

test("(T22) /trust /d + /e -> bash cp /d/a /e/b allowed (every path trusted)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.trust("/d");
    await h.trust("/e");
    // Both external paths are trusted -> the `.every` gate is satisfied -> allow.
    // (Companion to T12, which proves one-untrusted blocks the whole command.)
    await expectAllowed(h, "bash", { command: "cp /d/a /e/b" });
  } finally {
    h.cleanup();
  }
});

test("(T23) clearing via the handler restores gating after a bash trust add", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.trust("/d");
    await expectAllowed(h, "bash", { command: "ls /d/x" });
    // /trust clear must empty the set so the SAME bash command is gated again.
    await h.trust("clear");
    await expectBlocked(h, "bash", { command: "ls /d/x" });
  } finally {
    h.cleanup();
  }
});

// --- Quoted-path exfiltration guard (security: TRUST_SPEC §10b) ------------
//
// `ABS_PATH_RE`'s leading char class is `[\s=;(]` — it does NOT treat a
// quote as a path-start trigger. So a QUOTED external destination like
// `"/etc/b"` is NOT enumerated by `bashExternalPaths`. Without the quote
// guard in the bash trust short-circuit, `/trust /d` would make the trust
// gate see only the (trusted) source `/d/a` and AUTO-ALLOW the command —
// silently exfiltrating into the quoted, untrusted destination. That converts
// a previously-gated command into an auto-allowed one, which is the one
// regression the trust feature must never introduce.
//
// The guard: if the command contains ANY quote, the trust auto-allow is
// skipped and the command falls through to the normal resolver (deny/ask).
// This is conservative (it only ever makes trust LESS permissive) and is the
// fix prescribed by TRUST_SPEC §10b. These tests lock that behavior in.

test("(T24) /trust /d -> bash cp /d/a \"/etc/b\" BLOCKED (quoted untrusted dest)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.trust("/d");
    // The quoted /etc/b is invisible to bashExternalPaths, but the quote guard
    // must disable the trust auto-allow so the resolver (deny) catches it.
    await expectBlocked(h, "bash", { command: 'cp /d/a "/etc/b"' });
  } finally {
    h.cleanup();
  }
});

test("(T25) /trust /d -> bash cp /d/a '/etc/b' BLOCKED (single-quote variant)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.trust("/d");
    // Same hole via single quotes — the guard covers both quote kinds.
    await expectBlocked(h, "bash", { command: "cp /d/a '/etc/b'" });
  } finally {
    h.cleanup();
  }
});

test("(T26) quoted command with ALL paths trusted still falls through (conservative)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.trust("/d");
    await h.trust("/e");
    // Both /d and /e are trusted, but the command is quoted, so the guard
    // refuses to auto-allow it and hands it to the resolver. Under DENY_ALL the
    // resolver blocks it. This documents the guard's deliberate tradeoff: we
    // cannot safely enumerate quoted paths, so quoted commands never get the
    // trust auto-allow — even when every real path is trusted.
    await expectBlocked(h, "bash", { command: 'cp /d/a "/e/b"' });
  } finally {
    h.cleanup();
  }
});
