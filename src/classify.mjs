// The risk classifier. It says whether a PR is `low` or `risky`, with one
// reason per rule and file. It fails closed: a path no rule lists is risky.
//
// The rules come from the base branch (`<base>:<rulesPath>`), never from the
// PR's own copy. List the rules file in a risky group, so a PR that edits
// the rules is risky too (examples/risk-paths.json does).
import { GateRefusal } from "./errors.mjs";
import { globMatch } from "./glob.mjs";

// Where a deleted test is looked for, when the rules name no `tests` globs.
export const DEFAULT_TEST_GLOBS = ["test/**", "tests/**", "**/__tests__/**", "**/*.test.*", "**/*.spec.*"];

const matchesAny = (file, globs) => globs.some((glob) => globMatch(file, glob));

// The shape of a rules file; a bad file refuses, it never classifies low.
export function checkRules(rules, from) {
  const bad = (why) => new GateRefusal(`The risk rules from ${from} are not valid: ${why}.`);
  if (!rules || typeof rules !== "object" || Array.isArray(rules)) throw bad("not an object");
  if (!rules.risky || typeof rules.risky !== "object") throw bad("no `risky` object");
  for (const [group, g] of Object.entries(rules.risky)) {
    if (!g || typeof g.reason !== "string" || !Array.isArray(g.globs) || !g.globs.every((x) => typeof x === "string")) {
      throw bad(`risky.${group} needs a \`reason\` and a list of \`globs\``);
    }
  }
  const low = rules.low ?? {};
  for (const key of ["topLevel", "rootFiles"]) {
    if (low[key] !== undefined && (!Array.isArray(low[key]) || !low[key].every((x) => typeof x === "string"))) throw bad(`low.${key} must be a list of names`);
  }
  for (const key of ["tests", "neverLow"]) {
    if (rules[key] !== undefined && (!Array.isArray(rules[key]) || !rules[key].every((x) => typeof x === "string"))) throw bad(`${key} must be a list of strings`);
  }
  return rules;
}

// The risky groups of a path, or `not-listed` when no list names it (a new
// top-level directory or root file).
function pathReasons(name, rules, rulesPath) {
  const out = [];
  for (const [group, { reason, globs }] of Object.entries(rules.risky)) {
    if (matchesAny(name, globs)) out.push({ rule: "path", file: name, detail: `${group}: ${reason}` });
  }
  if (out.length) return out;
  const top = name.includes("/") ? name.split("/")[0] : null;
  const low = top ? (rules.low?.topLevel ?? []).includes(top) : (rules.low?.rootFiles ?? []).includes(name);
  if (!low) {
    const what = top ? `top-level directory \`${top}/\`` : "root file";
    out.push({ rule: "not-listed", file: name, detail: `${what} that ${rulesPath} does not list (fail closed)` });
  }
  return out;
}

// files: [{ status: "A"|"M"|"D"|"R"|…, path, from?, score? }].
export function classify({ files, rules, rulesFrom, rulesPath = "the rules file" }) {
  const tests = rules.tests ?? DEFAULT_TEST_GLOBS;
  const isTest = (path) => !!path && matchesAny(path, tests);
  const reasons = [];
  for (const file of files) {
    for (const name of [file.from, file.path].filter(Boolean)) reasons.push(...pathReasons(name, rules, rulesPath));
    // A deleted test, or one renamed out of the test globs, removes a check.
    const renamedOut = file.status === "R" && isTest(file.from) && !isTest(file.path);
    const gone = file.status === "D" ? file.path : renamedOut ? file.from : null;
    if (gone && isTest(gone)) reasons.push({ rule: "deleted-test", file: gone, detail: "a deleted test removes a check" });
  }
  return { risk: reasons.length ? "risky" : "low", reasons, rulesFrom };
}

// `git diff --name-status -z`: NUL-separated, names unquoted. A rename or
// copy has a score and two names. Anything else throws, so the run exits
// non-zero instead of reading too few files.
export function parseNameStatus(text) {
  if (text === "") return [];
  const bad = (why) => new Error(`Unreadable git name-status output (${why}): ${JSON.stringify(text.slice(0, 80))}`);
  if (!text.endsWith("\0")) throw bad("no final NUL");
  const parts = text.slice(0, -1).split("\0");
  const out = [];
  for (let i = 0; i < parts.length; ) {
    const st = parts[i];
    const count = /^[RC]\d+$/.test(st) ? 2 : /^[ADMTUXB]$/.test(st) ? 1 : 0;
    if (!count) throw bad(`status ${JSON.stringify(st)}`);
    const names = parts.slice(i + 1, i + 1 + count);
    if (names.length < count || names.some((n) => !n)) throw bad(`status ${st} without its names`);
    out.push(count === 2 ? { status: st[0], score: Number(st.slice(1)), from: names[0], path: names[1] } : { status: st, path: names[0] });
    i += 1 + count;
  }
  return out;
}

// Plain output whatever the user's git config says.
export const PLAIN = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-relative"];

// The files `head` changes against its merge base with `base`.
export function changedFiles({ base, head, git }) {
  const mergeBase = git(["merge-base", base, head]).trim();
  return { mergeBase, files: parseNameStatus(git(["diff", ...PLAIN, "--name-status", "-z", "-M", mergeBase, head])) };
}

// `show(rev, path)`: the text, or null when the path is missing at rev.
export const showAt = (git) => (rev, path) => {
  try {
    return git(["show", "--no-textconv", `${rev}:${path}`, "--"]);
  } catch {
    return null;
  }
};

// `head` against `base`, with the rules from `base`. A base with no rules
// file is risky by itself (`rules-not-on-base`); the other reasons then use
// the head's copy, so the PR that adds the rules can be classified.
export function classifyRange({ base, head = "HEAD", git, rulesPath }) {
  const { files } = changedFiles({ base, head, git });
  const show = showAt(git);
  const pre = [];
  let text = show(base, rulesPath);
  let rulesFrom = base;
  if (text == null) {
    text = show(head, rulesPath);
    rulesFrom = `${head} (base has none)`;
    pre.push({ rule: "rules-not-on-base", file: rulesPath, detail: `${base} has no ${rulesPath}, so this PR is risky and the other reasons use its own copy.` });
    if (text == null) throw new GateRefusal(`Neither ${base} nor ${head} has ${rulesPath}. Run \`merge-gate init\` and commit the rules.`);
  }
  let rules;
  try {
    rules = JSON.parse(text);
  } catch {
    throw new GateRefusal(`${rulesPath} at ${rulesFrom} is not JSON.`);
  }
  const result = classify({ files, rules: checkRules(rules, `${rulesFrom}:${rulesPath}`), rulesFrom, rulesPath });
  return { ...result, risk: pre.length ? "risky" : result.risk, reasons: [...pre, ...result.reasons], neverLow: rules.neverLow ?? [] };
}

export function formatResult(result) {
  const lines = [`${result.risk === "low" ? "LOW" : "RISKY"} (rules from ${result.rulesFrom})`];
  for (const r of result.reasons) lines.push(`- ${r.rule}${r.file ? ` ${r.file}` : ""}: ${r.detail}`);
  return lines.join("\n");
}
