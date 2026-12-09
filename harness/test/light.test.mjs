import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ID, ciGreen, cp, events, fake, makeFixture, newRun, ok, readyTicket, run, skillImplReview, skillImplement, skillPlan } from "./helpers.mjs";

function withFixture(fn) {
  return () => {
    const fx = makeFixture();
    try { fn(fx); } finally { fx.cleanup(); }
  };
}

/** A ready ticket marked as a light candidate: intake sets the route, the gates then run as on the full route. */
function toLightPlanning(fx) {
  readyTicket(fx, { light: true });
  ok(newRun(fx));
  assert.equal(run(fx).lightRoute, null);
  ok(cp(fx, ["gate", ID, "intake"]));
  assert.equal(run(fx).lightRoute.status, "candidate");
  assert.equal(run(fx).stage, "entry");
  assert.equal(cp(fx, ["approve", ID, "light-plan"]).code, 13);
  assert.equal(JSON.parse(readFileSync(join(fx.dir, "handoff/handoff.json"))).approval, null);
  ok(cp(fx, ["gate", ID, "entry"]));
  ok(cp(fx, ["start", ID, "plan"]));
}

function plan(fx) {
  skillPlan(fx, { scope: 'allowed: ["src/orders/P1.js", "src/orders/P2.js"]', details: { "AC-2": "manual: inspect the order label" } });
  ok(cp(fx, ["gate", ID, "plan"]));
  assert.equal(run(fx).stage, "plan-approval");
}

test("light route uses one human decision and keeps the downstream gates", withFixture((fx) => {
  toLightPlanning(fx);
  plan(fx);
  assert.equal(cp(fx, ["start", ID, "plan-review"]).code, 13);
  assert.equal(cp(fx, ["start", ID, "implement"]).code, 13);
  assert.equal(cp(fx, ["approve", ID, "plan"]).code, 13);
  const { decision } = cp(fx, ["decision", ID]).out;
  assert.equal(decision.subject, "light-plan");
  assert.match(decision.prompt, /light candidate/);
  ok(cp(fx, ["decide", ID, "--key", decision.key, "--response", "approve"]));
  assert.equal(run(fx).lightRoute.status, "approved");
  assert.equal(run(fx).lastApprovedPlan, run(fx).pins.plan);
  assert.equal(events(fx).filter((e) => e.type === "APPROVAL_RECORDED").length, 1);
  assert.equal(JSON.parse(readFileSync(join(fx.dir, "handoff/handoff.json"))).approval.path, "approvals/001-light-plan.json");
  for (const step of ["P1", "P2"]) {
    ok(cp(fx, ["start", ID, "implement", step]));
    skillImplement(fx, step);
    ok(cp(fx, ["gate", ID, "implement"]));
  }
  ok(cp(fx, ["verify", ID]));
  ok(cp(fx, ["publish", ID]));
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ci", ID]));
  assert.equal(cp(fx, ["ready", ID]).code, 10, "requires review and manual QA");
  ok(cp(fx, ["start", ID, "impl-review"]));
  skillImplReview(fx);
  ok(cp(fx, ["gate", ID, "impl-review"]));
  ok(cp(fx, ["qa", ID, "--manual", "--ac", "AC-2", "--result", "pass"]));
  assert.equal(cp(fx, ["ready", ID]).code, 10, "requires CI on final PR head");
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ready", ID]));
  assert.equal(run(fx).stage, "ready-for-human-approval");
  assert.ok(!fake(fx).calls.some((c) => c.op === "merge"));
}));

test("declining a light route continues on the full route from the entry gate (no new snapshot)", withFixture((fx) => {
  toLightPlanning(fx);
  plan(fx);
  const { decision } = cp(fx, ["decision", ID]).out;
  assert.equal(cp(fx, ["decide", ID, "--key", decision.key, "--response", "reject"]).out.code, "full-route-required");
  assert.equal(run(fx).stage, "entry");
  assert.equal(run(fx).pins.plan, null);
  assert.equal(run(fx).handoffRevision, 1, "the ticket snapshot stays");
  assert.equal(run(fx).lightRoute.status, "full");
  ok(cp(fx, ["gate", ID, "entry"]));
  assert.equal(run(fx).stage, "planning");
}));

test("a broad plan goes to the full route before approval", withFixture((fx) => {
  toLightPlanning(fx);
  skillPlan(fx);
  assert.equal(cp(fx, ["gate", ID, "plan"]).out.code, "full-route-required");
  assert.equal(run(fx).stage, "entry");
  assert.equal(cp(fx, ["decision", ID]).out.decision, null);
}));

test("a ticket that is not a light candidate can be put on the light route by the screening at cp new", withFixture((fx) => {
  readyTicket(fx);
  ok(newRun(fx, { args: ["--light", "ui", "--reason", "One label with an observable verification check."] }));
  assert.equal(run(fx).lightRoute.status, "candidate");
  assert.equal(run(fx).lightRoute.kind, "ui");
}));

test("resume adopts a recorded light approval without asking again", withFixture((fx) => {
  toLightPlanning(fx);
  plan(fx);
  const reply = cp(fx, ["approve", ID, "light-plan"], { CP_CRASH_AT: "light-after-approval-record" });
  assert.equal(reply.code, 99);
  assert.equal(run(fx).stage, "plan-approval");
  ok(cp(fx, ["resume", ID]));
  assert.equal(run(fx).stage, "implementing");
  assert.equal(events(fx).filter((e) => e.type === "APPROVAL_RECORDED").length, 1);
}));

test("an edited light plan cannot be approved against stale evidence", withFixture((fx) => {
  toLightPlanning(fx);
  plan(fx);
  const { decision } = cp(fx, ["decision", ID]).out;
  const path = join(fx.dir, "plan.md");
  writeFileSync(path, readFileSync(path, "utf8").replace("Add cancel.", "Add refund."));
  assert.equal(cp(fx, ["decide", ID, "--key", decision.key, "--response", "approve"]).out.code, "decision-stale");
  assert.equal(run(fx).stage, "planning");
  assert.equal(events(fx).filter((e) => e.type === "APPROVAL_RECORDED").length, 0);
}));

test("an open amendment refuses the light-plan approval", withFixture((fx) => {
  toLightPlanning(fx);
  plan(fx);
  const edit = (fn) => { const r = run(fx); fn(r); writeFileSync(join(fx.dir, "run.json"), JSON.stringify(r, null, 2)); };
  edit((r) => { r.amendment = { n: 1, status: "drafting", items: ["FB1.1"], basePlan: r.pins.plan, baseRequirements: r.pins.requirements, returnTo: "pr-checks" }; });
  const a = cp(fx, ["approve", ID, "light-plan"]);
  assert.equal(a.out.code, "out-of-order", JSON.stringify(a.out));
  assert.match(JSON.stringify(a.out), /amendment A1 is open/);
}));
