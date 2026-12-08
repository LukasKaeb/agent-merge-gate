// The verdict as a commit status (docs/design.md). `post` turns the verdict
// of this worktree into the status on the PR's head SHA. The merge-time
// `check` reads GitHub and git only, because the run directory is per
// worktree.
//
// The description carries what the merge-time check needs: the verdict's
// base and the hash of the PR body the verifier read.
//   v1 pass low base=<12 hex> body=<12 hex>; awaiting merge check     (pending, by post)
//   v1 pass low base=… body=…; merge check passed                     (success, by check)
//   v1 pass risky [unproven=<n>] base=… body=…; verified; operator approval needed: <reason>
//   v1 fail base=… body=…; <first failure>
//   v1 none; no gate verdict for this SHA
//   v1 stale base=… body=…; stale: <base> changed <n> files this PR touches
//   operator approved, risky, base=… body=…
import { headReason, lateOffReason, lockReason, lostLockReason, mergeArgs, mergeReason, offReason, readSwitch, squashBody, takeoverReason } from "./auto.mjs";
import { GateRefusal } from "./errors.mjs";
import { bodyHash, firstDifferentLine } from "./paths.mjs";
import { logLine } from "./stale.mjs";
import { VERDICT_SCHEMA } from "./verdict.mjs";

export const DESCRIPTION_MAX = 140;
const h12 = (hex) => String(hex).slice(0, 12);
const cut = (text) => (text.length <= DESCRIPTION_MAX ? text : `${text.slice(0, DESCRIPTION_MAX - 1)}…`);
export const payload = (context, state, description) => ({ context, state, description: cut(description) });
const tags = (verdict) => `base=${h12(verdict.baseSha)} body=${h12(verdict.body.sha256)}`;
const short = (sha) => String(sha).slice(0, 8);
const ZERO = "0".repeat(12);

// `classification` is the risk at post time (the verdict's, made stricter by
// a fresh run).
export function statusPayload({ verdict, classification, context }) {
  if (!verdict) return payload(context, "failure", "v1 none; no gate verdict for this SHA");
  if (verdict.result !== "pass") return payload(context, "failure", `v1 fail ${tags(verdict)}; ${verdict.failures?.[0]?.message ?? "verdict failed"}`);
  const unproven = verdict.unproven ?? 0;
  // A LOW status is not green until `check` runs.
  if (classification.risk === "low" && unproven === 0) return awaitingPayload({ base: verdict.baseSha, body: verdict.body.sha256, context });
  const first = classification.reasons?.[0];
  const why = classification.risk === "risky" && first ? `${first.rule}${first.file ? ` ${first.file}` : ""}` : `${unproven} unproven finding(s)`;
  return payload(context, "pending", `v1 pass ${classification.risk}${unproven ? ` unproven=${unproven}` : ""} ${tags(verdict)}; verified; operator approval needed: ${why}`);
}

export const awaitingPayload = ({ base, body, context }) => payload(context, "pending", `v1 pass low base=${h12(base)} body=${h12(body)}; awaiting merge check`);
// Only `check` writes it, on an `AUTO` answer.
export const checkedPayload = ({ base, body, context }) => payload(context, "success", `v1 pass low base=${h12(base)} body=${h12(body)}; merge check passed`);
export const approvalPayload = ({ base, body, context }) => payload(context, "success", `operator approved, risky, base=${h12(base)} body=${h12(body)}`);
export const stalePayload = ({ base, body, count, baseRef, context }) =>
  payload(context, "failure", `v1 stale base=${h12(base)} body=${h12(body)}; stale: ${baseRef} changed ${count} files this PR touches`);

// Only the exact text `post` writes counts as awaiting; any other pending
// text stays HUMAN.
const AWAITING_TEXT = /^v1 pass low base=[0-9a-f]{12} body=[0-9a-f]{12}; awaiting merge check$/;
const awaitingCheck = (status, parsed) => status.state === "pending" && parsed.kind === "verified" && AWAITING_TEXT.test(status.description);

// kind: verified | approved | failed | stale | none | unknown. A description
// this file did not write is `unknown`, so it never counts as a verdict.
export function parseDescription(description) {
  const text = String(description ?? "");
  const base = /\bbase=([0-9a-f]{12})\b/.exec(text)?.[1] ?? null;
  const body = /\bbody=([0-9a-f]{12})\b/.exec(text)?.[1] ?? null;
  const u = /\bunproven=(\S*)/.exec(text)?.[1] ?? "0";
  if (!/^(0|[1-9]\d*)$/.test(u)) return { kind: "unknown", result: null, risk: null, unproven: 0, base: null, body: null };
  const unproven = Number(u);
  if (/^operator approved, risky, /.test(text)) return { kind: "approved", result: "pass", risk: "risky", unproven: 0, base, body };
  const m = /^v1 (pass|fail|none|stale)\b(?: (low|risky)\b)?/.exec(text);
  if (!m) return { kind: "unknown", result: null, risk: null, unproven: 0, base: null, body: null };
  const kind = { pass: "verified", fail: "failed", none: "none", stale: "stale" }[m[1]];
  return { kind, result: m[1], risk: m[2] ?? null, unproven, base, body };
}

export const postStatusArgs = (sha, p) => ["api", "-X", "POST", `repos/{owner}/{repo}/statuses/${sha}`, "-f", `state=${p.state}`, "-f", `context=${p.context}`, "-f", `description=${p.description}`];

const baseMessage = (pr, view, cfg) =>
  `PR #${pr}'s base is ${view.baseRefName}, not ${cfg.baseBranch}: the gate is for PRs into ${cfg.baseBranch}. Retarget it with \`gh pr edit ${pr} --base ${cfg.baseBranch}\`, or the operator merges it by hand.`;

// `merge-gate post <pr> <sha> [--dry-run]`. deps: gh(args) → stdout,
// readFile(path) → text | null, classify({ sha }), log(line), cfg, paths.
export function runPost({ pr, sha, dryRun = false }, deps) {
  const { cfg, paths } = deps;
  const view = JSON.parse(deps.gh(["pr", "view", String(pr), "--json", "headRefOid,baseRefName,headRefName,body"]));
  if (view.headRefOid !== sha) throw new GateRefusal(`PR #${pr}'s head is ${short(view.headRefOid)}, not ${short(sha)}. Post the verdict of the pushed head.`);
  if (view.baseRefName !== cfg.baseBranch) throw new GateRefusal(baseMessage(pr, view, cfg));

  // No local verdict refuses, so a missing file never overwrites a real
  // status; check answers HUMAN anyway.
  const dir = paths.runDir(sha);
  const again = "Run `merge-gate verify` on this head, then post.";
  const verdictText = deps.readFile(`${dir}/verdict.json`);
  if (verdictText == null) throw new GateRefusal(`No gate verdict for ${short(sha)} in this worktree; post where the verifier ran, or ${again}`);
  const verdict = JSON.parse(verdictText);
  if (verdict.schema !== VERDICT_SCHEMA) throw new GateRefusal(`The gate verdict has schema ${verdict.schema ?? "none"}; this gate reads schema ${VERDICT_SCHEMA}. ${again}`);
  if (verdict.headSha !== sha) throw new GateRefusal(`The gate verdict is for ${verdict.headSha ? short(verdict.headSha) : "none"}, not ${short(sha)}. ${again}`);
  const launchText = deps.readFile(`${dir}/launch.json`);
  const launch = launchText == null ? null : JSON.parse(launchText);
  if (!launch || typeof launch !== "object" || Array.isArray(launch) || launch.sha !== sha) {
    throw new GateRefusal(`No launch record for ${short(sha)}, so post cannot tell which verifier wrote the verdict. ${again}`);
  }
  if (!launch.verifierSession || verdict.verifier?.sessionId !== launch.verifierSession) {
    throw new GateRefusal(`The gate verdict was not written by the launched verifier (verdict session ${verdict.verifier?.sessionId ?? "none"}, launched ${launch.verifierSession ?? "none"}). ${again}`);
  }
  const file = paths.bodyFile(view.headRefName);
  const branchBody = deps.readFile(file);
  if (branchBody == null || bodyHash(branchBody) !== verdict.body?.sha256) {
    throw new GateRefusal(`The PR body file changed after the verifier read it. Run \`merge-gate verify\` again, or put the verified text back (\`${dir}/pr-body.md\`).`);
  }
  const line = firstDifferentLine(branchBody, view.body ?? "");
  if (line !== null) {
    throw new GateRefusal(
      `PR #${pr}'s body on GitHub differs from the body the verifier read (\`${file}\`; first difference at line ${line}). Send the verified text with \`gh pr edit ${pr} --body-file ${file}\`, or change the file and run \`merge-gate verify\` again.`,
    );
  }
  const fresh = deps.classify({ sha });
  const risky = fresh.risk === "risky" || verdict.classification?.risk !== "low";
  const reasons = [...(fresh.reasons ?? []), ...(verdict.classification?.reasons ?? [])];
  const p = statusPayload({ verdict, classification: { risk: risky ? "risky" : "low", reasons }, context: cfg.statusContext });
  deps.log(`${dryRun ? "dry run, not posted" : "posting"} on ${short(sha)}: ${JSON.stringify(p)}`);
  if (!dryRun) deps.gh(postStatusArgs(sha, p));
  return p;
}

const staleFix = (cfg) => `Fix: merge \`${cfg.base}\` into the branch, push, run \`merge-gate verify\`, then \`merge-gate post\`.`;

function gateStatus(sha, deps) {
  const combined = JSON.parse(deps.gh(["api", `repos/{owner}/{repo}/commits/${sha}/status`]));
  return (combined.statuses ?? []).find((s) => s.context === deps.cfg.statusContext) ?? null;
}

function readStatus(pr, sha, deps) {
  const view = JSON.parse(deps.gh(["pr", "view", String(pr), "--json", "headRefOid,headRefName,baseRefName,body,state,isDraft,title"]));
  const status = gateStatus(sha, deps);
  return { view, status, parsed: status ? parseDescription(status.description) : null };
}

// The GitHub body now against the body the verifier read.
function bodyReason(pr, view, parsed, deps) {
  if (!parsed.body) return `the ${deps.cfg.statusContext} status has no body= tag, so the PR body cannot be checked: fail closed. Run \`merge-gate verify\`, then post.`;
  if (bodyHash(view.body ?? "").slice(0, 12) === parsed.body) return null;
  return `PR body changed after the verdict. Send the verified text with \`gh pr edit ${pr} --body-file ${deps.paths.bodyFile(view.headRefName)}\`, or change the file and run \`merge-gate verify\` again.`;
}

// A merged, closed or draft PR gets no status change.
function stateReason(pr, view) {
  if (view.state !== "OPEN") return `PR #${pr} is ${String(view.state ?? "in an unknown state").toLowerCase()}: nothing to check; no status changed.`;
  if (view.isDraft) return `PR #${pr} is a draft: nothing to check; no status changed. Mark it ready, then check again.`;
  return null;
}

const APPROVED_REASON = "operator approved (risky): the operator orders this merge.";

function postAwaiting(sha, parsed, deps) {
  const p = awaitingPayload({ base: parsed.base ?? ZERO, body: parsed.body ?? ZERO, context: deps.cfg.statusContext });
  deps.gh(postStatusArgs(sha, p));
  return p;
}

function human(reasons, deps) {
  deps.log(`HUMAN\n- ${reasons[0]}`);
  return { answer: "HUMAN", reasons, stale: null, merged: false };
}

// What `check` judges, after the fetch; `auto` adds head equality. Posts
// `success` on AUTO (with `auto`, returns it for the caller to post), `v1
// stale` or awaiting on HUMAN, never in a dry run. Returns { early } for a PR
// it does not judge.
function judge({ pr, sha, dryRun, auto }, deps) {
  const { cfg } = deps;
  const ctx = cfg.statusContext;
  const { view, status, parsed } = readStatus(pr, sha, deps);
  const early =
    stateReason(pr, view) ??
    (view.headRefOid !== sha ? `PR #${pr}'s head is ${short(view.headRefOid)}, not ${short(sha)}: check the pushed head.` : null) ??
    (view.baseRefName !== cfg.baseBranch ? baseMessage(pr, view, cfg) : null);
  if (early) return { early: human([early], deps) };
  const reasons = [];
  if (!status) reasons.push(`no ${ctx} status on ${short(sha)}: run \`merge-gate verify\`, then \`merge-gate post ${pr} ${sha}\`.`);
  else if (parsed.kind === "approved") reasons.push(APPROVED_REASON);
  else if (parsed.kind === "unknown") reasons.push(`the ${ctx} description was not written by the gate: "${status.description}". Run \`merge-gate verify\`, then post: post replaces it.`);
  else if (awaitingCheck(status, parsed)) {
    // Judged below like a success: body, stale, fresh classification.
  } else if (status.state === "pending") reasons.push(`verified; operator approval needed (${status.description}). The operator runs \`merge-gate approve ${pr} ${sha}\` in a terminal.`);
  else if (status.state !== "success" || parsed.kind !== "verified" || parsed.risk !== "low" || parsed.unproven) {
    reasons.push(`verdict failed or missing: ${status.state} "${status.description}". Fix the failures in the verdict, push, then verify and post again.`);
  }
  if (status && parsed.kind !== "unknown" && parsed.kind !== "none") {
    const changed = bodyReason(pr, view, parsed, deps);
    if (changed) reasons.push(changed);
  }
  // The base's rules may be stricter now than the verdict's.
  if (parsed?.kind === "verified" && parsed.risk === "low") {
    const fresh = deps.classify({ sha });
    if (fresh.risk !== "low") {
      const why = (fresh.reasons ?? []).map((r) => `${r.rule}${r.file ? ` ${r.file}` : ""}`).join("; ");
      reasons.push(`the status says low, but a fresh classification with ${cfg.base}'s rules is RISKY: ${why}. The operator decides; or run \`merge-gate verify\` and post again.`);
    }
  }
  const stale = deps.stale({ base12: parsed?.base ?? null, sha, prFiles: deps.prFiles() });
  if (stale.stale) {
    reasons.push(`stale: ${stale.reason}. ${staleFix(cfg)}`);
    // A green or pending status turns red; a red one stays as it is.
    if (!dryRun && status && (status.state === "success" || status.state === "pending")) {
      deps.gh(postStatusArgs(sha, stalePayload({ base: stale.baseSha ?? parsed.base ?? ZERO, body: parsed.body ?? ZERO, count: stale.touched.length, baseRef: cfg.base, context: ctx })));
    }
  }
  if (auto) {
    const files = deps.headEquality(sha);
    if (files.length) reasons.push(headReason(files, cfg.base));
  }
  const answer = reasons.length ? "HUMAN" : "AUTO";
  // The only place a LOW status turns green. A LOW success judged HUMAN goes
  // back to awaiting; stale posted `v1 stale` above.
  let p = null;
  let success = null;
  if (answer === "AUTO" && status.state === "pending") {
    const checked = checkedPayload({ base: parsed.base, body: parsed.body, context: ctx });
    if (auto && !dryRun) success = checked;
    else {
      p = checked;
      if (!dryRun) deps.gh(postStatusArgs(sha, p));
    }
  } else if (answer === "HUMAN" && !stale.stale && status?.state === "success" && parsed.kind === "verified" && parsed.risk === "low" && !parsed.unproven) {
    p = dryRun ? awaitingPayload({ base: parsed.base ?? ZERO, body: parsed.body ?? ZERO, context: ctx }) : postAwaiting(sha, parsed, deps);
  }
  const lines = p ? [`${dryRun ? "dry run, not posted" : `posted on ${short(sha)}`}: ${p.description}`] : [];
  return { view, status, parsed, answer, reasons, stale, lines, success };
}

// Right before the `success` post: the switch must still be `on`, the status
// the one this run judged, and the lock still this run's.
function lastLook(sha, judged, lock, deps) {
  const variable = deps.cfg.autoMergeVariable;
  const sw = readSwitch(deps.gh, variable);
  if (!sw.on) return lateOffReason(variable, sw.shown);
  const now = gateStatus(sha, deps);
  if (now?.state !== judged.state || now?.description !== judged.description) {
    const show = (x) => (x ? `${x.state} "${x.description}"` : "none");
    return `the status changed while this run judged it (${show(judged)} became ${show(now)}): another run wrote it. Stop and report this to the operator.`;
  }
  if (!lock.owns()) return lostLockReason(lock.file);
  return null;
}

function report({ answer, reasons, stale, lines }, { pr, sha, auto = false, merged = false }, deps) {
  deps.appendLog(logLine({ command: "check", pr, sha, answer, stale, auto, merged, now: deps.now() }));
  deps.log([answer, ...reasons.map((r) => `- ${r}`), ...lines].join("\n"));
  return { answer, reasons, stale, merged };
}

// `merge-gate check <pr> <sha> [--dry-run] [--auto]`, at merge time. AUTO
// only for a verified LOW status with the same body, a fresh base and a
// fresh LOW classification. deps: gh, cfg, paths, fetch(), classify({ sha }),
// prFiles(), stale({ base12, sha, prFiles }), appendLog(line), log(line),
// now(); for --auto also lock(), headEquality(sha), commitMessages(sha).
export function runCheck({ pr, sha, dryRun = false, auto = false }, deps) {
  if (auto) return runAuto({ pr, sha, dryRun }, deps);
  deps.fetch();
  const j = judge({ pr, sha, dryRun, auto: false }, deps);
  return j.early ?? report(j, { pr, sha }, deps);
}

// `check --auto`: the merge with no person. Cheap refusals before the lock.
// Inside it: the fetch and the whole judgement again, so a `success` another
// run posted never merges without this run's judgement.
function runAuto({ pr, sha, dryRun }, deps) {
  const variable = deps.cfg.autoMergeVariable;
  const sw = readSwitch(deps.gh, variable);
  if (!sw.on) return human([offReason(variable, sw.shown)], deps);
  const { view, parsed } = readStatus(pr, sha, deps);
  const cheap = stateReason(pr, view) ?? (parsed?.kind === "approved" ? APPROVED_REASON : null);
  if (cheap) return human([cheap], deps);
  if (dryRun) {
    deps.fetch();
    const j = judge({ pr, sha, dryRun: true, auto: true }, deps);
    if (j.early) return j.early;
    return report({ ...j, lines: [...j.lines, ...(j.answer === "AUTO" ? ["dry run, not merged"] : [])] }, { pr, sha, auto: true }, deps);
  }
  const lock = deps.lock();
  if (!lock.held) return human([(lock.takeover ? takeoverReason : lockReason)(lock.holder, lock.file)], deps);
  try {
    deps.fetch();
    const messages = deps.commitMessages(sha);
    const j = judge({ pr, sha, dryRun: false, auto: true }, deps);
    if (j.early) return j.early;
    if (j.answer !== "AUTO") return report(j, { pr, sha, auto: true }, deps);
    const late = lastLook(sha, j.status, lock, deps);
    if (late) return report({ ...j, answer: "HUMAN", reasons: [late] }, { pr, sha, auto: true }, deps);
    if (j.success) {
      deps.gh(postStatusArgs(sha, j.success));
      j.lines.push(`posted on ${short(sha)}: ${j.success.description}`);
    }
    try {
      deps.gh(mergeArgs({ pr, sha, title: j.view.title, body: squashBody(messages) }));
    } catch (err) {
      const message = String(err.stderr || err.message).trim().replace(/\s*\n\s*/g, " ");
      return mergeFailed({ pr, sha, j, message }, deps);
    }
    return report({ ...j, lines: [...j.lines, `merged PR #${pr} (squash, head ${short(sha)})`] }, { pr, sha, auto: true, merged: true }, deps);
  } finally {
    lock.release();
  }
}

// The merge call can fail after GitHub merged; a merged PR gets no status
// change. Otherwise the status goes back to awaiting.
function mergeFailed({ pr, sha, j, message }, deps) {
  let state = null;
  try {
    state = JSON.parse(deps.gh(["pr", "view", String(pr), "--json", "state"])).state;
  } catch {
    // Unknown: treated as not merged.
  }
  if (state === "MERGED") {
    return report({ ...j, answer: "HUMAN", reasons: [`GitHub reports the PR merged after an error: \`${message}\`. Run the post-merge steps.`] }, { pr, sha, auto: true, merged: true }, deps);
  }
  try {
    const p = postAwaiting(sha, j.parsed, deps);
    return report({ ...j, answer: "HUMAN", reasons: [mergeReason(message)], lines: [...j.lines, `posted on ${short(sha)}: ${p.description}`] }, { pr, sha, auto: true }, deps);
  } catch (err) {
    const reason = `GitHub refused the merge: \`${message}\`, and posting the awaiting status again failed (${err.message}). The status on ${short(sha)} may still be \`success\`. Stop and report this to the operator.`;
    return report({ ...j, answer: "HUMAN", reasons: [reason] }, { pr, sha, auto: true }, deps);
  }
}

// `merge-gate approve <pr> <sha>`: the operator, in a normal terminal. An
// accident guard, not a lock. deps: as runCheck, plus isTTY, env,
// prompt(question) → Promise<text>, recordApproval(entry).
export async function runApprove({ pr, sha }, deps) {
  const { cfg } = deps;
  if (!deps.isTTY) throw new GateRefusal("approve needs your own terminal (a TTY): the operator types it, no agent runs it.");
  if (deps.env.CLAUDECODE || deps.env.MERGE_GATE_VERIFIER_SESSION) {
    throw new GateRefusal("approve refuses to run inside an agent session: it runs in the operator's own terminal.");
  }
  const { view, status, parsed } = readStatus(pr, sha, deps);
  if (view.headRefOid !== sha) throw new GateRefusal(`PR #${pr}'s head is ${short(view.headRefOid)}, not ${short(sha)}: verify and post the pushed head, then approve that SHA.`);
  if (view.baseRefName !== cfg.baseBranch) throw new GateRefusal(baseMessage(pr, view, cfg));
  if (!status || status.state !== "pending" || parsed.kind !== "verified") {
    throw new GateRefusal(
      `No pending verified ${cfg.statusContext} status on ${short(sha)} (${status ? `${status.state}: "${status.description}"` : "none"}). approve turns a verified RISKY verdict green; it cannot turn a failure or a missing verdict green.`,
    );
  }
  const changed = bodyReason(pr, view, parsed, deps);
  if (changed) throw new GateRefusal(changed);
  const stale = deps.stale({ base12: parsed.base, sha, prFiles: deps.prFiles() });
  if (stale.stale) {
    deps.appendLog(logLine({ command: "approve", pr, sha, answer: "refused", stale, now: deps.now() }));
    throw new GateRefusal(`stale: ${stale.reason}. ${staleFix(cfg)}`);
  }
  // The approval record holds the head's fresh reasons. A classify error
  // refuses and posts nothing.
  let classification;
  try {
    classification = deps.classify({ sha });
  } catch (err) {
    throw new GateRefusal(`could not classify ${short(sha)}: ${err.message}. Nothing was posted.`);
  }
  // `check` turns a LOW status green; an approval would skip it.
  if (awaitingCheck(status, parsed) && classification.risk === "low") {
    throw new GateRefusal(`PR #${pr} is LOW and verified: it needs no approval. Run \`merge-gate check ${pr} ${sha}\`: it turns the status green.`);
  }
  const typed = String(await deps.prompt(`Type the first 8 characters of ${sha} to approve PR #${pr}: `)).trim();
  if (typed !== sha.slice(0, 8)) {
    deps.appendLog(logLine({ command: "approve", pr, sha, answer: "refused", stale, now: deps.now() }));
    throw new GateRefusal(`"${typed}" does not match the first 8 characters of ${sha}. Nothing posted.`);
  }
  const p = approvalPayload({ base: parsed.base, body: parsed.body, context: cfg.statusContext });
  deps.gh(postStatusArgs(sha, p));
  deps.appendLog(logLine({ command: "approve", pr, sha, answer: "approved", stale, now: deps.now() }));
  try {
    deps.recordApproval({ time: deps.now(), pr, sha, base: stale.baseSha, body: parsed.body, classification });
  } catch (err) {
    deps.log(`merge-gate: could not write the approval record: ${err.message}. The approval is posted; until the line is added, \`answer\` refuses this PR.`);
  }
  deps.log(`posted on ${short(sha)}: ${p.description}`);
  return p;
}
