import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const SHA = "a".repeat(40);
export const BASE = "b".repeat(40);

// A git repo in a temp dir with a bare `origin`; `git(args)` runs in it.
export function tempRepo() {
  const root = mkdtempSync(join(tmpdir(), "merge-gate-"));
  const dir = join(root, "work");
  const remote = join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  const git = (args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["remote", "add", "origin", remote]);
  const write = (files) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
  };
  const commit = (files, message = "change") => {
    write(files);
    git(["add", "-A"]);
    git(["commit", "-q", "-m", message]);
    return git(["rev-parse", "HEAD"]).trim();
  };
  return { root, dir, git, write, commit };
}

export const RULES = {
  risky: {
    gate: { reason: "the gate", globs: [".merge-gate/**"] },
    auth: { reason: "accounts", globs: ["src/auth/**"] },
  },
  low: { topLevel: ["src", "test", "docs"], rootFiles: ["README.md"] },
  tests: ["test/**"],
  neverLow: ["gate"],
};
