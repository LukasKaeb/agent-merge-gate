// Where the gate keeps its files. Nothing goes in the working tree, so the
// gate's own files never make the tree dirty and need no .gitignore entry.
//
//   <git dir>/merge-gate/runs/<sha>/       per worktree: launch, checks, body copy, findings, verdict
//   <git dir>/merge-gate/pr-body/<b>.md    per worktree: the PR body file of branch <b>
//   <git common dir>/merge-gate/           shared by all worktrees: check log, approvals, merge lock
import { createHash } from "node:crypto";

export function gatePaths({ gitDir, commonDir }) {
  const own = `${gitDir}/merge-gate`;
  const shared = `${commonDir}/merge-gate`;
  return {
    runDir: (sha) => `${own}/runs/${sha}`,
    bodyFile: (branch) => {
      if (!branch || branch === "HEAD") throw new Error("No branch: the PR body file is named after the branch. Run `git switch -c <branch>` first.");
      return `${own}/pr-body/${branch.replaceAll("/", "-")}.md`;
    },
    checkLog: `${shared}/checks.jsonl`,
    approvals: `${shared}/approvals.jsonl`,
    lock: `${shared}/merge.lock`,
  };
}

// CRLF → LF, spaces and tabs at line ends cut, blank lines at the start and
// the end cut. Nothing else is forgiven: a changed word or a ticked box is a
// different body.
export function normalizeBody(text) {
  const lines = String(text).replace(/\r\n/g, "\n").split("\n").map((l) => l.replace(/[ \t]+$/, ""));
  while (lines.length && lines[0] === "") lines.shift();
  while (lines.length && lines.at(-1) === "") lines.pop();
  return lines.join("\n");
}

export const bodyHash = (text) => createHash("sha256").update(normalizeBody(text)).digest("hex");

// The 1-based line of the first difference after normalization, or null.
export function firstDifferentLine(a, b) {
  const x = normalizeBody(a).split("\n");
  const y = normalizeBody(b).split("\n");
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) return i + 1;
  return null;
}
