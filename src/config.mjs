// The gate's settings: `.merge-gate/config.json` in the target repo, all
// fields optional. Unknown fields are refused, so a typo never falls back to
// a default in silence.
import { GateRefusal } from "./errors.mjs";

export const CONFIG_PATH = ".merge-gate/config.json";

export const DEFAULTS = Object.freeze({
  // The branch feature PRs merge into, and the remote it lives on.
  baseBranch: "main",
  remote: "origin",
  // The commit status the verdict travels as.
  statusContext: "merge-gate/verdict",
  // The risk rules, read from the base branch, never from the PR.
  rulesPath: ".merge-gate/risk-paths.json",
  // Shell commands the gate runs itself on the head before the verifier
  // starts (tests, lint, build). Any non-zero exit stops the launch.
  checks: [],
  // The verifier process. `command` is an argv array with placeholders, or
  // null for the default Claude Code command (src/launch.mjs).
  verifier: { command: null, promptFile: null, timeoutMinutes: 45 },
  // The repo variable that switches `check --auto` on. Only the exact value
  // `on` is on.
  autoMergeVariable: "MERGE_GATE_AUTO_MERGE",
  // A class needs this many answered approvals, with no defect named for
  // it, before `approvals` calls it a candidate for LOW.
  candidateMin: 20,
});

const VERIFIER_KEYS = new Set(Object.keys(DEFAULTS.verifier));

// readFile(path) → text | null.
export function loadConfig(readFile) {
  const text = readFile(CONFIG_PATH);
  if (text == null) return finish({ ...DEFAULTS, verifier: { ...DEFAULTS.verifier } });
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new GateRefusal(`${CONFIG_PATH} is not JSON.`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new GateRefusal(`${CONFIG_PATH} must be an object.`);
  const unknown = Object.keys(raw).filter((k) => !(k in DEFAULTS) && k !== "$schema");
  if (unknown.length) throw new GateRefusal(`${CONFIG_PATH} has unknown field(s): ${unknown.join(", ")}.`);
  const verifier = { ...DEFAULTS.verifier, ...(raw.verifier ?? {}) };
  const badVerifier = Object.keys(raw.verifier ?? {}).filter((k) => !VERIFIER_KEYS.has(k));
  if (badVerifier.length) throw new GateRefusal(`${CONFIG_PATH}: verifier has unknown field(s): ${badVerifier.join(", ")}.`);
  const cfg = { ...DEFAULTS, ...raw, verifier };
  for (const key of ["baseBranch", "remote", "statusContext", "rulesPath", "autoMergeVariable"]) {
    if (typeof cfg[key] !== "string" || !cfg[key].trim()) throw new GateRefusal(`${CONFIG_PATH}: ${key} must be a non-empty string.`);
  }
  if (!Array.isArray(cfg.checks) || !cfg.checks.every((c) => typeof c === "string" && c.trim())) throw new GateRefusal(`${CONFIG_PATH}: checks must be a list of shell commands.`);
  if (verifier.command !== null && (!Array.isArray(verifier.command) || !verifier.command.length || !verifier.command.every((a) => typeof a === "string"))) {
    throw new GateRefusal(`${CONFIG_PATH}: verifier.command must be an argv list of strings, or null.`);
  }
  if (!Number.isFinite(verifier.timeoutMinutes) || verifier.timeoutMinutes <= 0) throw new GateRefusal(`${CONFIG_PATH}: verifier.timeoutMinutes must be a positive number.`);
  if (!Number.isInteger(cfg.candidateMin) || cfg.candidateMin < 1) throw new GateRefusal(`${CONFIG_PATH}: candidateMin must be a positive whole number.`);
  return finish(cfg);
}

// `base` is the ref the gate compares against: `origin/main`.
const finish = (cfg) => ({ ...cfg, base: `${cfg.remote}/${cfg.baseBranch}` });
