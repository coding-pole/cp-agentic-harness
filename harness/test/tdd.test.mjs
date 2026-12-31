// The test-first step. A `Skill: tdd` phase starts cp-tdd, uses the same checkpoint contract as cp-implement,
// and the I5 gate verifies red and green evidence. Same fixtures as flow.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  makeFixture, cp, run, events, ok, ID, toImplementing, toPlanning, skillPlan, skillImplement, skillTdd, queueChecks, commitCount, handoff, wt,
} from "./helpers.mjs";
import { resolveTemplate, isTestPath } from "../lib/commands/tdd.mjs";
import { runReportedTests } from "../lib/commands/tdd-replay.mjs";

function withFixture(fn, opts = {}) {
  return async () => {
    const fx = makeFixture({ ...opts, profile: { targetedTest: true, ...(opts.profile || {}) } });
    try { await fn(fx); } finally { fx.cleanup(); }
  };
}
const MIXED = { skills: { 2: "tdd" } };
const cpEvidence = (fx, step) => JSON.parse(readFileSync(join(fx.dir, "evidence/checkpoints", `${step}.json`), "utf8"));

test("the Node replay reporter identifies the same test across different target sets", () => {
  const cwd = mkdtempSync(join(tmpdir(), "cp-tdd-reporter-test-"));
  try {
    const source = `const { test } = require("node:test"); test("named", () => {});\n`;
    writeFileSync(join(cwd, "a.test.cjs"), source);
    writeFileSync(join(cwd, "b.test.cjs"), source);
    const one = runReportedTests(cwd, ["b.test.cjs"]);
    const both = runReportedTests(cwd, ["a.test.cjs", "b.test.cjs"]);
    assert.equal(one.result.status, 0);
    assert.equal(both.result.status, 0);
    assert.deepEqual(one.report.passed, both.report.passed.filter((p) => p.file === "b.test.cjs"));
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});

test("a plan mixing implement and tdd steps runs end to end; the checkpoint evidence records the red and green runs", withFixture((fx) => {
  toImplementing(fx, MIXED);
  ok(cp(fx, ["start", ID, "implement", "P1"]));
  skillImplement(fx, "P1");
  ok(cp(fx, ["gate", ID, "implement"]));
  const s = ok(cp(fx, ["start", ID, "tdd"]));
  assert.match(s.out.next, /run cp-tdd .* for P2/);
  assert.equal(run(fx).attempt.skill, "cp-tdd");
  skillTdd(fx, "P2");
  const g = ok(cp(fx, ["gate", ID, "tdd"]));
  assert.equal(g.out.gate, "I5");
  assert.equal(g.out.result, "pass");
  const rec = cpEvidence(fx, "P2");
  assert.equal(rec.tdd.red.exitCode, 1);
  assert.equal(rec.tdd.green.exitCode, 0);
  assert.match(rec.tdd.red.outputHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(rec.tdd.red.command, "node --test tests/P2.test.js");
  assert.equal(rec.tdd.evidence, "evidence/targeted/P2-a1.json");
  assert.equal(cpEvidence(fx, "P1").tdd, undefined, "an implement step records no tdd block");
  assert.equal(run(fx).stage, "verifying");
  assert.match(readFileSync(join(fx.dir, "plan.md"), "utf8"), /- \[x\] 2\.1 .* — [0-9a-f]{7,40}$/m);
}));

test("cp start implement on a tdd step is refused (wrong-skill), and cp start tdd on an implement step too", withFixture((fx) => {
  toImplementing(fx, MIXED);
  const a = cp(fx, ["start", ID, "tdd", "P1"]);
  assert.equal(a.code, 13);
  assert.match(a.out.message, /declares Skill: implement, not tdd/);
  ok(cp(fx, ["start", ID, "implement", "P1"]));
  skillImplement(fx, "P1");
  ok(cp(fx, ["gate", ID, "implement"]));
  const b = cp(fx, ["start", ID, "implement", "P2"]);
  assert.equal(b.code, 13);
  assert.match(b.out.message, /declares Skill: tdd, not implement/);
}));

test("a green-only run (no red recorded) fails the gate for a tdd step, writes no commit, and a resume can fix it", withFixture((fx) => {
  toImplementing(fx, { skills: { 1: "tdd" } });
  const n0 = commitCount(fx);
  ok(cp(fx, ["start", ID, "tdd", "P1"]));
  skillTdd(fx, "P1", { red: false });
  const g = cp(fx, ["gate", ID, "tdd"]);
  assert.notEqual(g.code, 0);
  assert.equal(g.out.code, "tdd-evidence-invalid");
  assert.match(g.out.reasons.join("\n"), /green-only/);
  assert.equal(commitCount(fx), n0, "no commit");
  assert.equal(run(fx).stage, "implementing");
  assert.match(g.out.next, /cp start .* tdd P1/);
  assert.ok(events(fx).some((e) => e.type === "GUARD_RESULT" && e.code === "tdd-evidence-invalid"));
  // The operator starts it again (resume mode): the second attempt shows red then green and passes.
  const s = ok(cp(fx, ["start", ID, "tdd", "P1"]));
  assert.equal(run(fx).attempt.mode, "resume");
  assert.equal(run(fx).attempt.number, 2);
  execFileSync("git", ["clean", "-fdq"], { cwd: wt(fx) }); // the honest resume: revert the production code, red, implement again
  skillTdd(fx, "P1", { attempt: 2 });
  ok(cp(fx, ["gate", ID, "tdd"]));
  assert.equal(commitCount(fx), n0 + 1);
}));

test("a handoff that names a red run the evidence does not hold, or a red that exited 0, fails the gate", withFixture((fx) => {
  toImplementing(fx, { skills: { 1: "tdd" } });
  ok(cp(fx, ["start", ID, "tdd", "P1"]));
  skillTdd(fx, "P1", { noEvidence: true });
  assert.match(cp(fx, ["gate", ID, "tdd"]).out.reasons.join("\n"), /no red run/);
  ok(cp(fx, ["start", ID, "tdd", "P1"]));
  skillTdd(fx, "P1", { attempt: 2, redExit: 0 });
  const g = cp(fx, ["gate", ID, "tdd"]);
  assert.equal(g.out.code, "tdd-evidence-invalid");
  assert.match(g.out.reasons.join("\n"), /a red run must fail/);
  ok(cp(fx, ["start", ID, "tdd", "P1"]));
  skillTdd(fx, "P1", { attempt: 3, redExit: 127 });
  assert.match(cp(fx, ["gate", ID, "tdd"]).out.reasons.join("\n"), /must fail/);
}));

test("a red run whose test file is not in the step's scope fails, even before any scope wait", withFixture((fx) => {
  toImplementing(fx, { skills: { 1: "tdd" }, scope: 'allowed: ["src/orders/**", "tests/orders/**"]\nprohibited: ["src/billing/**"]' });
  ok(cp(fx, ["start", ID, "tdd", "P1"]));
  skillTdd(fx, "P1", { testFile: "tests/elsewhere.test.js", impl: { "src/orders/P1.js": "x\n" } });
  const g = cp(fx, ["gate", ID, "tdd"]);
  assert.equal(g.out.code, "tdd-evidence-invalid");
  assert.match(g.out.reasons.join("\n"), /tests\/elsewhere\.test\.js is not in the step's scope \(unclassified/);
  assert.equal(run(fx).status, "active", "the evidence gate, not a scope wait, answered");
}));

test("a red test file the step did not change (a pre-existing test) fails", withFixture((fx) => {
  toImplementing(fx, { skills: { 1: "tdd" } });
  ok(cp(fx, ["start", ID, "tdd", "P1"]));
  skillTdd(fx, "P1", { testFile: "tests/orders.test.js", writeTest: false });
  const g = cp(fx, ["gate", ID, "tdd"]);
  assert.equal(g.out.code, "tdd-evidence-invalid");
  assert.match(g.out.reasons.join("\n"), /not changed by this step/);
}));

test("green on stale code, a tampered log, a red recorded after production changed, and a command that is not the profile template all fail", withFixture((fx) => {
  toImplementing(fx, { skills: { 1: "tdd" } });
  const gateFails = (opts, re, attempt) => {
    if (attempt > 1) execFileSync("git", ["clean", "-fdq"], { cwd: wt(fx) });
    ok(cp(fx, ["start", ID, "tdd", "P1"]));
    skillTdd(fx, "P1", { attempt, ...opts });
    const g = cp(fx, ["gate", ID, "tdd"]);
    assert.equal(g.out.code, "tdd-evidence-invalid", JSON.stringify(g.out));
    assert.match(g.out.reasons.join("\n"), re);
  };
  gateFails({ staleGreen: true }, /worktree changed after the green run/, 1);
  gateFails({ logTamper: true }, /no longer matches its recorded output hash/, 2);
  gateFails({ implFirst: true }, /not test paths/, 3);
  gateFails({ command: "node --test tests/other.test.js" }, /not the profile's targeted_test template|does not name its test files/, 4);
  gateFails({ claim: { exitCode: 0 } }, /handoff says exit 0/, 5);
}));

test("the repair loop and budget apply unchanged: a local check failure after a tdd step opens a repair that runs through cp-implement", withFixture((fx) => {
  toImplementing(fx, { skills: { 1: "tdd" } });
  ok(cp(fx, ["start", ID, "tdd", "P1"]));
  skillTdd(fx, "P1");
  ok(cp(fx, ["gate", ID, "tdd"]));
  ok(cp(fx, ["start", ID, "implement", "P2"]));
  skillImplement(fx, "P2");
  ok(cp(fx, ["gate", ID, "implement"]));
  queueChecks(fx, [1]);
  const v = cp(fx, ["verify", ID]);
  assert.equal(v.out.code, "check-repair");
  assert.equal(run(fx).repair.mode, "fix-check");
  assert.equal(run(fx).budgets.checkRepairs.used, 1);
  const bad = cp(fx, ["start", ID, "tdd"]);
  assert.equal(bad.code, 13);
  assert.match(bad.out.message, /repairs run through cp-implement/);
  ok(cp(fx, ["start", ID, "implement"]));
  assert.match(run(fx).attempt.step, /^R\d+$/);
}));

test("a blocked cp-tdd handoff blocks like cp-implement's, needs-replan returns to planning, and a handoff from the wrong skill is refused", withFixture((fx) => {
  toImplementing(fx, { skills: { 1: "tdd" } });
  ok(cp(fx, ["start", ID, "tdd", "P1"]));
  handoff(fx, { step: "P1", skill: "cp-implement", inputs: ["plan.md"], outputs: [], extra: { changedFiles: [] } });
  const g = cp(fx, ["gate", ID, "tdd"]);
  assert.equal(g.out.code, "handoff-invalid");
  assert.match(g.out.reasons.join("\n"), /skill "cp-implement" does not match/);
  handoff(fx, { step: "P1", skill: "cp-tdd", inputs: ["plan.md"], outputs: [], status: "blocked", blockers: [{ code: "preflight-missing", detail: "node --test is not runnable" }] });
  const b = cp(fx, ["gate", ID, "tdd"]);
  assert.equal(b.code, 12);
  assert.equal(run(fx).blocker.code, "preflight-missing");
  ok(cp(fx, ["resume", ID, "--clear"]));
  ok(cp(fx, ["start", ID, "tdd", "P1"]));
  handoff(fx, { step: "P1", attempt: 2, skill: "cp-tdd", inputs: ["plan.md"], outputs: [], status: "blocked", blockers: [{ code: "needs-replan", detail: "the module the test needs does not exist" }] });
  const r = cp(fx, ["gate", ID, "tdd"]);
  assert.equal(r.out.code, "needs-replan");
  assert.equal(run(fx).stage, "planning");
}));

test("I2 still refuses a tdd phase when the profile has no targeted_test", withFixture((fx) => {
  toPlanning(fx);
  ok(cp(fx, ["start", ID, "plan"]));
  skillPlan(fx, MIXED);
  const g = cp(fx, ["gate", ID, "plan"]);
  assert.equal(g.out.code, "plan-invalid");
  assert.match(g.out.reasons.join("\n"), /tdd needs capabilities\.targeted_test/);
}, { profile: { targetedTest: false }, }));

// ---------------------------------------------------------------- test-first review fixes

const invalid = (fx, re) => {
  const g = cp(fx, ["gate", ID, "tdd"]);
  assert.equal(g.out.code, "tdd-evidence-invalid", JSON.stringify(g.out));
  assert.match(g.out.reasons.join("\n"), re);
  assert.equal(execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: wt(fx), encoding: "utf8" }).trim(), "", "nothing stays staged");
  return g;
};
const P1 = (fx, opts = {}) => { toImplementing(fx, { skills: { 1: "tdd" } }); ok(cp(fx, ["start", ID, "tdd", "P1"])); skillTdd(fx, "P1", opts); };

test("a forged red (a made-up tree id) fails; the runner re-runs the step's test and records runnerGreen", withFixture((fx) => {
  P1(fx, { redTree: "0".repeat(40) });
  invalid(fx, /not a git tree/);
  // The honest path records the runner's own green in the checkpoint.
  execFileSync("git", ["clean", "-fdq"], { cwd: wt(fx) });
  ok(cp(fx, ["start", ID, "tdd", "P1"]));
  skillTdd(fx, "P1", { attempt: 2 });
  ok(cp(fx, ["gate", ID, "tdd"]));
  const rec = cpEvidence(fx, "P1");
  assert.equal(rec.runnerGreen.exitCode, 0);
  assert.equal(rec.runnerGreen.command, "node --test tests/P1.test.js");
  assert.match(rec.runnerGreen.outputHash, /^sha256:/);
  assert.match(rec.tdd.red.redTree, /^[0-9a-f]{40}$/);
}));

test("a handoff whose test fails when the runner re-runs it is returned, even with a recorded green", withFixture((fx) => {
  P1(fx, { failGreenTest: true, editTestAfterRed: null });
  const g = cp(fx, ["gate", ID, "tdd"]);
  assert.equal(g.out.code, "tdd-evidence-invalid");
  assert.match(g.out.reasons.join("\n"), /changed after its red|re-ran the step's targeted test/);
}));

test("the red tree must differ from the step's parent only in test paths (production code first, then a hand-edited flag, still fails)", withFixture((fx) => {
  P1(fx, { implFirst: true, mutateEvidence: (e) => { for (const r of e.tdd.runs) { r.valid = true; r.nonTestChanges = []; } } });
  invalid(fx, /not test paths \(src\/orders\/P1\.js\)/);
}));

test("a red tree that is missing a file tracked at the parent (an empty-index snapshot of a tracked ignored file) fails the gate", withFixture((fx) => {
  toImplementing(fx, { skills: { 1: "tdd" } });
  ok(cp(fx, ["start", ID, "tdd", "P1"]));
  const w = wt(fx);
  const tmp = mkdtempSync(join(tmpdir(), "cp-tdd-gate-idx-"));
  const env = { ...process.env, GIT_INDEX_FILE: join(tmp, "index") };
  const git = (args, input) => execFileSync("git", args, { cwd: w, env, encoding: "utf8", input }).trim();
  let redTree;
  try {
    git(["read-tree", "HEAD"]);
    git(["rm", "-q", "--cached", "package.json"]);
    const blob = git(["hash-object", "-w", "--stdin"], "// failing test for P1\n");
    git(["update-index", "--add", "--cacheinfo", `100644,${blob},tests/P1.test.js`]);
    redTree = git(["write-tree"]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  skillTdd(fx, "P1", { redTree });
  invalid(fx, /red run 1's tree changes files that are not test paths \(package\.json\)/);
}));

test("gutting the test after its red (no implementation) fails; so does a red whose file is never the final test", withFixture((fx) => {
  P1(fx, { editTestAfterRed: "import { test } from 'node:test';\ntest('x', () => {});\n", impl: { "src/orders/other.js": "// x\n" } });
  invalid(fx, /tests\/P1\.test\.js changed after its red \(run 1\)/);
}));

test("a helper test file no red names must equal the latest red tree; a decoy red does not cover the real test", withFixture((fx) => {
  P1(fx, { impl: { "src/orders/P1.js": "x\n", "tests/helper.js": "// added after the red\n" } });
  invalid(fx, /tests\/helper\.js (was never part of a red run|changed after the latest red)/);
}));

test("test paths are recognised by name and directory, and a production file named test_* is not one", () => {
  const prof = { paths: { source: ["src/**"] } };
  for (const p of ["spec/x_spec.mjs", "test/x.mjs", "tests/SumTest.mjs", "tests/x.tests.mjs", "src/a.test.ts", "lib/a.spec.js", "pkg/FooTests.java", "a/__tests__/b.js", "tests/test_sum.py", "x_test.go"]) assert.equal(isTestPath(prof, p), true, p);
  for (const p of ["src/test_sum_impl.js", "src/sum.js", "src/contest.js", "src/latest.js"]) assert.equal(isTestPath(prof, p), false, p);
  assert.equal(isTestPath({ paths: { tests: ["qa/**"] } }, "qa/x.js"), true);
});

test("malformed evidence (testFiles a string, a missing field) is tdd-evidence-invalid, never a crash, and leaves nothing staged", withFixture((fx) => {
  P1(fx, { mutateEvidence: (e) => { for (const r of e.tdd.runs) r.testFiles = "tests/P1.test.js"; } });
  invalid(fx, /testFiles must be a non-empty array/);
  execFileSync("git", ["clean", "-fdq"], { cwd: wt(fx) });
  ok(cp(fx, ["start", ID, "tdd", "P1"]));
  skillTdd(fx, "P1", { attempt: 2, mutateEvidence: (e) => { delete e.tdd.runs[0].log; } });
  invalid(fx, /log must be a string/);
  assert.equal(run(fx).attempt.finishedAt !== undefined, true);
}));

test("the command must be the template with exactly the step's test files: extra shell and a double ${target} are refused", withFixture((fx) => {
  P1(fx, { command: "node --test tests/P1.test.js; touch PWNED" });
  invalid(fx, /command is not the profile's targeted_test template with exactly its test files/);
}, { profile: { targetedTest: true } }));

test("every ${target} of the template is replaced", () => {
  assert.equal(resolveTemplate("a ${target} && b ${target}", ["x", "y"]), "a x y && b x y");
});

test("a red test file under requires_approval is refused: tdd tests must be in allowed (deliberate)", withFixture((fx) => {
  toImplementing(fx, { skills: { 1: "tdd" }, scope: 'allowed: ["src/orders/**"]\nrequires_approval: ["tests/**"]\nprohibited: ["src/billing/**"]' });
  ok(cp(fx, ["start", ID, "tdd", "P1"]));
  skillTdd(fx, "P1");
  invalid(fx, /not in the step's scope \(requires-approval.*must be in the plan's allowed paths/);
}));

test("a prohibited path blocks before the red and green gate answers", withFixture((fx) => {
  toImplementing(fx, { skills: { 1: "tdd" } });
  ok(cp(fx, ["start", ID, "tdd", "P1"]));
  skillTdd(fx, "P1", { red: false, impl: { "src/orders/P1.js": "x\n", "CODEOWNERS": "* @evil\n" } });
  const g = cp(fx, ["gate", ID, "tdd"]);
  assert.equal(g.code, 12);
  assert.equal(run(fx).blocker.code, "scope-prohibited");
}));

test("a swapped red log (rehashed in the evidence and the handoff) no longer matches its recorded command and exit status", withFixture(async (fx) => {
  P1(fx);
  const { fileHash } = await import("../lib/util.mjs");
  const evPath = join(fx.dir, "evidence/targeted/P1-a1.json");
  const ev = JSON.parse(readFileSync(evPath, "utf8"));
  const redRun = ev.tdd.runs.find((r) => r.kind === "red");
  writeFileSync(join(fx.dir, redRun.log), "# swapped log content\n");
  redRun.outputHash = fileHash(join(fx.dir, redRun.log));
  writeFileSync(evPath, JSON.stringify(ev, null, 2));
  const hp = join(fx.dir, "handoffs/P1-a1.json");
  const hj = JSON.parse(readFileSync(hp, "utf8"));
  hj.tdd.red.outputHash = redRun.outputHash;
  hj.outputs.find((o) => o.path === "evidence/targeted/P1-a1.json").sha256 = fileHash(evPath);
  writeFileSync(hp, JSON.stringify(hj, null, 2));
  invalid(fx, /log's command and exit status do not match/);
}));

test("0.3.1 regression: at implementing on a Skill: tdd phase, cp status, cp resume and cp decision name cp start <id> tdd P<n>", withFixture((fx) => {
  toImplementing(fx, { skills: { 1: "tdd" } });
  assert.equal(run(fx).stage, "implementing");
  for (const cmd of [["status", ID], ["resume", ID], ["decision", ID]]) assert.equal(cp(fx, cmd).out.next, `cp start ${ID} tdd P1`, cmd[0]);
  assert.equal(cp(fx, ["start", ID, "implement"]).out.code, "wrong-skill", "the old hint is the command cp start refuses");
  ok(cp(fx, ["start", ID, "tdd", "P1"]));
}));
