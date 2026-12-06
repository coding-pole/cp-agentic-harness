import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ID, ciGreen, cp, events, fake, handoff, hashOf, makeFixture, ok, run, skillImplReview, skillImplement, skillPlan, skillTicket } from "./helpers.mjs";

function withFixture(fn) {
  return () => {
    const fx = makeFixture();
    try { fn(fx); } finally { fx.cleanup(); }
  };
}

function toLightPlanning(fx, spec = false) {
  const prd = join(fx.repo, "context/foundation/prd.md");
  const source = spec ? "small-spec.md" : "LIN-123";
  if (spec) writeFileSync(join(fx.repo, source), "# Change one label\n");
  ok(cp(fx, ["new", ID, "--source", `${spec ? "spec" : "ticket"}:${source}`]));
  ok(cp(fx, ["light", ID, "--kind", "ui", "--reason", "One label with an observable verification check."]));
  assert.equal(cp(fx, ["approve", ID, "light-plan", "--approver", "Pat"]).code, 13);
  ok(cp(fx, ["start", ID, "ticket"]));
  skillTicket(fx);
  rmSync(prd);
  writeFileSync(join(fx.dir, "discovery/source.md"), "# Change one label\n");
  const ticket = join(fx.dir, "requirements/ticket.md");
  writeFileSync(ticket, readFileSync(ticket, "utf8")
    .replace('source_ref: "LIN-123"', `source_ref: "${source}"`)
    .replace("source_revision: null", `source_revision: "${hashOf(fx, "discovery/source.md")}"`)
    .replace(/^prd_revision: .*$/m, "prd_revision: null"));
  handoff(fx, { step: "ticket", skill: "cp-ticket", inputs: ["discovery/source.md"], outputs: ["requirements/ticket.md"] });
  ok(cp(fx, ["gate", ID, "ticket"]));
  assert.equal(run(fx).stage, "entry");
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
  assert.equal(cp(fx, ["approve", ID, "plan", "--approver", "Pat"]).code, 13);
  const { decision } = cp(fx, ["decision", ID]).out;
  assert.equal(decision.subject, "light-plan");
  assert.match(decision.prompt, /One label/);
  ok(cp(fx, ["decide", ID, "--key", decision.key, "--response", "approve", "--by", "Pat"]));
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
  ok(cp(fx, ["qa", ID, "--manual", "--ac", "AC-2", "--result", "pass", "--by", "Pat"]));
  assert.equal(cp(fx, ["ready", ID]).code, 10, "requires CI on final PR head");
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ready", ID]));
  assert.equal(run(fx).stage, "ready-for-human-approval");
  assert.ok(!fake(fx).calls.some((c) => c.op === "merge"));
}));

test("declining a light route returns to the full baseline", withFixture((fx) => {
  toLightPlanning(fx, true);
  plan(fx);
  const { decision } = cp(fx, ["decision", ID]).out;
  assert.equal(cp(fx, ["decide", ID, "--key", decision.key, "--response", "reject", "--by", "Pat"]).out.code, "full-route-required");
  assert.equal(run(fx).stage, "baseline");
  assert.equal(run(fx).pins.plan, null);
  assert.equal(run(fx).lightRoute.status, "full");
  assert.equal(cp(fx, ["gate", ID, "baseline"]).out.code, "prd-missing");
}));

test("a broad plan goes to the full baseline before approval", withFixture((fx) => {
  toLightPlanning(fx);
  skillPlan(fx);
  assert.equal(cp(fx, ["gate", ID, "plan"]).out.code, "full-route-required");
  assert.equal(run(fx).stage, "baseline");
  assert.equal(cp(fx, ["decision", ID]).out.decision, null);
}));

test("resume adopts a recorded light approval without asking again", withFixture((fx) => {
  toLightPlanning(fx);
  plan(fx);
  const reply = cp(fx, ["approve", ID, "light-plan", "--approver", "Pat"], { CP_CRASH_AT: "light-after-approval-record" });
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
  assert.equal(cp(fx, ["decide", ID, "--key", decision.key, "--response", "approve", "--by", "Pat"]).out.code, "decision-stale");
  assert.equal(run(fx).stage, "planning");
  assert.equal(events(fx).filter((e) => e.type === "APPROVAL_RECORDED").length, 0);
}));

test("an open amendment refuses the light-plan approval", withFixture((fx) => {
  toLightPlanning(fx);
  plan(fx);
  const edit = (fn) => { const r = run(fx); fn(r); writeFileSync(join(fx.dir, "run.json"), JSON.stringify(r, null, 2)); };
  edit((r) => { r.amendment = { n: 1, status: "drafting", items: ["FB1.1"], basePlan: r.pins.plan, baseRequirements: r.pins.requirements, returnTo: "pr-checks" }; });
  const a = cp(fx, ["approve", ID, "light-plan", "--approver", "Pat"]);
  assert.equal(a.out.code, "out-of-order", JSON.stringify(a.out));
  assert.match(JSON.stringify(a.out), /amendment A1 is open/);
}));
