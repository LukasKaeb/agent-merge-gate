// The parts of `check --auto`: the switch, the merge lock, head equality,
// the squash message and the merge call. `runCheck` in status.mjs puts them
// in order.
import { mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// The off switch is a repo variable: only the exact value `on` is on; a read
// error is off. gh(args) → stdout; it throws on a gh error.
export function readSwitch(gh, variable) {
  let out;
  try {
    out = gh(["variable", "get", variable]);
  } catch (err) {
    const stderr = String(err.stderr ?? err.message ?? "");
    if (/\bwas not found\b/.test(stderr)) return { on: false, shown: "not set" };
    return { on: false, shown: `unreadable (${stderr.trim().split("\n")[0] || "gh error"})` };
  }
  const value = String(out).replace(/\n$/, "");
  return { on: value === "on", shown: `\`${value}\`` };
}

export const offReason = (variable, shown) => `auto-merge is off (repo variable ${variable} is ${shown}). Stop and report this to the operator.`;
export const lateOffReason = (variable, shown) => `auto-merge was turned off while this run waited (repo variable ${variable} is ${shown}). Stop and report this to the operator.`;

// The gate's own config in the target repo: the files that made the verdict
// must be the base branch's, or a PR could loosen its own gate.
export const HEAD_EQUALITY = [".merge-gate/"];

export function headDifferences({ sha, git, base }) {
  const specs = HEAD_EQUALITY.map((p) => `:(top,literal)${p}`);
  const out = git(["diff", "--no-color", "--no-ext-diff", "--no-relative", "--no-renames", "--name-only", "-z", base, sha, "--", ...specs]);
  return [...new Set(out.split("\0").filter(Boolean))].sort();
}

export const headReason = (files, base) =>
  `the gate files on this head differ from ${base} (\`${files.join("`, `")}\`): another version of the gate judged it. Merge \`${base}\`, push, verify, post.`;

// The merge lock: exclusive create, holds the pid and the time. A dead
// holder's lock is taken over with a log line; a live one is waited for, at
// most `waitMs`. Only `check --auto` takes it. now() → ms, sleep(ms),
// alive(pid) → boolean, log(line); beforeTakeover() and duringTakeover() are
// test seams.
export function acquireLock({ file, pid, now, sleep, alive, log, waitMs = 120_000, pollMs = 1_000, takeoverWaitMs = 30_000, beforeTakeover = () => {}, duringTakeover = () => {} }) {
  const read = (at = file) => {
    try {
      return readFileSync(at, "utf8");
    } catch {
      return null;
    }
  };
  const holderOf = (text) => {
    try {
      const h = JSON.parse(text);
      return Number.isInteger(h?.pid) && typeof h.time === "string" ? h : null;
    } catch {
      return null;
    }
  };
  const create = (at, text) => {
    try {
      writeFileSync(at, text, { flag: "wx" });
      return true;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      return false;
    }
  };
  const mine = JSON.stringify({ pid, time: new Date(now()).toISOString() });
  // Only the holder of this mutex may remove the lock, and only the dead
  // record it read. A mutex that stays is never taken over: fail closed.
  const mutex = `${file}.takeover`;
  const takeOver = (seen, holder) => {
    if (!create(mutex, mine)) return false;
    try {
      duringTakeover();
      if (read() === seen) {
        unlinkSync(file);
        log(`merge-gate: took over the merge lock of pid ${holder.pid} (since ${holder.time}): that process is gone.`);
      }
    } finally {
      if (read(mutex) === mine) rmSync(mutex, { force: true });
    }
    return true;
  };
  mkdirSync(dirname(file), { recursive: true });
  const start = now();
  let mutexBusySince = null;
  for (;;) {
    if (create(file, mine)) {
      const owns = () => read() === mine;
      const release = () => {
        if (owns()) rmSync(file, { force: true });
      };
      return { held: true, file, owns, release };
    }
    // A lock it cannot read or parse counts as held: fail closed.
    const seen = read();
    const holder = seen === null ? null : holderOf(seen);
    if (holder && !alive(holder.pid)) {
      beforeTakeover();
      if (takeOver(seen, holder)) {
        mutexBusySince = null;
        continue;
      }
      mutexBusySince ??= now();
      if (now() - mutexBusySince >= takeoverWaitMs) {
        const text = read(mutex);
        return { held: false, holder: (text !== null && holderOf(text)) || { pid: "unknown", time: "unknown" }, file: mutex, takeover: true };
      }
      sleep(pollMs);
      continue;
    }
    mutexBusySince = null;
    if (now() - start >= waitMs) return { held: false, holder: holder ?? { pid: "unknown", time: "unknown" }, file };
    sleep(pollMs);
  }
}

export const lockReason = (holder, file) =>
  `another merge check holds the lock (\`${holder.pid}\`, since \`${holder.time}\`; file \`${file}\`). Stop and report this to the operator: if no merge check runs, the operator deletes that file.`;
export const takeoverReason = (holder, file) =>
  `a takeover of the merge lock is stuck (\`${holder.pid}\`, since \`${holder.time}\`; file \`${file}\`). Stop and report this to the operator: if no merge check runs, the operator deletes that file.`;
export const lostLockReason = (file) => `this run no longer holds the merge lock (file \`${file}\`): another run took it over. Stop and report this to the operator.`;

// The PR's own commits (not the base's, not merge commits), oldest first.
export function commitMessages({ sha, git, base }) {
  return git(["log", "--reverse", "--no-merges", "--format=%B%x00", `${base}..${sha}`])
    .split("\0")
    .map((m) => m.trim())
    .filter(Boolean);
}

// The trailer is the last line, so a later report can count auto merges.
export const TRAILER = "Merge-gate: auto";
export const squashBody = (messages) => [...messages.map((m) => m.trim()), TRAILER].join("\n\n");
export const mergeArgs = ({ pr, sha, title, body }) => ["pr", "merge", String(pr), "--squash", "--match-head-commit", sha, "--subject", `${title} (#${pr})`, "--body", body];
export const mergeReason = (message) => `GitHub refused the merge: \`${message}\`. Stop and report this to the operator.`;
