// The gate verdict. `merge-gate verdict` assembles `<run dir>/verdict.json`;
// the verifier supplies only the findings file. Two outcomes besides `pass`:
//   - a refusal (GateRefusal): nothing is written. The caller is not the
//     launched verifier, or what it read is not what was launched.
//   - `fail`: written, and `post` turns it into a `failure` status.
// The session rules are an accident guard: an agent that sets the variable
// on purpose passes (README, Limits).
import { GateRefusal } from "./errors.mjs";
import { bodyHash } from "./paths.mjs";

export const VERDICT_SCHEMA = 1;
export const SEVERITIES = ["blocker", "should-fix", "nit", "note"];
const GATING = new Set(["blocker", "should-fix"]);
// The launcher puts the verifier's session id in this variable; only a
// process that holds it may write the verdict.
export const SESSION_VAR = "MERGE_GATE_VERIFIER_SESSION";
export const AUTHOR_REFUSAL = "A gate verdict is written by the verifier session. Run `merge-gate verify`.";

const refuse = (message) => {
  throw new GateRefusal(message);
};
const short = (sha) => String(sha).slice(0, 8);

const FINDING_KEYS = new Set(["severity", "file", "line", "claim", "proof"]);
const isText = (v) => typeof v === "string" && v.trim() !== "";
const PROOF_SHAPE = 'a proof is { "command": "<what you ran>", "output": "<what it printed>" }, or null.';
const isProofOrNull = (p) => p == null || (typeof p === "object" && !Object.keys(p).some((k) => k !== "command" && k !== "output") && isText(p.command) && typeof p.output === "string");
// An empty output proves nothing.
const isProven = (p) => !!p && isText(p.output);

// `{ "findings": [{ severity, file, line, claim, proof: { command, output } | null }] }`.
export function parseFindings(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    refuse('The findings file is not JSON. Write `{ "findings": [...] }`.');
  }
  if (!data || typeof data !== "object" || !Array.isArray(data.findings) || Object.keys(data).some((k) => k !== "findings")) {
    refuse('The findings file must be exactly `{ "findings": [...] }`.');
  }
  data.findings.forEach((f, i) => {
    const where = `finding ${i + 1}`;
    if (!f || typeof f !== "object") refuse(`${where} is not an object.`);
    const unknown = Object.keys(f).filter((k) => !FINDING_KEYS.has(k));
    if (unknown.length) refuse(`${where} has unknown field(s): ${unknown.join(", ")}.`);
    if (!SEVERITIES.includes(f.severity)) refuse(`${where}: severity must be one of ${SEVERITIES.join(", ")}.`);
    if (!isText(f.claim)) refuse(`${where}: the claim is empty.`);
    if (f.file != null && typeof f.file !== "string") refuse(`${where}: file must be a path or null.`);
    if (f.line != null && !Number.isInteger(f.line)) refuse(`${where}: line must be a number or null.`);
    if (!isProofOrNull(f.proof)) refuse(`${where}: ${PROOF_SHAPE}`);
  });
  return data.findings;
}

// The pure rules. `checks` is the launcher's record: { configured: [cmd],
// results: [{ command, code }] } or null when the file is missing.
export function buildVerdict({ sha, head, dirty, sessionId, launch, bodyCopy, checks, findings, classification, baseSha, baseTip, now }) {
  if (!launch) refuse(`No launch record for ${short(sha)}. ${AUTHOR_REFUSAL}`);
  if (launch.sha !== sha) refuse(`The launch record is for ${short(launch.sha)}, not ${short(sha)}. ${AUTHOR_REFUSAL}`);
  if (!sessionId || sessionId !== launch.verifierSession) {
    refuse(`${AUTHOR_REFUSAL} (This process has ${SESSION_VAR}=${sessionId || "unset"}; the verifier launched for ${short(sha)} is ${launch.verifierSession}.)`);
  }
  if (launch.launchedBy && sessionId === launch.launchedBy) refuse(`${AUTHOR_REFUSAL} (This session launched the verifier itself.)`);
  if (head !== sha) refuse(`HEAD is ${short(head)}, not ${short(sha)}: the verdict would not be for the code that was read. Run \`merge-gate verify\` on the new head.`);
  if (bodyCopy == null) refuse("No PR body copy in the run directory. Run `merge-gate verify`.");
  if (bodyHash(bodyCopy) !== launch.body?.sha256) refuse("The PR body copy changed after the launch. Run `merge-gate verify` again.");

  const failures = [];
  const fail = (rule, message) => failures.push({ rule, message });
  if (dirty) fail("dirty-tree", "The tree is dirty: the verdict covers committed code only. Commit or remove the changes, then verify again.");
  const wanted = launch.checks ?? [];
  if (wanted.length) {
    if (!checks || checks.sha !== sha) fail("no-checks", `No check results for ${short(sha)}. Run \`merge-gate verify\`: it runs the checks before the verifier.`);
    else {
      for (const command of wanted) {
        const r = checks.results.find((x) => x.command === command);
        if (!r) fail("no-checks", `The check \`${command}\` has no result.`);
        else if (r.code !== 0) fail("check-failed", `The check \`${command}\` exited ${r.code}.`);
      }
    }
  }
  const reviewed = findings.map((f) => ({ ...f, status: !GATING.has(f.severity) ? "info" : isProven(f.proof) ? "proven" : "unproven" }));
  for (const f of reviewed.filter((x) => x.status === "proven")) {
    fail("finding", `${f.severity} ${f.file ?? ""}${f.line ? `:${f.line}` : ""}: ${f.claim}`);
  }
  return {
    schema: VERDICT_SCHEMA,
    headSha: sha,
    baseSha,
    baseTip,
    checks: checks?.results ?? [],
    classification,
    body: { file: launch.body.file ?? null, sha256: launch.body.sha256 },
    review: { findings: reviewed },
    verifier: { sessionId, launchedBy: launch.launchedBy ?? null },
    result: failures.length ? "fail" : "pass",
    failures,
    unproven: reviewed.filter((f) => f.status === "unproven").length,
    writtenAt: now,
  };
}

// `merge-gate verdict --sha <sha> --findings <file>`. deps: git(args), env,
// readFile(path) → text | null, writeFile(path, text), classify({ sha }),
// runDir, base (`origin/main`), now().
export function runVerdict({ sha, findingsFile }, deps) {
  const dir = deps.runDir;
  const launchText = deps.readFile(`${dir}/launch.json`);
  const checksText = deps.readFile(`${dir}/checks.json`);
  const input = {
    sha,
    head: deps.git(["rev-parse", "HEAD"]).trim(),
    dirty: deps.git(["status", "--porcelain"]).trim() !== "",
    sessionId: deps.env[SESSION_VAR],
    launch: launchText == null ? null : JSON.parse(launchText),
    bodyCopy: deps.readFile(`${dir}/pr-body.md`),
    checks: checksText == null ? null : JSON.parse(checksText),
    findings: [],
    now: deps.now(),
  };
  // The session and launch rules first, so a refused caller learns that
  // before anything about its findings, and costs no git work.
  buildVerdict({ ...input, classification: null, baseSha: null, baseTip: null });
  const findingsText = deps.readFile(findingsFile);
  if (findingsText == null) refuse(`No findings file at ${findingsFile}.`);
  const verdict = buildVerdict({
    ...input,
    findings: parseFindings(findingsText),
    classification: deps.classify({ sha }),
    baseSha: deps.git(["merge-base", deps.base, sha]).trim(),
    baseTip: deps.git(["rev-parse", deps.base]).trim(),
  });
  deps.writeFile(`${dir}/verdict.json`, `${JSON.stringify(verdict, null, 2)}\n`);
  return verdict;
}
