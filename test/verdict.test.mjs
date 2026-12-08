import assert from "node:assert/strict";
import { test } from "node:test";

import { GateRefusal } from "../src/errors.mjs";
import { bodyHash } from "../src/paths.mjs";
import { buildVerdict, parseFindings, runVerdict, SESSION_VAR } from "../src/verdict.mjs";
import { SHA } from "./helpers.mjs";

const BODY = "## Why\n\nA change.\n";
const launch = (over = {}) => ({ sha: SHA, verifierSession: "v-1", launchedBy: "author-1", checks: ["npm test"], body: { file: "b.md", sha256: bodyHash(BODY) }, ...over });
const input = (over = {}) => ({
  sha: SHA,
  head: SHA,
  dirty: false,
  sessionId: "v-1",
  launch: launch(),
  bodyCopy: BODY,
  checks: { sha: SHA, results: [{ command: "npm test", code: 0 }] },
  findings: [],
  classification: { risk: "low", reasons: [] },
  baseSha: "b".repeat(40),
  baseTip: "c".repeat(40),
  now: "2026-01-01T00:00:00Z",
  ...over,
});
const refused = (over, re) => assert.throws(() => buildVerdict(input(over)), (e) => e instanceof GateRefusal && re.test(e.message));
const proof = { command: "npm test", output: "1 failing" };

test("a clean run passes", () => {
  const v = buildVerdict(input());
  assert.equal(v.result, "pass");
  assert.equal(v.unproven, 0);
  assert.deepEqual(v.verifier, { sessionId: "v-1", launchedBy: "author-1" });
});

test("only the launched verifier session may write a verdict", () => {
  refused({ sessionId: undefined }, /verifier session/);
  refused({ sessionId: "someone-else" }, /verifier session/);
  refused({ launch: launch({ verifierSession: "author-1" }), sessionId: "author-1" }, /launched the verifier itself/);
  refused({ launch: null }, /No launch record/);
  refused({ launch: launch({ sha: "d".repeat(40) }) }, /launch record is for/);
});

test("the verdict is for the launched head and body only", () => {
  refused({ head: "d".repeat(40) }, /HEAD is/);
  refused({ bodyCopy: null }, /No PR body copy/);
  refused({ bodyCopy: `${BODY}\nmore` }, /changed after the launch/);
});

test("a dirty tree, a failed or missing check fails the verdict", () => {
  assert.deepEqual(buildVerdict(input({ dirty: true })).failures.map((f) => f.rule), ["dirty-tree"]);
  assert.deepEqual(buildVerdict(input({ checks: { sha: SHA, results: [{ command: "npm test", code: 1 }] } })).failures.map((f) => f.rule), ["check-failed"]);
  assert.deepEqual(buildVerdict(input({ checks: null })).failures.map((f) => f.rule), ["no-checks"]);
  assert.deepEqual(buildVerdict(input({ checks: { sha: "d".repeat(40), results: [] } })).failures.map((f) => f.rule), ["no-checks"]);
});

test("a proven blocker or should-fix fails; an unproven one counts as unproven; nits never gate", () => {
  const v = buildVerdict(input({ findings: [
    { severity: "blocker", file: "src/a.ts", line: 3, claim: "breaks", proof },
    { severity: "should-fix", file: null, line: null, claim: "maybe", proof: null },
    { severity: "should-fix", file: null, line: null, claim: "empty proof", proof: { command: "x", output: "" } },
    { severity: "nit", file: null, line: null, claim: "style", proof: null },
  ] }));
  assert.equal(v.result, "fail");
  assert.deepEqual(v.failures.map((f) => f.message), ["blocker src/a.ts:3: breaks"]);
  assert.equal(v.unproven, 2);
  assert.deepEqual(v.review.findings.map((f) => f.status), ["proven", "unproven", "unproven", "info"]);
});

test("parseFindings refuses a malformed file", () => {
  assert.throws(() => parseFindings("nope"), /not JSON/);
  assert.throws(() => parseFindings('{"findings":[],"extra":1}'), /exactly/);
  assert.throws(() => parseFindings('{"findings":[{"severity":"huge","claim":"x"}]}'), /severity/);
  assert.throws(() => parseFindings('{"findings":[{"severity":"nit","claim":" "}]}'), /claim is empty/);
  assert.throws(() => parseFindings('{"findings":[{"severity":"nit","claim":"x","proof":"ran it"}]}'), /proof/);
  assert.throws(() => parseFindings('{"findings":[{"severity":"nit","claim":"x","why":1}]}'), /unknown field/);
});

test("runVerdict refuses the caller before reading findings, then writes the verdict", () => {
  const files = {
    "/run/launch.json": JSON.stringify(launch()),
    "/run/checks.json": JSON.stringify({ sha: SHA, results: [{ command: "npm test", code: 0 }] }),
    "/run/pr-body.md": BODY,
    "/run/findings.json": '{"findings":[]}',
  };
  const written = {};
  const git = (args) => (args[0] === "status" ? "" : args[0] === "rev-parse" && args[1] === "HEAD" ? SHA : "e".repeat(40));
  const deps = (env) => ({ git, env, readFile: (p) => files[p] ?? null, writeFile: (p, t) => (written[p] = t), classify: () => ({ risk: "low", reasons: [] }), runDir: "/run", base: "origin/main", now: () => "t" });
  assert.throws(() => runVerdict({ sha: SHA, findingsFile: "/run/missing.json" }, deps({})), /verifier session/);
  const v = runVerdict({ sha: SHA, findingsFile: "/run/findings.json" }, deps({ [SESSION_VAR]: "v-1" }));
  assert.equal(v.result, "pass");
  assert.equal(JSON.parse(written["/run/verdict.json"]).headSha, SHA);
});
