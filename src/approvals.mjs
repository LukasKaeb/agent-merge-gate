// The approval record: `<git common dir>/merge-gate/approvals.jsonl`,
// append only, shared by all worktrees, local to this machine. `approve`
// appends one line with the head's classes; `answer` appends the operator's
// one word after the merge; `approvals` prints the review per class.
//
// The point: a class of RISKY change that the operator approved N times and
// never found a defect in is a candidate to become LOW. The record is the
// evidence for that move; the move itself is a rules change, by hand.
import { GateRefusal } from "./errors.mjs";
import { appendLogLine } from "./stale.mjs";
import { parseDescription } from "./status.mjs";

// Rules that say "the gate could not judge this PR", not "this kind of
// change": never candidates.
export const GUARD_CLASSES = ["rules-not-on-base", "not-listed"];
export const ANSWER_WORDS = ["none", "nit", "real-defect"];
const LOW = "low";
const WORD_RULE = "Use none, nit or real-defect: what your own read of the PR found. A defect an agent found does not change the word; it goes in --note.";

// A class is the group of a `path` reason (its detail is "<group>: <reason>"),
// else the rule name. A LOW classification is the class `low`.
export function classesOf({ risk, reasons }) {
  if (risk === LOW) return [LOW];
  const name = (r) => (r.rule === "path" ? String(r.detail).slice(0, String(r.detail).indexOf(":")) : r.rule);
  return [...new Set((reasons ?? []).map(name))].sort();
}

export function approveLine({ time, pr, sha, base, body, classification }) {
  return { type: "approve", time, pr, headSha: sha, base, body, reasons: classification.reasons ?? [], classes: classesOf(classification) };
}

export const recordApprovalTo = (file, warn) => (entry) => appendLogLine(file, approveLine(entry), warn, "approval record");

function lineProblem(l) {
  if (l === null || typeof l !== "object" || Array.isArray(l)) return "not an object";
  if (l.type !== "approve" && l.type !== "answer") return `type ${JSON.stringify(l.type)} is not approve or answer`;
  if (!Number.isInteger(l.pr) || l.pr < 1) return `pr ${JSON.stringify(l.pr)} is not a PR number`;
  if (typeof l.headSha !== "string" || !/^[0-9a-f]{40}$/.test(l.headSha)) return "headSha is not 40 hex";
  if (!Array.isArray(l.classes) || l.classes.length === 0 || !l.classes.every((c) => typeof c === "string" && c)) return "classes is not a list of class names";
  if (l.classes.includes(LOW) && l.classes.length > 1) return "low shares the line with another class";
  if (l.type === "approve") return null;
  if (!ANSWER_WORDS.includes(l.word)) return `word ${JSON.stringify(l.word)} is not none, nit or real-defect`;
  const named = typeof l.class === "string" && l.classes.includes(l.class);
  if (l.word === "real-defect") {
    const one = named ? l.outsideDiff === false : l.class === null && l.outsideDiff === true;
    return one ? null : "real-defect needs exactly one of a class of the line's classes or outsideDiff: true";
  }
  return l.class === null && l.outsideDiff === false ? null : "none and nit name no class and no outsideDiff";
}

// Strict: every line must be a valid record line.
export function parseRecord(text, file) {
  return parseLines(text, file).map((l, i) => {
    const problem = lineProblem(l);
    if (problem) throw new GateRefusal(`${file} record ${i + 1}: ${problem}. Fix or remove it by hand.`);
    return l;
  });
}

// JSON only (the reminder reads lines a stricter check would reject).
export function parseLines(text, file) {
  if (text == null) return [];
  return text.split("\n").flatMap((line, i) => {
    if (!line.trim()) return [];
    try {
      return [JSON.parse(line)];
    } catch {
      throw new GateRefusal(`${file} line ${i + 1} is not JSON: fix or remove it by hand.`);
    }
  });
}

// `merge-gate answer <pr> <none|nit|real-defect> [--class <class> | --outside-diff] [--note <text>]`.
// deps: gh(args) → stdout, cfg, record() → lines, append(line), now(), log(line), file.
export function runAnswer({ pr, word, cls = null, outsideDiff = false, note = null }, deps) {
  if (!ANSWER_WORDS.includes(word)) throw new GateRefusal(`"${word}" is not an answer word. ${WORD_RULE}`);
  if (cls && outsideDiff) throw new GateRefusal("Give --class <class> or --outside-diff, not both.");
  if (word !== "real-defect" && (cls || outsideDiff)) throw new GateRefusal("--class and --outside-diff name a real defect; none and nit take neither.");
  if (word === "real-defect" && !cls && !outsideDiff) throw new GateRefusal("real-defect needs --class <class> (the class the defect is in) or --outside-diff.");
  const { headRefOid: sha, state } = JSON.parse(deps.gh(["pr", "view", String(pr), "--json", "headRefOid,state"]));
  if (state !== "MERGED") throw new GateRefusal(`PR #${pr} is ${state}, not merged: answer records the operator's word after the merge.`);
  const combined = JSON.parse(deps.gh(["api", `repos/{owner}/{repo}/commits/${sha}/status`]));
  const status = (combined.statuses ?? []).find((s) => s.context === deps.cfg.statusContext) ?? null;
  const parsed = status ? parseDescription(status.description) : null;
  if (!parsed || parsed.kind === "unknown" || parsed.kind === "none") {
    throw new GateRefusal(`PR #${pr} has no gate status on its head ${String(sha).slice(0, 8)}: only a PR that went through the gate gets an answer.`);
  }
  const record = deps.record();
  let classes = record.filter((l) => l.type === "approve" && l.pr === pr && l.headSha === sha).at(-1)?.classes;
  if (!classes) {
    if (parsed.kind !== "verified" || parsed.risk !== LOW || parsed.unproven) {
      throw new GateRefusal(`PR #${pr}: no approval record for head ${sha} in ${deps.file}; approve ran elsewhere or its write failed. Add the line by hand, or leave the PR unanswered.`);
    }
    classes = [LOW];
  }
  if (cls && !classes.includes(cls)) throw new GateRefusal(`PR #${pr} has no class "${cls}". Its classes: ${classes.join(", ")}.`);
  const before = record.filter((l) => l.type === "answer" && l.pr === pr).at(-1);
  const line = { type: "answer", time: deps.now(), pr, headSha: sha, word, class: cls, outsideDiff, note, classes };
  try {
    deps.append(line);
  } catch (err) {
    throw new GateRefusal(`could not write the approval record ${deps.file}: ${err.message}`);
  }
  deps.log(`recorded for PR #${pr} (${classes.join(", ")}): ${wordText(line)}${note ? `; note: ${note}` : ""}${before ? `\nreplaces: ${wordText(before)}` : ""}`);
  return line;
}

const wordText = (a) => `${a.word}${a.class ? ` in ${a.class}` : ""}${a.outsideDiff ? " outside the diff" : ""}`;

// One row per class. A PR counts once, with the classes of the approve line
// for its answered head (or `low`); the last answer counts. A real defect
// counts against the class it names only.
export function approvalRows(lines, { neverLow = [], candidateMin = 20 } = {}) {
  const approves = new Map();
  const answers = new Map();
  for (const l of lines) {
    if (l.type === "approve") approves.set(l.pr, [...(approves.get(l.pr) ?? []), l]);
    if (l.type === "answer") answers.set(l.pr, l);
  }
  const classesOfPr = (pr) => {
    const a = answers.get(pr);
    if (!a) return approves.get(pr).at(-1).classes;
    const line = (approves.get(pr) ?? []).filter((l) => l.headSha === a.headSha).at(-1);
    const classes = line?.classes ?? (a.classes?.length === 1 && a.classes[0] === LOW ? [LOW] : null);
    if (!classes) throw new GateRefusal(`PR #${pr}: the answer is for head ${String(a.headSha).slice(0, 8)}, and the record has no approve line for that head.`);
    return classes;
  };
  const rows = new Map();
  for (const pr of new Set([...approves.keys(), ...answers.keys()])) {
    const a = answers.get(pr);
    for (const cls of classesOfPr(pr)) {
      if (!rows.has(cls)) rows.set(cls, { class: cls, approvals: 0, none: 0, nit: 0, defectHere: 0, defectOther: 0, outside: 0, noAnswer: 0 });
      const r = rows.get(cls);
      r.approvals++;
      if (!a) r.noAnswer++;
      else if (a.word !== "real-defect") r[a.word]++;
      else if (a.outsideDiff) r.outside++;
      else if (a.class === cls) r.defectHere++;
      else r.defectOther++;
    }
  }
  return [...rows.values()]
    .map((r) => {
      const never = neverLow.includes(r.class) || GUARD_CLASSES.includes(r.class);
      const candidate = !never && r.class !== LOW && r.approvals >= candidateMin && r.noAnswer === 0 && r.defectHere === 0;
      return { ...r, never, candidate };
    })
    .sort((x, y) => y.approvals - x.approvals || x.class.localeCompare(y.class));
}

function candidateText(r, min) {
  if (r.never) return "never";
  if (r.class === LOW) return "-";
  if (r.candidate) return "yes";
  if (r.approvals < min) return `no (${r.approvals} of ${min})`;
  if (r.noAnswer) return `no (${r.noAnswer} unanswered)`;
  return `no (${r.defectHere} named defects)`;
}

export function formatApprovals(lines, file, { neverLow = [], candidateMin = 20 } = {}) {
  const rows = approvalRows(lines, { neverLow, candidateMin });
  const prs = new Set(lines.map((l) => l.pr));
  const answered = new Set(lines.filter((l) => l.type === "answer").map((l) => l.pr));
  const head = ["class", "approvals", "none", "nit", "defect here", "defect other", "outside diff", "no answer", "candidate"];
  const body = rows.map((r) => [r.class, r.approvals, r.none, r.nit, r.defectHere, r.defectOther, r.outside, r.noAnswer, candidateText(r, candidateMin)].map(String));
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
  const fmt = (cells) => cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join("  ").trimEnd();
  return [
    `${file}: ${prs.size} PRs, ${answered.size} answered`,
    `A class is a candidate for LOW at ${candidateMin} or more approvals, every one answered, 0 defects named for it. Classes in the rules' neverLow list, and guard classes, never are.`,
    "",
    fmt(head),
    ...body.map(fmt),
  ].join("\n");
}

// The answer reminder: `check` ends with the merged, gated PRs that have no
// answer yet. Warn only: never a refusal.
const gatedLines = ({ record, checks }) => [...record.filter((l) => l.type === "approve"), ...checks.filter((l) => l.command === "check" && (l.answer === "AUTO" || l.merged === true))];

export function answerCandidates({ record, checks }) {
  const answered = new Set(record.filter((l) => l.type === "answer").map((l) => l.pr));
  return [...new Set(gatedLines({ record, checks }).map((l) => l.pr))].filter((pr) => Number.isInteger(pr) && !answered.has(pr)).sort((a, b) => a - b);
}

// heads: { [pr]: { state, headRefOid } } from GitHub.
export function unansweredPrs({ record, checks, heads }) {
  const gated = gatedLines({ record, checks });
  return answerCandidates({ record, checks }).filter((pr) => heads[pr]?.state === "MERGED" && gated.some((l) => l.pr === pr && l.headSha === heads[pr].headRefOid));
}

const firstLine = (text) => String(text ?? "").trim().split("\n")[0];

// deps: gh(args) → stdout, record() → lines, checks() → lines, log, warn, file.
export function runReminder(deps) {
  try {
    const record = deps.record();
    const checks = deps.checks();
    const candidates = answerCandidates({ record, checks });
    if (!candidates.length) return;
    const fields = candidates.map((pr) => `p${pr}: pullRequest(number: ${pr}) { state headRefOid }`).join(" ");
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`;
    const repo = JSON.parse(deps.gh(["api", "graphql", "-F", "owner={owner}", "-F", "name={repo}", "-f", `query=${query}`])).data?.repository;
    if (!repo) throw new Error("GitHub returned no repository");
    const prs = unansweredPrs({ record, checks, heads: Object.fromEntries(candidates.map((pr) => [pr, repo[`p${pr}`]])) });
    if (prs.length) deps.log(`no answer yet: ${prs.map((pr) => `#${pr}`).join(" ")} (merged)\n  ask the operator, then run: merge-gate answer <pr> <none|nit|real-defect>`);
  } catch (err) {
    deps.warn(`merge-gate: answer reminder skipped: ${err.stderr ? `gh api graphql: ${firstLine(err.stderr)}` : firstLine(err.message)}`);
  }
}
