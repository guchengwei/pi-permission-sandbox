# pi-permission-sandbox

[English](./README.md) | [中文](./README.zh-CN.md)

A permission extension for the [Pi coding agent](https://pi.dev) with a deny-by-default boundary. The model:

- **Inside the working directory (cwd)**: every action is **allowed** by default — the workspace is free.
- **Outside the working directory**: **denied by default**. Only explicitly allowlisted directories (e.g. `~/.pi/agent`, via path rules) are reachable by Pi's file tools; bash stays denied unless you trust a folder for the session.
- **Project-level configs may tighten, never loosen**: the effective decision is the strictest applicable rule across the global and project tiers (`deny > ask > allow`), so a committed `.pi-permission-sandbox/config.json` cannot reopen the boundary.
- **Path forms can't bypass detection**: `~`, `$HOME`, `${HOME}`, and quoted absolute paths are recognized as external by both file tools and bash scanning.
- **Secrets live outside the workspace**: keep real credentials out of the repo and out of cwd — see "Security model".

Config granularity follows the "focused core" subset of [`gotgenes/pi-permission-system`](https://github.com/gotgenes/pi-packages/blob/main/packages/pi-permission-system/docs/configuration.md).

## Install

### Install (recommended)

```bash
pi install git:github.com/guchengwei/pi-permission-sandbox
```

After installing, `pi list` shows the package. Update the extension with `pi update --extensions`.

### Local development

From a clone of this repository, either:

```bash
pi install ./        # live edits, not a permanent install
pi -e ./src/index.ts # single run, nothing written to settings
```

## Configuration

Config file location (single, global):

```
<PI_CONFIG_DIR>/agent/extensions/pi-permission-sandbox/config.json
```

`PI_CONFIG_DIR` defaults to `~/.pi` and can be overridden by an environment variable of the same name. If the file does not exist, a default config is generated from a built-in template (the user is notified once when a UI is available); if the file cannot be read, a fail-safe all-`ask` config is used instead.

Create the config:

```bash
mkdir -p ~/.pi/agent/extensions/pi-permission-sandbox
cp config/config.example.json ~/.pi/agent/extensions/pi-permission-sandbox/config.json
```

Full example: [`config/config.example.json`](./config/config.example.json).

### Config structure

```jsonc
{
  "debugLog": false,
  "permission": {
    "external": {            // applies only to operations OUTSIDE the cwd
      "default": "ask",       // fallback action: allow | deny | ask
      "read": "allow",        // read external files (overridable by path rules)
      "write": "deny",
      "edit": "ask",
      "bash": {               // command patterns + default
        "default": "ask",
        "git status": "allow",
        "git *": "ask",
        "rm *": "deny"
      },
      "path": {               // path patterns for read/write/edit/find/grep/ls
        "*": "ask",
        "*.env": "deny",
        "/tmp/*": "allow"
      }
    }
  }
}
```

### Actions

| Action | Behavior |
| ------ | -------- |
| `allow` | Allow |
| `deny`  | Block; may carry a reason as an object: `{ "action": "deny", "reason": "sensitive file" }` |
| `ask`   | Prompt for confirmation; **fails safe to block** when there is no UI (never silently allows) |

## Project-level configuration

Besides the global config, this extension supports **project-level config** (two tiers).

### Config file location

```
<cwd>/.pi-permission-sandbox/config.json
```

Note the directory name is `.pi-permission-sandbox`, **not** `.pi` — this avoids entanglement with pi's trust-prompt mechanism. The file is **never auto-generated**; create it manually. It is typically committed to the repository for **team sharing**.

Create a project config:

```bash
mkdir -p .pi-permission-sandbox
cat > .pi-permission-sandbox/config.json <<'JSON'
{
  "permission": {
    "external": {
      "read": "allow",
      "path": { "/safe/*": "allow", "*.env": "deny" }
    }
  }
}
JSON
```

### Precedence

The two tiers are **combined by strictness**: the effective decision is the **strictest applicable rule** across both tiers — **deny > ask > allow**. A project config may **tighten** the global policy but can **never loosen it**.

1. Collect every applicable **explicit rule** from both tiers (project first, then global).
2. The strictest action wins (`deny` > `ask` > `allow`); ties keep the first applicable rule (the project's, when both are present).
3. A tier with **no applicable rule** contributes nothing; if neither tier has one, the call falls back to `ask` (non-explicit).

**An explicit rule** means the decision comes from any of:

- a matched `path` pattern
- a matched `bash` command pattern
- a matched per-tool field (`read` / `write` / `edit`)
- an explicitly declared `bash.default`
- an explicitly declared `external.default`

Practical consequences:

- global `deny` + project `allow` / `ask` → **deny**
- global `ask` + project `allow` → **ask**
- global `allow` + project `deny` → **deny**
- project `allow` with a ruleless global → **allow** (project is the only applicable rule)

### Examples

| Scenario | Global | Project | Result |
| --- | --- | --- | --- |
| Read external file | `read: "ask"` | `read: "allow"` | **ask** (project cannot loosen global ask) |
| `cat /etc/x` | `bash."cat *": "allow"` | `bash."cat *": "deny"` | **deny** (project tightens; deny > allow) |
| Read `/safe/y` | `path."*": "ask"` | `path."/safe/*": "allow"` | **ask** (project allow cannot loosen global ask) |
| Read `/etc/y` | `path."*": "ask"` | `path."/safe/*": "allow"` (no default) | **ask** (project not applicable → global) |
| Read `/etc/z` | `read: "deny"` | `read: "allow"` | **deny** (global deny wins) |
| No project file | `default: "ask"` | (absent) | **ask** (global only) |

### Committing to the repository

`.pi-permission-sandbox/config.json` is suitable for committing to a project repository to unify the team's out-of-cwd permission policy. Because project rules combine with the global tier by strictness (**deny > ask > allow**), a committed project config can only ever **tighten** each member's global policy — it can never loosen it, even for members with more permissive globals.

## Decision flow

1. **Does the call touch outside the cwd?**
   - Path tools (`read`/`write`/`edit`/`find`/`grep`/`ls`): resolve `input.path` to an absolute path, then check whether it falls inside `ctx.cwd`; `~`, `$HOME`, `${HOME}` prefixes are expanded to the current user's home directory first (e.g. `read ~/.zshrc`, `read $HOME/.ssh/config`).
   - `find`/`grep`/`ls` without a `path` → treated as inside cwd → allowed.
   - `bash`: scan the command for absolute path tokens (`/...` or `C:\...`, including quoted forms like `cat "/etc/foo"`), home shorthands (`~`/`$HOME`/`${HOME}`, including quoted forms like `cat "$HOME/.ssh/config"`), and parent-dir traversal (`../`); only when an external path is found is the command treated as external.
2. **Inside cwd → allow.**
3. **Touches outside cwd → evaluate the action** (the project tier and global tier are each evaluated; the **strictest** applicable result across both wins — **deny > ask > allow**):
   - Path tools: match `external.path` patterns first (**both the raw and the absolute form participate; last match wins**); if none, use `external.<toolName>` (e.g. `external.read`); if none, `external.default`.
   - `bash`: match `external.bash` command patterns (excluding `default`); if none, `external.bash.default`; if none, `external.default`.
   - Other tools (`mcp`/`skill`/...): **allowed** — this extension only gates filesystem tools and `bash`.
4. **Execute the action:** allow → pass; deny → `{ block: true, reason }`; ask → `ctx.ui.confirm()` when a UI exists, otherwise **fail-safe block**.

## Pattern matching semantics

- `*` matches **zero or more arbitrary characters (including the path separator `/`)**, equivalent to regex `.*`.
- Matching is fully anchored (`^...$`).
- `**` is not a special token; it behaves like `*`.
- **Last match wins**: rules are scanned in declaration order; the last matching rule takes effect.
  - e.g. `{ "*": "allow", "*.env": "deny" }` → `.env` is denied (`*.env` comes later).
  - Counter-example: `{ "*.env": "deny", "*": "allow" }` → `.env` is allowed (`*` comes later and overrides).

## The `/permissions` command

Typing `/permissions` in an interactive session shows a summary of the effective config (file path, whether it is loaded, per-tool defaults, rule counts). The summary also lists **trusted folders** and the current **YOLO** state (see below).

`/permissions` is also the management entry point for trusted folders (subcommand form):

```
/permissions                   Show summary (equivalent to no arguments)
/permissions dir-add <path>    Add a trusted folder (relative paths resolve against cwd, or absolute)
/permissions dir-off <path>    Remove a single trusted folder (alias: dir-remove <path>)
/permissions dir-clear         Clear all trusted folders
```

- Empty or unrecognized arguments → summary only (**unknown arguments are never implicitly treated as paths**; adding requires an explicit `dir-add`).
- `dir-off` without a path → no-op + summary.
- Every subcommand echoes the full summary so you immediately see the resulting state.

Trusted folder semantics are described below.

## YOLO mode

YOLO mode **bypasses all permission checks**: every `tool_call` short-circuits to `allow` before any path / bash / ask logic runs. External reads/writes, `deny` rules, and the "fail-safe block" without a UI are **all disabled**.

### Two ways to enable

1. **Config file (persistent, per-session)**

   Set `"yolo": true` at the **top level** of the global or project config:

   ```jsonc
   {
     "yolo": true,
     "permission": { "external": { "default": "ask" } }
   }
   ```

   The two tiers are OR-ed: if **either** global or project is `true`, the session starts in YOLO. Config changes on disk are hot-reloaded (mtime polling) and take effect immediately. The field defaults to `false` and is **not** written into the auto-generated default template or the fail-safe config.

2. **`/yolo` command (runtime toggle, current session only, not persisted)**

   Typing `/yolo` in an interactive session flips the current session's YOLO state immediately. It is a **pure in-memory** switch — **never** written back to any config file, and it resets on reload / restart. Typing `/yolo` again flips it back.

### Precedence

The command override **always wins** over config, in both directions:

| override (`/yolo`) | config `yolo` | effective |
| --- | --- | --- |
| unset (null) | `false` | **off** |
| unset (null) | `true` | **on** (from config) |
| `true` / `false` | any | **override value** |

At session start the override is `null`, so the effective state equals the OR of the configs; once `/yolo` sets an override, later hot-reloads no longer change it (the override stays in effect until the session ends).

### ⚠️ Security note

YOLO mode **disables this extension's core security guarantees**:

- All cwd-external reads, writes, and edits are allowed;
- All `deny` rules are disabled;
- **Especially in non-interactive / subagent scenarios without a UI, the `ask` "fail-safe block" is bypassed** — operations that would have been blocked are now silently allowed.

Use it only in fully trusted sandboxes (e.g. disposable containers, temporary VMs), and avoid putting it into a global config that others may reuse.

## Trusted folders

A trusted folder marks a directory as "trusted" **temporarily for the current session**: even with YOLO off, tool calls targeting the folder (and any subpath) are **allowed by default** — skipping `deny` / `ask`, exactly equivalent to being inside the cwd. Think of it as "an additional cwd". Managed via the `/permissions` `dir-*` subcommands (syntax above).

It solves the case where you genuinely need to read/write a directory outside the cwd in this session (e.g. shared dependencies, system config) without enabling YOLO's blanket allowance.

### Effective rules

- **Current session only, pure in-memory**: the trusted set lives in the extension's closure (exactly like the `/yolo` override), **never** written to disk; it resets on reload / restart.
- **cwd-equivalent, skips deny**: paths inside a trusted folder use the same short-circuit-allow logic as the cwd, so `deny` rules inside that directory are also skipped. Do not trust directories holding `*.env` and similar secrets — that is equivalent to putting them inside the cwd.
- **YOLO still takes precedence**: with YOLO on, all checks are bypassed and trusted folders become meaningless (subcommands still work; the summary notes the YOLO state).
- **Canonicalization**: on add, relative paths are resolved to absolute and a single trailing separator is stripped, so `dir-add /a/b/` and `dir-add /a/b` are the same entry; matching is **purely lexical** (no `realpath`), consistent with the cwd check.

### Special semantics for bash

For bash, **all** recognized "outside cwd" absolute paths must fall inside a trusted folder for the command to be allowed (rather than "any" of them). This blocks writes to destinations outside the trusted set, e.g.:

```
/permissions dir-add /d
cp /d/a /etc/b      # blocked: /etc/b is not trusted
```

Additionally, commands with `..` parent traversal (e.g. `cat ../sibling`) never trigger the trust short-circuit — since we cannot reliably map a bare `../x` to a trusted folder, such commands are handled by the normal rules (deny / ask).

> **Quote guard (security)**: when a command contains **any quote** (`"` or `'`), the trust short-circuit is disabled and the command falls back to normal resolution (deny / ask). Because the path-extraction regex does not treat a quote as a path start, quoted external targets like `"/etc/b"` would otherwise be undercounted, letting `cp /d/a "/etc/b"` — an **exfiltration** — be misjudged as "all trusted" and auto-allowed. See `docs/TRUST_SPEC.md` §10b. This guard only ever makes trust **stricter**, never looser.

## Home path detection

Your home directory is never part of the cwd, no matter how a path is written:

1. **Path tools expand home shorthands**: `read ~/.foo`, `read $HOME/.foo`, `read ${HOME}/.foo` are expanded to absolute paths before the cwd comparison — otherwise `~/.foo` would be treated as a relative directory under the cwd and wrongly allowed.
2. **bash scans home shorthands and quoted paths**: `cat ~/.foo`, `cat "$HOME/.foo"`, `cat "/etc/foo"` are all recognized as external operations.

`~` is also expanded correctly in `/permissions dir-add ~/.pi/agent`.

### Intentional asymmetry

`external.path` rules (e.g. `*/.pi/agent/*: allow`) apply only to path tools (`read`/`write`/`edit`/`find`/`grep`/`ls`), **not** to bash. Therefore:

```
read ~/.pi/agent/foo.md       → allowed (path rule matched)
cat ~/.pi/agent/foo.md        → blocked (external bash operation, default deny)
```

To allow bash access to `~/.pi/agent` within a session, use `/permissions dir-add ~/.pi/agent` (session-scoped, gone on restart) and `dir-off` when done. This pairs naturally with a deny-by-default global policy (`external.default: "deny"` plus an `*/.pi/agent/*: allow` path rule).

## Security model

This extension is **behavioral control, not an OS sandbox**. It checks the paths and command text in tool calls; it does not intercept what child processes actually do on the filesystem. Non-filesystem tools (`mcp`/`skill`/...) are always allowed, and an MCP server that exposes filesystem access (e.g. a generic `filesystem` tool) bypasses this extension entirely — only Pi's native file tools and `bash` are gated.

| Goal | Covered? |
| --- | --- |
| A — stop the agent wandering outside the workspace | **Yes** — deny-by-default + home-path detection |
| B — prevent accidental secret reads | **Mostly** — file tools and bash commands that spell out paths; see the `.env` caveat below |
| C — defend secrets from a model deliberately exfiltrating through arbitrary code (e.g. `npm test` reading `~/.secrets`) | **No** — use a container / VM / OS-level sandbox |

### Recommended global policy (deny by default)

Install the included deny-by-default policy:

```bash
mkdir -p ~/.pi/agent/extensions/pi-permission-sandbox
cp config/config.hardened.json ~/.pi/agent/extensions/pi-permission-sandbox/config.json
```

Result:

```
$CWD/**                  ALLOW everything
~/.pi/agent/**           ALLOW via Pi file tools (bash stays denied)
everything else          DENY
.env / .env.* / .ssh/**  DENY (outside cwd)
AWS credentials, gcloud  DENY (outside cwd)
```

The full file is [`config/config.hardened.json`](./config/config.hardened.json); it pairs `external.default: "deny"` with path rules that allow `~/.pi/agent` and everything under it. For occasional bash access to `~/.pi/agent`, trust it per-session with `/permissions dir-add ~/.pi/agent` instead of relaxing the config.

### The `.env` caveat

A `.env` **inside cwd is unrestricted** — the extension checks the cwd boundary before applying `external.path` rules, and `python -c 'print(open(".env").read())'` is arbitrary code running inside the unrestricted cwd anyway. Static rules cannot cover every route. The invariant instead: **real secrets live outside the repo** (`~/.secrets/...`, Keychain, 1Password); only secret-free files like `.env.example` stay in the repo.

### Start Pi at the workspace root

`pi` started from `~` makes your entire home directory the trusted cwd. Start at the repository root — e.g. a shell helper that `cd`s to `git rev-parse --show-toplevel` before launching pi.

## Security notes

- In non-interactive scenarios without a UI, `ask` always **fails safe to block** (never silently allows) — this is the extension's core security guarantee when running as a subagent.
- This extension only intercepts `tool_call`; it does not modify tool results or read tool content.
- The cwd check uses `resolve(cwd, path)` + prefix comparison; note that `..` traversal is correctly recognized as external.
- Home shorthands (`~`/`$HOME`/`${HOME}`) and quoted absolute paths are recognized as outside the cwd in both path tools and bash scanning, so no path spelling can slip past the check.

## Limitations (focused core)

- Global + project two-tier config (the strictest applicable rule across both tiers wins — `deny > ask > allow`; see "Project-level configuration" above).
- bash only does lightweight path-token scanning, not full command parsing.
- No audit log, config editor, deny counters, or other advanced features.

## License

MIT
