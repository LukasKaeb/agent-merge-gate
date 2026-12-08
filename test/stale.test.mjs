import assert from "node:assert/strict";
import { test } from "node:test";

import { computeStale, prFilesOf } from "../src/stale.mjs";
import { tempRepo } from "./helpers.mjs";

function setup() {
  const repo = tempRepo();
  const base = repo.commit({ "src/a.ts": "a", "src/b.ts": "b" }, "base");
  repo.git(["push", "-q", "origin", "main"]);
  repo.git(["switch", "-q", "-c", "feature"]);
  const head = repo.commit({ "src/a.ts": "a2" }, "pr");
  return { repo, base, head };
}

test("the PR's files against the merge base", () => {
  const { repo, head } = setup();
  repo.git(["fetch", "-q", "origin"]);
  assert.deepEqual(prFilesOf({ sha: head, git: repo.git, base: "origin/main" }), ["src/a.ts"]);
});

test("not stale when the base changed only files the PR does not touch", () => {
  const { repo, base, head } = setup();
  repo.git(["switch", "-q", "main"]);
  repo.commit({ "src/b.ts": "b2" }, "other");
  repo.git(["push", "-q", "origin", "main"]);
  repo.git(["fetch", "-q", "origin"]);
  const r = computeStale({ base12: base.slice(0, 12), sha: head, prFiles: ["src/a.ts"], git: repo.git, base: "origin/main" });
  assert.equal(r.stale, false);
  assert.equal(r.baseSha, base);
});

test("stale when the base changed a file the PR touches", () => {
  const { repo, base, head } = setup();
  repo.git(["switch", "-q", "main"]);
  repo.commit({ "src/a.ts": "a3" }, "conflict");
  repo.git(["push", "-q", "origin", "main"]);
  repo.git(["fetch", "-q", "origin"]);
  const r = computeStale({ base12: base.slice(0, 12), sha: head, prFiles: ["src/a.ts"], git: repo.git, base: "origin/main" });
  assert.equal(r.stale, true);
  assert.deepEqual(r.touched, ["src/a.ts"]);
});

test("fail closed: no base, or a base that is not on the base branch", () => {
  const { repo, head } = setup();
  repo.git(["fetch", "-q", "origin"]);
  assert.equal(computeStale({ base12: null, sha: head, prFiles: [], git: repo.git, base: "origin/main" }).stale, true);
  const r = computeStale({ base12: head.slice(0, 12), sha: head, prFiles: [], git: repo.git, base: "origin/main" });
  assert.equal(r.stale, true);
  assert.match(r.reason, /not an ancestor/);
});
