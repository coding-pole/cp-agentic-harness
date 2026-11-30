// The test-first step. A `Skill: tdd` phase runs through cp-tdd and uses the same checkpoint
// contract as cp-implement (I5): one handoff, the runner checks the diff against the plan scope and writes the commit and
// evidence/checkpoints/P<N>.json. On top of that it adds the red/green gate, which checks git objects and re-runs the tests itself.
//
// The skill's script records every targeted-test run in evidence/targeted/<step>-a<n>.json under `tdd.runs`, and the handoff cites the first
// red and the latest green. A red run cites `redTree`, a git tree object the script wrote from the worktree before the run. At I5 this gate:
//   - type-checks the evidence (a malformed file is `tdd-evidence-invalid`, never a crash);
//   - recomputes everything it can from git instead of trusting the agent's flags: the cited red's tree must exist and differ from the step's
//     parent only in test paths (the test files named by the red among them), so production code cannot precede the red;
//   - requires every changed test file to be byte-identical to the one in the red tree of the latest red that covers it (a test edited after
//     its red needs a new red, which must fail: no gutting, no decoys, no red from a syntax error followed by the real test);
//   - re-runs the profile's `targeted_test` on the step's test files in the final worktree and requires exit 0 (`runnerGreen`), so a green the
//     agent claims is also one the runner saw.
// What it cannot prove: that a red failed for the right reason, or that a hand-forged red (a real tree plus an invented log) is a real run.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { readJson, fileHash, matchesAny, atomicWrite, nowIso } from "../util.mjs";
import * as G from "../git.mjs";
import { classifyScope } from "./common.mjs";

export const TDD_GATE_REV = 9.1;
export const SAFE_PATH = /^[A-Za-z0-9_./@+-]+$/;

/** The profile's targeted_test template with every `${target}` replaced by exactly these files. */
export function resolveTemplate(template, files) {
  return String(template).replaceAll("${target}", files.join(" "));
}

/** A conventional test file name (`.test.`, `.spec.`, `_test.`, `_spec.`, `Test.`, `Tests.`, pytest's `test_*.py`). */
export const TEST_NAME = /(\.test\.|\.spec\.|_spec\.|_test\.|Test\.|Tests\.|(^|\/)test_[^/]+\.py$)/;

/** A test path. When the profile sets `paths.tests`, those globs decide alone. Only when it is unset does the heuristic apply:
 *  a conventional test file name, or a file under a test directory. */
export function isTestPath(profile, path) {
  const globs = profile?.paths?.tests;
  if (Array.isArray(globs) && globs.length) return matchesAny(path, globs);
  const segs = path.split("/");
  const base = segs[segs.length - 1];
  if (segs.slice(0, -1).some((d) => ["test", "tests", "spec", "__tests__"].includes(d))) return true;
  return TEST_NAME.test(base);
}

const isStr = (x) => typeof x === "string" && x.length > 0;
const SHA = /^sha256:[0-9a-f]{64}$/;
const GIT = /^[0-9a-f]{40}$/;
const redOk = (r) => r.kind === "red" && r.timedOut === false && Number.isInteger(r.exitCode) && r.exitCode !== 0 && r.exitCode !== 126 && r.exitCode !== 127;

function shapeErrors(ev, t) {
  const e = [];
  if (!t || typeof t !== "object" || Array.isArray(t)) return ["the handoff's `tdd` block is not an object"];
  for (const k of ["red", "green"]) {
    const c = t[k];
    if (!c || typeof c !== "object" || !Number.isInteger(c.run) || !SHA.test(String(c.outputHash)) || !(c.exitCode === null || Number.isInteger(c.exitCode))) e.push(`the handoff's tdd.${k} must cite a run number, an exit code and an output hash`);
  }
  if (!ev || typeof ev !== "object" || !ev.tdd || !Array.isArray(ev.tdd.runs)) { e.push("the evidence file has no tdd.runs array"); return e; }
  const seen = new Set();
  ev.tdd.runs.forEach((r, i) => {
    const w = `tdd.runs[${i}]`;
    if (!r || typeof r !== "object" || Array.isArray(r)) { e.push(`${w} is not an object`); return; }
    if (!Number.isInteger(r.run) || r.run < 1 || seen.has(r.run)) e.push(`${w}.run must be a unique positive integer`);
    seen.add(r.run);
    if (!["red", "green"].includes(r.kind)) e.push(`${w}.kind must be red or green`);
    if (!isStr(r.command)) e.push(`${w}.command must be a string`);
    if (!Array.isArray(r.testFiles) || !r.testFiles.length || !r.testFiles.every((f) => isStr(f) && SAFE_PATH.test(f) && !f.startsWith("-") && !f.startsWith("/") && !f.split("/").includes(".."))) e.push(`${w}.testFiles must be a non-empty array of safe relative paths`);
    if (!(r.exitCode === null || Number.isInteger(r.exitCode))) e.push(`${w}.exitCode must be an integer or null`);
    if (typeof r.timedOut !== "boolean") e.push(`${w}.timedOut must be a boolean`);
    if (!isStr(r.log)) e.push(`${w}.log must be a string`);
    if (!SHA.test(String(r.outputHash))) e.push(`${w}.outputHash must be a sha256`);
    if (r.kind === "red" && !GIT.test(String(r.redTree))) e.push(`${w}.redTree must be a git tree id: a red run cites the tree the script wrote before the run`);
    if (r.kind === "green" && !GIT.test(String(r.worktreeTree))) e.push(`${w}.worktreeTree must be a git tree id`);
  });
  return e;
}

const gitOr = (cwd, args) => G.git(cwd, args, { allowFail: true });

/**
 * Why this handoff's red/green evidence is not acceptable for a tdd step, and the runner's own green run.
 * `{ errors: [], runnerGreen }` means it is. `rerun: false` skips the runner's test run (the skill's pre-validation).
 */
export function tddGate(ctx, h, { profile, planText, changes, tree, wt, parent, rerun = true }) {
  try {
    return gate(ctx, h, { profile, planText, changes, tree, wt, parent, rerun });
  } catch (e) {
    return { errors: [`the red and green evidence could not be checked (${String(e.message || e).split("\n")[0]}): it is malformed`], runnerGreen: null };
  }
}
export function tddEvidenceErrors(ctx, h, o) {
  return tddGate(ctx, h, { ...o, rerun: o.rerun ?? false }).errors;
}

function gate(ctx, h, { profile, planText, changes, tree, wt, parent, rerun }) {
  const t = h.tdd;
  if (!t || typeof t !== "object") return { errors: ["a test-first step records its red and green runs: the handoff has no `tdd` evidence (red = the new test failing before the implementation, green = it passing after)"] };
  const rel = `evidence/targeted/${h.step}-a${h.attempt}.json`;
  if (!existsSync(join(ctx.dir, rel))) return { errors: [`${rel} does not exist: the red and green runs are recorded there by cp-tdd's script`] };
  let ev;
  try { ev = readJson(join(ctx.dir, rel)); } catch { return { errors: [`${rel} is not valid JSON`] }; }
  if (typeof t === "object" && !t.red) return { errors: ["no red run: a green-only step is not test-first. The failing test must be written and seen failing before the implementation (revert the production change, run `red`, then implement again)"] };
  const shape = shapeErrors(ev, t);
  if (shape.length) return { errors: shape };
  const runs = ev.tdd.runs;
  const errors = [];
  const red = runs.find((x) => x.run === t.red.run);
  const green = runs.find((x) => x.run === t.green.run);
  if (!red || red.kind !== "red") errors.push("no red run: a green-only step is not test-first. The failing test must be written and seen failing before the implementation (revert the production change, run `red`, then implement again)");
  if (!green || green.kind !== "green") errors.push("no green run recorded after the implementation");
  const claim = (c, r, name) => {
    if (!c || !r) return;
    if (c.exitCode !== r.exitCode) errors.push(`${name} run ${r.run}: the handoff says exit ${c.exitCode}, the evidence says ${r.exitCode}`);
    if (c.outputHash !== r.outputHash) errors.push(`${name} run ${r.run}: the handoff's output hash is not the evidence's`);
  };
  claim(t.red, red, "red");
  claim(t.green, green, "green");
  for (const [r, name] of [[red, "red"], [green, "green"]]) {
    if (!r) continue;
    if (!existsSync(join(ctx.dir, r.log))) errors.push(`${name} run ${r.run}: log ${r.log} does not exist`);
    else if (fileHash(join(ctx.dir, r.log)) !== r.outputHash) errors.push(`${name} run ${r.run}: the log no longer matches its recorded output hash`);
  }
  // The log's own header (command and exit status, written by the script) must agree with the evidence: a swapped log fails here.
  const headerOk = (r) => { const l = readFileSync(join(ctx.dir, r.log), "utf8").split("\n"); return l[0] === `$ ${r.command}` && l[1] === `# exit ${r.exitCode}${r.timedOut ? " (timed out)" : ""}`; };
  for (const r of runs) if ((r === red || r === green || (r.kind === "red" && redOk(r))) && existsSync(join(ctx.dir, r.log)) && !headerOk(r)) errors.push(`${r.kind} run ${r.run}: the log's command and exit status do not match the evidence`);
  const tpl = profile?.capabilities?.targeted_test?.command_template;
  if (!tpl) errors.push("the repository profile has no capabilities.targeted_test");
  if (errors.length || !tpl) return { errors };

  // The exit status is the log's evidence; every other flag is recomputed from git or from the commands the template allows.
  const reds = runs.filter(redOk).sort((a, b) => a.run - b.run);
  if (!redOk(red)) errors.push(`red run ${red.run} exited ${red.timedOut ? "by timeout" : red.exitCode}: a red run must fail (a non-zero exit that is not a timeout, 126 or 127), or the test proves nothing`);
  if (green.timedOut || green.exitCode !== 0) errors.push(`green run ${green.run} did not pass (exit ${green.timedOut ? "timeout" : green.exitCode})`);
  if (green.run <= red.run) errors.push(`the green run (${green.run}) is not after the red run (${red.run})`);
  if (green.worktreeTree !== tree) errors.push("the worktree changed after the green run: run `green` again on the final code");
  const union = [...new Set(reds.flatMap((r) => r.testFiles))];
  for (const r of reds) if (r.command !== resolveTemplate(tpl, r.testFiles)) errors.push(`red run ${r.run}'s command is not the profile's targeted_test template with exactly its test files`);
  const expected = resolveTemplate(tpl, union);
  if (green.command !== expected) errors.push(`green run ${green.run}'s command must be the profile's targeted_test template with exactly the step's test files (${union.join(", ")}): "${expected}"`);

  // Test files: each is changed by this step and allowed by the plan scope (requires_approval is deliberately not enough).
  const diffPaths = new Map(changes.map((c) => [c.path, c.status]));
  for (const f of union) {
    if (!diffPaths.has(f) || diffPaths.get(f) === "D") { errors.push(`the red run's test file ${f} is not changed by this step (a test-first step writes the test in the step)`); continue; }
    const c = classifyScope(ctx, profile, [{ path: f, status: "A" }], planText).classified[0];
    if (c.cls !== "allowed") errors.push(`the red run's test file ${f} is not in the step's scope (${c.cls}: ${c.why}); a test-first step's tests must be in the plan's allowed paths, not requires_approval`);
  }

  // Red trees: real git trees; the cited red differs from the step's parent only in test paths, the red's own test files among them.
  const prefix = `context/changes/${ctx.id}/`;
  for (const r of reds) {
    if (gitOr(wt, ["cat-file", "-t", r.redTree]) !== "tree") { errors.push(`red run ${r.run}: ${r.redTree} is not a git tree in this repository`); continue; }
    if (r.run !== red.run) continue;
    const names = (gitOr(wt, ["diff", "--name-only", "--no-renames", parent, r.redTree]) || "").split("\n").filter((n) => n && !n.startsWith(prefix));
    const nonTest = names.filter((n) => !isTestPath(profile, n));
    if (nonTest.length) errors.push(`red run ${r.run}'s tree changes files that are not test paths (${nonTest.slice(0, 5).join(", ")}): the test must fail before any non-test file of the step exists`);
    const missing = r.testFiles.filter((f) => !names.includes(f));
    if (missing.length) errors.push(`red run ${r.run}'s tree does not add or change its test files: ${missing.join(", ")}`);
  }

  // Every changed test file is exactly what its latest red ran (a helper no red names is compared with the latest red tree).
  // A changed file with a test name must itself be named by some red; only helpers, snapshots and fixtures
  // (other files in test directories) fall back to the tree comparison below.
  for (const [p, status] of diffPaths) {
    if (status === "D" || !TEST_NAME.test(p.split("/").pop())) continue; // Whatever isTestPath says
    if (!union.includes(p)) errors.push(`test file ${p} is changed by this step but no red run names it: a test-first step records a failing run for every test file it adds or changes`);
  }
  const goodReds = reds.filter((r) => gitOr(wt, ["cat-file", "-t", r.redTree]) === "tree");
  for (const [p, status] of diffPaths) {
    if (status === "D" || !isTestPath(profile, p)) continue;
    const cover = goodReds.filter((r) => r.testFiles.includes(p));
    const ref = cover.length ? cover[cover.length - 1] : goodReds[goodReds.length - 1];
    const now = gitOr(wt, ["rev-parse", `${tree}:${p}`]);
    const then = ref ? gitOr(wt, ["rev-parse", `${ref.redTree}:${p}`]) : null;
    if (!then || then !== now) errors.push(`test file ${p} ${cover.length ? `changed after its red (run ${ref.run})` : then ? "changed after the latest red" : "was never part of a red run"}: a test edited after its red needs a new red, which must fail`);
  }
  if (errors.length || !rerun) return { errors, runnerGreen: null };

  // The runner's own green: the same targeted test on the final worktree.
  const before = tree;
  const r = spawnSync("sh", ["-c", expected], { cwd: wt, encoding: "utf8", timeout: 900 * 1000, maxBuffer: 64 * 1024 * 1024 });
  const timedOut = r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM";
  const logRel = `evidence/checkpoints/${h.step}-runner-green.log`;
  atomicWrite(join(ctx.dir, logRel), `$ ${expected}\n# exit ${r.status}${timedOut ? " (timed out)" : ""}\n--- stdout\n${r.stdout || ""}\n--- stderr\n${r.stderr || ""}\n`);
  G.git(wt, ["add", "-A"]);
  const after = G.git(wt, ["write-tree"]);
  const runnerGreen = { command: expected, exitCode: r.status, outputHash: fileHash(join(ctx.dir, logRel)), log: logRel, at: nowIso() };
  if (timedOut || r.status !== 0) errors.push(`the runner re-ran the step's targeted test on the final worktree and it failed (exit ${timedOut ? "timeout" : r.status}): ${logRel}`);
  else if (after !== before) errors.push("the targeted test changed the worktree when the runner re-ran it (generated files?): clean them up or ignore them, then run green again");
  return { errors, runnerGreen: errors.length ? null : runnerGreen };
}

/** What the checkpoint record keeps of the red and green runs (command, exit code, output hash). Read from the evidence file the gate just verified. */
export function tddRecord(ctx, h) {
  const ev = readJson(join(ctx.dir, `evidence/targeted/${h.step}-a${h.attempt}.json`));
  const runs = ev.tdd.runs;
  const pick = (id) => { const r = runs.find((x) => x.run === id); return { run: r.run, command: r.command, exitCode: r.exitCode, outputHash: r.outputHash, log: r.log, testFiles: r.testFiles, ...(r.kind === "red" ? { redTree: r.redTree } : {}) }; };
  return { evidence: `evidence/targeted/${h.step}-a${h.attempt}.json`, red: pick(h.tdd.red.run), green: pick(h.tdd.green.run) };
}
