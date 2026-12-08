# agent-merge-gate

A merge gate for pull requests that coding agents write. A second agent, which did not write the code, verifies the exact head SHA. Its verdict becomes a GitHub commit status. At merge time, `merge-gate check` answers `AUTO` or `HUMAN`. Only a verified, low-risk PR can merge without a person.

## Why

Agents now open many PRs a day. A person who reads every diff becomes the bottleneck. A person who reads none lets the agent grade its own work. The gate splits the difference:

- **The author never judges its own work.** Only the verifier session that `verify` launched can write the verdict.
- **Risk is declared, not guessed.** A rules file on the base branch sorts each PR as `LOW` or `RISKY` by path. A path that no rule lists is `RISKY`, so the gate fails closed.
- **Evidence, not opinion.** A blocking finding needs proof: the command and its output. A finding without proof is not ignored. It sends the PR to a person.
- **The verdict is pinned to what was read.** The status carries the base SHA and a hash of the PR body. Edit the body, or let the base move under the PR's files, and the verdict no longer counts.
- **Trust is earned per class of change.** The operator records one word after each merge (`none`, `nit` or `real-defect`). `approvals` then shows which RISKY classes have a clean record long enough to become LOW.

## How it works

```
author agent                         verifier agent (fresh session)         GitHub
────────────                         ──────────────────────────────         ──────
commit, write PR body file
merge-gate verify ──runs checks──▶
                  ──launches──────▶  reads the diff + PR body
                                     proves findings, mutates tests
                                     merge-gate verdict ──▶ verdict.json
merge-gate post <pr> <sha> ──────────────────────────────────────────────▶ status: pending
                                                                            "awaiting merge check"
merge-gate check <pr> <sha>  (at merge time, reads GitHub + git only)
   LOW, same body, not stale ─────────────────────────────────────────────▶ success → AUTO
   RISKY / unproven / stale  ───────▶ HUMAN: `merge-gate approve` in the operator's terminal
```

## Install

Requires Node 20+, `git` and an authenticated `gh`. There are no npm dependencies.

```bash
npm install -g github:LukasKaeb/agent-merge-gate
cd your-repo
merge-gate init     # writes .merge-gate/config.json and .merge-gate/risk-paths.json
```

Edit the rules for your repo, then commit them to the base branch. Rules count only from the base branch, never from the PR under review.

## Config

`.merge-gate/config.json`. Every field is optional, and an unknown field is refused.

| Field | Default | What |
|---|---|---|
| `baseBranch` / `remote` | `main` / `origin` | where feature PRs merge |
| `statusContext` | `merge-gate/verdict` | the commit status name (make it a required check) |
| `rulesPath` | `.merge-gate/risk-paths.json` | the risk rules, read from the base branch |
| `checks` | `[]` | shell commands the gate runs itself before the verifier starts. Any failure stops the launch. |
| `verifier.command` | Claude Code, headless | an argv list with the placeholders `{prompt}` `{sha}` `{base}` `{runDir}` `{session}` `{gate}` |
| `verifier.promptFile` | `prompts/verifier.md` | your own verifier instructions |
| `verifier.timeoutMinutes` | `45` | the verifier is killed after this, and no verdict stands |
| `autoMergeVariable` | `MERGE_GATE_AUTO_MERGE` | the repo variable that must be exactly `on` for `check --auto` |
| `candidateMin` | `20` | the number of answered approvals before a class is a LOW candidate |

`risk-paths.json` (see [examples/risk-paths.json](examples/risk-paths.json)):

```json
{
  "risky":  { "auth": { "reason": "a defect opens every account", "globs": ["src/auth/**"] } },
  "low":    { "topLevel": ["src", "test", "docs"], "rootFiles": ["README.md"] },
  "tests":  ["test/**", "**/*.test.*"],
  "neverLow": ["auth"]
}
```

A changed path is RISKY in four cases: it matches a `risky` group, it is outside every `low` list, it is a deleted test, or the base has no rules file. Put `.merge-gate/**` in a risky group, so that a PR which loosens the gate is risky itself.

## Commands

| Command | Who | What |
|---|---|---|
| `classify [<pr> \| --base <ref>] [--json]` | anyone | `LOW` or `RISKY` with reasons; exit 0 only for LOW |
| `body-file` | author | the path to write the PR body to (inside `.git`, per branch) |
| `verify [--launched-by <id>]` | author | clean-tree check, runs `checks`, launches the verifier |
| `verdict --sha <sha> --findings <file>` | the verifier only | writes the verdict |
| `post <pr> <sha> [--dry-run]` | author | posts the verdict as the commit status |
| `check <pr> <sha> [--dry-run] [--auto]` | merge step | `AUTO` or `HUMAN`; turns a LOW status green; `--auto` also squash-merges |
| `approve <pr> <sha>` | operator, own terminal | turns a verified RISKY status green |
| `answer <pr> <none\|nit\|real-defect> [--class <c> \| --outside-diff] [--note <t>]` | operator, after merge | records what their own read found |
| `approvals` | anyone | per class: approvals, defects, LOW candidates |

`<sha>` is always the full 40-character head SHA.

## Claude Code integration

By default, the verifier runs as `claude -p` with `--permission-mode dontAsk`. It may use only `Bash` and `Read`. `git push`, `git commit`, `git merge` and `gh` are denied. The gate passes the verifier its own session id in `MERGE_GATE_VERIFIER_SESSION` and removes the author's `CLAUDE_CODE_SESSION_ID`. Its JSON output gives a cost line per run.

The author flow for an agent (put this in `AGENTS.md` or a `/ship` command):

```bash
git commit ...                                  # clean tree
cat > "$(merge-gate body-file)" <<'EOF' ... EOF # the full PR body
merge-gate verify                               # minutes; exit 0 = pass
git push && gh pr create --body-file "$(merge-gate body-file)"
merge-gate post <pr> <sha>
```

And a `/merge-pr` command for the merge step:

```bash
merge-gate check <pr> <sha> --dry-run   # AUTO → go on; HUMAN → stop and show the reasons
merge-gate check <pr> <sha>             # turns the LOW status green
gh pr merge <pr> --squash --match-head-commit <sha>
```

To use another agent, set `verifier.command`, for example `["codex", "exec", "{prompt}"]`.

## Limits

These are accident guards, not a security boundary.

- Every agent holds the same `gh` token, so an agent that means to can post `success` itself. To get a real boundary, post the status from a GitHub App and pin it in a ruleset.
- An agent that sets `MERGE_GATE_VERIFIER_SESSION` on purpose passes the session check.
- Staleness counts only files the PR touches. If the base changes a file that the PR only imports, the verdict stays fresh.
- `post` must run in the worktree that ran `verify`, because the verdict file lives in that worktree's git dir.

## License

MIT
