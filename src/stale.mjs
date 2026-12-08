// Staleness: a verdict is stale, and must be re-verified, when the base
// branch changed a file the PR touches since the verdict's base. A change to
// a file the PR only imports is not caught (README, Limits).
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { changedFiles, parseNameStatus, PLAIN } from "./classify.mjs";

// The files a PR touches (both names of a rename).
export function prFilesOf({ sha, git, base }) {
  return changedFiles({ base, head: sha, git }).files.flatMap((f) => [f.from, f.path].filter(Boolean));
}

// `base12` is the verdict's base from the status (12 hex), `base` the base
// ref (`origin/main`). git(args) → stdout; throws on a git error.
export function computeStale({ base12, sha, prFiles, git, base }) {
  const baseTip = git(["rev-parse", base]).trim();
  if (!base12) return { stale: true, reason: "the status has no base: fail closed", baseSha: null, baseTip, touched: [] };
  let baseSha;
  try {
    baseSha = git(["rev-parse", "--verify", `${base12}^{commit}`]).trim();
    git(["merge-base", "--is-ancestor", baseSha, base]);
  } catch {
    return { stale: true, reason: `the verdict's base ${base12} is not an ancestor of ${base}: fail closed`, baseSha: baseSha ?? null, baseTip, touched: [] };
  }
  const changed = new Set(parseNameStatus(git(["diff", ...PLAIN, "--name-status", "-z", "-M", baseSha, base])).flatMap((f) => [f.from, f.path].filter(Boolean)));
  const touched = [...new Set(prFiles)].filter((f) => changed.has(f)).sort();
  return { stale: touched.length > 0, reason: touched.length ? `${base} changed ${touched.length} file(s) this PR touches: ${touched.slice(0, 5).join(", ")}` : null, baseSha, baseTip, touched };
}

// One JSON line per check or approve run. A failed write warns and changes
// nothing else.
export function appendLogLine(file, line, warn, what = "check log") {
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(line)}\n`);
  } catch (err) {
    warn(`merge-gate: could not write the ${what} ${file}: ${err.message}`);
  }
}

export function logLine({ command, pr, sha, answer, stale, now, auto = false, merged = false }) {
  return { time: now, command, pr, headSha: sha, base: stale?.baseSha ?? null, baseTip: stale?.baseTip ?? null, answer, auto, merged, touched: stale?.touched?.length ?? 0 };
}
