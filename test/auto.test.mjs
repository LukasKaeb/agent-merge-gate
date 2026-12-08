import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { acquireLock, commitMessages, headDifferences, readSwitch, squashBody } from "../src/auto.mjs";
import { tempRepo } from "./helpers.mjs";

const lockFile = () => join(mkdtempSync(join(tmpdir(), "merge-gate-lock-")), "merge.lock");
const clock = () => {
  let t = 0;
  return { now: () => t, sleep: (ms) => (t += ms) };
};

test("the switch is on only for the exact value `on`", () => {
  assert.deepEqual(readSwitch(() => "on\n", "V"), { on: true, shown: "`on`" });
  assert.equal(readSwitch(() => "On\n", "V").on, false);
  assert.equal(readSwitch(() => "on \n", "V").on, false);
  const missing = () => {
    throw Object.assign(new Error("x"), { stderr: "variable V was not found" });
  };
  assert.deepEqual(readSwitch(missing, "V"), { on: false, shown: "not set" });
  const broken = () => {
    throw Object.assign(new Error("x"), { stderr: "HTTP 500" });
  };
  assert.match(readSwitch(broken, "V").shown, /unreadable/);
});

test("the lock is exclusive and released by its holder only", () => {
  const file = lockFile();
  const c = clock();
  const a = acquireLock({ file, pid: 1, ...c, alive: () => true, log: () => {} });
  assert.equal(a.held, true);
  const b = acquireLock({ file, pid: 2, ...c, alive: () => true, log: () => {}, waitMs: 3000 });
  assert.equal(b.held, false);
  assert.equal(b.holder.pid, 1);
  a.release();
  assert.equal(acquireLock({ file, pid: 2, ...c, alive: () => true, log: () => {} }).held, true);
});

test("a dead holder's lock is taken over, with a log line", () => {
  const file = lockFile();
  writeFileSync(file, JSON.stringify({ pid: 999, time: "then" }));
  const logs = [];
  const l = acquireLock({ file, pid: 2, ...clock(), alive: () => false, log: (x) => logs.push(x) });
  assert.equal(l.held, true);
  assert.match(logs[0], /took over the merge lock of pid 999/);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).pid, 2);
});

test("an unreadable lock counts as held: fail closed", () => {
  const file = lockFile();
  writeFileSync(file, "garbage");
  assert.equal(acquireLock({ file, pid: 2, ...clock(), alive: () => false, log: () => {}, waitMs: 2000 }).held, false);
});

test("the squash body keeps the PR's own commits and ends with the trailer", () => {
  assert.equal(squashBody(["feat: a\n", "fix: b"]), "feat: a\n\nfix: b\n\nMerge-gate: auto");
});

test("head equality and commit messages read git against the base", () => {
  const repo = tempRepo();
  repo.commit({ ".merge-gate/risk-paths.json": "{}", "src/a.ts": "a" }, "base");
  repo.git(["push", "-q", "origin", "main"]);
  repo.git(["switch", "-q", "-c", "feature"]);
  repo.commit({ "src/a.ts": "a2" }, "feat: one");
  const head = repo.commit({ ".merge-gate/risk-paths.json": '{"loose":true}' }, "chore: two");
  repo.git(["fetch", "-q", "origin"]);
  assert.deepEqual(headDifferences({ sha: head, git: repo.git, base: "origin/main" }), [".merge-gate/risk-paths.json"]);
  assert.deepEqual(commitMessages({ sha: head, git: repo.git, base: "origin/main" }), ["feat: one", "chore: two"]);
});
