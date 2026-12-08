import assert from "node:assert/strict";
import { test } from "node:test";

import { GateRefusal } from "../src/errors.mjs";
import { bodyHash } from "../src/paths.mjs";
import { approvalPayload, checkedPayload, parseDescription, runApprove, runCheck, runPost, statusPayload } from "../src/status.mjs";
import { BASE, SHA } from "./helpers.mjs";

const CTX = "merge-gate/verdict";
const cfg = { baseBranch: "main", base: "origin/main", statusContext: CTX, autoMergeVariable: "MERGE_GATE_AUTO_MERGE" };
const paths = { runDir: (sha) => `/run/${sha}`, bodyFile: (b) => `/body/${b}.md` };
const BODY = "## Why\n\nA change.\n";
const HASH = bodyHash(BODY);
const LOW = { risk: "low", reasons: [] };
const RISKY = { risk: "risky", reasons: [{ rule: "path", file: "src/auth/a.ts", detail: "auth: accounts" }] };
const verdict = (over = {}) => ({ schema: 1, headSha: SHA, baseSha: BASE, body: { sha256: HASH }, classification: LOW, verifier: { sessionId: "v-1" }, result: "pass", failures: [], unproven: 0, ...over });
const h = (x) => x.slice(0, 12);
const AWAITING = `v1 pass low base=${h(BASE)} body=${h(HASH)}; awaiting merge check`;

// A fake GitHub behind `gh(args)`.
function github({ status = null, view = {}, variable = "on", mergeFails = false } = {}) {
  const gh = { posted: [], merged: [], statuses: status ? [{ context: CTX, ...status }] : [] };
  gh.view = { headRefOid: SHA, baseRefName: "main", headRefName: "feature", body: BODY, state: "OPEN", isDraft: false, title: "A change", ...view };
  gh.call = (args) => {
    if (args[0] === "pr" && args[1] === "view") return JSON.stringify(gh.view);
    if (args[0] === "api" && args[1] === "-X") {
      const get = (k) => args.find((a) => a.startsWith(`${k}=`)).slice(k.length + 1);
      const p = { state: get("state"), context: get("context"), description: get("description") };
      gh.posted.push(p);
      gh.statuses = [p, ...gh.statuses.filter((s) => s.context !== p.context)];
      return "{}";
    }
    if (args[0] === "api") return JSON.stringify({ statuses: gh.statuses });
    if (args[0] === "variable") {
      if (variable === null) throw Object.assign(new Error("x"), { stderr: "variable MERGE_GATE_AUTO_MERGE was not found" });
      return `${variable}\n`;
    }
    if (args[0] === "pr" && args[1] === "merge") {
      if (mergeFails) throw Object.assign(new Error("x"), { stderr: "not mergeable" });
      gh.merged.push(args);
      return "";
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  return gh;
}

function checkDeps(gh, { fresh = LOW, stale = false, headFiles = [] } = {}) {
  const log = [];
  return {
    log,
    deps: {
      gh: gh.call,
      cfg,
      paths,
      fetch: () => {},
      classify: () => fresh,
      prFiles: () => ["src/a.ts"],
      stale: () => ({ stale, reason: stale ? "origin/main changed 1 file(s)" : null, baseSha: BASE, baseTip: BASE, touched: stale ? ["src/a.ts"] : [] }),
      appendLog: () => {},
      lock: () => ({ held: true, file: "/lock", owns: () => true, release: () => {} }),
      headEquality: () => headFiles,
      commitMessages: () => ["feat: a"],
      log: (l) => log.push(l),
      now: () => "t",
      recordApproval: () => {},
    },
  };
}

test("payloads: LOW awaits the merge check; RISKY or unproven needs the operator; fail is red", () => {
  assert.deepEqual(statusPayload({ verdict: verdict(), classification: LOW, context: CTX }), { context: CTX, state: "pending", description: AWAITING });
  assert.match(statusPayload({ verdict: verdict(), classification: RISKY, context: CTX }).description, /operator approval needed: path src\/auth\/a\.ts$/);
  assert.match(statusPayload({ verdict: verdict({ unproven: 2 }), classification: LOW, context: CTX }).description, /^v1 pass low unproven=2 .* 2 unproven finding\(s\)$/);
  assert.equal(statusPayload({ verdict: verdict({ result: "fail", failures: [{ message: "m" }] }), classification: LOW, context: CTX }).state, "failure");
  assert.equal(statusPayload({ verdict: null, classification: LOW, context: CTX }).description, "v1 none; no gate verdict for this SHA");
  const long = statusPayload({ verdict: verdict({ result: "fail", failures: [{ message: "m".repeat(300) }] }), classification: LOW, context: CTX });
  assert.ok(long.description.length <= 140);
});

test("parseDescription reads only the gate's own texts", () => {
  assert.deepEqual(parseDescription(AWAITING), { kind: "verified", result: "pass", risk: "low", unproven: 0, base: h(BASE), body: h(HASH) });
  assert.equal(parseDescription(approvalPayload({ base: BASE, body: HASH, context: CTX }).description).kind, "approved");
  assert.equal(parseDescription("looks good to me").kind, "unknown");
  assert.equal(parseDescription("v1 pass low unproven=x base=aaaaaaaaaaaa").kind, "unknown");
});

test("post: the launched verifier's verdict, the same body, posted as awaiting", () => {
  const gh = github();
  const files = { [`/run/${SHA}/verdict.json`]: JSON.stringify(verdict()), [`/run/${SHA}/launch.json`]: JSON.stringify({ sha: SHA, verifierSession: "v-1" }), "/body/feature.md": BODY };
  const deps = { gh: gh.call, readFile: (p) => files[p] ?? null, classify: () => LOW, log: () => {}, cfg, paths };
  runPost({ pr: 7, sha: SHA }, deps);
  assert.deepEqual(gh.posted, [{ state: "pending", context: CTX, description: AWAITING }]);

  gh.view.body = `${BODY}\n- [x] ticked`;
  assert.throws(() => runPost({ pr: 7, sha: SHA }, deps), /differs from the body the verifier read/);
  gh.view.body = BODY;
  gh.view.baseRefName = "release";
  assert.throws(() => runPost({ pr: 7, sha: SHA }, deps), /base is release, not main/);
  gh.view.baseRefName = "main";
  files[`/run/${SHA}/launch.json`] = JSON.stringify({ sha: SHA, verifierSession: "v-2" });
  assert.throws(() => runPost({ pr: 7, sha: SHA }, deps), /not written by the launched verifier/);
  delete files[`/run/${SHA}/verdict.json`];
  assert.throws(() => runPost({ pr: 7, sha: SHA }, deps), GateRefusal);
});

test("post: a fresh RISKY classification makes a LOW verdict pending for the operator", () => {
  const gh = github();
  const files = { [`/run/${SHA}/verdict.json`]: JSON.stringify(verdict()), [`/run/${SHA}/launch.json`]: JSON.stringify({ sha: SHA, verifierSession: "v-1" }), "/body/feature.md": BODY };
  runPost({ pr: 7, sha: SHA }, { gh: gh.call, readFile: (p) => files[p] ?? null, classify: () => RISKY, log: () => {}, cfg, paths });
  assert.match(gh.posted[0].description, /^v1 pass risky .*operator approval needed/);
});

test("check: a verified LOW status answers AUTO and turns green", () => {
  const gh = github({ status: { state: "pending", description: AWAITING } });
  const { deps } = checkDeps(gh);
  assert.equal(runCheck({ pr: 7, sha: SHA }, deps).answer, "AUTO");
  assert.deepEqual(gh.posted, [checkedPayload({ base: h(BASE), body: h(HASH), context: CTX })]);
});

test("check: HUMAN for no status, a RISKY pending, a changed body, a fresh RISKY, a stale base", () => {
  const cases = [
    [github(), {}, /no merge-gate\/verdict status/],
    [github({ status: { state: "pending", description: `v1 pass risky base=${h(BASE)} body=${h(HASH)}; verified; operator approval needed: path x` } }), {}, /operator approval needed/],
    [github({ status: { state: "pending", description: AWAITING }, view: { body: "edited" } }), {}, /PR body changed/],
    [github({ status: { state: "pending", description: AWAITING } }), { fresh: RISKY }, /fresh classification .* is RISKY/],
    [github({ status: { state: "pending", description: AWAITING } }), { stale: true }, /stale:/],
    [github({ status: { state: "success", description: "LGTM" } }), {}, /not written by the gate/],
    [github({ status: { state: "pending", description: AWAITING }, view: { isDraft: true } }), {}, /draft/],
  ];
  for (const [gh, opts, re] of cases) {
    const r = runCheck({ pr: 7, sha: SHA }, checkDeps(gh, opts).deps);
    assert.equal(r.answer, "HUMAN");
    assert.match(r.reasons.join("\n"), re);
  }
});

test("check: stale turns a pending status red; a dry run posts nothing", () => {
  const gh = github({ status: { state: "pending", description: AWAITING } });
  runCheck({ pr: 7, sha: SHA }, checkDeps(gh, { stale: true }).deps);
  assert.equal(gh.posted[0].state, "failure");
  assert.match(gh.posted[0].description, /^v1 stale /);
  const dry = github({ status: { state: "pending", description: AWAITING } });
  assert.equal(runCheck({ pr: 7, sha: SHA, dryRun: true }, checkDeps(dry).deps).answer, "AUTO");
  assert.deepEqual(dry.posted, []);
});

test("check --auto: merges only with the switch on, under the lock, with equal gate files", () => {
  const gh = github({ status: { state: "pending", description: AWAITING } });
  const r = runCheck({ pr: 7, sha: SHA, auto: true }, checkDeps(gh).deps);
  assert.equal(r.merged, true);
  assert.equal(gh.merged.length, 1);
  assert.ok(gh.merged[0].includes("--match-head-commit"));
  assert.match(gh.merged[0].at(-1), /Merge-gate: auto$/);

  const off = github({ status: { state: "pending", description: AWAITING }, variable: null });
  assert.match(runCheck({ pr: 7, sha: SHA, auto: true }, checkDeps(off).deps).reasons[0], /auto-merge is off .* not set/);
  assert.equal(off.merged.length, 0);

  const changed = github({ status: { state: "pending", description: AWAITING } });
  const c = runCheck({ pr: 7, sha: SHA, auto: true }, checkDeps(changed, { headFiles: [".merge-gate/risk-paths.json"] }).deps);
  assert.equal(c.answer, "HUMAN");
  assert.equal(changed.merged.length, 0);

  const approved = github({ status: approvalPayload({ base: BASE, body: HASH, context: CTX }) });
  assert.match(runCheck({ pr: 7, sha: SHA, auto: true }, checkDeps(approved).deps).reasons[0], /operator approved/);
  assert.equal(approved.merged.length, 0);
});

test("check --auto: a refused merge puts the status back to awaiting", () => {
  const gh = github({ status: { state: "pending", description: AWAITING }, mergeFails: true });
  const r = runCheck({ pr: 7, sha: SHA, auto: true }, checkDeps(gh).deps);
  assert.equal(r.answer, "HUMAN");
  assert.match(r.reasons[0], /refused the merge/);
  assert.equal(gh.statuses[0].description, AWAITING);
});

const RISKY_PENDING = `v1 pass risky base=${h(BASE)} body=${h(HASH)}; verified; operator approval needed: path src/auth/a.ts`;

test("approve: only in a TTY, outside an agent, with the typed SHA prefix", async () => {
  const run = (gh, over = {}) => runApprove({ pr: 7, sha: SHA }, { ...checkDeps(gh, { fresh: RISKY }).deps, isTTY: true, env: {}, prompt: async () => SHA.slice(0, 8), ...over });
  await assert.rejects(run(github({ status: { state: "pending", description: RISKY_PENDING } }), { isTTY: false }), /TTY/);
  await assert.rejects(run(github({ status: { state: "pending", description: RISKY_PENDING } }), { env: { CLAUDECODE: "1" } }), /agent session/);
  await assert.rejects(run(github({ status: { state: "pending", description: RISKY_PENDING } }), { prompt: async () => "nope" }), /does not match/);
  await assert.rejects(run(github({ status: { state: "failure", description: "v1 fail base=x" } })), /No pending verified/);
  const gh = github({ status: { state: "pending", description: RISKY_PENDING } });
  const p = await run(gh);
  assert.equal(p.state, "success");
  assert.match(gh.posted[0].description, /^operator approved, risky, /);
});

test("approve refuses a LOW verified PR: check turns it green, not a person", async () => {
  const gh = github({ status: { state: "pending", description: AWAITING } });
  await assert.rejects(
    runApprove({ pr: 7, sha: SHA }, { ...checkDeps(gh).deps, isTTY: true, env: {}, prompt: async () => SHA.slice(0, 8) }),
    /needs no approval/,
  );
});
