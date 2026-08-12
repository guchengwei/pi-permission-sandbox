import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  bashExternalPaths,
  bashTouchesExternal,
  resolvePath,
} from "./resolver";
import { canonicalize } from "./trust";

const home = process.env.HOME?.trim() || homedir();
const cwd = join(home, "work", "repo");

describe("home shorthand", () => {
  test("resolvePath expands tilde", () => {
    expect(resolvePath("~/.pi/agent", cwd)).toBe(join(home, ".pi", "agent"));
  });

  test("resolvePath expands $HOME", () => {
    expect(resolvePath("$HOME/.pi/agent", cwd)).toBe(join(home, ".pi", "agent"));
  });

  test("resolvePath expands ${HOME}", () => {
    expect(resolvePath("${HOME}/.pi/agent", cwd)).toBe(join(home, ".pi", "agent"));
  });

  test("trusted-folder canonicalization expands tilde", () => {
    expect(canonicalize("~/.pi/agent", cwd)).toBe(join(home, ".pi", "agent"));
  });
});

describe("bash external path detection", () => {
  test("detects tilde paths", () => {
    expect(bashExternalPaths("cat ~/.zshrc", cwd)).toContain(join(home, ".zshrc"));
  });

  test("detects quoted $HOME paths", () => {
    expect(bashExternalPaths('cat "$HOME/.ssh/config"', cwd)).toContain(
      join(home, ".ssh", "config"),
    );
  });

  test("detects quoted absolute paths", () => {
    expect(bashTouchesExternal('cat "/etc/hosts"', cwd)).toBe(true);
  });

  test("detects parent traversal", () => {
    expect(bashTouchesExternal("cat ../secret.txt", cwd)).toBe(true);
  });

  test("does not classify ordinary cwd-relative commands as external", () => {
    expect(bashTouchesExternal("cat src/index.ts", cwd)).toBe(false);
  });
});
