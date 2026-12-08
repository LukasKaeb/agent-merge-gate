import assert from "node:assert/strict";
import { test } from "node:test";

import { checkRules, classify, classifyRange, parseNameStatus } from "../src/classify.mjs";
import { GateRefusal } from "../src/errors.mjs";
import { RULES, tempRepo } from "./helpers.mjs";

const run = (files) => classify({ files, rules: RULES, rulesFrom: "origin/main", rulesPath: ".merge-gate/risk-paths.json" });

test("a change inside listed low areas is LOW", () => {
  const r = run([{ status: "M", path: "src/app.ts" }, { status: "A", path: "README.md" }]);
  assert.equal(r.risk, "low");
  assert.deepEqual(r.reasons, []);
});

test("a risky group makes the PR RISKY, with the group and reason", () => {
  const r = run([{ status: "M", path: "src/auth/login.ts" }]);
  assert.equal(r.risk, "risky");
  assert.deepEqual(r.reasons, [{ rule: "path", file: "src/auth/login.ts", detail: "auth: accounts" }]);
});

test("fail closed: an unlisted top-level directory or root file is RISKY", () => {
  const r = run([{ status: "A", path: "scripts/x.sh" }, { status: "A", path: "Makefile" }]);
  assert.deepEqual(r.reasons.map((x) => x.rule), ["not-listed", "not-listed"]);
  assert.match(r.reasons[0].detail, /top-level directory `scripts\/`/);
  assert.match(r.reasons[1].detail, /root file/);
});

test("a rename counts both names: moving a file out of a risky group is risky", () => {
  const r = run([{ status: "R", score: 100, from: "src/auth/a.ts", path: "src/a.ts" }]);
  assert.equal(r.risk, "risky");
  assert.equal(r.reasons[0].file, "src/auth/a.ts");
});

test("a deleted test, or one renamed out of the test globs, removes a check", () => {
  assert.deepEqual(run([{ status: "D", path: "test/a.test.ts" }]).reasons.map((x) => x.rule), ["deleted-test"]);
  const moved = run([{ status: "R", score: 90, from: "test/a.test.ts", path: "docs/a.md" }]);
  assert.ok(moved.reasons.some((x) => x.rule === "deleted-test" && x.file === "test/a.test.ts"));
  assert.equal(run([{ status: "D", path: "src/old.ts" }]).risk, "low");
});

test("parseNameStatus reads renames and refuses what it cannot read", () => {
  assert.deepEqual(parseNameStatus("M\0a\0R087\0b\0c\0"), [
    { status: "M", path: "a" },
    { status: "R", score: 87, from: "b", path: "c" },
  ]);
  assert.deepEqual(parseNameStatus(""), []);
  assert.throws(() => parseNameStatus("M\0a"), /no final NUL/);
  assert.throws(() => parseNameStatus("Z\0a\0"), /status/);
});

test("checkRules refuses a malformed rules file", () => {
  assert.throws(() => checkRules({}, "x"), GateRefusal);
  assert.throws(() => checkRules({ risky: { a: { globs: [] } } }, "x"), /reason/);
  assert.throws(() => checkRules({ risky: {}, low: { topLevel: "src" } }, "x"), /topLevel/);
  assert.doesNotThrow(() => checkRules(RULES, "x"));
});

test("classifyRange reads the rules from the base, never from the PR", () => {
  const repo = tempRepo();
  repo.commit({ ".merge-gate/risk-paths.json": JSON.stringify(RULES), "src/a.ts": "a" }, "base");
  repo.git(["push", "-q", "origin", "main"]);
  repo.git(["switch", "-q", "-c", "feature"]);
  // The PR loosens the rules: everything low. The base's rules still judge it.
  const loose = { risky: {}, low: { topLevel: ["src", ".merge-gate"], rootFiles: [] } };
  const head = repo.commit({ ".merge-gate/risk-paths.json": JSON.stringify(loose), "src/auth/x.ts": "x" }, "pr");
  const r = classifyRange({ base: "origin/main", head, git: repo.git, rulesPath: ".merge-gate/risk-paths.json" });
  assert.equal(r.rulesFrom, "origin/main");
  assert.deepEqual(r.reasons.map((x) => `${x.rule} ${x.file}`).sort(), ["path .merge-gate/risk-paths.json", "path src/auth/x.ts"]);
  assert.deepEqual(r.neverLow, ["gate"]);
});

test("a base with no rules file is RISKY; the PR's copy judges the rest", () => {
  const repo = tempRepo();
  repo.commit({ "README.md": "hi" }, "base");
  repo.git(["push", "-q", "origin", "main"]);
  repo.git(["switch", "-q", "-c", "feature"]);
  const head = repo.commit({ ".merge-gate/risk-paths.json": JSON.stringify(RULES) }, "rules");
  const r = classifyRange({ base: "origin/main", head, git: repo.git, rulesPath: ".merge-gate/risk-paths.json" });
  assert.equal(r.risk, "risky");
  assert.equal(r.reasons[0].rule, "rules-not-on-base");
  assert.match(r.rulesFrom, /base has none/);
});
