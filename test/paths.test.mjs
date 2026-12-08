import assert from "node:assert/strict";
import { test } from "node:test";

import { bodyHash, firstDifferentLine, gatePaths, normalizeBody } from "../src/paths.mjs";

test("the body hash forgives line ends, trailing spaces and outer blank lines only", () => {
  assert.equal(bodyHash("\n## Why\r\nx  \n\n"), bodyHash("## Why\nx"));
  assert.notEqual(bodyHash("- [ ] a"), bodyHash("- [x] a"));
  assert.equal(normalizeBody("a\t\n\nb\n"), "a\n\nb");
});

test("firstDifferentLine names the first line that differs", () => {
  assert.equal(firstDifferentLine("a\nb\nc", "a\nB\nc"), 2);
  assert.equal(firstDifferentLine("a\nb", "a\nb\n\n"), null);
  assert.equal(firstDifferentLine("a", "a\nb"), 2);
});

test("files live in the git dirs, named after the branch", () => {
  const p = gatePaths({ gitDir: "/r/.git/worktrees/w", commonDir: "/r/.git" });
  assert.equal(p.bodyFile("feature/x"), "/r/.git/worktrees/w/merge-gate/pr-body/feature-x.md");
  assert.equal(p.runDir("abc"), "/r/.git/worktrees/w/merge-gate/runs/abc");
  assert.equal(p.approvals, "/r/.git/merge-gate/approvals.jsonl");
  assert.throws(() => p.bodyFile("HEAD"), /No branch/);
});
