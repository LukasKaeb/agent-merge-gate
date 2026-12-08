# Design: the verdict travels as a commit status

## Context

A verifier session that did not write the code checks each PR's head SHA. It writes a verdict file inside the git dir of its own worktree. The merge step may run in another worktree or on another machine, so at merge time it cannot read that file. GitHub can require a status check by name.

## Decision

- `post` turns the verdict into a commit status on the head SHA. A verified LOW PR gets `pending` ("awaiting merge check"). A RISKY PR, or one with an unproven finding, gets `pending` ("operator approval needed"). A fail or a stale verdict gets `failure`. With no local verdict, `post` refuses and posts nothing.
- The description carries everything the merge-time check needs, and nothing local: the verdict's base (`base=<12 hex>`, for the staleness check) and the hash of the PR body the verifier read (`body=<12 hex>`, so that a body edited after the verdict is caught).
- `check` reads only GitHub and git. Only `check` turns a LOW status `success`. It does so after it has checked the body hash, the staleness, and a fresh classification with the base's current rules.
- A RISKY PR turns green only through `approve`. The operator types it in a terminal and confirms with the first 8 characters of the SHA.

## Consequences

- The gate works across worktrees and machines, and a ruleset can refuse a merge with no verdict.
- The gate is split in time. The verdict is posted when the verifier finishes. `check` runs at merge time and can find the verdict stale.
- A status counts no matter who posted it. With a shared token it is an accident guard. For a real boundary, post from a GitHub App and pin it in the ruleset.

## Rejected

- **A PR review.** GitHub does not let the PR author approve their own PR, and the operator's token is the author of every PR.
- **A label or a comment.** Every agent holds the same token, and a label needs a poller before it can become a status.
