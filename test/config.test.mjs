import assert from "node:assert/strict";
import { test } from "node:test";

import { CONFIG_PATH, loadConfig } from "../src/config.mjs";
import { GateRefusal } from "../src/errors.mjs";

const from = (obj) => (p) => (p === CONFIG_PATH ? (typeof obj === "string" ? obj : JSON.stringify(obj)) : null);

test("no config file: the defaults, with base origin/main", () => {
  const cfg = loadConfig(() => null);
  assert.equal(cfg.base, "origin/main");
  assert.equal(cfg.statusContext, "merge-gate/verdict");
  assert.deepEqual(cfg.checks, []);
  assert.equal(cfg.verifier.command, null);
});

test("a configured base branch and status context", () => {
  const cfg = loadConfig(from({ baseBranch: "develop", remote: "up", statusContext: "ci/gate", checks: ["npm test"] }));
  assert.equal(cfg.base, "up/develop");
  assert.equal(cfg.statusContext, "ci/gate");
  assert.equal(cfg.verifier.timeoutMinutes, 45);
});

test("an unknown field refuses: a typo never falls back to a default", () => {
  assert.throws(() => loadConfig(from({ baseBrnach: "x" })), (e) => e instanceof GateRefusal && /baseBrnach/.test(e.message));
  assert.throws(() => loadConfig(from({ verifier: { cmd: [] } })), /cmd/);
});

test("bad values refuse", () => {
  assert.throws(() => loadConfig(from("{")), /not JSON/);
  assert.throws(() => loadConfig(from({ checks: "npm test" })), /checks/);
  assert.throws(() => loadConfig(from({ verifier: { command: "claude -p" } })), /argv/);
  assert.throws(() => loadConfig(from({ baseBranch: "" })), /baseBranch/);
});
