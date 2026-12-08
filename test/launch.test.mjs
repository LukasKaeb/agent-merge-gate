import assert from "node:assert/strict";
import { test } from "node:test";

import { childEnv, DEFAULT_COMMAND, fill, runVerify, verifierArgv } from "../src/launch.mjs";
import { SESSION_VAR } from "../src/verdict.mjs";
import { SHA } from "./helpers.mjs";

function fakes({ dirty = false, body = "## Why\n", checkCode = 0, verdict = { result: "pass", review: { findings: [] }, unproven: 0 }, env = {} } = {}) {
  const files = { "/body/feature-x.md": body };
  const calls = { spawn: [], shell: [], log: [] };
  const deps = {
    git: (args) => {
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return "feature/x\n";
      if (args[0] === "rev-parse") return `${SHA}\n`;
      if (args[0] === "status" && args[1] === "--porcelain") return dirty ? " M a\n" : "";
      return "";
    },
    env: { CLAUDE_CODE_SESSION_ID: "author-1", ...env },
    cfg: { checks: ["npm test"], base: "origin/main", verifier: { command: null, timeoutMinutes: 1 } },
    paths: { bodyFile: () => "/body/feature-x.md", runDir: (sha) => `/run/${sha}` },
    gate: "merge-gate",
    prompt: "verify {sha} against {base}, write to {runDir}",
    readFile: (p) => files[p] ?? null,
    writeFile: (p, t) => (files[p] = t),
    removeFile: (p) => delete files[p],
    uuid: () => "v-1",
    shell: async (c) => (calls.shell.push(c), { code: checkCode, output: "ok" }),
    spawn: async (cmd, args, opts) => {
      calls.spawn.push({ cmd, args, opts });
      if (verdict) files[`/run/${SHA}/verdict.json`] = JSON.stringify(verdict);
      return { code: 0, stdout: "{}", timedOut: false };
    },
    log: (l) => calls.log.push(l),
    now: () => 0,
  };
  return { deps, files, calls };
}

test("verify runs the checks, writes the launch record, starts the verifier with its own session", async () => {
  const { deps, files, calls } = fakes();
  const out = await runVerify({}, deps);
  assert.equal(out.code, 0);
  assert.deepEqual(calls.shell, ["npm test"]);
  const launch = JSON.parse(files[`/run/${SHA}/launch.json`]);
  assert.equal(launch.verifierSession, "v-1");
  assert.equal(launch.launchedBy, "author-1");
  assert.equal(files[`/run/${SHA}/pr-body.md`], "## Why\n");
  const { cmd, args, opts } = calls.spawn[0];
  assert.equal(cmd, "claude");
  assert.equal(args[1], `verify ${SHA} against origin/main, write to /run/${SHA}`);
  assert.equal(opts.env[SESSION_VAR], "v-1");
  assert.equal(opts.env.CLAUDE_CODE_SESSION_ID, undefined);
});

test("a failed check stops the launch before any verifier cost", async () => {
  const { deps, calls } = fakes({ checkCode: 2 });
  const out = await runVerify({}, deps);
  assert.equal(out.code, 1);
  assert.equal(calls.spawn.length, 0);
});

test("refusals: dirty tree, no body file, a verifier launching a verifier", async () => {
  await assert.rejects(runVerify({}, fakes({ dirty: true }).deps), /dirty/);
  await assert.rejects(runVerify({}, fakes({ body: null }).deps), /No PR body file/);
  await assert.rejects(runVerify({}, fakes({ env: { [SESSION_VAR]: "v-0" } }).deps), /cannot launch another verifier/);
});

test("no verdict written: exit 1", async () => {
  const { deps } = fakes({ verdict: null });
  assert.equal((await runVerify({}, deps)).code, 1);
});

test("a configured command gets the placeholders filled", () => {
  const values = { sha: "s", base: "b", runDir: "/r", session: "x", gate: "g", prompt: "p" };
  assert.deepEqual(verifierArgv(["codex", "exec", "{prompt}", "--out", "{runDir}/x"], values), ["codex", "exec", "p", "--out", "/r/x"]);
  assert.equal(verifierArgv(null, values)[0], DEFAULT_COMMAND[0]);
  assert.equal(fill("{gate} verdict --sha {sha} {unknown}", values), "g verdict --sha s {unknown}");
  assert.deepEqual(childEnv({ CLAUDECODE: "1", PATH: "/bin" }, "v"), { PATH: "/bin", [SESSION_VAR]: "v" });
});
