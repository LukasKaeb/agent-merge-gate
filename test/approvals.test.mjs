import assert from "node:assert/strict";
import { test } from "node:test";

import { answerCandidates, approvalRows, approveLine, classesOf, formatApprovals, parseRecord, runAnswer, unansweredPrs } from "../src/approvals.mjs";
import { GateRefusal } from "../src/errors.mjs";

const sha = (n) => String(n).padStart(40, "0");
const approve = (pr, classes) => ({ type: "approve", time: "t", pr, headSha: sha(pr), classes });
const answer = (pr, word, classes, over = {}) => ({ type: "answer", time: "t", pr, headSha: sha(pr), word, class: null, outsideDiff: false, note: null, classes, ...over });

test("classes: the group of a path reason, else the rule; LOW is `low`", () => {
  assert.deepEqual(classesOf({ risk: "low", reasons: [] }), ["low"]);
  assert.deepEqual(classesOf({ risk: "risky", reasons: [{ rule: "path", detail: "auth: x" }, { rule: "deleted-test" }, { rule: "path", detail: "auth: y" }] }), ["auth", "deleted-test"]);
  assert.deepEqual(approveLine({ time: "t", pr: 1, sha: sha(1), base: "b", body: "h", classification: { risk: "risky", reasons: [{ rule: "path", detail: "ci: x" }] } }).classes, ["ci"]);
});

test("a class becomes a candidate after enough answered approvals with no defect named for it", () => {
  const lines = [];
  for (let pr = 1; pr <= 3; pr++) lines.push(approve(pr, ["docs"]), answer(pr, "none", ["docs"]));
  const rows = approvalRows(lines, { candidateMin: 3 });
  assert.equal(rows[0].candidate, true);
  assert.equal(approvalRows(lines, { candidateMin: 4 })[0].candidate, false);
  assert.equal(approvalRows(lines, { candidateMin: 3, neverLow: ["docs"] })[0].candidate, false);
  const defect = [...lines.slice(0, 5), answer(3, "real-defect", ["docs"], { class: "docs" })];
  assert.equal(approvalRows(defect, { candidateMin: 3 })[0].defectHere, 1);
  assert.equal(approvalRows(defect, { candidateMin: 3 })[0].candidate, false);
  assert.match(formatApprovals(lines, "f", { candidateMin: 3 }), /docs\s+3\s+3/);
});

test("guard classes are never candidates", () => {
  const lines = [approve(1, ["not-listed"]), answer(1, "none", ["not-listed"])];
  assert.equal(approvalRows(lines, { candidateMin: 1 })[0].never, true);
});

test("the record is strict", () => {
  assert.throws(() => parseRecord("{nope", "f"), /not JSON/);
  assert.throws(() => parseRecord(JSON.stringify({ ...approve(1, ["a"]), headSha: "x" }), "f"), /40 hex/);
  assert.throws(() => parseRecord(JSON.stringify(answer(1, "real-defect", ["a"])), "f"), /real-defect needs/);
  assert.deepEqual(parseRecord(`${JSON.stringify(approve(1, ["a"]))}\n\n`, "f").length, 1);
});

test("answer records the word for a merged, gated PR", () => {
  const appended = [];
  const gh = (args) =>
    args[0] === "pr"
      ? JSON.stringify({ headRefOid: sha(5), state: "MERGED" })
      : JSON.stringify({ statuses: [{ context: "merge-gate/verdict", state: "success", description: "operator approved, risky, base=aaaaaaaaaaaa body=bbbbbbbbbbbb" }] });
  const deps = { gh, cfg: { statusContext: "merge-gate/verdict" }, record: () => [approve(5, ["auth"])], append: (l) => appended.push(l), now: () => "t", log: () => {}, file: "f" };
  runAnswer({ pr: 5, word: "real-defect", cls: "auth" }, deps);
  assert.equal(appended[0].class, "auth");
  assert.throws(() => runAnswer({ pr: 5, word: "real-defect", cls: "billing" }, deps), /no class "billing"/);
  assert.throws(() => runAnswer({ pr: 5, word: "great" }, deps), GateRefusal);
  assert.throws(() => runAnswer({ pr: 5, word: "none", outsideDiff: true }, deps), /name a real defect/);
});

test("the reminder lists merged gated PRs with no answer, on the merged head only", () => {
  const record = [approve(1, ["a"]), approve(2, ["a"]), answer(2, "none", ["a"])];
  const checks = [{ command: "check", pr: 3, headSha: sha(3), answer: "AUTO", merged: true }];
  assert.deepEqual(answerCandidates({ record, checks }), [1, 3]);
  const heads = { 1: { state: "MERGED", headRefOid: sha(1) }, 3: { state: "MERGED", headRefOid: sha(9) } };
  assert.deepEqual(unansweredPrs({ record, checks, heads }), [1]);
});
