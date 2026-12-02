// cp-prd in the runner (baseline PRD, change revision, approvals), the PRD and ticket pair,
// the freeze reconcile, and retiring work after implementation. Same fixtures as flow.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync, rmSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  makeFixture, cp, run, events, ok, ID, skillTicket, skillPlan, skillPlanReview, skillImplement, skillImplReview, handoff, writeLedger, skillShape,
  skillPrd, prdText, prdChangeText, hashOf, ciGreen, fake, setFake, toPrChecks, toPlanning, head, PRD_B,
} from "./helpers.mjs";
import { validatePrdText } from "../lib/validators.mjs";

function withFixture(fn, opts) {
  return async () => {
    const fx = makeFixture(opts);
    try { await fn(fx); } finally { fx.cleanup(); }
  };
}
const runBytes = (fx) => readFileSync(join(fx.dir, "run.json"), "utf8");
const PRD = (fx) => join(fx.repo, "context/foundation/prd.md");
const noPrd = (fx) => rmSync(PRD(fx));
const prdHash = (fx) => hashOf(fx, "context/foundation/prd.md");
const ledger = (fx) => JSON.parse(readFileSync(join(fx.dir, "discovery/questions.json"), "utf8"));

/** idea → baseline gate (no PRD) → cp-shape completes at the baseline. */
function ideaShaped(fx) {
  noPrd(fx);
  ok(cp(fx, ["new", ID, "--source", "idea:Customers cancel unpaid orders themselves"]));
  ok(cp(fx, ["gate", ID, "baseline"]), 10);
  ok(cp(fx, ["start", ID, "shape"]));
  skillShape(fx);
  ok(cp(fx, ["gate", ID, "shape"]), 10);
}

test("greenfield: idea → cp-shape → cp-prd → human prd approval → D1 passes on the approved hash; the PRD is draft until then and the next actor is cp-ticket", withFixture((fx) => {
  ideaShaped(fx);
  assert.match(run(fx).blocker.clearedBy, /cp start order-cancel prd/);
  assert.doesNotMatch(run(fx).blocker.clearedBy, /S08|not built/);
  ok(cp(fx, ["start", ID, "prd"]));
  assert.equal(run(fx).attempt.id, "prd-prd-a1");
  assert.equal(run(fx).attempt.details.mode, "baseline");
  skillPrd(fx, { prd: prdText() });
  const g = cp(fx, ["gate", ID, "prd"]);
  assert.equal(g.code, 10);
  assert.equal(run(fx).stage, "baseline");
  assert.equal(run(fx).blocker.code, "prd-not-approved");
  assert.equal(run(fx).blocker.owner, "approver");
  assert.match(g.out.next, /cp approve order-cancel prd/);
  assert.equal(run(fx).pins.prd, null, "no pin before the approval");
  assert.equal(events(fx).filter((e) => e.type === "PRD_WRITTEN").length, 1);
  // An unapproved draft cannot pass the baseline gate, whatever the operator says.
  assert.equal(cp(fx, ["gate", ID, "baseline"]).out.code, "prd-not-approved");
  const a = ok(cp(fx, ["approve", ID, "prd", "--approver", "Pat"]));
  assert.equal(run(fx).stage, "shaping");
  assert.equal(run(fx).status, "active");
  assert.equal(run(fx).pins.prd, prdHash(fx));
  assert.match(a.out.next, /cp start order-cancel ticket/, "after a completed shape at the baseline the next actor is cp-ticket");
  const rec = JSON.parse(readFileSync(join(fx.dir, "approvals/001-prd.json"), "utf8"));
  assert.equal(rec.subject, "prd");
  assert.deepEqual(rec.refs, [{ path: "context/foundation/prd.md", sha256: prdHash(fx) }]);
  const d1 = events(fx).find((e) => e.type === "GUARD_RESULT" && e.gate === "D1");
  assert.equal(d1.approval, "record");
  assert.match(readFileSync(PRD(fx), "utf8"), /^status: draft$/m, "the skill never promoted the status");
}));

test("prd gate: a PRD that breaks the locked schema is returned, not recorded (reviewed status, missing history, wrong sections, a prd-vN.md copy, no version bump)", withFixture((fx) => {
  ideaShaped(fx);
  const cases = [
    [prdText({ status: "reviewed" }), /status must be draft/],
    [prdText().replace(/history:\n.*\n/, ""), /history must list/],
    [prdText({ sections: ["Vision & Problem Statement", "User & Persona"] }), /## sections must be exactly/],
    [prdText({ context: "brownfield", sections: PRD_B.slice(0, 10) }), /## sections must be exactly/],
    [prdText({ version: 2 }), /is version 1/],
  ];
  let n = 0;
  for (const [text, re] of cases) {
    n += 1;
    ok(cp(fx, ["start", ID, "prd"]));
    skillPrd(fx, { attempt: n, prd: text });
    const g = cp(fx, ["gate", ID, "prd"]);
    assert.equal(g.code, 11, text.slice(0, 60));
    assert.equal(g.out.code, "prd-invalid");
    assert.match(g.out.reasons.join(), re);
    assert.equal(events(fx).filter((e) => e.type === "PRD_WRITTEN").length, 0);
    assert.equal(run(fx).blocker.code, "prd-missing", "the run keeps waiting for a PRD");
  }
  ok(cp(fx, ["start", ID, "prd"]));
  writeFileSync(join(fx.repo, "context/foundation/prd-v2.md"), "copy");
  skillPrd(fx, { attempt: 6, prd: prdText() });
  const g = cp(fx, ["gate", ID, "prd"]);
  assert.match(g.out.reasons.join(), /is a copy of the PRD/);
}));

test("greenfield: cp start prd needs completed shape notes for an idea; a baseline approval of anything but a waiting draft is out of order", withFixture((fx) => {
  noPrd(fx);
  ok(cp(fx, ["new", ID, "--source", "idea:x y z"]));
  const before = runBytes(fx);
  assert.equal(cp(fx, ["start", ID, "prd"]).out.code, "out-of-order", "the baseline gate has not run");
  assert.equal(runBytes(fx), before, "a rejected start leaves run.json byte-identical");
  ok(cp(fx, ["gate", ID, "baseline"]), 10);
  const b2 = runBytes(fx);
  const r = cp(fx, ["start", ID, "prd"]);
  assert.equal(r.code, 13);
  assert.match(r.out.message, /completed shape notes/);
  assert.equal(cp(fx, ["approve", ID, "prd", "--approver", "Pat"]).out.code, "out-of-order");
  assert.equal(runBytes(fx), b2);
}));

test("D1: a rejected PRD draft goes back to cp-prd; the rejected record never counts; an edit after the gate is accepted by the approver and recorded as edited", withFixture((fx) => {
  ideaShaped(fx);
  ok(cp(fx, ["start", ID, "prd"]));
  skillPrd(fx, { prd: prdText() });
  ok(cp(fx, ["gate", ID, "prd"]), 10);
  const rj = cp(fx, ["approve", ID, "prd", "--reject", "--approver", "Pat", "--note", "persona is too broad"]);
  assert.equal(rj.code, 11);
  assert.match(run(fx).blocker.clearedBy, /cp start order-cancel prd/);
  assert.equal(run(fx).stage, "baseline");
  assert.equal(cp(fx, ["gate", ID, "baseline"]).out.code, "prd-not-approved", "a rejected record is no approval");
  ok(cp(fx, ["start", ID, "prd"]));
  skillPrd(fx, { prd: prdText({ summary: "Initial PRD, narrower persona" }) });
  ok(cp(fx, ["gate", ID, "prd"]), 10);
  const h2 = prdHash(fx);
  // a byte changes after the gate accepted the draft; the approver may accept the edited bytes, recorded as edited.
  writeFileSync(PRD(fx), readFileSync(PRD(fx), "utf8") + "\n<!-- an edit after the gate -->\n");
  assert.notEqual(prdHash(fx), h2);
  ok(cp(fx, ["approve", ID, "prd", "--approver", "Pat"]));
  const rec = JSON.parse(readFileSync(join(fx.dir, "approvals/002-prd.json"), "utf8"));
  assert.equal(rec.decision, "approved");
  assert.equal(rec.edited, true, "recorded as edited");
  assert.equal(rec.gatedHash, h2, "the hash the gate accepted");
  assert.equal(rec.refs[0].sha256, prdHash(fx), "the approved bytes");
  assert.equal(run(fx).pins.prd, prdHash(fx));
}));

test("D1: a PRD that a cp-prd attempt wrote with status reviewed never approves itself, however the attempt ended; a human edit after it does (decision G1)", withFixture((fx) => {
  ideaShaped(fx);
  ok(cp(fx, ["start", ID, "prd"]));
  skillPrd(fx, { prd: prdText({ status: "reviewed" }) });
  assert.equal(cp(fx, ["gate", ID, "prd"]).out.code, "prd-invalid");
  const g = cp(fx, ["gate", ID, "baseline"]);
  assert.equal(g.code, 10, "the invalid write is not a hand-written PRD");
  assert.equal(g.out.code, "prd-not-approved");
  assert.match(run(fx).blocker.detail, /did not accept/);
  assert.equal(cp(fx, ["start", ID, "prd"]).code, 0, "cp-prd may write it again");
  // an attempt that never reached its gate: baseline refuses while it is open, and abandoning it still records the write
  skillPrd(fx, { prd: prdText({ status: "locked" }), status: "needs-input", questions: [] });
  rmSync(join(fx.dir, "handoffs/prd-a2.json"), { force: true });
  assert.equal(cp(fx, ["gate", ID, "baseline"]).out.code, "attempt-open");
  ok(cp(fx, ["resume", ID, "--abandon"]));
  assert.equal(cp(fx, ["gate", ID, "baseline"]).out.code, "prd-not-approved");
  // a status edit never approves once the harness wrote this PRD's lineage; only a record does.
  writeFileSync(PRD(fx), readFileSync(PRD(fx), "utf8").replace("status: locked", "status: reviewed"));
  assert.equal(cp(fx, ["gate", ID, "baseline"]).out.code, "prd-not-approved");
  // the approver cannot approve a PRD whose status was edited past draft; with the status back the record is accepted.
  assert.equal(cp(fx, ["approve", ID, "prd", "--approver", "Pat"]).out.code, "prd-invalid");
  writeFileSync(PRD(fx), readFileSync(PRD(fx), "utf8").replace("status: reviewed", "status: draft"));
  ok(cp(fx, ["approve", ID, "prd", "--approver", "Pat"]));
  assert.equal(events(fx).find((e) => e.gate === "D1").approval, "record");
}));

test("regression: a waiting cp-prd draft edited draft→reviewed does not pass D1", withFixture((fx) => {
  ideaShaped(fx);
  ok(cp(fx, ["start", ID, "prd"]));
  skillPrd(fx, { prd: prdText() });
  ok(cp(fx, ["gate", ID, "prd"]), 10);
  writeFileSync(PRD(fx), readFileSync(PRD(fx), "utf8").replace("status: draft", "status: reviewed"));
  const g = cp(fx, ["gate", ID, "baseline"]);
  assert.equal(g.code, 10);
  assert.equal(existsSync(join(fx.dir, "approvals")), false, "no approval record exists");
  assert.match(run(fx).blocker.clearedBy, /cp approve order-cancel prd/);
}));

test("regression: after change A's pair approval the PRD (v2, draft) passes D1 for change B with no hand edit, from the approval record; so does a frozen handoff*/prd.md copy; a different byte does not", withFixture((fx) => {
  toPrdChangeRequired(fx);
  ok(cp(fx, ["start", ID, "prd"]));
  revisePrd(fx);
  ok(cp(fx, ["gate", ID, "prd"]));
  ok(cp(fx, ["start", ID, "ticket"]));
  skillTicket(fx, { attempt: 2 });
  ok(cp(fx, ["gate", ID, "ticket"]));
  ok(cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]));
  assert.match(readFileSync(PRD(fx), "utf8"), /^status: draft$/m);
  // change B in the same repository
  ok(cp(fx, ["new", "second-change", "--source", "ticket:LIN-9"]));
  const g = ok(cp(fx, ["gate", "second-change", "baseline"]));
  const ev = readFileSync(join(fx.repo, "context/changes/second-change/events.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.gate === "D1");
  assert.equal(ev.approval, "record");
  assert.match(ev.record, /order-cancel\/approvals\/001-requirements\.json/);
  // one byte later: no record cites it, and the lineage was written by the harness, so G1 is off
  writeFileSync(PRD(fx), readFileSync(PRD(fx), "utf8").replace("status: draft", "status: reviewed"));
  ok(cp(fx, ["new", "third-change", "--source", "ticket:LIN-10"]));
  assert.equal(cp(fx, ["gate", "third-change", "baseline"]).code, 10);
}));

test("a cp-prd baseline write over an existing versioned PRD that this run did not write is a +1 revision; a draft this run wrote keeps its version", withFixture((fx) => {
  noPrd(fx);
  writeFileSync(PRD(fx), prdText({ version: 3, status: "draft", context: "brownfield" }));
  ok(cp(fx, ["new", ID, "--source", "ticket:LIN-123"]));
  assert.equal(cp(fx, ["gate", ID, "baseline"]).code, 10);
  ok(cp(fx, ["start", ID, "prd"]));
  assert.equal(run(fx).attempt.details.prdBefore.bump, true);
  skillPrd(fx, { prd: prdText({ version: 3, context: "brownfield" }) });
  assert.match(cp(fx, ["gate", ID, "prd"]).out.reasons.join(), /is version 4/);
  ok(cp(fx, ["start", ID, "prd"]));
  skillPrd(fx, { prd: prdText({ version: 4, versions: [1, 2, 3, 4], context: "brownfield" }) });
  assert.equal(cp(fx, ["gate", ID, "prd"]).code, 10);
  ok(cp(fx, ["start", ID, "prd"]));
  assert.equal(run(fx).attempt.details.prdBefore.bump, false, "this run's own draft keeps its version");
}));

test("D1: G1 still applies to a PRD the harness did not write; an approval record that cites an older hash is no approval", withFixture((fx) => {
  noPrd(fx);
  ok(cp(fx, ["new", ID, "--source", "ticket:LIN-123"]));
  // Hand-written PRD with status reviewed: decision G1.
  writeFileSync(PRD(fx), prdText({ status: "reviewed" }));
  ok(cp(fx, ["gate", ID, "baseline"]));
  assert.equal(events(fx).find((e) => e.gate === "D1").approval, "status");
  const fx2 = makeFixture({ prdStatus: "draft" });
  try {
    ok(cp(fx2, ["new", ID, "--source", "ticket:LIN-123"]));
    const g = cp(fx2, ["gate", ID, "baseline"]);
    assert.equal(g.code, 10);
    assert.equal(g.out.code, "prd-not-approved");
    assert.match(run(fx2).blocker.clearedBy, /status: reviewed\|locked/);
  } finally { fx2.cleanup(); }
}));

test("brownfield: a ticket source with no PRD goes to cp-prd; the questionnaire waits, a fresh attempt resumes after cp answer, then the draft is approved", withFixture((fx) => {
  noPrd(fx);
  ok(cp(fx, ["new", ID, "--source", "ticket:LIN-123"]));
  const g = ok(cp(fx, ["gate", ID, "baseline"]), 10);
  assert.match(g.out.next, /cp start order-cancel prd/);
  assert.equal(cp(fx, ["start", ID, "shape"]).out.code, "out-of-order");
  ok(cp(fx, ["start", ID, "prd"]));
  writeLedger(fx, [{ id: "Q-1" }]);
  skillPrd(fx, { status: "needs-input", questions: ["Q-1"] });
  const w = cp(fx, ["gate", ID, "prd"]);
  assert.equal(w.code, 10);
  assert.equal(run(fx).blocker.code, "question-open");
  assert.equal(run(fx).stage, "baseline");
  assert.match(w.out.next, /cp answer order-cancel Q-1/);
  assert.match(w.out.next, /cp start order-cancel prd/);
  assert.equal(cp(fx, ["start", ID, "prd"]).code, 13, "no new attempt while the blocking question is open");
  const a = ok(cp(fx, ["answer", ID, "Q-1", "--answer", "Customers", "--by", "Pat"]));
  assert.match(a.out.next, /^cp start order-cancel prd/, "after cp answer the same skill runs again");
  assert.equal(run(fx).status, "active");
  ok(cp(fx, ["start", ID, "prd"]));
  assert.equal(run(fx).attempt.id, "prd-prd-a2");
  skillPrd(fx, { attempt: 2, prd: prdText({ context: "brownfield" }) });
  ok(cp(fx, ["gate", ID, "prd"]), 10);
  assert.equal(run(fx).blocker.code, "prd-not-approved");
  ok(cp(fx, ["approve", ID, "prd", "--approver", "Pat"]));
  assert.equal(run(fx).stage, "shaping");
  assert.equal(ledger(fx).questions[0].answer, "Customers");
}));

test("cp-prd handoff rules: only cp-prd artifacts as outputs, only its blocker codes; needs-input must list an open blocking question", withFixture((fx) => {
  noPrd(fx);
  ok(cp(fx, ["new", ID, "--source", "ticket:LIN-123"]));
  ok(cp(fx, ["gate", ID, "baseline"]), 10);
  ok(cp(fx, ["start", ID, "prd"]));
  const h = skillPrd(fx, { prd: prdText() });
  mkdirSync(join(fx.dir, "requirements"), { recursive: true });
  writeFileSync(join(fx.dir, "requirements/ticket.md"), "# not cp-prd's\n");
  h.outputs.push({ path: "requirements/ticket.md", sha256: hashOf(fx, "requirements/ticket.md") });
  writeFileSync(join(fx.dir, "handoffs/prd-a1.json"), JSON.stringify(h));
  const r = cp(fx, ["gate", ID, "prd"]);
  assert.equal(r.code, 11);
  assert.match(r.out.reasons.join(), /not a cp-prd artifact/);
  skillPrd(fx, { prd: prdText(), blockers: [], status: "blocked" }); // blocked needs a blocker
  assert.equal(cp(fx, ["gate", ID, "prd"]).code, 11, "the first failed repair opens another pass");
  assert.equal(cp(fx, ["gate", ID, "prd"]).code, 12, "the second failed repair blocks the run");
  ok(cp(fx, ["resume", ID, "--clear"]));
  ok(cp(fx, ["start", ID, "prd"]));
  skillPrd(fx, { status: "blocked", blockers: [{ code: "made-up", detail: "x" }] });
  const r2 = cp(fx, ["gate", ID, "prd"]);
  assert.match(r2.out.reasons.join(), /is not one cp-prd writes/);
}));

test("brownfield: a blocked docs-missing handoff blocks the run; cp resume --clear then allows a new cp-prd attempt", withFixture((fx) => {
  noPrd(fx);
  ok(cp(fx, ["new", ID, "--source", "ticket:LIN-123"]));
  ok(cp(fx, ["gate", ID, "baseline"]), 10);
  ok(cp(fx, ["start", ID, "prd"]));
  skillPrd(fx, { status: "blocked", blockers: [{ code: "docs-missing", detail: "no README, no docs, no export" }] });
  assert.equal(cp(fx, ["gate", ID, "prd"]).code, 12);
  assert.equal(run(fx).blocker.code, "docs-missing");
  assert.equal(cp(fx, ["start", ID, "prd"]).code, 13);
  ok(cp(fx, ["resume", ID, "--clear"]));
  ok(cp(fx, ["start", ID, "prd"]));
}));

// ---------------------------------------------------------------- change revision and the pair approval

/** A run on an existing PRD (version 1, hand-written, locked): idea shaped against it with a requirement-change verdict, cp-ticket stopped. */
function toPrdChangeRequired(fx) {
  writeFileSync(PRD(fx), prdText({ status: "locked", context: "brownfield", version: 1 }));
  ok(cp(fx, ["new", ID, "--source", "idea:Customers cancel unpaid orders"]));
  ok(cp(fx, ["gate", ID, "baseline"]));
  ok(cp(fx, ["start", ID, "shape"]));
  skillShape(fx, { notes: "# Shape notes\n\n## PRD Impact\n\nrequirement-change: cancel becomes allowed.\n" });
  ok(cp(fx, ["gate", ID, "shape"]));
  ok(cp(fx, ["start", ID, "ticket"]));
  handoff(fx, { step: "ticket", skill: "cp-ticket", status: "blocked", blockers: [{ code: "prd-change-required", detail: "PRD Impact: requirement-change" }] });
  ok(cp(fx, ["gate", ID, "ticket"]), 12);
}

const ADR = { path: "discovery/adr/ADR-1-cancel-window.md", text: "# ADR-1\n" };
function revisePrd(fx, { adr, version = 2, change } = {}) {
  const from = run(fx).pins.prd;
  const adrs = adr ? [`context/changes/${ID}/${adr.path}`] : [];
  skillPrd(fx, {
    adr,
    prd: prdText({ status: "draft", context: "brownfield", version, versions: [1, 2].slice(0, version), adrs, summary: "Unpaid orders can be cancelled by the customer" }),
    change: change ?? prdChangeText({ from, toVersion: version, adrs: adr ? [adr.path] : [] }),
  });
}

test("change revision: prd-change-required → cp-prd revises in place and writes the delta, an ADR is linked → cp-ticket revises → ONE approval cites ticket and PRD hashes (and the delta) → both freeze", withFixture((fx) => {
  toPrdChangeRequired(fx);
  assert.match(run(fx).blocker.clearedBy, /cp start order-cancel prd/);
  const oldPrd = run(fx).pins.prd;
  assert.equal(cp(fx, ["start", ID, "ticket"]).code, 13, "cp-ticket cannot start while the PRD change is pending");
  ok(cp(fx, ["start", ID, "prd"]));
  assert.equal(run(fx).attempt.details.mode, "change");
  assert.equal(run(fx).attempt.details.prdBefore.version, 1);
  revisePrd(fx, { adr: ADR });
  const g = ok(cp(fx, ["gate", ID, "prd"]));
  assert.match(g.out.next, /cp start order-cancel ticket/);
  assert.equal(run(fx).stage, "requirements");
  assert.equal(run(fx).status, "active");
  assert.equal(run(fx).pins.prd, prdHash(fx));
  assert.notEqual(run(fx).pins.prd, oldPrd, "the pin moved to the new revision");
  const pw = events(fx).find((e) => e.type === "PRD_WRITTEN");
  assert.equal(pw.mode, "change");
  assert.equal(pw.from, oldPrd);
  assert.deepEqual(pw.adrs, [ADR.path]);
  assert.match(readFileSync(PRD(fx), "utf8"), /^version: 2$/m);
  assert.equal(existsSync(join(fx.repo, "context/foundation/prd-v2.md")), false, "never a prd-vN.md copy");

  // cp-ticket (a2) revises against the new PRD; D4 passes with the new pin.
  ok(cp(fx, ["start", ID, "ticket"]));
  skillTicket(fx, { attempt: 2 });
  ok(cp(fx, ["gate", ID, "ticket"]));
  assert.equal(run(fx).stage, "requirements-approval");
  const ticket = hashOf(fx, "requirements/ticket.md");
  const prdNow = prdHash(fx);
  const a = ok(cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]));
  const approvals = readdirSync(join(fx.dir, "approvals"));
  assert.deepEqual(approvals, ["001-requirements.json"], "one approval record for the pair");
  const rec = JSON.parse(readFileSync(join(fx.dir, "approvals/001-requirements.json"), "utf8"));
  assert.deepEqual(rec.refs.map((r) => [r.path, r.sha256]), [["requirements/ticket.md", ticket], ["context/foundation/prd.md", prdNow], ["discovery/prd-change.md", hashOf(fx, "discovery/prd-change.md")]]);
  assert.equal(run(fx).stage, "entry");
  const hj = JSON.parse(readFileSync(join(fx.dir, "handoff/handoff.json"), "utf8"));
  assert.equal(hj.requirements.sha256, ticket);
  assert.equal(hj.prd.sha256, prdNow);
  assert.equal(hashOf(fx, "handoff/prd.md"), prdNow, "both copies are frozen");
  assert.equal(hashOf(fx, "handoff/requirements.md"), ticket);
  assert.ok(events(fx).some((e) => e.type === "FROZEN" && e.prdChange));
  assert.match(a.out.next, /cp gate order-cancel entry/);
}));

test("pair approval voids on any later edit: PRD or ticket changed after the approval stops the plan (start and gate), and a re-approval re-freezes both as handoff-r2", withFixture((fx) => {
  toPrdChangeRequired(fx);
  ok(cp(fx, ["start", ID, "prd"]));
  revisePrd(fx);
  ok(cp(fx, ["gate", ID, "prd"]));
  ok(cp(fx, ["start", ID, "ticket"]));
  skillTicket(fx, { attempt: 2 });
  ok(cp(fx, ["gate", ID, "ticket"]));
  ok(cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]));
  ok(cp(fx, ["gate", ID, "entry"]));
  // one byte of the PRD
  const orig = readFileSync(PRD(fx), "utf8");
  writeFileSync(PRD(fx), orig + " ");
  let r = cp(fx, ["start", ID, "plan"]);
  assert.equal(r.code, 13);
  assert.equal(r.out.code, "stale-requirements");
  assert.match(r.out.message, /PRD/);
  // restore: the approval counts again
  writeFileSync(PRD(fx), orig);
  ok(cp(fx, ["start", ID, "plan"]));
  skillPlan(fx);
  // one byte of the ticket after the plan was started
  writeFileSync(join(fx.dir, "requirements/ticket.md"), readFileSync(join(fx.dir, "requirements/ticket.md"), "utf8") + "\n- extra\n");
  r = cp(fx, ["gate", ID, "plan"]);
  assert.equal(r.out.code, "stale-requirements");
  // PRD edited instead (ticket restored): the plan gate refuses too
  writeFileSync(join(fx.dir, "requirements/ticket.md"), readFileSync(join(fx.dir, "requirements/ticket.md"), "utf8").replace("\n- extra\n", ""));
  writeFileSync(PRD(fx), orig + "\nmore\n");
  r = cp(fx, ["gate", ID, "plan"]);
  assert.equal(r.out.code, "stale-requirements");
  assert.match(r.out.message, /PRD/);
  // the pair is re-approved (the open plan attempt is abandoned first): the ticket now cites the PRD on disk; handoff-r2 holds both, the plan must be redone
  ok(cp(fx, ["resume", ID, "--abandon"]));
  writeFileSync(join(fx.dir, "requirements/ticket.md"), readFileSync(join(fx.dir, "requirements/ticket.md"), "utf8").replace(run(fx).pins.prd, prdHash(fx)));
  const a = ok(cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]));
  assert.ok(existsSync(join(fx.dir, "handoff-r2/prd.md")));
  assert.equal(hashOf(fx, "handoff-r2/prd.md"), prdHash(fx));
  assert.equal(run(fx).pins.prd, prdHash(fx));
  assert.match(a.out.next, /cp start order-cancel plan/);
}));

test("pair approval: a PRD edited between the ticket gate (D4) and the approval returns the handoff gate; the ticket must be checked against it again; an approval of only one half never freezes", withFixture((fx) => {
  toPrdChangeRequired(fx);
  ok(cp(fx, ["start", ID, "prd"]));
  revisePrd(fx);
  ok(cp(fx, ["gate", ID, "prd"]));
  ok(cp(fx, ["start", ID, "ticket"]));
  skillTicket(fx, { attempt: 2 });
  ok(cp(fx, ["gate", ID, "ticket"]));
  writeFileSync(PRD(fx), readFileSync(PRD(fx), "utf8") + "\nlate edit\n");
  const r = cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]);
  assert.equal(r.code, 11);
  assert.equal(r.out.code, "handoff-invalid");
  assert.match(r.out.reasons.join(), /PRD changed after the ticket was checked/);
  assert.equal(existsSync(join(fx.dir, "handoff")), false, "nothing frozen");
  assert.equal(run(fx).stage, "requirements");
  // The ticket is checked again: its prd_revision names the PRD on disk. The run's PRD pin is stale: the PRD edit after the gate must be re-gated by cp-prd.
  const g = cp(fx, ["gate", ID, "ticket"]);
  assert.ok(g.code !== 0 || run(fx).stage !== "entry");
}));

test("a rejected pair after a change revision goes back to cp-prd from the pre-change pin; cp-ticket waits; the next approval cites both again", withFixture((fx) => {
  toPrdChangeRequired(fx);
  const pin = run(fx).pins.prd;
  ok(cp(fx, ["start", ID, "prd"]));
  revisePrd(fx);
  ok(cp(fx, ["gate", ID, "prd"]));
  ok(cp(fx, ["start", ID, "ticket"]));
  skillTicket(fx, { attempt: 2 });
  ok(cp(fx, ["gate", ID, "ticket"]));
  const rj = cp(fx, ["approve", ID, "requirements", "--reject", "--approver", "Pat", "--note", "AC-2 unclear"]);
  assert.equal(rj.code, 11);
  assert.match(rj.out.next, /cp start order-cancel prd/);
  assert.equal(run(fx).stage, "requirements");
  assert.equal(run(fx).pins.prd, pin, "the pin is back at the pre-change revision");
  assert.equal(cp(fx, ["start", ID, "ticket"]).out.code, "out-of-order", "the ticket waits for cp-prd");
  ok(cp(fx, ["start", ID, "prd"]));
  assert.equal(run(fx).attempt.details.mode, "change");
  assert.equal(run(fx).attempt.details.prdBefore.sha256, pin);
  assert.equal(run(fx).attempt.details.prdBefore.version, 1);
  revisePrd(fx, { change: prdChangeText({ from: pin, toVersion: 2, summary: "A new delta after the rejection." }) }); // the rejected delta's bytes are refused
  ok(cp(fx, ["gate", ID, "prd"]));
  ok(cp(fx, ["start", ID, "ticket"]));
  skillTicket(fx, { attempt: cur(fx), extraText: "\n## Notes\n\nclarified\n" });
  ok(cp(fx, ["gate", ID, "ticket"]));
  ok(cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]));
  const rec = JSON.parse(readFileSync(join(fx.dir, "approvals/002-requirements.json"), "utf8"));
  assert.equal(rec.refs.length, 3);
}));

test("prd-change.md is frozen into handoff/, pinned in handoff.json, and a later edit voids the approval like a PRD edit", withFixture((fx) => {
  toPrdChangeRequired(fx);
  ok(cp(fx, ["start", ID, "prd"]));
  revisePrd(fx);
  ok(cp(fx, ["gate", ID, "prd"]));
  ok(cp(fx, ["start", ID, "ticket"]));
  skillTicket(fx, { attempt: 2 });
  ok(cp(fx, ["gate", ID, "ticket"]));
  ok(cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]));
  const hj = JSON.parse(readFileSync(join(fx.dir, "handoff/handoff.json"), "utf8"));
  assert.equal(hj.prdChange.path, "handoff/prd-change.md");
  assert.equal(hj.prdChange.sha256, hashOf(fx, "discovery/prd-change.md"));
  assert.equal(hashOf(fx, "handoff/prd-change.md"), hj.prdChange.sha256);
  ok(cp(fx, ["gate", ID, "entry"]));
  const pc = join(fx.dir, "discovery/prd-change.md");
  const orig = readFileSync(pc, "utf8");
  writeFileSync(pc, orig + " ");
  const r = cp(fx, ["start", ID, "plan"]);
  assert.equal(r.out.code, "stale-requirements");
  writeFileSync(pc, orig);
  ok(cp(fx, ["start", ID, "plan"]));
}));

test("change gate: a revision without discovery/prd-change.md, with the wrong version bump, an unchanged PRD, a stale delta hash or notes edited after the shape gate is returned and the run stays blocked on prd-change-required", withFixture((fx) => {
  toPrdChangeRequired(fx);
  const from = run(fx).pins.prd;
  const cases = [
    ["no delta", { prd: prdText({ context: "brownfield", version: 2, versions: [1, 2] }), change: undefined }, /prd-change\.md does not exist/],
    ["wrong bump", { prd: prdText({ context: "brownfield", version: 3, versions: [1, 2, 3] }), change: prdChangeText({ from, toVersion: 3 }) }, /bumps the version by exactly one/],
    ["history dropped", { prd: prdText({ context: "brownfield", version: 2, versions: [2] }), change: prdChangeText({ from, toVersion: 2 }) }, /history entry for version 1 was removed|ok-or/],
    ["delta from a wrong hash", { prd: prdText({ context: "brownfield", version: 2, versions: [1, 2] }), change: prdChangeText({ from: "sha256:" + "1".repeat(64), toVersion: 2 }) }, /prd_from must be the pinned/],
    ["delta missing a section", { prd: prdText({ context: "brownfield", version: 2, versions: [1, 2] }), change: prdChangeText({ from, toVersion: 2, omit: ["Delta"] }) }, /missing ## Delta/],
    ["adr that does not exist", { prd: prdText({ context: "brownfield", version: 2, versions: [1, 2], adrs: [`context/changes/${ID}/discovery/adr/ADR-9-x.md`] }), change: prdChangeText({ from, toVersion: 2, adrs: ["discovery/adr/ADR-9-x.md"] }) }, /does not resolve/],
  ];
  let n = 0;
  for (const [name, args, re] of cases) {
    n += 1;
    ok(cp(fx, ["start", ID, "prd"]));
    if (name === "no delta") rmSync(join(fx.dir, "discovery/prd-change.md"), { force: true });
    skillPrd(fx, { ...args });
    const r = cp(fx, ["gate", ID, "prd"]);
    assert.equal(r.out.code, "prd-invalid", name);
    assert.match(r.out.reasons.join(), re, name);
    assert.equal(run(fx).blocker.code, "prd-change-required", name);
    assert.equal(run(fx).pins.prd, from, "the pin never moves on a refused revision");
    writeFileSync(PRD(fx), prdText({ status: "locked", context: "brownfield", version: 1 })); // back to the original bytes
  }
  // unchanged PRD
  ok(cp(fx, ["start", ID, "prd"]));
  skillPrd(fx, { prd: prdText({ status: "locked", context: "brownfield", version: 1 }), change: prdChangeText({ from, toVersion: 1 }) });
  assert.match(cp(fx, ["gate", ID, "prd"]).out.reasons.join(), /status must be draft/);
  ok(cp(fx, ["start", ID, "prd"]));
  skillPrd(fx, { prd: prdText({ status: "locked", context: "brownfield", version: 1 }).replace("status: locked", "status: draft"), change: prdChangeText({ from, toVersion: 1 }) });
  assert.match(cp(fx, ["gate", ID, "prd"]).out.reasons.join(), /unchanged|bumps the version/);
  // notes edited after the D2 gate
  writeFileSync(join(fx.dir, "discovery/shape-notes.md"), readFileSync(join(fx.dir, "discovery/shape-notes.md"), "utf8") + "\nedited\n");
  ok(cp(fx, ["start", ID, "prd"]));
  revisePrd(fx, {});
  assert.match(cp(fx, ["gate", ID, "prd"]).out.reasons.join(), /changed after the shape gate/);
}));

test("change: a refused attempt leaves a changed PRD on disk; the next attempt still starts from the pinned revision (version 1), so the bump is version 2 again, not 3", withFixture((fx) => {
  toPrdChangeRequired(fx);
  const pin = run(fx).pins.prd;
  ok(cp(fx, ["start", ID, "prd"]));
  skillPrd(fx, { prd: prdText({ status: "reviewed", context: "brownfield", version: 2, versions: [1, 2] }), change: prdChangeText({ from: pin, toVersion: 2 }) });
  assert.equal(cp(fx, ["gate", ID, "prd"]).out.code, "prd-invalid");
  assert.notEqual(prdHash(fx), pin, "the refused revision is still on disk");
  ok(cp(fx, ["start", ID, "prd"]));
  const before = run(fx).attempt.details.prdBefore;
  assert.equal(before.sha256, pin, "the attempt starts from the pinned revision, not the file on disk");
  assert.equal(before.version, 1);
  assert.equal(before.fromEvents, true);
  revisePrd(fx, {});
  ok(cp(fx, ["gate", ID, "prd"]));
  assert.equal(run(fx).pins.prd, prdHash(fx));
  const pw = events(fx).filter((e) => e.type === "PRD_WRITTEN").pop();
  assert.equal(pw.from, pin);
  assert.deepEqual(pw.prd.historyVersions, [1, 2]);
}));

test("change: a cp-prd shaping-required stop in change mode returns the run to shaping; a no-prd-change blocker blocks", withFixture((fx) => {
  toPrdChangeRequired(fx);
  ok(cp(fx, ["start", ID, "prd"]));
  skillPrd(fx, { status: "blocked", blockers: [{ code: "shaping-required", detail: "notes changed" }] });
  ok(cp(fx, ["gate", ID, "prd"]), 11);
  assert.equal(run(fx).stage, "shaping");
  assert.equal(run(fx).status, "active");
  assert.match(cp(fx, ["status", ID]).out.next, /cp start order-cancel shape/);
}));

test("change: questions during a PRD change keep the run on cp-prd (needs-input → answer → cp start prd), and ticket and prd stay in order", withFixture((fx) => {
  toPrdChangeRequired(fx);
  ok(cp(fx, ["start", ID, "prd"]));
  writeLedger(fx, [{ id: "Q-1" }]);
  skillPrd(fx, { status: "needs-input", questions: ["Q-1"] });
  ok(cp(fx, ["gate", ID, "prd"]), 10);
  assert.equal(run(fx).blocker.code, "question-open");
  const a = ok(cp(fx, ["answer", ID, "Q-1", "--answer", "yes", "--by", "Pat"]));
  assert.match(a.out.next, /^cp start order-cancel prd/);
  ok(cp(fx, ["start", ID, "prd"]));
  revisePrd(fx, {});
  ok(cp(fx, ["gate", ID, "prd"]));
  ok(cp(fx, ["start", ID, "ticket"]));
}));

// ---------------------------------------------------------------- publication reconcile (§8 rule 2)

test("§8 rule: an approval interrupted mid-freeze is reconciled by hash: cp approve and cp resume adopt the half that is applied and complete the rest; other bytes at a destination are ambiguous", withFixture((fx) => {
  toPrdChangeRequired(fx);
  ok(cp(fx, ["start", ID, "prd"]));
  revisePrd(fx);
  ok(cp(fx, ["gate", ID, "prd"]));
  ok(cp(fx, ["start", ID, "ticket"]));
  skillTicket(fx, { attempt: 2 });
  ok(cp(fx, ["gate", ID, "ticket"]));
  const crash = cp(fx, ["approve", ID, "requirements", "--approver", "Pat"], { CP_CRASH_AT: "freeze-after-requirements" });
  assert.equal(crash.code, 99);
  assert.ok(existsSync(join(fx.dir, "handoff/requirements.md")), "the ticket copy is applied");
  assert.equal(existsSync(join(fx.dir, "handoff/prd.md")), false, "the PRD copy is not");
  assert.equal(existsSync(join(fx.dir, "handoff/handoff.json")), false);
  assert.equal(run(fx).stage, "requirements-approval");
  const r = ok(cp(fx, ["resume", ID]));
  assert.equal(run(fx).stage, "entry");
  assert.equal(hashOf(fx, "handoff/prd.md"), prdHash(fx));
  assert.ok(existsSync(join(fx.dir, "handoff/handoff.json")));
  assert.equal(readdirSync(join(fx.dir, "approvals")).length, 1, "the recorded approval was adopted, not repeated");
  const rec = events(fx).filter((e) => e.type === "RECONCILED");
  assert.ok(rec.some((e) => e.what === "freeze" && e.adopted.includes("handoff/requirements.md")));
}));

test("§8 rule: re-running cp approve after the crash adopts the same record (no second approval)", withFixture((fx) => {
  toPlanning(fx);
  // fresh run on the default fixture: ticket gate then crash mid-freeze on the first approval
  rmSync(fx.dir, { recursive: true, force: true });
  ok(cp(fx, ["new", ID, "--source", "ticket:LIN-123"]));
  ok(cp(fx, ["gate", ID, "baseline"]));
  ok(cp(fx, ["start", ID, "ticket"]));
  skillTicket(fx);
  ok(cp(fx, ["gate", ID, "ticket"]));
  assert.equal(cp(fx, ["approve", ID, "requirements", "--approver", "Pat"], { CP_CRASH_AT: "freeze-after-prd" }).code, 99);
  assert.ok(existsSync(join(fx.dir, "handoff/prd.md")));
  ok(cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]));
  assert.equal(readdirSync(join(fx.dir, "approvals")).length, 1);
  assert.equal(run(fx).stage, "entry");
}));

test("§8 rule: a freeze destination that holds other bytes than the approved ones blocks as ambiguous; nothing is overwritten", withFixture((fx) => {
  ok(cp(fx, ["new", ID, "--source", "ticket:LIN-123"]));
  ok(cp(fx, ["gate", ID, "baseline"]));
  ok(cp(fx, ["start", ID, "ticket"]));
  skillTicket(fx);
  ok(cp(fx, ["gate", ID, "ticket"]));
  mkdirSync(join(fx.dir, "handoff"), { recursive: true });
  writeFileSync(join(fx.dir, "handoff/requirements.md"), "someone else's bytes\n");
  const r = cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]);
  assert.equal(r.code, 12);
  assert.equal(r.out.code, "reconcile-ambiguous");
  assert.equal(readFileSync(join(fx.dir, "handoff/requirements.md"), "utf8"), "someone else's bytes\n");
}));

// ---------------------------------------------------------------- retiring work after implementation

const cur = (fx) => run(fx).attempt.number;

/** Drive a run to a published PR (pr-checks), then back to discovery through a repair that needs a replan and a planning product decision. */
function publishedThenReturned(fx, { publish = true, acs, beforeReturn } = {}) {
  if (publish) toPrChecks(fx, acs ? { acs } : {}); else {
    toPlanning(fx);
    ok(cp(fx, ["start", ID, "plan"])); skillPlan(fx); ok(cp(fx, ["gate", ID, "plan"]));
    ok(cp(fx, ["start", ID, "plan-review"])); skillPlanReview(fx); ok(cp(fx, ["gate", ID, "plan-review"]));
    ok(cp(fx, ["approve", ID, "plan", "--approver", "Pat"]));
    ok(cp(fx, ["start", ID, "implement", "P1"])); skillImplement(fx, "P1"); ok(cp(fx, ["gate", ID, "implement"]));
    ok(cp(fx, ["start", ID, "implement", "P2"]));
    handoff(fx, { step: "P2", skill: "cp-implement", inputs: ["plan.md"], status: "blocked", blockers: [{ code: "needs-replan", detail: "x" }] });
    ok(cp(fx, ["gate", ID, "implement"]), 11);
    return toDiscovery(fx);
  }
  if (beforeReturn) beforeReturn();
  ok(cp(fx, ["start", ID, "impl-review"]));
  skillImplReview(fx, { blocking: true });
  assert.equal(cp(fx, ["gate", ID, "impl-review"]).code, 11);
  ok(cp(fx, ["start", ID, "implement"]));
  handoff(fx, { step: "R1", skill: "cp-implement", inputs: ["plan.md"], status: "blocked", blockers: [{ code: "needs-replan", detail: "x" }] });
  assert.equal(cp(fx, ["gate", ID, "implement"]).code, 11);
  return toDiscovery(fx);
}
function toDiscovery(fx) {
  ok(cp(fx, ["start", ID, "plan"]));
  skillPlan(fx, { attempt: cur(fx), handoff: { status: "blocked", blockers: [{ code: "product-decision", detail: "refund policy undecided" }] } });
  ok(cp(fx, ["gate", ID, "plan"]), 11);
  assert.equal(run(fx).stage, "shaping");
  ok(cp(fx, ["start", ID, "shape"]));
  ok(cp(fx, ["answer", ID, "Q-1", "--answer", "no refunds", "--by", "Pat"]));
  skillShape(fx);
  ok(cp(fx, ["gate", ID, "shape"]));
  ok(cp(fx, ["start", ID, "ticket"]));
  skillTicket(fx, { attempt: cur(fx), extraText: "\n## Notes\n\nNo refunds (Q-1).\n" });
  ok(cp(fx, ["gate", ID, "ticket"]));
}
const branches = (fx) => execFileSync("git", ["branch", "--list", "--format=%(refname:short)"], { cwd: fx.repo, encoding: "utf8" }).split("\n").filter(Boolean);

test("with a PR: retire records WORKTREE_RETIRED citing the old head, moves checkpoint, publication, CI, review and QA records to history, keeps the PR number, and the next publish updates the same PR (lease on the old head)", withFixture((fx) => {
  publishedThenReturned(fx);
  const old = run(fx);
  const oldHead = old.pr.headSha;
  const prNumber = old.pr.number;
  assert.ok(prNumber && oldHead);
  assert.equal(fake(fx).prs.length, 1);
  assert.ok(existsSync(join(fx.dir, "evidence/publication.json")));
  assert.ok(existsSync(join(fx.dir, `reviews/impl-review-${oldHead.slice(0, 7)}.md`)));
  const wtPath = old.worktree.path;
  setFake(fx, { prs: fake(fx).prs.map((p) => ({ ...p, state: "closed" })) });
  const r = ok(cp(fx, ["retire", ID, "--reason", "requirements changed after the PR", "--by", "Pat"]));
  assert.match(r.out.reasons.join("\n"), /WARNING: PR #\d+ is closed, not open/, "retire warns about a PR that is not open");
  setFake(fx, { prs: fake(fx).prs.map((p) => ({ ...p, state: "open" })) });
  const ev = events(fx);
  const rt = ev.filter((e) => e.type === "WORKTREE_RETIRED");
  assert.equal(rt.length, 1);
  assert.equal(rt[0].prNumber, prNumber);
  assert.match(rt[0].head, /^[0-9a-f]{40}$/);
  assert.ok(rt[0].publishedHeads.includes(oldHead));
  assert.ok(ev.findIndex((e) => e.type === "WORKTREE_RETIRE_INTENDED") < ev.findIndex((e) => e.type === "WORKTREE_RETIRED"), "intent before action (§8 rule 1)");
  assert.equal(existsSync(wtPath), false);
  assert.ok(branches(fx).includes(`cp-retired/${ID}-r1`), "the old commits stay reachable");
  assert.equal(branches(fx).includes(`cp/${ID}`), false, "the branch name is retired");
  const hist = join(fx.dir, "evidence/history-r1");
  assert.ok(existsSync(join(hist, "publication.json")));
  assert.ok(existsSync(join(hist, "checkpoints/P1.json")));
  assert.ok(readdirSync(hist).some((f) => /^local-check-.*\.json$/.test(f)));
  assert.ok(existsSync(join(hist, `reviews/impl-review-${oldHead.slice(0, 7)}.md`)));
  assert.ok(existsSync(join(hist, "plan.md")));
  assert.ok(existsSync(join(hist, "handoffs/P1-a1.json")));
  assert.equal(existsSync(join(fx.dir, "evidence/publication.json")), false);
  assert.equal(existsSync(join(fx.dir, "plan.md")), false);
  const now = run(fx);
  assert.equal(now.worktree.path, null);
  assert.equal(now.pr.number, prNumber, "the PR is kept");
  assert.equal(now.pr.headSha, null);
  assert.match(r.out.reasons.join(), new RegExp(`PR #${prNumber} is kept`));

  // Second retire: nothing to do, state unchanged.
  const b = runBytes(fx);
  const again = cp(fx, ["retire", ID]);
  assert.equal(again.code, 13);
  assert.equal(again.out.code, "nothing-to-retire");
  assert.equal(runBytes(fx), b);

  // Approve → freeze handoff-r2 → entry creates a new worktree → plan → … → publish updates PR #<n> and replaces the old remote head.
  ok(cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]));
  assert.ok(existsSync(join(fx.dir, "handoff-r2/handoff.json")));
  ok(cp(fx, ["gate", ID, "entry"]));
  ok(cp(fx, ["start", ID, "plan"])); skillPlan(fx, { attempt: cur(fx) }); ok(cp(fx, ["gate", ID, "plan"]));
  ok(cp(fx, ["start", ID, "plan-review"])); skillPlanReview(fx, { k: 3, attempt: cur(fx) }); ok(cp(fx, ["gate", ID, "plan-review"]));
  ok(cp(fx, ["approve", ID, "plan", "--approver", "Pat"]));
  for (const n of [1, 2]) { ok(cp(fx, ["start", ID, "implement", `P${n}`])); skillImplement(fx, `P${n}`, { attempt: cur(fx) }); ok(cp(fx, ["gate", ID, "implement"])); }
  ok(cp(fx, ["verify", ID]));
  // The PR was closed on the host while the work was retired: publish does not re-create it, it blocks as ambiguous (§8 rule 4).
  setFake(fx, { prs: fake(fx).prs.map((p) => ({ ...p, state: "closed" })) });
  const remoteBefore = fake(fx).branches[`cp/${ID}`];
  const closed = cp(fx, ["publish", ID]);
  assert.equal(closed.code, 12);
  assert.equal(closed.out.code, "pr-not-open", "stop before any push");
  assert.equal(fake(fx).branches[`cp/${ID}`], remoteBefore, "the remote branch was not touched");
  assert.equal(fake(fx).calls.filter((c) => c.op === "push" && c.args.replace).length, 0, "no lease push was attempted");
  assert.equal(fake(fx).prs.length, 1, "still no second PR");
  setFake(fx, { prs: fake(fx).prs.map((p) => ({ ...p, state: "open" })) });
  ok(cp(fx, ["resume", ID, "--clear"]));
  ok(cp(fx, ["publish", ID]));
  assert.equal(fake(fx).prs.length, 1, "no second PR (§8 rule 4)");
  assert.equal(run(fx).pr.number, prNumber);
  assert.notEqual(run(fx).pr.headSha, oldHead);
  assert.equal(fake(fx).branches[`cp/${ID}`], run(fx).pr.headSha);
  const push = fake(fx).calls.filter((c) => c.op === "push").pop();
  assert.equal(push.args.replace, oldHead, "the push replaced exactly the head that was retired");
  assert.equal(fake(fx).branches[`cp-retired/${ID}-r1`], oldHead, "the retired head is kept on the remote as a branch");
  const pushes = fake(fx).calls.filter((c) => c.op === "push");
  assert.ok(pushes.findIndex((c) => c.args.branch === `cp-retired/${ID}-r1`) < pushes.findIndex((c) => c.args.replace), "kept before it is replaced");
  assert.match(fake(fx).prs[0].body, /Retired revision 1: work at `[0-9a-f]{7}` was replaced by `[0-9a-f]{7}`/, "the PR body notes the retirement");
}));

test("with a running QA environment: retire stops the app, removes the QA worktree and moves the QA environment record to history", withFixture(async (fx) => {
  let envPid = null;
  try {
    publishedThenReturned(fx, { acs: { "AC-1": "automated", "AC-2": "manual", "AC-3": "ui-qa" }, beforeReturn: () => {
      ok(cp(fx, ["qa-env", ID, "up"]));
      envPid = JSON.parse(readFileSync(join(fx.dir, `evidence/qa-env-${run(fx).pr.headSha.slice(0, 7)}.json`), "utf8")).pid;
      assert.ok(existsSync(join(fx.repo, "..", "worktrees", `${ID}-qa`)), "the QA worktree exists");
      process.kill(envPid, 0);
    } });
    ok(cp(fx, ["retire", ID]));
    assert.throws(() => process.kill(envPid, 0), /ESRCH/, "the QA app was stopped");
    assert.equal(existsSync(join(fx.repo, "..", "worktrees", `${ID}-qa`)), false, "the QA worktree is gone");
    assert.ok(readdirSync(join(fx.dir, "evidence/history-r1")).some((f) => /^qa-env-.*\.json$/.test(f)));
    assert.ok(events(fx).some((e) => e.type === "QA_ENV_RECORDED" && e.action === "down" && e.why === "worktree retired"));
  } finally {
    try { if (envPid) process.kill(-envPid, "SIGTERM"); } catch {}
  }
}));

/** After a published PR was retired and the work redone up to a verified head: the state in which cp publish must decide about the old remote head. */
function retiredAndVerified(fx) {
  publishedThenReturned(fx);
  const oldHead = run(fx).pr.headSha;
  ok(cp(fx, ["retire", ID]));
  ok(cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]));
  ok(cp(fx, ["gate", ID, "entry"]));
  ok(cp(fx, ["start", ID, "plan"])); skillPlan(fx, { attempt: cur(fx) }); ok(cp(fx, ["gate", ID, "plan"]));
  ok(cp(fx, ["start", ID, "plan-review"])); skillPlanReview(fx, { k: 3, attempt: cur(fx) }); ok(cp(fx, ["gate", ID, "plan-review"]));
  ok(cp(fx, ["approve", ID, "plan", "--approver", "Pat"]));
  for (const n of [1, 2]) { ok(cp(fx, ["start", ID, "implement", `P${n}`])); skillImplement(fx, `P${n}`, { attempt: cur(fx) }); ok(cp(fx, ["gate", ID, "implement"])); }
  ok(cp(fx, ["verify", ID]));
  return oldHead;
}
const pushCalls = (fx) => fake(fx).calls.filter((c) => c.op === "push");

test("a recorded PR that is closed with its branch deleted, or merged with its branch auto-deleted, gets nothing pushed; the merged message does not say reopen", withFixture((fx) => {
  retiredAndVerified(fx);
  const f0 = fake(fx);
  const n0 = pushCalls(fx).length;
  const branches = { ...f0.branches };
  delete branches[`cp/${ID}`];
  setFake(fx, { branches, prs: f0.prs.map((p) => ({ ...p, state: "closed" })) });
  let r = cp(fx, ["publish", ID]);
  assert.equal(r.code, 12);
  assert.equal(r.out.code, "pr-not-open");
  assert.equal(pushCalls(fx).length, n0, "nothing was pushed (closed, branch deleted)");
  assert.equal(fake(fx).branches[`cp/${ID}`], undefined, "the branch was not recreated");
  assert.match(run(fx).blocker.clearedBy, /reopen PR/);
  setFake(fx, { prs: fake(fx).prs.map((p) => ({ ...p, state: "merged" })) });
  ok(cp(fx, ["resume", ID, "--clear"]));
  r = cp(fx, ["publish", ID]);
  assert.equal(r.out.code, "pr-not-open");
  assert.equal(pushCalls(fx).length, n0);
  assert.doesNotMatch(run(fx).blocker.clearedBy, /reopen/i);
  assert.match(run(fx).blocker.clearedBy, /was merged/);
}));

test("a remote cp-retired/<id>-r<k> at another sha blocks with retired-branch-conflict before any push; at the same sha it is a no-op", withFixture((fx) => {
  const oldHead = retiredAndVerified(fx);
  const name = `cp-retired/${ID}-r1`;
  setFake(fx, { branches: { ...fake(fx).branches, [name]: "f".repeat(40) } });
  const n0 = pushCalls(fx).length;
  const r = cp(fx, ["publish", ID]);
  assert.equal(r.code, 12);
  assert.equal(r.out.code, "retired-branch-conflict");
  assert.match(run(fx).blocker.clearedBy, /delete or rename the remote branch/);
  assert.equal(pushCalls(fx).length, n0, "no push at all");
  setFake(fx, { branches: { ...fake(fx).branches, [name]: oldHead } });
  ok(cp(fx, ["resume", ID, "--clear"]));
  ok(cp(fx, ["publish", ID]));
  assert.equal(pushCalls(fx).filter((c) => c.args.branch === name).length, 0, "same sha: no push of the retired branch");
  assert.equal(fake(fx).branches[name], oldHead);
}));

test("an approval counts for D1 only inside a genuine change folder (schema-valid run.json for that change, APPROVAL_RECORDED event); forged JSON approves nothing", withFixture((fx) => {
  ideaShaped(fx);
  ok(cp(fx, ["start", ID, "prd"]));
  skillPrd(fx, { prd: prdText() });
  ok(cp(fx, ["gate", ID, "prd"]), 10);
  const forged = { schemaVersion: 1, changeId: "zz-forged", seq: 1, subject: "prd", decision: "approved", approver: "x", refs: [{ path: "context/foundation/prd.md", sha256: prdHash(fx) }], note: null, at: "2026-11-27T00:00:00Z", source: "cp approve" };
  mkdirSync(join(fx.repo, "context/changes/zz-forged/approvals"), { recursive: true });
  writeFileSync(join(fx.repo, "context/changes/zz-forged/run.json"), "{}");
  writeFileSync(join(fx.repo, "context/changes/zz-forged/approvals/001-prd.json"), JSON.stringify(forged));
  assert.equal(cp(fx, ["gate", ID, "baseline"]).out.code, "prd-not-approved");
  // the run's own approvals/ with no APPROVAL_RECORDED event
  mkdirSync(join(fx.dir, "approvals"), { recursive: true });
  writeFileSync(join(fx.dir, "approvals/001-prd.json"), JSON.stringify({ ...forged, changeId: ID }));
  assert.equal(cp(fx, ["gate", ID, "baseline"]).out.code, "prd-not-approved");
  rmSync(join(fx.dir, "approvals"), { recursive: true });
  ok(cp(fx, ["approve", ID, "prd", "--approver", "Pat"]));
}));

test("cp approve prd refuses bytes that do not pass the PRD schema check, and the unaccepted-write hint no longer suggests a status edit", withFixture((fx) => {
  ideaShaped(fx);
  ok(cp(fx, ["start", ID, "prd"]));
  skillPrd(fx, { prd: prdText({ status: "reviewed" }) });
  assert.equal(cp(fx, ["gate", ID, "prd"]).out.code, "prd-invalid");
  const g = cp(fx, ["gate", ID, "baseline"]);
  assert.doesNotMatch(run(fx).blocker.clearedBy, /status: reviewed/);
  assert.match(run(fx).blocker.clearedBy, /cp approve order-cancel prd/);
  writeFileSync(PRD(fx), "# not a PRD\n");
  const before = runBytes(fx);
  const r = cp(fx, ["approve", ID, "prd", "--approver", "Pat"]);
  assert.equal(r.code, 13);
  assert.equal(r.out.code, "prd-invalid");
  assert.equal(runBytes(fx), before);
  assert.equal(existsSync(join(fx.dir, "approvals")), false);
}));

// ---------------------------------------------------------------- a pending PRD change has exits

test("cp-prd hands off no-prd-change, the run is cleared, and cp start ticket works", withFixture((fx) => {
  toPrdChangeRequired(fx);
  ok(cp(fx, ["start", ID, "prd"]));
  skillPrd(fx, { status: "blocked", blockers: [{ code: "no-prd-change", detail: "the notes say none" }] });
  assert.equal(cp(fx, ["gate", ID, "prd"]).code, 12);
  assert.match(run(fx).blocker.clearedBy, /cp resume order-cancel --clear, then cp start order-cancel ticket/);
  ok(cp(fx, ["resume", ID, "--clear"]));
  ok(cp(fx, ["start", ID, "ticket"]));
}));

test("the notes are flipped to none by hand, cp-ticket routes back to cp-shape, the re-shape passes D2, and the ticket can start", withFixture((fx) => {
  toPrdChangeRequired(fx);
  ok(cp(fx, ["resume", ID, "--clear"]));
  assert.equal(cp(fx, ["start", ID, "ticket"]).out.code, "out-of-order", "unchanged notes: the ticket still waits for cp-prd");
  const np = join(fx.dir, "discovery/shape-notes.md");
  writeFileSync(np, readFileSync(np, "utf8").replace("requirement-change: cancel becomes allowed.", "none: the PRD already covers it."));
  ok(cp(fx, ["start", ID, "ticket"]));
  handoff(fx, { step: "ticket", attempt: cur(fx), skill: "cp-ticket", status: "blocked", blockers: [{ code: "shaping-required", detail: "notes changed after the shape gate" }] });
  ok(cp(fx, ["gate", ID, "ticket"]), 11);
  assert.equal(run(fx).stage, "shaping");
  ok(cp(fx, ["start", ID, "shape"]));
  skillShape(fx, { attempt: cur(fx), notes: readFileSync(np, "utf8") });
  ok(cp(fx, ["gate", ID, "shape"]));
  assert.equal(run(fx).stage, "requirements");
  ok(cp(fx, ["start", ID, "ticket"]));
}));

test("the pair is rejected and the pre-change PRD bytes are restored: the ticket can start", withFixture((fx) => {
  toPrdChangeRequired(fx);
  const v1 = readFileSync(PRD(fx), "utf8");
  ok(cp(fx, ["start", ID, "prd"]));
  revisePrd(fx);
  ok(cp(fx, ["gate", ID, "prd"]));
  ok(cp(fx, ["start", ID, "ticket"]));
  skillTicket(fx, { attempt: cur(fx) });
  ok(cp(fx, ["gate", ID, "ticket"]));
  ok(cp(fx, ["approve", ID, "requirements", "--reject", "--approver", "Pat"]), 11);
  assert.equal(cp(fx, ["start", ID, "ticket"]).out.code, "out-of-order");
  writeFileSync(PRD(fx), v1);
  ok(cp(fx, ["start", ID, "ticket"]));
}));

test("after a pair rejection the rejected delta is moved aside; a revision without a new delta cannot pass the prd gate", withFixture((fx) => {
  toPrdChangeRequired(fx);
  ok(cp(fx, ["start", ID, "prd"]));
  revisePrd(fx);
  ok(cp(fx, ["gate", ID, "prd"]));
  ok(cp(fx, ["start", ID, "ticket"]));
  skillTicket(fx, { attempt: cur(fx) });
  ok(cp(fx, ["gate", ID, "ticket"]));
  const delta = hashOf(fx, "discovery/prd-change.md");
  ok(cp(fx, ["approve", ID, "requirements", "--reject", "--approver", "Pat"]), 11);
  assert.equal(existsSync(join(fx.dir, "discovery/prd-change.md")), false);
  assert.ok(readdirSync(join(fx.dir, "discovery")).some((f) => f.startsWith("prd-change.rejected-")));
  ok(cp(fx, ["start", ID, "prd"]));
  const from = run(fx).pins.prd;
  skillPrd(fx, { prd: prdText({ status: "draft", context: "brownfield", version: 2, versions: [1, 2], summary: "A different v2" }) });
  assert.match(cp(fx, ["gate", ID, "prd"]).out.reasons.join(), /prd-change\.md does not exist/);
  assert.equal(from, run(fx).pins.prd);
  assert.ok(delta);
}));

test("without a PR: retire works with only checkpoints (no publication); the next publish creates the PR", withFixture((fx) => {
  publishedThenReturned(fx, { publish: false });
  assert.equal(run(fx).pr.number, null);
  ok(cp(fx, ["retire", ID]));
  assert.equal(run(fx).pr.number, null);
  assert.ok(existsSync(join(fx.dir, "evidence/history-r1/checkpoints/P1.json")));
  assert.ok(events(fx).some((e) => e.type === "WORKTREE_RETIRED" && e.prNumber === null));
}));

test("guards: retire is rejected outside a return to discovery, with the kill switch on, with a dirty worktree, and while an attempt is open; nothing changes", withFixture((fx) => {
  publishedThenReturned(fx, { publish: false });
  ok(cp(fx, ["disable", ID, "--reason", "t"]));
  assert.equal(cp(fx, ["retire", ID]).out.code, "kill-switch");
  ok(cp(fx, ["enable", ID]));
  const wtPath = run(fx).worktree.path;
  writeFileSync(join(wtPath, "scratch.txt"), "uncommitted");
  const b = runBytes(fx);
  const r = cp(fx, ["retire", ID]);
  assert.equal(r.code, 13);
  assert.equal(r.out.code, "worktree-dirty");
  assert.equal(runBytes(fx), b);
  assert.ok(existsSync(wtPath), "nothing was removed");
  rmSync(join(wtPath, "scratch.txt"));
  ok(cp(fx, ["retire", ID]));
}));

test("guard: retire is rejected while the run is in planning (not a return to discovery); state is byte-identical", withFixture((fx) => {
  toPlanning(fx);
  const b0 = runBytes(fx);
  assert.equal(cp(fx, ["retire", ID]).out.code, "out-of-order");
  assert.equal(runBytes(fx), b0);
}));

test("recovery: a retire that crashed after removing the worktree is completed by cp resume; the event is written once", withFixture((fx) => {
  publishedThenReturned(fx, { publish: false });
  const crash = cp(fx, ["retire", ID], { CP_CRASH_AT: "retire-after-worktree" });
  assert.equal(crash.code, 99);
  assert.equal(run(fx).attempt.kind, "retire");
  assert.equal(run(fx).attempt.finishedAt, null);
  assert.equal(events(fx).filter((e) => e.type === "WORKTREE_RETIRED").length, 0);
  assert.equal(cp(fx, ["start", ID, "ticket"]).code, 13, "an open retire attempt blocks other starts");
  ok(cp(fx, ["resume", ID]));
  assert.equal(events(fx).filter((e) => e.type === "WORKTREE_RETIRED").length, 1);
  assert.equal(run(fx).worktree.path, null);
  assert.ok(branches(fx).includes(`cp-retired/${ID}-r1`));
}));

test("legacy: a run that was frozen again without retiring (older runner behaviour) blocks at the entry gate with retire-required, not reconcile-ambiguous; cp retire clears the block and the gate passes", withFixture((fx) => {
  publishedThenReturned(fx, { publish: false });
  // Rebuild what an older runner left behind: the approval and the freeze happened with the old worktree still recorded.
  const wtPath = run(fx).worktree.path;
  const saved = JSON.parse(readFileSync(join(fx.dir, "run.json"), "utf8"));
  ok(cp(fx, ["retire", ID]));
  ok(cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]));
  assert.equal(run(fx).stage, "entry");
  // put the old worktree and the checkpoint record back as the legacy run had them
  execFileSync("git", ["worktree", "add", "-q", "-b", `cp/${ID}`, wtPath, saved.worktree.lastCheckpoint], { cwd: fx.repo });
  const cur2 = JSON.parse(readFileSync(join(fx.dir, "run.json"), "utf8"));
  cur2.worktree = saved.worktree;
  writeFileSync(join(fx.dir, "run.json"), JSON.stringify(cur2, null, 2) + "\n");
  const g = cp(fx, ["gate", ID, "entry"]);
  assert.equal(g.code, 12);
  assert.equal(g.out.code, "retire-required");
  assert.match(run(fx).blocker.clearedBy, /cp retire order-cancel/);
  ok(cp(fx, ["retire", ID]));
  assert.equal(run(fx).status, "active", "retire clears its own blocker");
  ok(cp(fx, ["gate", ID, "entry"]));
  assert.equal(run(fx).stage, "planning");
}));

test("validatePrdText: unit cases", () => {
  const base = { mode: "baseline", before: null, exists: () => true, foundationFiles: [] };
  assert.deepEqual(validatePrdText(prdText(), base).errors, []);
  assert.match(validatePrdText(prdText().replace("status: draft", "status: locked"), base).errors.join(), /status must be draft/);
  assert.match(validatePrdText("no frontmatter", base).errors.join(), /frontmatter/);
  assert.match(validatePrdText(prdText({ versions: [1, 1] }), base).errors.join(), /must increase/);
  assert.match(validatePrdText(prdText({ adrs: ["context/x.md"] }), { ...base, exists: () => false }).errors.join(), /does not resolve/);
  const change = { mode: "change", before: { version: 1, sha256: "x", contextType: "greenfield", historyVersions: [1] }, exists: () => true, foundationFiles: [] };
  assert.match(validatePrdText(prdText({ version: 3, versions: [1, 3] }), change).errors.join(), /exactly one/);
  assert.deepEqual(validatePrdText(prdText({ version: 2 }), change).errors, []);
  assert.match(validatePrdText(prdText({ version: 2, context: "brownfield" }), change).errors.join(), /context_type changed/);
  for (const n of ["prd-v2.md", "prd-V2.md", "prd.v2.md", "prd-2.md", "prd_v2.md", "prd-v2.markdown", "prd (copy).md", "PRD.md", "old-prd.md", "copy of prd.md"]) {
    assert.match(validatePrdText(prdText(), { ...base, foundationFiles: [n] }).errors.join(), /is a copy of the PRD/, `foundation copy: ${n}`);
  }
  assert.deepEqual(validatePrdText(prdText(), { ...base, foundationFiles: ["prd.md", "roadmap.md", "lessons.md", "tech-stack.md", "sprdsheet.md", "approved-notes.md"] }).errors, []);
});
