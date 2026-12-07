// cp revise: feedback on an open PR (Shared Contracts §6.1, D-10; AS-26..AS-29) and checkpoint carry-forward (§6.1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  makeFixture, CP, cp, run, events, fake, setFake, ok, ID, toPrChecks, skillPlan, skillPlanReview,
  skillImplement, skillImplReview, ciGreen, handoff, planMarkdown,
} from "./helpers.mjs";

function withFixture(fn, opts) {
  return async () => {
    const fx = makeFixture(opts);
    try { await fn(fx); } finally { fx.cleanup(); }
  };
}
const runBytes = (fx) => readFileSync(join(fx.dir, "run.json"), "utf8");
const feedback = (fx, r = 1) => JSON.parse(readFileSync(join(fx.dir, `feedback/rev-${r}.json`), "utf8"));
const statuses = (fx, r = 1) => Object.fromEntries(feedback(fx, r).items.map((i) => [i.id, i.status]));
const ACS3 = { "AC-1": "automated", "AC-2": "manual", "AC-3": "automated" };

/** Drive a fresh run to ready-for-human-approval on one PR. */
function toReady(fx) {
  toPrChecks(fx);
  const h0 = run(fx).pr.headSha;
  ciGreen(fx, h0);
  ok(cp(fx, ["ci", ID]));
  ok(cp(fx, ["start", ID, "impl-review"]));
  skillImplReview(fx);
  ok(cp(fx, ["gate", ID, "impl-review"]));
  ok(cp(fx, ["qa", ID, "--manual", "--ac", "AC-2", "--result", "pass"]));
  assert.equal(cp(fx, ["ready", ID]).out.code, "ci-pending-final");
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ready", ID]));
  assert.equal(run(fx).stage, "ready-for-human-approval");
  return h0;
}

function itemsFile(fx, items) {
  const p = join(fx.base, "items.json");
  writeFileSync(p, JSON.stringify(items));
  return p;
}
const THREE = [
  { title: "Threshold off by one", detail: "ratio == 1.5 is rejected", location: "src/orders/cancel.js:1" },
  { title: "Empty history crashes", detail: "no orders -> NaN" },
  { title: "Wrong locale", detail: "dates use the server locale" },
];
const fixedAll = (ids) => ids.map((item) => ({ item, outcome: "fixed", detail: `fixed ${item}` }));

/** The R step after cp revise: start, implement, gate, verify, publish, CI, then cp-impl-review accounts for the items. */
function fixRound(fx, { outcomes, files = { "src/orders/fix.js": "// fix\n" }, step = "R1" }) {
  ok(cp(fx, ["start", ID, "implement"]));
  skillImplement(fx, step, { files, extra: { mode: "fix-feedback", feedbackOutcomes: outcomes } });
  return cp(fx, ["gate", ID, "implement"]);
}
function publishRound(fx) {
  ok(cp(fx, ["verify", ID]));
  ok(cp(fx, ["publish", ID]));
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ci", ID]));
}

test("AS-26: late feedback on a ready PR: draft, one R step, same PR, fresh evidence, ready again", withFixture((fx) => {
  const h0 = toReady(fx);
  const oldReview = `reviews/impl-review-${h0.slice(0, 7)}.md`;
  const before = run(fx);
  const rv = cp(fx, ["revise", ID, "--reason", "late code review", "--source", "code-review", "--items", itemsFile(fx, THREE)]);
  ok(rv);
  assert.equal(fake(fx).prs[0].isDraft, true, "readiness withdrawn");
  assert.equal(fake(fx).prs[0].state, "open");
  let r = run(fx);
  assert.equal(r.stage, "implementing");
  assert.equal(r.status, "active");
  assert.equal(r.pr.finalSha, null);
  assert.deepEqual(r.repair, { kind: "feedback", n: 1, step: "R1", mode: "fix-feedback", reason: "late code review", evidence: ["feedback/rev-1.json"], revision: 1 });
  assert.deepEqual(r.budgets, before.budgets, "no budget consumed");
  assert.equal(r.repairCount, 1);
  const rec = feedback(fx);
  assert.ok(!("by" in rec), "no name is recorded");
  assert.equal(rec.initiatedBy, "human");
  assert.equal(rec.withdrewReadiness, true);
  assert.equal(rec.repairStep, "R1");
  assert.deepEqual(rec.items.map((i) => i.id), ["FB1.1", "FB1.2", "FB1.3"]);
  assert.ok(fake(fx).prs[0].body.includes("Revision 1 in progress"));
  const types = events(fx).map((e) => e.type);
  for (const t of ["FEEDBACK_RECORDED", "PR_DRAFT_INTENDED", "PR_MARKED_DRAFT"]) assert.ok(types.includes(t), t);

  // The R step fixes every item; the runner records them as fixed, not yet verified.
  ok(fixRound(fx, { outcomes: fixedAll(["FB1.1", "FB1.2", "FB1.3"]) }));
  assert.deepEqual(statuses(fx), { "FB1.1": "fixed", "FB1.2": "fixed", "FB1.3": "fixed" });
  assert.equal(run(fx).stage, "verifying");
  ok(cp(fx, ["verify", ID]));
  ok(cp(fx, ["publish", ID]));
  assert.equal(fake(fx).prs.length, 1, "same PR");
  const h1 = run(fx).pr.headSha;
  assert.notEqual(h1, h0);
  ciGreen(fx, h1);
  ok(cp(fx, ["ci", ID]));
  assert.ok(existsSync(join(fx.dir, oldReview)), "the old review stays on disk");
  assert.ok(existsSync(join(fx.dir, `evidence/ci-${h0.slice(0, 7)}.json`)), "the old CI record stays on disk");
  ok(cp(fx, ["qa", ID, "--manual", "--ac", "AC-2", "--result", "pass"]));
  // Only the old review and CI exist for another tree and head: they do not count.
  let g = cp(fx, ["ready", ID]);
  assert.equal(g.out.code, "evidence-missing");
  const why = g.out.reasons.join("\n");
  assert.match(why, /implementation review of the current code tree/);
  assert.match(why, /FB1\.1 .* is fixed/);
  ok(cp(fx, ["start", ID, "impl-review"]));
  skillImplReview(fx, { attempt: 2, feedback: ["FB1.1", "FB1.2", "FB1.3"].map((id) => ({ id, status: "verified" })) });
  ok(cp(fx, ["gate", ID, "impl-review"]));
  assert.deepEqual(statuses(fx), { "FB1.1": "verified", "FB1.2": "verified", "FB1.3": "verified" });
  g = cp(fx, ["ready", ID]);
  assert.equal(g.out.code, "ci-pending-final", JSON.stringify(g.out));
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ready", ID]));
  r = run(fx);
  assert.equal(r.stage, "ready-for-human-approval");
  const pr = fake(fx).prs[0];
  assert.equal(pr.isDraft, false, "ready again");
  assert.match(pr.body, /### Revisions/);
  assert.match(pr.body, /FB1\.2 Empty history crashes: verified/);
  assert.equal(fake(fx).prs.length, 1);
}));

test("AS-27: cp revise after the PR was merged or closed is rejected and changes nothing", withFixture((fx) => {
  toReady(fx);
  const bytes = runBytes(fx);
  const s = fake(fx);
  s.prs[0].state = "merged";
  setFake(fx, { prs: s.prs });
  let r = cp(fx, ["revise", ID, "--reason", "too late"]);
  assert.equal(r.code, 13);
  assert.equal(r.out.code, "pr-merged");
  assert.match(r.out.next, /follow-up change/);
  s.prs[0].state = "closed";
  setFake(fx, { prs: s.prs });
  r = cp(fx, ["revise", ID, "--reason", "too late"]);
  assert.equal(r.code, 13);
  assert.equal(r.out.code, "pr-closed");
  assert.match(r.out.next, /reopen/);
  assert.equal(runBytes(fx), bytes, "run.json unchanged");
  assert.ok(!existsSync(join(fx.dir, "feedback")), "nothing recorded");
  assert.ok(!fake(fx).calls.some((c) => c.op === "markDraft"));
}));

test("AS-28: an item fixed by the R step that persists in the re-review blocks it; a normal review repair opens; readiness waits", withFixture((fx) => {
  toPrChecks(fx);
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ci", ID]));
  ok(cp(fx, ["revise", ID, "--reason", "review", "--items", itemsFile(fx, THREE.slice(0, 1))]));
  ok(fixRound(fx, { outcomes: fixedAll(["FB1.1"]) }));
  publishRound(fx);
  ok(cp(fx, ["start", ID, "impl-review"]));
  skillImplReview(fx, { feedback: [{ id: "FB1.1", status: "persists", evidence: "src/orders/cancel.js:1" }] });
  const g = cp(fx, ["gate", ID, "impl-review"]);
  assert.equal(g.code, 11, JSON.stringify(g.out));
  assert.equal(statuses(fx)["FB1.1"], "persists");
  const r = run(fx);
  assert.equal(r.repair.kind, "review");
  assert.equal(r.repair.mode, "fix-review");
  assert.equal(r.budgets.reviewRepairs.used, 1);
  assert.ok(r.repair.evidence.includes("feedback/rev-1.json"));
  // The review repair publishes; readiness still names the item until a review verifies it.
  ok(cp(fx, ["start", ID, "implement"]));
  skillImplement(fx, "R2", { files: { "src/orders/fix2.js": "// again\n" } });
  ok(cp(fx, ["gate", ID, "implement"]));
  publishRound(fx);
  ok(cp(fx, ["qa", ID, "--manual", "--ac", "AC-2", "--result", "pass"]));
  const w = cp(fx, ["ready", ID]);
  assert.equal(w.out.code, "evidence-missing");
  assert.match(w.out.reasons.join("\n"), /FB1\.1 .* is persists/);
  ok(cp(fx, ["start", ID, "impl-review"]));
  skillImplReview(fx, { attempt: 2, feedback: [{ id: "FB1.1", status: "verified" }] });
  ok(cp(fx, ["gate", ID, "impl-review"]));
  assert.equal(statuses(fx)["FB1.1"], "verified");
  assert.equal(cp(fx, ["ready", ID]).out.code, "ci-pending-final");
}));

test("AS-28: a review that omits a fixed item is rejected before it changes anything", withFixture((fx) => {
  toPrChecks(fx);
  ok(cp(fx, ["revise", ID, "--reason", "review", "--items", itemsFile(fx, THREE.slice(0, 2))]));
  ok(fixRound(fx, { outcomes: fixedAll(["FB1.1", "FB1.2"]) }));
  publishRound(fx);
  ok(cp(fx, ["start", ID, "impl-review"]));
  skillImplReview(fx, { feedback: [{ id: "FB1.1", status: "verified" }] });
  const bytes = runBytes(fx);
  const g = cp(fx, ["gate", ID, "impl-review"]);
  assert.equal(g.code, 13);
  assert.equal(g.out.code, "report-invalid");
  assert.match(g.out.message, /FB1\.2/);
  assert.equal(runBytes(fx), bytes);
  assert.deepEqual(statuses(fx), { "FB1.1": "fixed", "FB1.2": "fixed" });
}));

test("AS-29: a crash between the draft intent and its record is reconciled by cp resume without a second markDraft", withFixture((fx) => {
  toReady(fx);
  const r = cp(fx, ["revise", ID, "--reason", "review"], { CP_CRASH_AT: "fake-after-markDraft" });
  assert.equal(r.code, 99);
  assert.equal(run(fx).attempt.id, "pr-draft-rev1");
  assert.equal(run(fx).attempt.finishedAt, null);
  assert.equal(fake(fx).prs[0].isDraft, true, "the host already made it a draft");
  assert.ok(events(fx).some((e) => e.type === "PR_DRAFT_INTENDED"));
  assert.ok(!events(fx).some((e) => e.type === "PR_MARKED_DRAFT"));
  assert.equal(cp(fx, ["revise", ID, "--reason", "again"]).code, 13, "an open attempt rejects a second revise");
  ok(cp(fx, ["resume", ID]));
  assert.equal(events(fx).filter((e) => e.type === "PR_MARKED_DRAFT").length, 1);
  assert.ok(events(fx).some((e) => e.type === "RECONCILED" && e.what === "draft"));
  const s = run(fx);
  assert.equal(s.stage, "implementing");
  assert.equal(s.repair.mode, "fix-feedback");
  assert.equal(feedback(fx).repairStep, "R1");
}));

test("cp revise during pr-checks with CI pending works; with an open attempt it is rejected and run.json keeps its bytes", withFixture((fx) => {
  toPrChecks(fx);
  assert.equal(run(fx).blocker.code, "ci-pending");
  ok(cp(fx, ["start", ID, "impl-review"]));
  const bytes = runBytes(fx);
  const r = cp(fx, ["revise", ID, "--reason", "x"]);
  assert.equal(r.code, 13);
  assert.equal(r.out.code, "attempt-open");
  assert.equal(runBytes(fx), bytes);
  ok(cp(fx, ["resume", ID, "--abandon"]));
  const ok2 = ok(cp(fx, ["revise", ID, "--reason", "x"]));
  assert.equal(ok2.out.code, "feedback-repair");
  assert.equal(run(fx).stage, "implementing");
  assert.equal(feedback(fx).withdrewReadiness, false);
  assert.ok(!fake(fx).calls.some((c) => c.op === "markDraft"), "a PR that was never ready is not toggled");
  assert.equal(cp(fx, ["revise", ID, "--reason", "y"]).code, 0, "a second one appends");
  assert.equal(feedback(fx).items.length, 2);
}));

test("a second cp revise before the repair attempt starts appends to the same revision (one R step)", withFixture((fx) => {
  toPrChecks(fx);
  ok(cp(fx, ["revise", ID, "--reason", "first", "--items", itemsFile(fx, THREE.slice(0, 1))]));
  const r = ok(cp(fx, ["revise", ID, "--reason", "second", "--items", itemsFile(fx, THREE.slice(1, 3))]));
  assert.match(r.out.reasons.join(), /FB1\.2, FB1\.3/);
  assert.equal(feedback(fx).items.length, 3);
  assert.ok(!("by" in feedback(fx).appends[0]));
  assert.equal(run(fx).repair.step, "R1");
  assert.equal(run(fx).repairCount, 1);
  assert.ok(!existsSync(join(fx.dir, "feedback/rev-2.json")));
}));

test("cp revise while blocked/budget-exhausted clears the block and records who gave the direction", withFixture((fx) => {
  toPrChecks(fx);
  for (let n = 1; n <= 3; n++) {
    ok(cp(fx, ["start", ID, "impl-review"]));
    skillImplReview(fx, { blocking: true, attempt: n });
    const g = cp(fx, ["gate", ID, "impl-review"]);
    if (n < 3) {
      assert.equal(g.code, 11);
      ok(cp(fx, ["start", ID, "implement"]));
      skillImplement(fx, `R${n}`, { files: { "src/orders/fix.js": `${n}\n` } });
      ok(cp(fx, ["gate", ID, "implement"]));
      ok(cp(fx, ["verify", ID]));
      ok(cp(fx, ["publish", ID]));
    } else assert.equal(g.code, 12);
  }
  assert.equal(run(fx).blocker.code, "budget-exhausted");
  const before = run(fx).budgets;
  ok(cp(fx, ["revise", ID, "--reason", "please look at this again"]));
  const r = run(fx);
  assert.equal(r.status, "active");
  assert.equal(r.stage, "implementing");
  assert.deepEqual(r.budgets, { ...before, checkRepairs: { used: 0, max: before.checkRepairs.max }, reviewRepairs: { used: 0, max: before.reviewRepairs.max }, qaRepairs: { used: 0, max: before.qaRepairs.max } }, "streaks reset, caps and repairTotal kept (Phase 4)");
  assert.ok(events(fx).some((e) => e.type === "BUDGET_RESET" && e.reason === "revision"));
  assert.ok(events(fx).some((e) => e.type === "BLOCKER_CLEARED" && e.code === "budget-exhausted" && !("by" in e)));
}));

test("a deferred item opens an amendment; --drop (a human) declines it, clears the gap, and the PR body lists it as dropped", withFixture((fx) => {
  toPrChecks(fx);
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ci", ID]));
  ok(cp(fx, ["revise", ID, "--reason", "review", "--items", itemsFile(fx, THREE.slice(0, 2))]));
  const fr = fixRound(fx, { outcomes: [
    { item: "FB1.1", outcome: "fixed", detail: "ok" },
    { item: "FB1.2", outcome: "deferred", cites: "plan.md: days without a workout count as zero load", detail: "contradicts the plan" },
  ] });
  assert.equal(fr.out.code, "amendment-needed", JSON.stringify(fr.out));
  assert.deepEqual(statuses(fx), { "FB1.1": "fixed", "FB1.2": "deferred" });
  assert.equal(run(fx).stage, "planning", "the deferred rule opens a plan amendment");
  // The agent never drops; a fixed item is not droppable; a human declining the amendment drops the item and cancels it.
  assert.equal(cp(fx, ["revise", ID, "--drop", "FB1.2", "--agent", "--reason", "meh"]).out.code, "human-only");
  assert.equal(cp(fx, ["revise", ID, "--drop", "FB1.1", "--reason", "x"]).out.code, "not-droppable");
  const d = ok(cp(fx, ["revise", ID, "--drop", "FB1.2", "--reason", "cold-start rule stays as planned"]));
  assert.match(d.out.reasons.join(), /dropped FB1\.2; amendment A1 cancelled/);
  assert.equal(statuses(fx)["FB1.2"], "dropped");
  assert.equal(run(fx).amendment, null);
  assert.equal(run(fx).stage, "verifying");
  publishRound(fx);
  ok(cp(fx, ["start", ID, "impl-review"]));
  skillImplReview(fx, { feedback: [{ id: "FB1.1", status: "verified" }] });
  ok(cp(fx, ["gate", ID, "impl-review"]));
  ok(cp(fx, ["qa", ID, "--manual", "--ac", "AC-2", "--result", "pass"]));
  assert.equal(cp(fx, ["ready", ID]).out.code, "ci-pending-final");
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ready", ID]));
  assert.match(fake(fx).prs[0].body, /FB1\.2 Empty history crashes: dropped \(cold-start rule stays as planned\)/);
}));

test("every item deferred: the repair commits nothing and opens a plan amendment (D-10 phase 2)", withFixture((fx) => {
  toPrChecks(fx);
  ok(cp(fx, ["revise", ID, "--agent", "--reason", "code review found a rule problem", "--items", itemsFile(fx, THREE.slice(1, 2))]));
  const rec = feedback(fx);
  assert.equal(rec.initiatedBy, "agent");
  assert.equal(rec.source, "code-review");
  ok(cp(fx, ["start", ID, "implement"]));
  skillImplement(fx, "R1", { files: {}, flip: false, changedFiles: [], extra: { mode: "fix-feedback", feedbackOutcomes: [{ item: "FB1.1", outcome: "deferred", cites: "plan.md: Scope", detail: "needs a product rule" }] } });
  const g = cp(fx, ["gate", ID, "implement"]);
  assert.equal(g.code, 11);
  assert.equal(g.out.code, "amendment-needed");
  const r = run(fx);
  assert.equal(r.stage, "planning");
  assert.equal(r.repair, null);
  assert.ok(r.pins.plan, "nothing is invalidated: the approved plan stays pinned until the amendment is approved");
  assert.equal(r.amendment.status, "drafting");
  assert.deepEqual(r.amendment.items, ["FB1.1"]);
  assert.equal(statuses(fx)["FB1.1"], "deferred");
  assert.equal(r.budgets.reviewRepairs.used, 0);
}));

test("fix-feedback handoff rules: every open item needs an outcome; deferred cites; the diff matches", withFixture((fx) => {
  toPrChecks(fx);
  ok(cp(fx, ["revise", ID, "--reason", "review", "--items", itemsFile(fx, THREE.slice(0, 2))]));
  ok(cp(fx, ["start", ID, "implement"]));
  skillImplement(fx, "R1", { extra: { mode: "fix-feedback", feedbackOutcomes: [{ item: "FB1.1", outcome: "fixed", detail: "ok" }, { item: "FB1.2", outcome: "deferred", detail: "no cite" }] } });
  let g = cp(fx, ["gate", ID, "implement"]);
  assert.equal(g.code, 11);
  assert.equal(g.out.code, "handoff-invalid");
  assert.match(g.out.reasons.join("\n"), /FB1\.2: deferred must cite/);
  skillImplement(fx, "R1", { extra: { mode: "fix-feedback", feedbackOutcomes: [{ item: "FB1.1", outcome: "fixed", detail: "ok" }] } });
  g = cp(fx, ["gate", ID, "implement"]);
  assert.match(g.out.reasons.join("\n"), /must report FB1\.2/);
}));

test("2c: after needs-replan a new plan that keeps P1 and P2 and adds P3 leaves only P3 unfinished", withFixture((fx) => {
  toPrChecks(fx, { acs: ACS3 });
  const p1 = JSON.parse(readFileSync(join(fx.dir, "evidence/checkpoints/P1.json"), "utf8"));
  ok(cp(fx, ["start", ID, "impl-review"]));
  skillImplReview(fx, { blocking: true });
  assert.equal(cp(fx, ["gate", ID, "impl-review"]).code, 11);
  ok(cp(fx, ["start", ID, "implement"]));
  handoff(fx, { step: "R1", skill: "cp-implement", inputs: ["plan.md"], status: "blocked", blockers: [{ code: "needs-replan", detail: "a third phase is needed" }] });
  assert.equal(cp(fx, ["gate", ID, "implement"]).out.code, "needs-replan");
  ok(cp(fx, ["start", ID, "plan"]));
  skillPlan(fx, { acs: ACS3, phases: 3, attempt: 2 });
  ok(cp(fx, ["gate", ID, "plan"]));
  ok(cp(fx, ["start", ID, "plan-review"]));
  skillPlanReview(fx, { k: 2, attempt: 2 });
  ok(cp(fx, ["gate", ID, "plan-review"]));
  const a = ok(cp(fx, ["approve", ID, "plan"]));
  assert.match(a.out.next, /implement P3$/);
  assert.match(a.out.reasons.join(), /carried forward: P1, P2/);
  const r = run(fx);
  assert.equal(r.stage, "implementing");
  assert.equal(r.currentStep, "P3");
  const carried = events(fx).filter((e) => e.type === "CHECKPOINT_CARRIED");
  assert.deepEqual(carried.map((e) => e.step), ["P1", "P2"]);
  assert.equal(carried[0].fromPlan, p1.planHash);
  assert.equal(carried[0].toPlan, r.pins.plan);
  const p1b = JSON.parse(readFileSync(join(fx.dir, "evidence/checkpoints/P1.json"), "utf8"));
  assert.equal(p1b.planHash, p1.planHash, "the original record is kept");
  assert.deepEqual(p1b.carried.map((c) => c.planHash), [r.pins.plan]);
  assert.ok(!existsSync(join(fx.dir, "evidence/checkpoints/P3.json")));
  // Only P3 runs; then the run verifies and publishes on the same PR.
  assert.equal(cp(fx, ["start", ID, "implement", "P1"]).code, 13, "P1 is not unfinished");
  ok(cp(fx, ["start", ID, "implement", "P3"]));
  skillImplement(fx, "P3", { attempt: 1 });
  ok(cp(fx, ["gate", ID, "implement"]));
  assert.equal(run(fx).stage, "verifying");
  ok(cp(fx, ["verify", ID]));
  ok(cp(fx, ["publish", ID]));
  assert.equal(fake(fx).prs.length, 1);
}));

/** needs-replan from a blocking review, then replan with `mutate` applied to the new plan text; returns the approve result. */
function replanWith(fx, mutate, { legacy = false } = {}) {
  if (legacy) for (const id of ["P1", "P2"]) {
    const f = join(fx.dir, `evidence/checkpoints/${id}.json`);
    const rec = JSON.parse(readFileSync(f, "utf8"));
    delete rec.phaseHash; // as a 0.2.x runner wrote it: planHash only
    delete rec.requirementsHash;
    writeFileSync(f, JSON.stringify(rec, null, 2));
  }
  ok(cp(fx, ["start", ID, "impl-review"]));
  skillImplReview(fx, { blocking: true });
  assert.equal(cp(fx, ["gate", ID, "impl-review"]).code, 11);
  ok(cp(fx, ["start", ID, "implement"]));
  handoff(fx, { step: "R1", skill: "cp-implement", inputs: ["plan.md"], status: "blocked", blockers: [{ code: "needs-replan", detail: "replan" }] });
  assert.equal(cp(fx, ["gate", ID, "implement"]).out.code, "needs-replan");
  ok(cp(fx, ["start", ID, "plan"]));
  const plan = join(fx.dir, "plan.md");
  writeFileSync(plan, mutate(planMarkdown(fx, { acs: ACS3, phases: 3 })));
  writeFileSync(join(fx.dir, "plan-brief.md"), "# Brief\n");
  handoff(fx, { step: "plan", attempt: 2, skill: "cp-plan", inputs: ["handoff/requirements.md"], outputs: ["plan.md", "plan-brief.md"] });
  ok(cp(fx, ["gate", ID, "plan"]));
  ok(cp(fx, ["start", ID, "plan-review"]));
  skillPlanReview(fx, { k: 2, attempt: 2 });
  ok(cp(fx, ["gate", ID, "plan-review"]));
  return ok(cp(fx, ["approve", ID, "plan"]));
}
const carriedSteps = (fx) => events(fx).filter((e) => e.type === "CHECKPOINT_CARRIED").map((e) => e.step);

test("2c: a replan that keeps P1's text, changes P2's text and adds P3 carries only P1", withFixture((fx) => {
  toPrChecks(fx, { acs: ACS3 });
  const p1 = JSON.parse(readFileSync(join(fx.dir, "evidence/checkpoints/P1.json"), "utf8"));
  assert.match(p1.phaseHash, /^sha256:[0-9a-f]{64}$/);
  const a = replanWith(fx, (t) => t.replace("- Tests pass for step 2\n", "- Tests pass for step 2 and the new rule\n").replace("- [ ] 2.1 Tests pass for step 2", "- [ ] 2.1 Tests pass for step 2 and the new rule"));
  assert.deepEqual(carriedSteps(fx), ["P1"]);
  assert.match(a.out.reasons.join("\n"), /P2 changed: re-implement/);
  assert.equal(run(fx).stage, "implementing");
  assert.equal(run(fx).currentStep, "P2");
  assert.ok(events(fx).some((e) => e.type === "CHECKPOINT_CARRY_SKIPPED"));
  assert.equal(cp(fx, ["start", ID, "implement", "P1"]).code, 13, "P1 is carried");
  ok(cp(fx, ["start", ID, "implement", "P2"]));
}));

test("0.3.1 regression: legacy checkpoints (planHash only) and a replan that changes P2's text: P1 carries from its checkpoint commit's plan, only P2 is re-implemented", withFixture((fx) => {
  toPrChecks(fx, { acs: ACS3 });
  const r0 = run(fx).pins.requirements;
  const a = replanWith(fx, (t) => t.replace("- Tests pass for step 2\n", "- Tests pass for step 2 and the new rule\n").replace("- [ ] 2.1 Tests pass for step 2", "- [ ] 2.1 Tests pass for step 2 and the new rule"), { legacy: true });
  assert.deepEqual(carriedSteps(fx), ["P1"]);
  assert.deepEqual(events(fx).find((e) => e.type === "CHECKPOINT_CARRY_SKIPPED").reasons, ["P2 changed: re-implement"]);
  const p1 = JSON.parse(readFileSync(join(fx.dir, "evidence/checkpoints/P1.json"), "utf8"));
  assert.match(p1.recovered.phaseHash, new RegExp(`^[0-9a-f]{7}:context/changes/${ID}/plan\\.md$`));
  assert.match(p1.recovered.requirementsHash, /^events\.jsonl line \d+ \(FROZEN handoff\)/);
  assert.equal(p1.requirementsHash, r0);
  assert.match(p1.phaseHash, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(events(fx).find((e) => e.type === "CHECKPOINT_CARRIED").recovered, { requirementsHash: p1.recovered.requirementsHash, phaseHash: p1.recovered.phaseHash });
  assert.equal(run(fx).currentStep, "P2");
  assert.equal(a.out.next, `cp start ${ID} implement P2`);
  assert.equal(cp(fx, ["status", ID]).out.next, `cp start ${ID} implement P2`);
  assert.equal(cp(fx, ["start", ID, "implement", "P1"]).code, 13, "P1 is carried");
  ok(cp(fx, ["start", ID, "implement", "P2"]));
}));

test("2c: a legacy checkpoint without phaseHash whose plan is nowhere on disk is not carried", withFixture((fx) => {
  toPrChecks(fx, { acs: ACS3 });
  for (const id of ["P1", "P2"]) { // point the record at a commit without the change folder, so its plan cannot be read back
    const f = join(fx.dir, `evidence/checkpoints/${id}.json`);
    const rec = JSON.parse(readFileSync(f, "utf8"));
    rec.commitSha = rec.parentSha = run(fx).repository.baseSha;
    writeFileSync(f, JSON.stringify(rec, null, 2));
  }
  const a = replanWith(fx, (t) => t, { legacy: true });
  assert.deepEqual(carriedSteps(fx), []);
  assert.match(a.out.reasons.join("\n"), /P1 has no recorded phase hash and the plan it was made under \([0-9a-f]{12}\) is not on disk: re-implement/);
  assert.equal(run(fx).currentStep, "P1");
}));

// ---------------------------------------------------------------- AS-32: Fix route in the I8 gate (D-10 phase 5)

function reviewWith(fx, routes) {
  toPrChecks(fx);
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ci", ID]));
  ok(cp(fx, ["start", ID, "impl-review"]));
  skillImplReview(fx, { routes });
  return cp(fx, ["gate", ID, "impl-review"]);
}

test("AS-32: a blocking amendment finding opens a deferred feedback item, not a code repair (all-amendment opens an amendment)", withFixture((fx) => {
  const g = reviewWith(fx, ["amendment"]);
  assert.equal(g.out.code, "amendment-needed", JSON.stringify(g.out));
  assert.match(g.out.reasons.join("\n"), /FB1\.1/);
  assert.match(g.out.next, /cp start .* plan --amend/);
  assert.match(g.out.next, /cp revise .* --drop FB1\.1/);
  const rec = feedback(fx);
  assert.equal(rec.source, "impl-review");
  assert.equal(rec.initiatedBy, "agent");
  assert.ok(!("by" in rec));
  assert.deepEqual(statuses(fx), { "FB1.1": "deferred" });
  const r = run(fx);
  assert.equal(r.stage, "planning");
  assert.equal(r.status, "waiting", "a blocking question per deferred item awaits the human");
  assert.equal(r.blocker.code, "question-open");
  assert.equal(r.repair, null);
  assert.ok(r.pins.plan, "the approved plan stays pinned");
  assert.equal(r.amendment.n, 1);
  assert.equal(r.budgets.reviewRepairs.used, 0, "an amendment finding consumes no review budget");
  assert.equal(r.budgets.repairTotal.used, 0);
  assert.ok(events(fx).some((e) => e.type === "FEEDBACK_RECORDED" && e.source === "impl-review"));
}));

test("AS-32: code and amendment findings together: a normal review repair plus a deferred item that stays a readiness gap", withFixture((fx) => {
  const g = reviewWith(fx, [null, "amendment"]); // F1 has no Fix route (older skill): treated as code
  assert.equal(g.code, 11, JSON.stringify(g.out));
  const r = run(fx);
  assert.equal(r.stage, "implementing");
  assert.equal(r.repair.kind, "review");
  assert.equal(r.repair.mode, "fix-review");
  assert.equal(r.budgets.reviewRepairs.used, 1, "only the code findings spend the review budget");
  assert.match(r.repair.reason, /blocking review findings F1/);
  assert.deepEqual(statuses(fx), { "FB1.1": "deferred" });
  assert.equal(feedback(fx).items[0].cites.includes("F2"), true);
  // cp revise is not confused by the agent-opened record, and --drop clears the gap.
  const d = cp(fx, ["revise", ID, "--drop", "FB1.1", "--reason", "plan stays as is"]);
  ok(d);
  assert.equal(statuses(fx)["FB1.1"], "dropped");
}));

test("AS-32: all blocking findings are code (or have no Fix route): review repair as before, no feedback record", withFixture((fx) => {
  const g = reviewWith(fx, ["code", null]);
  assert.equal(g.code, 11, JSON.stringify(g.out));
  assert.equal(run(fx).repair.mode, "fix-review");
  assert.ok(!existsSync(join(fx.dir, "feedback")), "no feedback record");
}));

// ---------------------------------------------------------------- phase 3: what a revision costs

/** Every file under the change folder (bytes) plus the fake host: the dry run must leave all of it identical. */
function snapshot(fx) {
  const out = {};
  const walk = (d, rel = "") => {
    for (const e of readdirSync(join(d), { withFileTypes: true })) {
      const p = join(d, e.name), r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, r); else out[r] = readFileSync(p, "utf8");
    }
  };
  walk(fx.dir);
  // Reads of the host (viewPr, listPrs) are how validation sees the PR; only host writes count.
  const f = fake(fx);
  out["<fake>"] = JSON.stringify({ ...f, calls: f.calls.filter((c) => !/^(view|list|get|remote)/.test(c.op)) });
  return out;
}

test("P3: cp revise --dry-run at ready reports the withdrawal and writes nothing", withFixture((fx) => {
  toReady(fx);
  const before = snapshot(fx);
  const r = cp(fx, ["revise", ID, "--reason", "late review", "--items", itemsFile(fx, THREE), "--dry-run"]);
  ok(r);
  assert.equal(r.out.code, "dry-run");
  assert.equal(r.out.dryRun, true);
  assert.equal(r.out.revision.pending, true);
  assert.equal(r.out.revision.withdrawsReadiness, true);
  assert.deepEqual(r.out.revision.wouldRecord, ["FB1.1", "FB1.2", "FB1.3"]);
  assert.equal(r.out.revision.items.open, 3);
  assert.ok(r.out.reasons.some((x) => /withdraw readiness/.test(x)));
  assert.deepEqual(snapshot(fx), before);
  assert.equal(existsSync(join(fx.dir, "feedback")), false);
  assert.equal(run(fx).stage, "ready-for-human-approval");
  // The same arguments without --dry-run then do what the dry run said.
  ok(cp(fx, ["revise", ID, "--reason", "late review", "--items", itemsFile(fx, THREE)]));
  assert.equal(run(fx).stage, "implementing");
}));

test("P3: dry run validates like a real call (missing reason, merged PR) and still writes nothing", withFixture((fx) => {
  toReady(fx);
  const before = snapshot(fx);
  let r = cp(fx, ["revise", ID, "--dry-run"]);
  assert.equal(r.out.result, "usage");
  const st = fake(fx); st.prs[0].state = "merged"; setFake(fx, { prs: st.prs });
  const mid = snapshot(fx);
  r = cp(fx, ["revise", ID, "--reason", "x", "--dry-run"]);
  assert.equal(r.out.code, "pr-merged");
  assert.deepEqual(snapshot(fx), mid);
  assert.deepEqual({ ...mid, "<fake>": 0 }, { ...before, "<fake>": 0 });
}));

test("P3: cp status shows the Revision block with kept and stale lists; JSON shape is stable", withFixture((fx) => {
  toReady(fx);
  assert.equal(cp(fx, ["status", ID]).out.revision, null);
  ok(cp(fx, ["revise", ID, "--reason", "late review", "--items", itemsFile(fx, THREE)]));
  const s = cp(fx, ["status", ID]).out.revision;
  assert.deepEqual(Object.keys(s).sort(), ["amendment", "items", "kept", "pending", "revision", "stale"]);
  assert.equal(s.revision, 1);
  assert.equal(s.pending, false);
  assert.equal(s.items.open, 3);
  assert.deepEqual(Object.keys(s.kept).sort(), ["approvals", "carriedCheckpoints", "checkpoints", "planRevision", "pr"]);
  assert.equal(s.kept.pr, run(fx).pr.number);
  assert.ok(Array.isArray(s.kept.approvals));
  assert.deepEqual(s.stale.map((x) => x.what).slice(0, 3), ["local check", "CI", "implementation review"]);
  assert.ok(s.stale.some((x) => x.what === "manual QA" && /AC-2/.test(x.why)));
  for (const x of s.stale) assert.deepEqual(Object.keys(x).filter((k) => k !== "advisory").sort(), ["what", "why"]);
  assert.equal(s.amendment, null);
  const text = spawnSync(process.execPath, [CP, "status", ID], { cwd: fx.repo, encoding: "utf8", env: { ...process.env, CP_ADAPTER: "fake", CP_FAKE_STATE: fx.fake, CP_CHECK_CONTROL: fx.checkControl, CP_AGENT_SESSION: "", CP_JSON: "0" } });
  assert.match(text.stdout, /Revision 1/);
  assert.match(text.stdout, /stale, will re-run:/);
  assert.match(text.stdout, /kept: approvals/);
}));

// ---------------------------------------------------------------- review fixes: agent revisions and crash windows

function editRun(fx, fn) {
  const r = run(fx);
  fn(r);
  writeFileSync(join(fx.dir, "run.json"), JSON.stringify(r, null, 2));
}

test("D-3: cp revise --agent is refused while budget-exhausted and does not clear the blocker or reset streaks", withFixture((fx) => {
  toPrChecks(fx);
  editRun(fx, (r) => {
    r.status = "blocked";
    r.blocker = { code: "budget-exhausted", detail: "reviewRepairs exhausted", clearedBy: "cp approve budget-override", owner: "operator" };
    r.budgets.reviewRepairs.used = r.budgets.reviewRepairs.max;
  });
  const before = runBytes(fx);
  const x = cp(fx, ["revise", ID, "--agent", "--reason", "try again"]);
  assert.equal(x.out.code, "human-only", JSON.stringify(x.out));
  assert.equal(runBytes(fx), before, "nothing changed");
  assert.ok(!existsSync(join(fx.dir, "feedback/rev-1.json")));
}));

test("D-11: a legacy --by agent (any case) behaves like --agent; any other --by is ignored", withFixture((fx) => {
  toPrChecks(fx);
  editRun(fx, (r) => {
    r.status = "blocked";
    r.blocker = { code: "budget-exhausted", detail: "reviewRepairs exhausted", clearedBy: "cp approve budget-override", owner: "operator" };
    r.budgets.reviewRepairs.used = r.budgets.reviewRepairs.max;
  });
  assert.equal(cp(fx, ["revise", ID, "--by", "Agent", "--reason", "try again"]).out.code, "human-only");
  assert.equal(cp(fx, ["revise", ID, "--drop", "FB1.1", "--agent", "--reason", "x"]).out.code, "human-only");
  assert.equal(cp(fx, ["revise", ID, "--drop", "FB1.1", "--by", "agent", "--reason", "x"]).out.code, "human-only");
  ok(cp(fx, ["revise", ID, "--by", "Pat", "--reason", "please fix"]));
  const rec = feedback(fx);
  assert.equal(rec.initiatedBy, "human");
  assert.ok(!("by" in rec));
  assert.ok(!readFileSync(join(fx.dir, "events.jsonl"), "utf8").includes("Pat"));
}));

test("D-3: an agent revision keeps the streaks, is charged to repairTotal, and blocks when repairTotal is spent; a human revision still resets streaks", withFixture((fx) => {
  toPrChecks(fx);
  editRun(fx, (r) => { r.budgets.checkRepairs.used = 1; r.budgets.repairTotal.used = 7; });
  ok(cp(fx, ["revise", ID, "--agent", "--reason", "review found something"]));
  let r = run(fx);
  assert.equal(r.budgets.checkRepairs.used, 1, "streak kept");
  assert.equal(r.budgets.repairTotal.used, 8, "charged");
  assert.ok(events(fx).some((e) => e.type === "BUDGET_CONSUMED" && e.counter === "repairTotal"));
  assert.ok(!events(fx).some((e) => e.type === "BUDGET_RESET" && e.reason === "revision"));
  // Finish the repair so the run is back in pr-checks, then try again with nothing left.
  ok(cp(fx, ["start", ID, "implement"]));
  skillImplement(fx, "R1", { files: { "src/orders/fix.js": "// 1\n" }, extra: { mode: "fix-feedback", feedbackOutcomes: [{ item: "FB1.1", outcome: "fixed", detail: "ok" }] } });
  ok(cp(fx, ["gate", ID, "implement"]));
  ok(cp(fx, ["verify", ID]));
  ok(cp(fx, ["publish", ID]));
  const x = cp(fx, ["revise", ID, "--agent", "--reason", "and again"]);
  assert.equal(x.out.code, "budget-exhausted", JSON.stringify(x.out));
  r = run(fx);
  assert.equal(r.status, "blocked");
  assert.equal(r.blocker.facts[0].counter, "repairTotal");
  assert.ok(!existsSync(join(fx.dir, "feedback/rev-2.json")), "no record for the refused revision");
  assert.equal(cp(fx, ["revise", ID, "--agent", "--reason", "once more"]).out.code, "human-only");
  // A human's revision clears it, resets the streaks, and does not touch repairTotal.
  ok(cp(fx, ["revise", ID, "--reason", "please fix"]));
  r = run(fx);
  assert.equal(r.status, "active");
  assert.equal(r.budgets.checkRepairs.used, 0);
  assert.equal(r.budgets.repairTotal.used, 8);
}));

test("a crash between PR_MARKED_DRAFT and the attempt finish: cp resume finishes the draft attempt and opens the R step", withFixture((fx) => {
  toReady(fx);
  assert.equal(cp(fx, ["revise", ID, "--reason", "review"], { CP_CRASH_AT: "revise-after-draft" }).code, 99);
  assert.ok(events(fx).some((e) => e.type === "PR_MARKED_DRAFT"));
  assert.equal(run(fx).attempt.finishedAt, null);
  ok(cp(fx, ["resume", ID]));
  const s = run(fx);
  assert.ok(s.attempt.finishedAt, "the draft attempt is finished");
  assert.equal(s.stage, "implementing");
  assert.equal(s.repair.step, "R1");
  ok(cp(fx, ["start", ID, "implement"]));
}));

test("a crash after the revision is recorded: --drop refuses its items until cp resume opens the repair, which also resets the streaks once", withFixture((fx) => {
  toPrChecks(fx);
  editRun(fx, (r) => { r.budgets.checkRepairs.used = 1; });
  assert.equal(cp(fx, ["revise", ID, "--reason", "review", "--items", itemsFile(fx, THREE.slice(0, 2))], { CP_CRASH_AT: "revise-after-record" }).code, 99);
  assert.equal(run(fx).budgets.checkRepairs.used, 1, "the reset is saved with the repair, not before");
  const d = cp(fx, ["revise", ID, "--drop", "FB1.2", "--reason", "no"]);
  assert.equal(d.out.code, "revision-unfinished", JSON.stringify(d.out));
  assert.equal(statuses(fx)["FB1.2"], "open");
  ok(cp(fx, ["resume", ID]));
  const r = run(fx);
  assert.equal(r.repair.step, "R1");
  assert.equal(r.budgets.checkRepairs.used, 0);
  assert.equal(events(fx).filter((e) => e.type === "BUDGET_RESET" && e.reason === "revision").length, 1);
}));
