/**
 * Unit + integration tests for the trusted-folders feature (the `dir-*`
 * subcommands of `/permissions`: dir-add / dir-off / dir-remove / dir-clear).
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
import { canonicalize, isInTrustedFolder, parseDirSubcommand } from "./trust";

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

// --- parseDirSubcommand ----------------------------------------------------

test("parseDirSubcommand: summary / clear", () => {
  expect(parseDirSubcommand("")).toEqual({ op: "summary" });
  expect(parseDirSubcommand("dir-clear")).toEqual({ op: "clear" });
  expect(parseDirSubcommand("DIR-CLEAR")).toEqual({ op: "clear" }); // case-insensitive
  expect(parseDirSubcommand("  DIR-CLEAR ")).toEqual({ op: "clear" }); // trimmed
  // unknown leading token (incl. a bare path) -> summary (no implicit add)
  expect(parseDirSubcommand("foo bar")).toEqual({ op: "summary" });
  expect(parseDirSubcommand("/d")).toEqual({ op: "summary" }); // bare path is NOT an add
});

test("parseDirSubcommand: dir-add", () => {
  expect(parseDirSubcommand("dir-add /d")).toEqual({ op: "add", path: "/d" });
  expect(parseDirSubcommand("  dir-add   /d  ")).toEqual({ op: "add", path: "/d" }); // trimmed
  expect(parseDirSubcommand("DIR-ADD /d")).toEqual({ op: "add", path: "/d" }); // case-insensitive
  // a literal folder named "dir-additional" is NOT mistaken for "dir-add"
  expect(parseDirSubcommand("dir-additional")).toEqual({ op: "summary" });
  // bare "dir-add" with no path -> add with undefined path (handler no-ops)
  expect(parseDirSubcommand("dir-add")).toEqual({ op: "add", path: undefined });
});

test("parseDirSubcommand: remove (dir-off / dir-remove aliases, case-insensitive)", () => {
  expect(parseDirSubcommand("dir-off /d")).toEqual({ op: "remove", path: "/d" });
  expect(parseDirSubcommand("dir-remove /d")).toEqual({ op: "remove", path: "/d" });
  expect(parseDirSubcommand("DIR-OFF /d")).toEqual({ op: "remove", path: "/d" });
  expect(parseDirSubcommand("dir-remove  /e")).toEqual({ op: "remove", path: "/e" }); // extra space
  // bare keyword (no path) -> remove with undefined path (handler no-ops + summary)
  expect(parseDirSubcommand("dir-off")).toEqual({ op: "remove", path: undefined });
  expect(parseDirSubcommand("dir-remove")).toEqual({ op: "remove", path: undefined });
});

// ===========================================================================
// PART 2 — integration: drive the factory's `tool_call` + `/permissions`
//
// Mirrors yolo.test.ts: trusted is CLOSURE-scoped (a `const` per factory(pi)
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
  /** Drive the `/permissions` command (dir-* subcommands or bare for summary). */
  permissions: (args?: string) => Promise<void>;
  yolo: () => Promise<void>;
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
  // /permissions + /yolo messages we assert on).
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
    permissions: (args = "") => drive("permissions", args),
    yolo: () => drive("yolo", {}),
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

test("(T9) baseline — no trusted folder: read /d/file is blocked (deny config)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await expectBlocked(h, "read", { path: "/d/file" });
  } finally {
    h.cleanup();
  }
});

test("(T1) /permissions dir-add /d -> read /d/file is allowed", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /d");
    await expectAllowed(h, "read", { path: "/d/file" });
  } finally {
    h.cleanup();
  }
});

test("(T2) dir-add /d -> read exact root /d is allowed", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /d");
    await expectAllowed(h, "read", { path: "/d" });
  } finally {
    h.cleanup();
  }
});

test("(T3) dir-add /d -> read deep subfolder /d/sub/deep is allowed", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /d");
    await expectAllowed(h, "read", { path: "/d/sub/deep" });
  } finally {
    h.cleanup();
  }
});

test("(T4) dir-add /d -> read unrelated /etc/hosts is still blocked", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /d");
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
    await h.permissions("dir-add /d");
    await expectAllowed(h, "read", { path: "/d/file" }); // deny:* bypassed
  } finally {
    h.cleanup();
  }
});

test("(T6) /permissions dir-off /d removes the trust", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /d");
    await expectAllowed(h, "read", { path: "/d/file" });
    await h.permissions("dir-off /d");
    await expectBlocked(h, "read", { path: "/d/file" });
  } finally {
    h.cleanup();
  }
});

test("(T7) dir-off /d leaves /e trusted", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /d");
    await h.permissions("dir-add /e");
    await h.permissions("dir-off /d");
    await expectBlocked(h, "read", { path: "/d/file" });
    await expectAllowed(h, "read", { path: "/e/file" });
  } finally {
    h.cleanup();
  }
});

test("(T8) /permissions dir-clear removes all", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /d");
    await h.permissions("dir-add /e");
    await h.permissions("dir-clear");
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

test("(T11) dir-add /d -> bash ls /d/x allowed (single trusted external path)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /d");
    await expectAllowed(h, "bash", { command: "ls /d/x" });
  } finally {
    h.cleanup();
  }
});

test("(T12) dir-add /d -> bash cp /d/a /etc/b BLOCKED (ALL not satisfied)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /d");
    await expectBlocked(h, "bash", { command: "cp /d/a /etc/b" });
  } finally {
    h.cleanup();
  }
});

test("(T13) dir-add /d -> bash cat ../sibling BLOCKED (parent traversal)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /d");
    await expectBlocked(h, "bash", { command: "cat ../sibling" });
  } finally {
    h.cleanup();
  }
});

// --- Command UX (T14–T17) --------------------------------------------------
//
// After the /trust -> /permissions merge, EVERY /permissions invocation
// (including dir-add/off/clear) falls through to the FULL config summary,
// whose trusted line reads `Trusted: N folder[s] — a, b`. There is no longer a
// short "list-only" message, so these tests assert against summary substrings.

test("(T14) dir-add /d then bare /permissions -> summary lists /d", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /d");
    await h.permissions(); // bare -> summary
    const last = h.notifies[h.notifies.length - 1];
    expect(last.msg).toMatch(/\/d/);
    expect(last.msg).toMatch(/1/);
  } finally {
    h.cleanup();
  }
});

test("(T15) /permissions after dir-add /d -> summary includes trusted line", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /d");
    await h.permissions();
    const last = h.notifies[h.notifies.length - 1];
    expect(last.msg).toContain("Trusted: 1 folder — /d");
  } finally {
    h.cleanup();
  }
});

test("(T16) dir-add /d twice is idempotent (one entry)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /d");
    await h.permissions("dir-add /d");
    await h.permissions();
    const last = h.notifies[h.notifies.length - 1];
    // Summary trusted line for a single entry: "Trusted: 1 folder — /d"
    expect(last.msg).toContain("Trusted: 1 folder — /d");
  } finally {
    h.cleanup();
  }
});

test("(T17) trailing-slash dedup: dir-add /d/ == dir-add /d", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /d/"); // trailing slash
    await h.permissions("dir-add /d"); // no trailing slash
    await h.permissions();
    const last = h.notifies[h.notifies.length - 1];
    expect(last.msg).toContain("Trusted: 1 folder — /d"); // deduped, canonicalized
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

test("(T18) factory registers /permissions + /yolo (and NOT /trust)", () => {
  const h = makeHarness(DENY_ALL);
  try {
    // /trust was DELETED in the merge; asserting it is absent catches a
    // leftover registerCommand("trust", ...) block. Siblings are asserted so
    // a registration-ordering regression that drops one is caught.
    expect(h.isRegistered("permissions")).toBe(true);
    expect(h.isRegistered("yolo")).toBe(true);
    expect(h.isRegistered("trust")).toBe(false);
    // An unregistered name must report false (sanity for the helper itself).
    expect(h.isRegistered("does-not-exist")).toBe(false);
  } finally {
    h.cleanup();
  }
});

test("(T18b) /permissions dispatch: dir-add then dir-off mutates state", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    // add through the registered command handler -> state changes
    await h.permissions("dir-add /d");
    await expectAllowed(h, "read", { path: "/d/file" });
    // remove through the registered command handler -> state reverts
    await h.permissions("dir-off /d");
    await expectBlocked(h, "read", { path: "/d/file" });
  } finally {
    h.cleanup();
  }
});

// --- (d) Subfolder matching: security-boundary end-to-end ------------------
//
// These are the properties the design calls out as load-bearing and which the
// pure-helper tests canNOT catch if the factory mis-wires the helpers.

test("(T19) prefix-trap: dir-add /a/b does NOT allow sibling /a/bb (end-to-end)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /a/b");
    // /a/b/file is inside the trusted folder -> allowed
    await expectAllowed(h, "read", { path: "/a/b/file" });
    // /a/bb/file shares the string prefix "/a/b" but is a SIBLING -> blocked.
    // A naive startsWith-without-separator check would wrongly allow this.
    await expectBlocked(h, "read", { path: "/a/bb/file" });
  } finally {
    h.cleanup();
  }
});

test("(T20) ancestor is NOT trusted: dir-add /a/b does NOT allow bare /a", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /a/b");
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
    // Verifying via the /permissions summary (not permission effect, since a
    // subfolder of cwd is already allowed by the cwd check).
    await h.permissions("dir-add sub");
    await h.permissions(); // summary
    const last = h.notifies[h.notifies.length - 1];
    // Stored canonical form is <cwd>/sub (absolute), proving relative->abs.
    expect(last.msg).toContain(`Trusted: 1 folder — ${h.ctx.cwd}/sub`);
  } finally {
    h.cleanup();
  }
});

// --- Bash: ALL-paths-trusted positive with multiple folders ----------------

test("(T22) dir-add /d + /e -> bash cp /d/a /e/b allowed (every path trusted)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /d");
    await h.permissions("dir-add /e");
    // Both external paths are trusted -> the `.every` gate is satisfied -> allow.
    // (Companion to T12, which proves one-untrusted blocks the whole command.)
    await expectAllowed(h, "bash", { command: "cp /d/a /e/b" });
  } finally {
    h.cleanup();
  }
});

test("(T23) dir-clear restores gating after a bash trust add", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /d");
    await expectAllowed(h, "bash", { command: "ls /d/x" });
    // dir-clear must empty the set so the SAME bash command is gated again.
    await h.permissions("dir-clear");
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
// guard in the bash trust short-circuit, `dir-add /d` would make the trust
// gate see only the (trusted) source `/d/a` and AUTO-ALLOW the command —
// silently exfiltrating into the quoted, untrusted destination. That converts
// a previously-gated command into an auto-allowed one, which is the one
// regression the trust feature must never introduce.
//
// The guard: if the command contains ANY quote, the trust auto-allow is
// skipped and the command falls through to the normal resolver (deny/ask).
// This is conservative (it only ever makes trust LESS permissive) and is the
// fix prescribed by TRUST_SPEC §10b. These tests lock that behavior in.

test("(T24) dir-add /d -> bash cp /d/a \"/etc/b\" BLOCKED (quoted untrusted dest)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /d");
    // The quoted /etc/b is invisible to bashExternalPaths, but the quote guard
    // must disable the trust auto-allow so the resolver (deny) catches it.
    await expectBlocked(h, "bash", { command: 'cp /d/a "/etc/b"' });
  } finally {
    h.cleanup();
  }
});

test("(T25) dir-add /d -> bash cp /d/a '/etc/b' BLOCKED (single-quote variant)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /d");
    // Same hole via single quotes — the guard covers both quote kinds.
    await expectBlocked(h, "bash", { command: "cp /d/a '/etc/b'" });
  } finally {
    h.cleanup();
  }
});

test("(T26) quoted command with ALL paths trusted still falls through (conservative)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /d");
    await h.permissions("dir-add /e");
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

// ===========================================================================
// PART 4 — command-surface edge cases (merge hardening)
//
// These pin down the three `/permissions`-surface behaviors the merge design
// calls out explicitly but that no earlier test exercises end-to-end through
// the real handler: unknown args -> summary (no implicit add); the dir-remove
// alias being a true equivalent of dir-off; and dir-off with no path being a
// no-op + summary (not a clear-all).
// ===========================================================================

test("(T27) /permissions with unknown args -> summary (no-op, no mutation)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    // Unknown leading token: must NOT be treated as an implicit add, must not
    // crash, and must fall through to the summary. The summary always carries
    // the Trusted + YOLO lines, so assert on those substrings.
    await h.permissions("some-unknown-arg");
    const last = h.notifies[h.notifies.length - 1];
    expect(last.msg).toContain("Trusted:");
    expect(last.msg).toContain("YOLO:");
    // No mutation occurred: a read into /d/file is still blocked under DENY_ALL.
    await expectBlocked(h, "read", { path: "/d/file" });

    // A bare path arg is likewise a summary, NOT an implicit add (the design
    // requires an explicit `dir-add` keyword to mutate).
    h.notifies.length = 0;
    await h.permissions("/d");
    const last2 = h.notifies[h.notifies.length - 1];
    expect(last2.msg).toContain("Trusted:");
    await expectBlocked(h, "read", { path: "/d/file" });
  } finally {
    h.cleanup();
  }
});

test("(T28) dir-remove alias removes trust equivalently to dir-off", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /d");
    await expectAllowed(h, "read", { path: "/d/file" });
    // dir-remove is the documented alias of dir-off; driving it through the
    // registered handler must mutate state identically (deletes the entry).
    await h.permissions("dir-remove /d");
    await expectBlocked(h, "read", { path: "/d/file" });
  } finally {
    h.cleanup();
  }
});

test("(T29) dir-off with no path -> no-op + summary (no mutation, no crash)", async () => {
  const h = makeHarness(DENY_ALL);
  try {
    await h.permissions("dir-add /d");
    await expectAllowed(h, "read", { path: "/d/file" });
    // Bare "dir-off" (no path) parses to {op:"remove", path:undefined}. The
    // handler's `op === "remove" && path` guard must treat that as a no-op so
    // the existing trust on /d persists — it must NOT become a clear-all.
    h.notifies.length = 0;
    await h.permissions("dir-off");
    const last = h.notifies[h.notifies.length - 1];
    expect(last.msg).toContain("Trusted:");
    // Trust is untouched: /d/file is still auto-allowed.
    await expectAllowed(h, "read", { path: "/d/file" });
  } finally {
    h.cleanup();
  }
});
