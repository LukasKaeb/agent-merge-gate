// The verifier launcher: `merge-gate verify`. It runs in the author's
// session, checks the tree, runs the configured checks itself, writes the
// launch record with a new verifier session id, copies the PR body file, then
// starts a fresh verifier process. Only that process may write the verdict:
// it alone holds the session id, in MERGE_GATE_VERIFIER_SESSION.
import { GateRefusal } from "./errors.mjs";
import { bodyHash } from "./paths.mjs";
import { SESSION_VAR } from "./verdict.mjs";

// A headless Claude Code run with no prompts: `dontAsk` turns every
// permission prompt into a denial; the listed tools run without one. The deny
// rules stop accidents, not intent.
export const CLAUDE_TOOLS = ["Bash", "Read"];
export const CLAUDE_DENY = ["Bash(git push *)", "Bash(git commit *)", "Bash(git merge *)", "Bash(gh *)"];
export const DEFAULT_COMMAND = [
  "claude", "-p", "{prompt}", "--session-id", "{session}", "--permission-mode", "dontAsk",
  "--allowedTools", ...CLAUDE_TOOLS, "--disallowedTools", ...CLAUDE_DENY, "--output-format", "json",
];
// The caller's own session must not leak into the verifier.
const STRIPPED = ["CLAUDE_CODE_SESSION_ID", "CLAUDECODE", SESSION_VAR];

export function childEnv(env, session) {
  return { ...Object.fromEntries(Object.entries(env).filter(([k]) => !STRIPPED.includes(k))), [SESSION_VAR]: session };
}

// Placeholders: {sha} {base} {runDir} {session} {gate} {prompt}.
export const fill = (text, values) => text.replace(/\{(sha|base|runDir|session|gate|prompt)\}/g, (_, k) => values[k]);
export const verifierArgv = (command, values) => (command ?? DEFAULT_COMMAND).map((a) => fill(a, values));

export function costLine(result, ms) {
  const u = result.usage ?? {};
  const model = Object.keys(result.modelUsage ?? {}).join("+") || "unknown";
  return `verifier cost: model ${model}, ${(ms / 60000).toFixed(1)} min, ${result.num_turns ?? "?"} turns, tokens in ${u.input_tokens ?? 0} / out ${u.output_tokens ?? 0}, total_cost_usd ${Number(result.total_cost_usd ?? 0).toFixed(2)}`;
}

const files = (n, what) => `${n} ${what} file${n === 1 ? "" : "s"}`;

// `git status --porcelain=v1 -z`: "XY path", and for a rename or copy the
// source path as the next entry.
function statusEntries(out) {
  const parts = out.split("\0");
  const entries = [];
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i]) continue;
    const xy = parts[i].slice(0, 2);
    entries.push({ xy, path: parts[i].slice(3) });
    if (xy[0] === "R" || xy[0] === "C") i++;
  }
  return entries;
}

// After the verifier exits. `verify` refused a dirty tree at the start, so any
// change now is the verifier's. Tracked files go back to the verified commit;
// new and untracked files are listed, never deleted; refs are never moved.
// A failure is printed with its fix, never thrown.
export function restoreTree(deps, { sha, branch }) {
  const s = sha.slice(0, 8);
  try {
    const head = deps.git(["rev-parse", "HEAD"]).trim();
    if (head !== sha) deps.log(`tree: the verifier moved HEAD from ${s} to ${head.slice(0, 8)}; files restored to ${s}, refs not moved. Fix: \`git switch ${branch}\`.`);
    const entries = statusEntries(deps.git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
    const staged = entries.filter((e) => "ARC".includes(e.xy[0]) && e.xy !== "??").map((e) => e.path);
    const untracked = entries.filter((e) => e.xy === "??").map((e) => e.path);
    if (staged.length) deps.git(["restore", "--staged", "--", ...staged.map((p) => `:(literal)${p}`)]);
    const tracked = deps.git(["diff", "--name-only", "-z", "--no-renames", sha]).split("\0").filter(Boolean);
    if (tracked.length) {
      deps.git(["restore", `--source=${sha}`, "--staged", "--worktree", "--", ":/"]);
      deps.log(`tree: the verifier changed ${files(tracked.length, "tracked")}; restored: ${tracked.join(", ")}`);
    }
    if (staged.length) deps.log(`tree: the verifier staged ${files(staged.length, "new")}; unstaged, not deleted: ${staged.join(", ")}`);
    if (untracked.length) deps.log(`tree: the verifier left ${files(untracked.length, "untracked")} (not deleted): ${untracked.join(", ")}`);
  } catch (err) {
    const reason = String(err?.stderr || err?.message || err).trim().split("\n")[0];
    deps.log(`tree: could not restore the worktree: ${reason}. Fix: \`git restore --source=${s} --staged --worktree -- :/\`.`);
  }
}

// deps: git(args), env, cfg, paths, gate (the command that runs this CLI),
// prompt (the verifier prompt template), readFile, writeFile, removeFile,
// uuid(), shell(command) → Promise<{ code, output }>,
// spawn(cmd, args, { env, timeoutMs }) → Promise<{ code, stdout, timedOut }>,
// log(line), now() → ms.
export async function runVerify({ launchedBy }, deps) {
  if (deps.env[SESSION_VAR]) throw new GateRefusal(`${SESSION_VAR} is set: a verifier cannot launch another verifier.`);
  const branch = deps.git(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  if (branch === "HEAD") throw new GateRefusal("HEAD is detached, so there is no branch and no PR body file. Run `git switch <branch>` first.");
  const caller = deps.env.CLAUDE_CODE_SESSION_ID || launchedBy || null;
  const sha = deps.git(["rev-parse", "HEAD"]).trim();
  if (deps.git(["status", "--porcelain"]).trim() !== "") {
    throw new GateRefusal("The tree is dirty. The verdict covers committed code only: commit or remove the changes, then run `merge-gate verify`.");
  }
  const bodyFile = deps.paths.bodyFile(branch);
  const body = deps.readFile(bodyFile);
  if (body == null) {
    throw new GateRefusal(`No PR body file. Write the full PR body to \`${bodyFile}\` first (\`merge-gate body-file\` prints the path); the verifier checks its claims, and \`gh pr create --body-file\` sends it.`);
  }

  const dir = deps.paths.runDir(sha);
  // An earlier run's verdict must not stand for this one.
  deps.removeFile(`${dir}/verdict.json`);
  deps.removeFile(`${dir}/checks.json`);

  // The checks run here, in the author's process, before any model cost.
  const results = [];
  for (const command of deps.cfg.checks) {
    deps.log(`check: ${command}`);
    const { code, output } = await deps.shell(command);
    results.push({ command, code, output: output.slice(-4000) });
    if (code !== 0) {
      deps.writeFile(`${dir}/checks.json`, `${JSON.stringify({ sha, results }, null, 2)}\n`);
      deps.log(`check failed (exit ${code}): ${command}\n${output.slice(-2000)}\nverify: no verifier started. Fix the check, commit, run \`merge-gate verify\` again.`);
      return { code: 1, sha, verdict: null };
    }
  }
  deps.writeFile(`${dir}/checks.json`, `${JSON.stringify({ sha, results }, null, 2)}\n`);

  deps.writeFile(`${dir}/pr-body.md`, body);
  const session = deps.uuid();
  const launch = {
    schema: 1,
    sha,
    branch,
    launchedBy: caller,
    launchedAt: new Date(deps.now()).toISOString(),
    verifierSession: session,
    checks: deps.cfg.checks,
    body: { file: bodyFile, sha256: bodyHash(body) },
  };
  deps.writeFile(`${dir}/launch.json`, `${JSON.stringify(launch, null, 2)}\n`);
  deps.log(`verify: ${sha.slice(0, 8)} (${branch}), verifier session ${session}`);

  const values = { sha, base: deps.cfg.base, runDir: dir, session, gate: deps.gate };
  values.prompt = fill(deps.prompt, values);
  const [cmd, ...args] = verifierArgv(deps.cfg.verifier.command, values);
  const timeoutMs = deps.cfg.verifier.timeoutMinutes * 60_000;
  const start = deps.now();
  let spawned;
  try {
    spawned = await deps.spawn(cmd, args, { env: childEnv(deps.env, session), timeoutMs });
  } finally {
    // Pass, fail, timeout, crash or killed: the tree is checked every time.
    restoreTree(deps, { sha, branch });
  }
  const { code, stdout, timedOut } = spawned;
  deps.writeFile(`${dir}/verifier-output.txt`, stdout);
  if (timedOut) {
    deps.removeFile(`${dir}/verdict.json`);
    deps.log(`verify: the verifier ran over ${deps.cfg.verifier.timeoutMinutes} min and was killed; no verdict.`);
    return { code: 1, sha, verdict: null };
  }
  try {
    deps.log(costLine(JSON.parse(stdout), deps.now() - start));
  } catch {
    // Not Claude Code's JSON output: no cost line.
  }
  const verdictText = deps.readFile(`${dir}/verdict.json`);
  if (verdictText == null) {
    deps.log(`verdict: none written (verifier exit ${code}; output in ${dir}/verifier-output.txt)`);
    return { code: 1, sha, verdict: null };
  }
  const verdict = JSON.parse(verdictText);
  deps.log(`verdict: result=${verdict.result} findings=${verdict.review?.findings?.length ?? 0} unproven=${verdict.unproven ?? 0}`);
  return { code: verdict.result === "pass" ? 0 : 1, sha, verdict };
}
