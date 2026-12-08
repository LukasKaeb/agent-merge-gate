import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { tempRepo } from "./helpers.mjs";

const BIN = fileURLToPath(new URL("../bin/merge-gate.mjs", import.meta.url));
const cli = (dir, args, env = {}) => {
  const env0 = { ...process.env };
  for (const k of ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "MERGE_GATE_VERIFIER_SESSION"]) delete env0[k];
  Object.assign(env0, env);
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: dir, encoding: "utf8", env: env0 });
  return { code: r.status, out: r.stdout + r.stderr };
};

// A repo with the example rules on origin/main and a feature branch.
function project(verifierScript) {
  const repo = tempRepo();
  repo.commit({ "README.md": "hi\n", "src/a.js": "a\n" }, "start");
  assert.equal(cli(repo.dir, ["init"]).code, 0);
  const config = JSON.parse(readFileSync(`${repo.dir}/.merge-gate/config.json`, "utf8"));
  config.checks = ["true"];
  config.verifier.command = ["sh", "-c", verifierScript];
  writeFileSync(`${repo.dir}/.merge-gate/config.json`, JSON.stringify(config, null, 2));
  repo.commit({}, "gate");
  repo.git(["push", "-q", "origin", "main"]);
  repo.git(["switch", "-q", "-c", "feature/x"]);
  return repo;
}

const writeBody = (repo, text) => {
  const file = cli(repo.dir, ["body-file"]).out.trim();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
};

test("init, classify: LOW exits 0, RISKY exits 1 with the reason", () => {
  const repo = project("true");
  repo.commit({ "src/a.js": "a2\n" }, "low change");
  const low = cli(repo.dir, ["classify"]);
  assert.equal(low.code, 0, low.out);
  assert.match(low.out, /^LOW \(rules from origin\/main\)/);
  repo.commit({ "package.json": "{}\n" }, "dependency");
  const risky = cli(repo.dir, ["classify", "--json"]);
  assert.equal(risky.code, 1);
  assert.equal(JSON.parse(risky.out).reasons[0].detail.split(":")[0], "dependencies");
});

test("verify: the checks run, the verifier writes findings, the gate writes a pass verdict", () => {
  const script = `printf '{"findings":[]}' > {runDir}/findings.json && {gate} verdict --sha {sha} --findings {runDir}/findings.json`;
  const repo = project(script);
  const head = repo.commit({ "src/a.js": "a2\n" }, "low change");
  writeBody(repo, "## Why\n\nA change.\n");
  const r = cli(repo.dir, ["verify"], { CLAUDE_CODE_SESSION_ID: "author-1" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /verdict: result=pass findings=0 unproven=0/);
  const gitDir = repo.git(["rev-parse", "--path-format=absolute", "--git-dir"]).trim();
  const v = JSON.parse(readFileSync(`${gitDir}/merge-gate/runs/${head}/verdict.json`, "utf8"));
  assert.equal(v.classification.risk, "low");
  assert.equal(v.verifier.launchedBy, "author-1");
  assert.deepEqual(v.checks.map((c) => [c.command, c.code]), [["true", 0]]);
});

test("verdict refuses the author's own session", () => {
  const repo = project("true");
  const head = repo.commit({ "src/a.js": "a2\n" }, "low change");
  writeBody(repo, "## Why\n");
  cli(repo.dir, ["verify"]);
  writeFileSync(`${repo.root}/findings.json`, '{"findings":[]}');
  const r = cli(repo.dir, ["verdict", "--sha", head, "--findings", `${repo.root}/findings.json`]);
  assert.equal(r.code, 1);
  assert.match(r.out, /written by the verifier session/);
});

test("verify refuses a dirty tree and a missing body file", () => {
  const repo = project("true");
  repo.commit({ "src/a.js": "a2\n" }, "change");
  assert.match(cli(repo.dir, ["verify"]).out, /No PR body file/);
  writeBody(repo, "x");
  repo.write({ "src/a.js": "dirty\n" });
  assert.match(cli(repo.dir, ["verify"]).out, /tree is dirty/);
});

test("a usage error exits 2 with the usage", () => {
  const repo = project("true");
  const r = cli(repo.dir, ["check", "7", "abc"]);
  assert.equal(r.code, 2);
  assert.match(r.out, /full 40-character head SHA/);
});
