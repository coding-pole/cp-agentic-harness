// cp decision / cp decide: one relayed-decision mechanism for questions, approvals and manual QA (conversational workflow §2).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { validate } from "../lib/schema.mjs";
import {
  makeFixture, cp, run, events, ok, ID, toPlanning, toPrChecks, skillTicket, skillPlan, skillPlanReview, handoff, writeLedger, ciGreen,
} from "./helpers.mjs";

function withFixture(fn, opts) {
  return async () => {
    const fx = makeFixture(opts);
    try { await fn(fx); } finally { fx.cleanup(); }
  };
}
const decision = (fx) => ok(cp(fx, ["decision", ID])).out.decision;
const decide = (fx, key, response, extra = []) => cp(fx, ["decide", ID, "--key", key, "--response", response, ...extra]);
const approvals = (fx) => readdirSync(join(fx.dir, "approvals")).sort().map((f) => JSON.parse(readFileSync(join(fx.dir, "approvals", f), "utf8")));
const evs = (fx, type) => events(fx).filter((e) => e.type === type);

function toRequirementsApproval(fx) {
  ok(cp(fx, ["new", ID, "--source", "ticket:LIN-123", "--title", "Cancel an order"]));
  ok(cp(fx, ["gate", ID, "baseline"]));
  ok(cp(fx, ["start", ID, "ticket"]));
  skillTicket(fx);
  ok(cp(fx, ["gate", ID, "ticket"]));
  assert.equal(run(fx).stage, "requirements-approval");
}

function toPlanApproval(fx, { blocking = false } = {}) {
  toPlanning(fx);
  ok(cp(fx, ["start", ID, "plan"]));
  skillPlan(fx);
  ok(cp(fx, ["gate", ID, "plan"]));
  ok(cp(fx, ["start", ID, "plan-review"]));
  skillPlanReview(fx, { blocking });
  ok(cp(fx, ["gate", ID, "plan-review"]));
  assert.equal(run(fx).stage, "plan-approval");
}

test("no decision pending: cp decision says so and names the next runner action", withFixture((fx) => {
  ok(cp(fx, ["new", ID, "--source", "ticket:LIN-123"]));
  ok(cp(fx, ["gate", ID, "baseline"]));
  const r = ok(cp(fx, ["decision", ID]));
  assert.equal(r.out.decision, null);
  assert.equal(r.out.code, "no-decision");
  assert.match(r.out.next, /cp start order-cancel ticket/);
}));

test("requirements approval relayed from the conversation: recorded as cp decide with the relay, then the run freezes", withFixture((fx) => {
  toRequirementsApproval(fx);
  const d = decision(fx);
  assert.equal(d.kind, "approval");
  assert.equal(d.subject, "requirements");
  assert.deepEqual(d.refs.map((x) => x.path), ["requirements/ticket.md", "context/foundation/prd.md"]);
  assert.match(d.key, /^[0-9a-f]{16}$/);
  const r = ok(decide(fx, d.key, "approve", ["--text", "looks right"]));
  assert.equal(r.out.decision.key, d.key);
  const [rec] = approvals(fx);
  assert.equal(rec.source, "cp decide");
  assert.ok(!("approver" in rec), "a new approval record carries no name");
  assert.equal(rec.note, "looks right");
  assert.deepEqual(rec.relay, { via: "agent", key: d.key, kind: "requirements" });
  assert.equal(evs(fx, "DECISION_RELAYED").length, 1);
  assert.equal(run(fx).stage, "entry", "the snapshot froze and the run moved on");
}));

test("works from an agent session without a TTY: the CP_AGENT_SESSION guard and the TTY check are gone", withFixture((fx) => {
  toRequirementsApproval(fx);
  const env = { CP_AGENT_SESSION: "1", CP_APPROVAL_NONINTERACTIVE: "" };
  ok(cp(fx, ["approve", ID, "requirements"], env));
  assert.equal(run(fx).stage, "entry");
}));

test("an artifact edited while the approval was open: decide refuses the stale key and shows the new revision", withFixture((fx) => {
  toRequirementsApproval(fx);
  const d1 = decision(fx);
  const tp = join(fx.dir, "requirements", "ticket.md");
  writeFileSync(tp, readFileSync(tp, "utf8") + "\n<!-- edited while the question was open -->\n");
  const r = decide(fx, d1.key, "approve");
  assert.equal(r.code, 13);
  assert.equal(r.out.code, "decision-stale");
  assert.notEqual(r.out.decision.key, d1.key);
  assert.notEqual(r.out.decision.refs[0].sha256, d1.refs[0].sha256, "the current decision cites the edited ticket");
  assert.equal(existsSync(join(fx.dir, "approvals")), false, "nothing was recorded");
  ok(decide(fx, r.out.decision.key, "approve"));
  assert.equal(approvals(fx)[0].refs[0].sha256, r.out.decision.refs[0].sha256);
}));

test("repeating a recorded decision after an interruption reuses it and writes nothing", withFixture((fx) => {
  toRequirementsApproval(fx);
  const d = decision(fx);
  ok(decide(fx, d.key, "approve"));
  const before = readFileSync(join(fx.dir, "run.json"), "utf8");
  const again = ok(decide(fx, d.key, "approve"));
  assert.equal(again.out.code, "already-recorded");
  assert.equal(approvals(fx).length, 1, "no second approval record");
  assert.equal(evs(fx, "APPROVAL_RECORDED").length, 1);
  assert.equal(JSON.parse(readFileSync(join(fx.dir, "run.json"), "utf8")).stage, JSON.parse(before).stage);
}));

test("a blocking question is answered through the relay; the ledger entry records it", withFixture((fx) => {
  ok(cp(fx, ["new", ID, "--source", "ticket:LIN-123"]));
  ok(cp(fx, ["gate", ID, "baseline"]));
  ok(cp(fx, ["start", ID, "ticket"]));
  writeLedger(fx, [{ id: "Q-1", text: "Can a shipped order be cancelled?", recommendedAnswer: "No" }, { id: "Q-2" }]);
  handoff(fx, { step: "ticket", skill: "cp-ticket", status: "needs-input", questions: ["Q-1", "Q-2"] });
  assert.equal(cp(fx, ["gate", ID, "ticket"]).code, 10);
  const d = decision(fx);
  assert.equal(d.kind, "answer");
  assert.equal(d.question.id, "Q-1");
  assert.equal(d.question.recommendedAnswer, "No");
  assert.equal(decide(fx, d.key, "answer").code, 2, "an answer needs --text");
  assert.equal(decide(fx, d.key, "approve", ["--text", "x"]).out.code, "bad-response");
  ok(decide(fx, d.key, "answer", ["--text", "No, only unshipped orders"]));
  const q = JSON.parse(readFileSync(join(fx.dir, "discovery/questions.json"), "utf8")).questions[0];
  assert.equal(q.status, "resolved");
  assert.equal(q.answer, "No, only unshipped orders");
  assert.deepEqual(q.relay, { via: "agent", key: d.key, kind: "question" });
  const d2 = decision(fx);
  assert.equal(d2.question.id, "Q-2", "the next open blocking question is next");
  assert.equal(run(fx).status, "waiting");
  ok(decide(fx, d2.key, "answer", ["--text", "yes"]));
  assert.equal(run(fx).status, "active");
  assert.equal(decision(fx), null);
}));

test("plan approval relayed: approve moves to implementing", withFixture((fx) => {
  toPlanApproval(fx);
  const d = decision(fx);
  assert.equal(d.subject, "plan");
  assert.deepEqual(d.refs.map((x) => x.path), ["plan.md", "reviews/plan-review-r1.md"]);
  assert.deepEqual(d.responses, ["approve", "reject"]);
  ok(decide(fx, d.key, "approve"));
  assert.equal(run(fx).stage, "implementing");
}));

test("a rejected plan returns to planning; the next plan approval gets a new key even with identical bytes", withFixture((fx) => {
  toPlanApproval(fx);
  const d1 = decision(fx);
  const r = decide(fx, d1.key, "reject", ["--text", "split P2"]);
  assert.equal(r.code, 11);
  assert.equal(run(fx).stage, "planning");
  assert.equal(approvals(fx).pop().note, "split P2");
  // The same plan and review bytes again: a new decision, not the rejected one.
  ok(cp(fx, ["start", ID, "plan"]));
  skillPlan(fx, { attempt: 2 });
  ok(cp(fx, ["gate", ID, "plan"]));
  ok(cp(fx, ["start", ID, "plan-review"]));
  skillPlanReview(fx, { attempt: 2 });
  ok(cp(fx, ["gate", ID, "plan-review"]));
  const d2 = decision(fx);
  assert.notEqual(d2.key, d1.key);
  ok(decide(fx, d2.key, "approve"));
  assert.equal(run(fx).stage, "implementing");
}));

test("blocking findings allow only a rejection", withFixture((fx) => {
  toPlanApproval(fx, { blocking: true });
  const d = decision(fx);
  assert.deepEqual(d.responses, ["reject"]);
  assert.deepEqual(d.blockingFindings, ["F1"]);
  assert.equal(decide(fx, d.key, "approve").out.code, "bad-response");
}));

test("a plan edited after review: the pending approval is invalidated and the run returns to planning", withFixture((fx) => {
  toPlanApproval(fx);
  const d1 = decision(fx);
  const pp = join(fx.dir, "plan.md");
  writeFileSync(pp, readFileSync(pp, "utf8").replace("## Scope", "Edited after review.\n\n## Scope"));
  const shown = decision(fx);
  assert.ok(shown.stale, "cp decision reports the stale plan");
  assert.deepEqual(shown.responses, []);
  const r = decide(fx, d1.key, "approve");
  assert.equal(r.out.code, "decision-stale");
  assert.equal(run(fx).stage, "planning");
  assert.match(r.out.next, /cp start order-cancel plan/);
  assert.equal(readdirSync(join(fx.dir, "approvals")).filter((f) => f.endsWith("-plan.json")).length, 0, "no plan approval was recorded");
}));

test("manual QA relayed for the current PR head", withFixture((fx) => {
  toPrChecks(fx);
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ci", ID]));
  const d = decision(fx);
  assert.equal(d.kind, "manual-qa");
  assert.equal(d.ac, "AC-2");
  assert.equal(d.prHead, run(fx).pr.headSha);
  ok(decide(fx, d.key, "pass", ["--text", "checked on staging"]));
  const f = readdirSync(join(fx.dir, "evidence")).find((x) => x.startsWith("qa-manual-"));
  const entry = JSON.parse(readFileSync(join(fx.dir, "evidence", f), "utf8")).entries[0];
  assert.equal(entry.relay.key, d.key);
  assert.equal(decision(fx), null, "no manual AC is left");
}));

test("D-11: --approver and --by are accepted and ignored; nothing is written with the name", withFixture((fx) => {
  toRequirementsApproval(fx);
  const r = ok(cp(fx, ["approve", ID, "requirements", "--approver", "Pat", "--by", "Lee"]));
  assert.ok(!JSON.stringify(r.out).includes("Pat"));
  const [rec] = approvals(fx);
  assert.equal(rec.source, "cp approve");
  assert.ok(!("approver" in rec) && !("by" in rec), "a new approval record carries no name");
  assert.deepEqual(validate("approval", rec), []);
  const apr = evs(fx, "APPROVAL_RECORDED")[0];
  assert.ok(!("approver" in apr));
  assert.ok(!readFileSync(join(fx.dir, "events.jsonl"), "utf8").includes("Pat"));
}));

test("D-11: records written before 0.4.0 (approver, by, answeredBy) still validate", withFixture((fx) => {
  toRequirementsApproval(fx);
  ok(cp(fx, ["approve", ID, "requirements"]));
  const [rec] = approvals(fx);
  assert.deepEqual(validate("approval", { ...rec, approver: "Pat" }), []);
  assert.deepEqual(validate("evidence-qa-manual", { schemaVersion: 1, changeId: ID, headSha: "a".repeat(40), codeTreeHash: "sha256:" + "a".repeat(64), entries: [{ ac: "AC-2", result: "pass", by: "Pat", note: null, at: "2026-11-26T00:00:00Z" }] }), []);
  const legacy = { schemaVersion: 1, changeId: ID, questions: [{ id: "Q-1", text: "a?", recommendedAnswer: "x", blocking: true, status: "resolved", owner: "approver", askedAt: "2026-11-24T00:00:00Z", answer: "yes", answeredBy: "Pat", resolvedAt: "2026-11-24T01:00:00Z" }] };
  assert.deepEqual(validate("questions", legacy), []);
  const modern = { ...legacy, questions: [{ ...legacy.questions[0] }] };
  delete modern.questions[0].answeredBy;
  assert.deepEqual(validate("questions", modern), []);
}));
