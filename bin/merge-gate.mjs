#!/usr/bin/env node
// merge-gate: the CLI. The logic is in src/*.mjs; this file wires it to git,
// gh and the disk. Run it from inside the target repo.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

import { formatApprovals, parseLines, parseRecord, recordApprovalTo, runAnswer, runReminder } from "../src/approvals.mjs";
import { acquireLock, commitMessages, headDifferences } from "../src/auto.mjs";
import { classifyRange, formatResult, showAt } from "../src/classify.mjs";
import { CONFIG_PATH, loadConfig } from "../src/config.mjs";
import { GateRefusal, UsageError } from "../src/errors.mjs";
import { runVerify } from "../src/launch.mjs";
import { gatePaths } from "../src/paths.mjs";
import { appendLogLine, computeStale, prFilesOf } from "../src/stale.mjs";
import { runApprove, runCheck, runPost } from "../src/status.mjs";
import { runVerdict } from "../src/verdict.mjs";

const USAGE = `Usage: merge-gate <command>
  init                                    write .merge-gate/config.json and risk-paths.json
  classify [<pr> | --base <ref>] [--json] LOW or RISKY, with reasons
  body-file                               the PR body file path for this branch
  verify [--launched-by <id>]             run the checks, then start the verifier
  verdict --sha <sha> --findings <file>   the verifier only
  post <pr> <sha> [--dry-run]             the verdict as a commit status
  check <pr> <sha> [--dry-run] [--auto]   at merge time: AUTO or HUMAN; --auto merges
  approve <pr> <sha>                      the operator, in a terminal
  answer <pr> <none|nit|real-defect> [--class <class> | --outside-diff] [--note <text>]
  approvals                               the approval record per class
<sha> is the full 40-character head SHA: \`gh pr view <pr> --json headRefOid\``;

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BIN = fileURLToPath(import.meta.url);
const exec = (cmd) => (args) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
const git = exec("git");
const gh = exec("gh");
const readFile = (p) => (existsSync(p) ? readFileSync(p, "utf8") : null);
const writeFile = (p, text) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
};
const log = (line) => console.log(line);
const now = () => new Date().toISOString();
const shq = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;

function option(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

// Run a child with a time limit; stdout is collected, stderr passes through.
function run(cmd, args, { env, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "inherit"] });
    let stdout = "";
    let timedOut = false;
    let hard;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      hard = setTimeout(() => child.kill("SIGKILL"), 10_000);
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(hard);
      resolve({ code, stdout, timedOut });
    });
  });
}

// A configured check: `sh -c`, output (stdout and stderr) collected.
function shell(command) {
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", command], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (c) => (output += c));
    child.stderr.on("data", (c) => (output += c));
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
};
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function context() {
  const top = git(["rev-parse", "--show-toplevel"]).trim();
  process.chdir(top);
  const cfg = loadConfig(readFile);
  const paths = gatePaths({
    gitDir: git(["rev-parse", "--path-format=absolute", "--git-dir"]).trim(),
    commonDir: git(["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim(),
  });
  const classify = ({ sha }) => classifyRange({ base: cfg.base, head: sha, git, rulesPath: cfg.rulesPath });
  const fetchBase = () => git(["fetch", "--quiet", cfg.remote, cfg.baseBranch]);
  return { cfg, paths, classify, fetchBase };
}

// The neverLow list of the base's rules, else the working tree's.
function neverLowOf(cfg) {
  const text = showAt(git)(cfg.base, cfg.rulesPath) ?? readFile(cfg.rulesPath);
  try {
    return JSON.parse(text ?? "{}").neverLow ?? [];
  } catch {
    return [];
  }
}

function gateDeps({ pr, sha, ctx }) {
  const { cfg, paths, classify } = ctx;
  return {
    gh,
    cfg,
    paths,
    classify,
    fetch: () => git(["fetch", "--quiet", cfg.remote, cfg.baseBranch, `pull/${pr}/head`]),
    prFiles: () => prFilesOf({ sha, git, base: cfg.base }),
    stale: ({ base12, sha, prFiles }) => computeStale({ base12, sha, prFiles, git, base: cfg.base }),
    appendLog: (line) => appendLogLine(paths.checkLog, line, (w) => console.error(w)),
    recordApproval: recordApprovalTo(paths.approvals, (w) => console.error(w)),
    lock: () => acquireLock({ file: paths.lock, pid: process.pid, now: Date.now, sleep, alive, log: (l) => console.error(l) }),
    headEquality: (sha) => headDifferences({ sha, git, base: cfg.base }),
    commitMessages: (sha) => commitMessages({ sha, git, base: cfg.base }),
    log,
    now,
  };
}

function answerArgs(args) {
  const [pr, word, ...rest] = args;
  if (!/^\d+$/.test(pr ?? "") || word === undefined) throw new UsageError();
  const out = { pr: Number(pr), word, cls: null, outsideDiff: false, note: null };
  const seen = new Set();
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (seen.has(flag)) throw new UsageError();
    seen.add(flag);
    if (flag === "--outside-diff") out.outsideDiff = true;
    else if ((flag === "--class" || flag === "--note") && rest[i + 1] !== undefined) out[flag === "--class" ? "cls" : "note"] = rest[++i];
    else throw new UsageError();
  }
  if (out.cls === "") throw new UsageError();
  return out;
}

function prAndSha(args) {
  const [pr, sha] = args;
  if (!/^\d+$/.test(pr ?? "")) throw new UsageError();
  if (!/^[0-9a-f]{40}$/.test(sha ?? "")) throw new UsageError(`<sha> must be the full 40-character head SHA, e.g. from \`gh pr view ${pr} --json headRefOid\`.`);
  return { pr: Number(pr), sha };
}

async function main([command, ...args]) {
  switch (command) {
    case "init": {
      process.chdir(git(["rev-parse", "--show-toplevel"]).trim());
      for (const [from, to] of [["examples/config.json", CONFIG_PATH], ["examples/risk-paths.json", ".merge-gate/risk-paths.json"]]) {
        if (existsSync(to)) {
          log(`kept ${to} (exists)`);
          continue;
        }
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(`${ROOT}/${from}`, to);
        log(`wrote ${to}`);
      }
      log("Edit the rules for your repo, then commit them to the base branch: they count only from there.");
      return 0;
    }
    case "classify": {
      const ctx = context();
      const json = args.includes("--json");
      const rest = args.filter((a) => a !== "--json");
      let result;
      if (rest.length === 0 || (rest[0] === "--base" && rest[1])) {
        const base = rest[1] ?? ctx.cfg.base;
        result = classifyRange({ base, head: "HEAD", git, rulesPath: ctx.cfg.rulesPath });
      } else if (/^\d+$/.test(rest[0])) {
        const pr = JSON.parse(gh(["pr", "view", rest[0], "--json", "baseRefName,headRefOid"]));
        git(["fetch", "--quiet", ctx.cfg.remote, pr.baseRefName, `pull/${rest[0]}/head`]);
        result = classifyRange({ base: `${ctx.cfg.remote}/${pr.baseRefName}`, head: pr.headRefOid, git, rulesPath: ctx.cfg.rulesPath });
      } else throw new UsageError();
      log(json ? JSON.stringify(result, null, 2) : formatResult(result));
      return result.risk === "low" ? 0 : 1;
    }
    case "body-file": {
      const { paths } = context();
      log(paths.bodyFile(git(["rev-parse", "--abbrev-ref", "HEAD"]).trim()));
      return 0;
    }
    case "verify": {
      const { cfg, paths } = context();
      const prompt = readFile(cfg.verifier.promptFile ?? `${ROOT}/prompts/verifier.md`);
      if (prompt == null) throw new GateRefusal(`No verifier prompt at ${cfg.verifier.promptFile}.`);
      const out = await runVerify(
        { launchedBy: option(args, "--launched-by") },
        {
          git,
          env: process.env,
          cfg,
          paths,
          gate: `${shq(process.execPath)} ${shq(BIN)}`,
          prompt,
          readFile,
          writeFile,
          removeFile: (p) => rmSync(p, { force: true }),
          uuid: randomUUID,
          shell,
          spawn: run,
          log,
          now: () => Date.now(),
        },
      );
      return out.code;
    }
    case "verdict": {
      const sha = option(args, "--sha");
      const findingsFile = option(args, "--findings");
      if (!/^[0-9a-f]{40}$/.test(sha ?? "") || !findingsFile) throw new UsageError();
      const { cfg, paths, classify, fetchBase } = context();
      fetchBase();
      const v = runVerdict({ sha, findingsFile }, { git, env: process.env, readFile, writeFile, classify, runDir: paths.runDir(sha), base: cfg.base, now });
      log(`verdict: ${paths.runDir(sha)}/verdict.json result=${v.result} findings=${v.review.findings.length} unproven=${v.unproven}`);
      return 0;
    }
    case "post": {
      const target = prAndSha(args);
      const ctx = context();
      ctx.fetchBase();
      runPost({ ...target, dryRun: args.includes("--dry-run") }, { gh, readFile, classify: ctx.classify, log, cfg: ctx.cfg, paths: ctx.paths });
      return 0;
    }
    case "check": {
      const target = prAndSha(args);
      const ctx = context();
      const result = runCheck({ ...target, dryRun: args.includes("--dry-run"), auto: args.includes("--auto") }, gateDeps({ ...target, ctx }));
      // The answer reminder: warn only, never changes the answer or the exit code.
      runReminder({ gh, record: () => parseLines(readFile(ctx.paths.approvals), ctx.paths.approvals), checks: () => parseLines(readFile(ctx.paths.checkLog), ctx.paths.checkLog), log, warn: (w) => console.error(w) });
      return result.answer === "AUTO" ? 0 : 1;
    }
    case "approve": {
      const target = prAndSha(args);
      const ctx = context();
      const deps = gateDeps({ ...target, ctx });
      deps.fetch();
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        await runApprove(target, { ...deps, isTTY: !!(process.stdin.isTTY && process.stdout.isTTY), env: process.env, prompt: (q) => rl.question(q) });
      } finally {
        rl.close();
      }
      return 0;
    }
    case "answer": {
      const target = answerArgs(args);
      const { cfg, paths } = context();
      const file = paths.approvals;
      const append = (line) => {
        mkdirSync(dirname(file), { recursive: true });
        appendFileSync(file, `${JSON.stringify(line)}\n`);
      };
      runAnswer(target, { gh, cfg, record: () => parseRecord(readFile(file), file), append, now, log, file });
      return 0;
    }
    case "approvals": {
      if (args.length) throw new UsageError();
      const { cfg, paths } = context();
      const file = paths.approvals;
      log(formatApprovals(parseRecord(readFile(file), file), file, { neverLow: neverLowOf(cfg), candidateMin: cfg.candidateMin }));
      return 0;
    }
    case undefined:
    case "help":
    case "--help":
      log(USAGE);
      return 0;
    default:
      throw new UsageError();
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code ?? 0),
  (err) => {
    if (err instanceof UsageError) {
      if (err.message) console.error(`merge-gate: ${err.message}`);
      console.error(USAGE);
      process.exit(2);
    }
    console.error(`merge-gate: ${err instanceof GateRefusal ? err.message : err.stack ?? err.message}`);
    process.exit(1);
  },
);
