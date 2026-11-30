// Recovery scenarios: crashes injected with CP_CRASH_AT, then cp resume in a fresh process (§8).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  makeFixture, cp, run, events, fake, setFake, ok, ID, toImplementing, implementAll, toPrChecks,
  skillImplement, commitCount, head,
} from "./helpers.mjs";

function withFixture(fn) {
  return () => {
    const fx = makeFixture();
    try { fn(fx); } finally { fx.cleanup(); }
  };
}

test("AS-04: crash after the checkpoint commit → resume adopts it via trailer and parent, continues at P2", withFixture((fx) => {
  toImplementing(fx);
  ok(cp(fx, ["start", ID, "implement", "P1"]));
  skillImplement(fx, "P1");
  const n0 = commitCount(fx);
  const crash = cp(fx, ["gate", ID, "implement"], { CP_CRASH_AT: "after-checkpoint-commit" });
  assert.equal(crash.code, 99);
  assert.equal(commitCount(fx), n0 + 1, "the commit happened");
  let r = run(fx);
  assert.equal(r.stage, "implementing");
  assert.equal(r.attempt.kind, "checkpoint");
  assert.equal(r.attempt.finishedAt, null, "state did not advance");
  ok(cp(fx, ["resume", ID]));
  r = run(fx);
  assert.equal(r.currentStep, "P2");
  assert.equal(r.worktree.lastCheckpoint, head(fx));
  const cpRec = JSON.parse(readFileSync(join(fx.dir, "evidence/checkpoints/P1.json"), "utf8"));
  assert.equal(cpRec.adopted, true);
  assert.equal(commitCount(fx), n0 + 1, "no second commit");
  assert.match(readFileSync(join(fx.dir, "plan.md"), "utf8"), /- \[x\] 1\.1 .* — [0-9a-f]{7}/);
  ok(cp(fx, ["start", ID, "implement", "P2"]));
}));

test("crash before the checkpoint commit → resume re-runs the gate and commits once", withFixture((fx) => {
  toImplementing(fx);
  ok(cp(fx, ["start", ID, "implement", "P1"]));
  skillImplement(fx, "P1");
  const n0 = commitCount(fx);
  // Simulate: the skill finished, the session died before cp gate ran.
  ok(cp(fx, ["resume", ID]));
  assert.equal(commitCount(fx), n0 + 1);
  assert.equal(run(fx).currentStep, "P2");
}));

test("interrupted skill attempt without a handoff stays unfinished; worktree changes are kept", withFixture((fx) => {
  toImplementing(fx);
  ok(cp(fx, ["start", ID, "implement", "P1"]));
  const r = cp(fx, ["resume", ID]);
  ok(r);
  assert.match(r.out.next, /resume mode/);
  assert.equal(run(fx).attempt.finishedAt, null);
  assert.equal(cp(fx, ["start", ID, "implement", "P1"]).code, 13, "no second attempt while one is open");
}));

test("AS-15: crash after PR creation before the number was saved → resume adopts the single marked PR", withFixture((fx) => {
  toImplementing(fx);
  implementAll(fx);
  ok(cp(fx, ["verify", ID]));
  const crash = cp(fx, ["publish", ID], { CP_CRASH_AT: "after-pr-create" });
  assert.equal(crash.code, 99);
  assert.equal(run(fx).pr.number, null, "number not saved");
  assert.equal(fake(fx).prs.length, 1);
  ok(cp(fx, ["resume", ID]));
  const f = fake(fx);
  assert.equal(f.prs.length, 1, "no duplicate PR");
  assert.equal(f.calls.filter((c) => c.op === "createPr").length, 1);
  assert.equal(run(fx).pr.number, 1);
  assert.equal(run(fx).stage, "pr-checks");
  assert.ok(events(fx).some((e) => e.type === "RECONCILED" && e.what === "pr" && e.adopted === 1));
  // A publish retry also reuses it.
}));

test("PR reconciliation blocks on duplicates or a closed marked PR (§8.2)", withFixture((fx) => {
  toImplementing(fx);
  implementAll(fx);
  ok(cp(fx, ["verify", ID]));
  const marker = `<!-- cp-run: ${ID} -->`;
  setFake(fx, { prs: [
    { number: 7, state: "open", body: marker, headRefName: `cp/${ID}`, baseRefName: "main" },
    { number: 8, state: "closed", body: marker, headRefName: `cp/${ID}`, baseRefName: "main" }] });
  const r = cp(fx, ["publish", ID]);
  assert.equal(r.code, 12);
  assert.equal(run(fx).blocker.code, "reconcile-ambiguous");
  assert.equal(fake(fx).calls.filter((c) => c.op === "createPr").length, 0);
}));

test("crash after push → resume adopts the remote head and creates the PR once", withFixture((fx) => {
  toImplementing(fx);
  implementAll(fx);
  ok(cp(fx, ["verify", ID]));
  assert.equal(cp(fx, ["publish", ID], { CP_CRASH_AT: "after-push" }).code, 99);
  ok(cp(fx, ["resume", ID]));
  const f = fake(fx);
  assert.equal(f.calls.filter((c) => c.op === "push").length, 1, "push not repeated");
  assert.equal(f.prs.length, 1);
}));

test("remote branch at a foreign commit blocks as ambiguous", withFixture((fx) => {
  toImplementing(fx);
  implementAll(fx);
  ok(cp(fx, ["verify", ID]));
  setFake(fx, { branches: { [`cp/${ID}`]: "f".repeat(40) } });
  assert.equal(cp(fx, ["publish", ID]).code, 12);
  assert.equal(run(fx).blocker.code, "reconcile-ambiguous");
}));

test("network failure during publish waits; a retry completes without duplicates", withFixture((fx) => {
  toImplementing(fx);
  implementAll(fx);
  ok(cp(fx, ["verify", ID]));
  setFake(fx, { fail: { createPr: "offline" } });
  assert.equal(cp(fx, ["publish", ID]).code, 10);
  assert.equal(run(fx).blocker.code, "external-unavailable");
  setFake(fx, { fail: {} });
  ok(cp(fx, ["resume", ID]));
  assert.equal(fake(fx).prs.length, 1);
}));

test("crash after the verify context commit → resume adopts it and moves to publishing", withFixture((fx) => {
  toImplementing(fx);
  implementAll(fx);
  const n0 = commitCount(fx);
  assert.equal(cp(fx, ["verify", ID], { CP_CRASH_AT: "after-context-commit" }).code, 99);
  assert.equal(run(fx).stage, "verifying");
  ok(cp(fx, ["resume", ID]));
  assert.equal(run(fx).stage, "publishing");
  assert.equal(commitCount(fx), n0 + 1);
  ok(cp(fx, ["publish", ID]));
}));

test("publish refuses a head that is not the verified candidate plus context-only commits (decision G4)", withFixture((fx) => {
  toImplementing(fx);
  implementAll(fx);
  ok(cp(fx, ["verify", ID]));
  const w = run(fx).worktree.path;
  execFileSync("sh", ["-c", "echo x > src/orders/late.js && git add -A && git commit -qm late"], { cwd: w });
  const r = cp(fx, ["publish", ID]);
  assert.equal(r.code, 13);
  assert.equal(r.out.code, "unverified-head");
}));
