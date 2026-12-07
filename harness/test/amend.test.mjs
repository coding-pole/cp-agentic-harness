// Plan amendments approved in place (Shared Contracts §6.1, §5 I2, D-10 phase 2; AS-33..AS-37).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  makeFixture, cp, run, events, fake, ok, ID, toPrChecks, skillPlanReview, skillImplement, skillImplReview, ciGreen, handoff, hashOf,
} from "./helpers.mjs";

function withFixture(fn, opts) {
  return async () => {
    const fx = makeFixture(opts);
    try { await fn(fx); } finally { fx.cleanup(); }
  };
}
const ACS3 = { "AC-1": "automated", "AC-2": "manual", "AC-3": "automated" };
const read = (fx, rel) => readFileSync(join(fx.dir, rel), "utf8");
const readJ = (fx, rel) => JSON.parse(read(fx, rel));
const feedback = (fx, r = 1) => readJ(fx, `feedback/rev-${r}.json`);
const statuses = (fx, r = 1) => Object.fromEntries(feedback(fx, r).items.map((i) => [i.id, i.status]));
const RULE_OLD = "Add cancel.";
const RULE_NEW = "Add cancel. Days without a workout are left out of the load, so a new user sees a cold-start state.";
const AC3_OLD = "criterion AC-3";
const AC3_NEW = "criterion AC-3 (a user with under a week of history sees the cold-start state)";

function itemsFile(fx, items) {
  const p = join(fx.base, "items.json");
  writeFileSync(p, JSON.stringify(items));
  return p;
}
const TWO = [
  { title: "Threshold off by one", detail: "ratio == 1.5 is rejected", location: "src/orders/cancel.js:1" },
  { title: "Days without a workout count as zero load", detail: "a new user is flagged as overloaded" },
];

function toReady(fx, opts = {}) {
  toPrChecks(fx, { acs: ACS3, ...opts });
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ci", ID]));
  ok(cp(fx, ["start", ID, "impl-review"]));
  skillImplReview(fx);
  ok(cp(fx, ["gate", ID, "impl-review"]));
  ok(cp(fx, ["qa", ID, "--manual", "--ac", "AC-2", "--result", "pass", "--by", "Pat"]));
  assert.equal(cp(fx, ["ready", ID]).out.code, "ci-pending-final");
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ready", ID]));
  assert.equal(run(fx).stage, "ready-for-human-approval");
}

/** cp revise on a ready PR with two items; R1 fixes the first and defers the second. Leaves the run waiting on the product question. */
function toAmendmentQuestion(fx) {
  toReady(fx);
  ok(cp(fx, ["revise", ID, "--by", "Pat", "--reason", "late code review", "--source", "code-review", "--items", itemsFile(fx, TWO)]));
  ok(cp(fx, ["start", ID, "implement"]));
  skillImplement(fx, "R1", {
    files: { "src/orders/fix1.js": "// fix 1\n" },
    extra: { mode: "fix-feedback", feedbackOutcomes: [
      { item: "FB1.1", outcome: "fixed", detail: "fixed" },
      { item: "FB1.2", outcome: "deferred", cites: "plan.md ## Overview: days without a workout count as zero load", detail: "the plan states the rule" },
    ] },
  });
  return cp(fx, ["gate", ID, "implement"]);
}

function answerQuestion(fx) {
  const d = cp(fx, ["decision", ID]).out.decision;
  assert.equal(d.kind, "answer");
  ok(cp(fx, ["decide", ID, "--key", d.key, "--response", "answer", "--text", "Show a cold-start state under a week of history.", "--by", "Pat"]));
}

/** What cp-plan's amend mode writes: plan.md edits, amendments/A<n>.json and .md, optionally .requirements.md, and the handoff. */
function skillAmend(fx, { n = 1, attempt = 2, planEdit, acs = true, affected = ["P2"], newPhases = [], scopeAdded = [], rules, reqEdit, items, summary = "Cold start", extraRule = null } = {}) {
  const r = run(fx);
  const base = readFileSync(join(fx.dir, `amendments/A${n}.base-plan.md`), "utf8");
  let plan = read(fx, "plan.md");
  let reqRel = null;
  if (acs) {
    const baseReq = read(fx, `${r.handoffRevision > 1 ? `handoff-r${r.handoffRevision}` : "handoff"}/requirements.md`);
    let amended = baseReq.replace(AC3_OLD, AC3_NEW).replace("\ndependencies: []\n---", `\ndependencies: []\namended-by: A${n}\n---`);
    if (reqEdit) amended = reqEdit(amended);
    reqRel = `amendments/A${n}.requirements.md`;
    writeFileSync(join(fx.dir, reqRel), amended);
    const hash = hashOf(fx, reqRel);
    plan = plan.replace(/requirements_sha256: "[^"]+"/, `requirements_sha256: "${hash}"`);
  }
  plan = plan.replace(RULE_OLD, RULE_NEW);
  plan = plan.replace("## Phase 2: Step 2\n\nSkill: implement\n", "## Phase 2: Step 2\n\nSkill: implement\n\nCold start: a user with little history gets the cold-start state, not an overload flag.\n");
  if (planEdit) plan = planEdit(plan);
  writeFileSync(join(fx.dir, "plan.md"), plan);
  const decl = {
    schemaVersion: 1, changeId: ID, amendment: n, items: items || r.amendment.items, basePlan: r.amendment.basePlan, baseRequirements: r.amendment.baseRequirements, summary,
    rules: rules || [{ item: (items || r.amendment.items)[0], location: "## Overview", old: RULE_OLD, new: RULE_NEW }, ...(extraRule ? [extraRule] : [])],
    acs: acs ? [{ ac: "AC-3", before: AC3_OLD, after: AC3_NEW }] : [],
    affectedPhases: affected, newPhases, scope: { added: scopeAdded }, requirements: reqRel,
  };
  writeFileSync(join(fx.dir, `amendments/A${n}.json`), JSON.stringify(decl, null, 2));
  writeFileSync(join(fx.dir, `amendments/A${n}.md`), `# Amendment A${n}\n\n${summary}\n\n- old: ${RULE_OLD}\n- new: ${RULE_NEW}\n`);
  assert.ok(base.includes(RULE_OLD));
  const hd = r.handoffRevision > 1 ? `handoff-r${r.handoffRevision}` : "handoff";
  handoff(fx, {
    step: "plan", attempt, skill: "cp-plan", inputs: [`${hd}/requirements.md`],
    outputs: ["plan.md", "plan-brief.md", `amendments/A${n}.json`, `amendments/A${n}.md`, ...(reqRel ? [reqRel] : [])],
  });
}

/** From the answered question to the proposed amendment (I2 passed). */
function toProposal(fx, opts = {}) {
  ok(cp(fx, ["start", ID, "plan", "--amend"]));
  skillAmend(fx, opts);
  return cp(fx, ["gate", ID, "plan"]);
}

function fixAmended(fx, step, ids) {
  ok(cp(fx, ["start", ID, "implement"]));
  skillImplement(fx, step, { files: { [`src/orders/${step}.js`]: `// ${step}\n` }, extra: { mode: "fix-feedback", feedbackOutcomes: ids.map((item) => ({ item, outcome: "fixed", detail: "fixed" })) } });
  return cp(fx, ["gate", ID, "implement"]);
}

test("AS-33: PR #1 bug 2 in full: one fix proceeds, the deferred rule is amended in place, checkpoints carry, same PR, ready again", withFixture((fx) => {
  const g = toAmendmentQuestion(fx);
  // R1 is checkpointed (fixed code is committed) and the deferred item opens an amendment right after the checkpoint.
  assert.equal(g.code, 11, JSON.stringify(g.out));
  assert.equal(g.out.code, "amendment-needed");
  assert.match(g.out.next, /cp answer/);
  assert.match(g.out.next, /cp start .* plan --amend/);
  let r = run(fx);
  assert.equal(r.stage, "planning");
  assert.equal(r.status, "waiting");
  assert.equal(r.blocker.code, "question-open");
  assert.deepEqual(r.amendment, { n: 1, status: "drafting", items: ["FB1.2"], basePlan: r.pins.plan, baseRequirements: r.pins.requirements, returnTo: "verifying" });
  assert.deepEqual(statuses(fx), { "FB1.1": "fixed", "FB1.2": "deferred" });
  assert.ok(existsSync(join(fx.dir, "evidence/checkpoints/R1.json")), "the fix is checkpointed");
  assert.ok(existsSync(join(fx.dir, "amendments/A1.base-plan.md")));
  // 2b: the product question is a blocking ledger question owned by the human, asked at once.
  const q = readJ(fx, "discovery/questions.json").questions;
  assert.equal(q.length, 1);
  assert.deepEqual([q[0].blocking, q[0].status, q[0].owner], [true, "open", "approver"]);
  assert.match(q[0].text, /FB1\.2/);
  assert.equal(feedback(fx).items[1].questionId, q[0].id);
  assert.equal(cp(fx, ["start", ID, "plan", "--amend"]).code, 13, "not before the answer");
  const pinBefore = r.pins.plan, reqBefore = r.pins.requirements;
  answerQuestion(fx);
  assert.equal(run(fx).status, "active");
  assert.equal(cp(fx, ["start", ID, "plan"]).out.code, "amendment-pending", "a plain plan start would redo the whole plan");
  assert.equal(cp(fx, ["status", ID]).out.run.amendment.status, "drafting");
  // cp-plan amend mode: AC-3 changes, P2's text changes.
  const p = toProposal(fx);
  assert.equal(p.code, 0, JSON.stringify(p.out));
  r = run(fx);
  assert.equal(r.amendment.status, "proposed");
  assert.equal(r.stage, "plan-approval");
  assert.equal(r.pins.plan, pinBefore, "pins stay until the approval");
  assert.equal(r.pins.requirements, reqBefore);
  assert.equal(cp(fx, ["approve", ID, "plan", "--approver", "Pat"]).out.code, "out-of-order");
  // The decision shows old and new rules, the changed ACs and the plan diff, and cites the exact hashes.
  const d = cp(fx, ["decision", ID]).out.decision;
  assert.equal(d.kind, "approval");
  assert.equal(d.subject, "amendment");
  assert.equal(d.amendment.rules[0].old, RULE_OLD);
  assert.equal(d.amendment.rules[0].new, RULE_NEW);
  assert.deepEqual(d.amendment.acs.map((a) => [a.ac, a.before, a.after]), [["AC-3", AC3_OLD, AC3_NEW]]);
  assert.match(d.amendment.diff, /\+ .*cold-start/);
  assert.match(d.amendment.diff, /^## Overview/m);
  assert.deepEqual(d.refs.map((x) => x.path), ["amendments/A1.base-plan.md", "plan.md", "amendments/A1.json", "amendments/A1.requirements.md"]);
  assert.equal(d.refs[0].sha256, pinBefore, "old plan hash");
  assert.equal(d.refs[1].sha256, hashOf(fx, "plan.md"), "new plan hash");
  assert.equal(d.refs[2].sha256, hashOf(fx, "amendments/A1.json"));
  assert.equal(d.refs[3].sha256, hashOf(fx, "amendments/A1.requirements.md"), "new requirements hash");
  const dec = ok(cp(fx, ["decide", ID, "--key", d.key, "--response", "approve", "--by", "Pat"]));
  assert.equal(dec.out.code, "amendment-applied", JSON.stringify(dec.out));
  r = run(fx);
  // Approved: plan and requirements re-pinned, snapshot frozen without a retire, checkpoints carried, R step open for the item.
  assert.equal(r.pins.plan, hashOf(fx, "plan.md"));
  assert.equal(r.pins.requirements, hashOf(fx, "amendments/A1.requirements.md"));
  assert.equal(r.handoffRevision, 2);
  assert.equal(hashOf(fx, "handoff-r2/requirements.md"), r.pins.requirements);
  assert.match(read(fx, "handoff-r2/requirements.md"), /amended-by: A1/);
  assert.equal(readJ(fx, "handoff-r2/handoff.json").amendedBy, "A1");
  assert.equal(hashOf(fx, "requirements/ticket.md"), r.pins.requirements, "the ticket follows the snapshot");
  assert.ok(existsSync(join(fx.dir, "handoff/requirements.md")), "the first snapshot stays as history");
  assert.equal(r.amendment, null);
  assert.equal(r.stage, "implementing");
  assert.deepEqual(r.repair, { kind: "feedback", n: 2, step: "R2", mode: "fix-feedback", reason: "amendment A1 approved: FB1.2 can now be fixed", evidence: ["feedback/rev-2.json", "amendments/A1.json"], revision: 2 });
  for (const s of ["P1", "P2"]) {
    const cpRec = readJ(fx, `evidence/checkpoints/${s}.json`);
    assert.ok(cpRec.carried.some((c) => c.planHash === r.pins.plan), `${s} carried`);
  }
  assert.deepEqual(events(fx).filter((e) => e.type === "CHECKPOINT_CARRIED").map((e) => e.step).sort(), ["P1", "P2"]);
  assert.ok(events(fx).some((e) => e.type === "AMENDMENT_APPLIED" && e.n === 1));
  assert.equal(statuses(fx)["FB1.2"], "amended");
  assert.deepEqual(statuses(fx, 2), { "FB2.1": "open" });
  assert.equal(feedback(fx, 2).source, "amendment");
  assert.equal(feedback(fx, 2).items[0].from, "FB1.2");
  assert.equal(r.budgets.reviewRepairs.used, 0);
  assert.equal(readJ(fx, "approvals/003-amendment.json").subject, "amendment");
  // R2 fixes it, then the ordinary route: verify, publish to the same PR, fresh review against the new snapshot, ready.
  ok(fixAmended(fx, "R2", ["FB2.1"]));
  assert.deepEqual(statuses(fx, 2), { "FB2.1": "fixed" });
  ok(cp(fx, ["verify", ID]));
  ok(cp(fx, ["publish", ID]));
  assert.equal(fake(fx).prs.length, 1, "same PR");
  assert.equal(fake(fx).calls.filter((c) => c.op === "createPr").length, 1);
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ci", ID]));
  ok(cp(fx, ["qa", ID, "--manual", "--ac", "AC-2", "--result", "pass", "--by", "Pat"]));
  let gaps = cp(fx, ["ready", ID]);
  assert.equal(gaps.out.code, "evidence-missing");
  assert.match(gaps.out.reasons.join("\n"), /implementation review of the current code tree/);
  ok(cp(fx, ["start", ID, "impl-review"]));
  skillImplReview(fx, { attempt: 2, feedback: [{ id: "FB1.1", status: "verified" }, { id: "FB2.1", status: "verified" }] });
  const rv = readFileSync(join(fx.dir, `reviews/impl-review-${run(fx).pr.headSha.slice(0, 7)}.md`), "utf8");
  assert.ok(rv.includes(`**Snapshot**: ${run(fx).pins.requirements}`), "the review is against the amended snapshot");
  ok(cp(fx, ["gate", ID, "impl-review"]));
  assert.equal(cp(fx, ["ready", ID]).out.code, "ci-pending-final");
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ready", ID]));
  assert.equal(run(fx).stage, "ready-for-human-approval");
  assert.equal(fake(fx).prs[0].isDraft, false);
  assert.match(fake(fx).prs[0].body, /FB1\.2 Days without a workout count as zero load: amended/);
}));

test("AS-34: an amendment that changes Exclusions, or removes a checkpointed phase, is refused and the full replan route applies", withFixture((fx) => {
  toAmendmentQuestion(fx);
  answerQuestion(fx);
  // Exclusions live in the requirements the amendment may not touch.
  ok(cp(fx, ["start", ID, "plan", "--amend"]));
  skillAmend(fx, { reqEdit: (t) => t.replace("- Refund processing.", "- Refund processing, now including partial refunds.") });
  let g = cp(fx, ["gate", ID, "plan"]);
  assert.equal(g.code, 11);
  assert.equal(g.out.code, "amendment-refused", JSON.stringify(g.out));
  assert.match(g.out.reasons.join("\n"), /change ## Exclusions/);
  let r = run(fx);
  assert.equal(r.amendment, null);
  assert.equal(r.pins.plan, null, "the full route: the plan pin is gone");
  assert.equal(r.stage, "planning");
  assert.deepEqual(statuses(fx), { "FB1.1": "fixed", "FB1.2": "deferred" }, "the item stays a readiness gap");
  assert.ok(events(fx).some((e) => e.type === "AMENDMENT_REFUSED"));
  assert.equal(cp(fx, ["start", ID, "plan"]).code, 0, "a plain plan start is the full route now");
}));

test("AS-34: removing a checkpointed phase, undeclared section changes and research are refused", withFixture((fx) => {
  toAmendmentQuestion(fx);
  answerQuestion(fx);
  ok(cp(fx, ["start", ID, "plan", "--amend"]));
  skillAmend(fx, { acs: false, affected: [], planEdit: (t) => t.replace(/## Phase 2: Step 2[\s\S]*?---\n\n/, "").replace(/### Phase 2: Step 2[\s\S]*$/, "") });
  const g = cp(fx, ["gate", ID, "plan"]);
  assert.equal(g.out.code, "amendment-refused");
  assert.match(g.out.reasons.join("\n"), /P2 has a checkpoint and the amended plan removes it/);
  assert.equal(run(fx).amendment, null);
}));

test("AS-34: a section changed beyond the declaration is refused", withFixture((fx) => {
  toAmendmentQuestion(fx);
  answerQuestion(fx);
  ok(cp(fx, ["start", ID, "plan", "--amend"]));
  skillAmend(fx, { planEdit: (t) => t.replace("- none\n", "- docs/new-rule.md\n") });
  const g = cp(fx, ["gate", ID, "plan"]);
  assert.equal(g.out.code, "amendment-refused");
  assert.match(g.out.reasons.join("\n"), /sections changed beyond the declaration: ## References/);
}));

test("a declaration whose old rule is not quoted from the plan is returned for another draft, not refused", withFixture((fx) => {
  toAmendmentQuestion(fx);
  answerQuestion(fx);
  ok(cp(fx, ["start", ID, "plan", "--amend"]));
  skillAmend(fx, { rules: [{ location: "## Overview", old: "A rule the plan never states.", new: RULE_NEW }] });
  const g = cp(fx, ["gate", ID, "plan"]);
  assert.equal(g.code, 11);
  assert.equal(g.out.code, "amendment-invalid");
  assert.match(g.out.reasons.join("\n"), /old is not quoted/);
  assert.equal(run(fx).amendment.status, "drafting");
  assert.match(g.out.next, /plan --amend/);
}));

test("cp-plan reporting needs-replan falls back to the full route", withFixture((fx) => {
  toAmendmentQuestion(fx);
  answerQuestion(fx);
  ok(cp(fx, ["start", ID, "plan", "--amend"]));
  handoff(fx, { step: "plan", attempt: 2, skill: "cp-plan", inputs: ["handoff/requirements.md"], status: "blocked", blockers: [{ code: "needs-replan", detail: "the rule runs through three phases" }] });
  const g = cp(fx, ["gate", ID, "plan"]);
  assert.equal(g.out.code, "amendment-refused");
  assert.equal(run(fx).amendment, null);
  assert.equal(run(fx).pins.plan, null);
}));

test("AS-35: a rejected amendment keeps the item deferred and readiness waiting; --drop clears it and returns the run", withFixture((fx) => {
  toReady(fx);
  // An agent-started revision whose only item is deferred: the run goes back to pr-checks if the item is dropped.
  ok(cp(fx, ["revise", ID, "--by", "agent", "--reason", "code review found a rule problem", "--items", itemsFile(fx, TWO.slice(1))]));
  ok(cp(fx, ["start", ID, "implement"]));
  skillImplement(fx, "R1", { files: {}, flip: false, changedFiles: [], extra: { mode: "fix-feedback", feedbackOutcomes: [{ item: "FB1.1", outcome: "deferred", cites: "plan.md ## Overview", detail: "needs a product rule" }] } });
  assert.equal(cp(fx, ["gate", ID, "implement"]).out.code, "amendment-needed");
  assert.equal(run(fx).amendment.returnTo, "pr-checks");
  answerQuestion(fx);
  assert.equal(toProposal(fx, { items: ["FB1.1"] }).code, 0);
  const d = cp(fx, ["decision", ID]).out.decision;
  const rej = cp(fx, ["decide", ID, "--key", d.key, "--response", "reject", "--by", "Pat", "--text", "the cold-start copy is wrong"]);
  assert.equal(rej.out.code, "amendment-rejected", JSON.stringify(rej.out));
  assert.match(rej.out.next, /plan --amend/);
  assert.match(rej.out.next, /--drop FB1\.1/);
  let r = run(fx);
  assert.equal(r.stage, "planning");
  assert.equal(r.status, "active");
  assert.equal(r.amendment.status, "drafting");
  assert.equal(r.amendment.rejections, 1);
  assert.equal(statuses(fx)["FB1.1"], "deferred");
  assert.ok(r.pins.plan);
  assert.equal(readJ(fx, "approvals/003-amendment.json").decision, "rejected");
  // A human drops the item: the amendment is cancelled, the question withdrawn, the run is back where it came from.
  assert.equal(cp(fx, ["revise", ID, "--drop", "FB1.1", "--by", "agent", "--reason", "x"]).out.code, "human-only");
  const dr = ok(cp(fx, ["revise", ID, "--drop", "FB1.1", "--by", "Pat", "--reason", "the plan's rule stands"]));
  assert.match(dr.out.reasons.join(), /amendment A1 cancelled/);
  r = run(fx);
  assert.equal(r.amendment, null);
  assert.equal(r.stage, "pr-checks");
  assert.equal(r.status, "active");
  assert.equal(statuses(fx)["FB1.1"], "dropped");
  assert.equal(readJ(fx, "discovery/questions.json").questions[0].status, "resolved");
  assert.ok(events(fx).some((e) => e.type === "AMENDMENT_CANCELLED"));
}));

test("AS-36: new phases and new scope globs: the new phase runs first, then the R step; unchanged phases carry, an amended one carries explicitly", withFixture((fx) => {
  toAmendmentQuestion(fx);
  answerQuestion(fx);
  const phase3 = "## Phase 3: Step 3\n\nSkill: implement\n\n### Success Criteria:\n\n#### Automated Verification:\n\n- Tests pass for step 3\n\n---\n\n";
  const g = toProposal(fx, {
    newPhases: ["P3"], scopeAdded: ["lib/**"],
    planEdit: (t) => t.replace("## References", `${phase3}## References`).replace(/\s*$/, "\n\n### Phase 3: Step 3\n\n#### Automated\n\n- [ ] 3.1 Tests pass for step 3\n").replace('allowed: ["src/orders/**", "tests/**"]', 'allowed: ["src/orders/**", "tests/**", "lib/**"]'),
  });
  assert.equal(g.code, 0, JSON.stringify(g.out));
  const d = cp(fx, ["decision", ID]).out.decision;
  assert.deepEqual(d.amendment.newPhases, ["P3"]);
  assert.deepEqual(d.amendment.scopeAdded, ["lib/**"]);
  const a = ok(cp(fx, ["decide", ID, "--key", d.key, "--response", "approve", "--by", "Pat"]));
  assert.match(a.out.next, /cp start .* implement P3/);
  let r = run(fx);
  assert.equal(r.stage, "implementing");
  assert.equal(r.currentStep, "P3");
  assert.equal(r.repair, null, "the R step waits for the new phase");
  assert.equal(r.amendment.status, "repair-pending");
  assert.equal(cp(fx, ["revise", ID, "--drop", "FB2.1", "--by", "Pat", "--reason", "x"]).out.code, "item-in-repair");
  assert.ok(readJ(fx, "evidence/checkpoints/P2.json").carried.some((c) => c.planHash === r.pins.plan), "the amended P2 carries explicitly");
  assert.equal(readJ(fx, "evidence/checkpoints/P1.json").carried.length, 1);
  ok(cp(fx, ["start", ID, "implement", "P3"]));
  skillImplement(fx, "P3");
  const g3 = ok(cp(fx, ["gate", ID, "implement"]));
  r = run(fx);
  assert.equal(r.stage, "implementing");
  assert.equal(r.amendment, null);
  assert.equal(r.repair.step, "R2");
  assert.equal(r.repair.revision, 2);
  assert.match(g3.out.next, /cp start .* implement.*R2/);
  ok(fixAmended(fx, "R2", ["FB2.1"]));
  assert.equal(run(fx).stage, "verifying");
}));

test("AS-37: a crash after the amendment approval is recorded and before the freeze: cp resume adopts it by its recorded hashes", withFixture((fx) => {
  toAmendmentQuestion(fx);
  answerQuestion(fx);
  assert.equal(toProposal(fx).code, 0);
  const crashed = cp(fx, ["approve", ID, "amendment", "--approver", "Pat"], { CP_CRASH_AT: "amend-after-approval-record" });
  assert.equal(crashed.code, 99);
  let r = run(fx);
  assert.equal(r.amendment.status, "proposed");
  assert.equal(r.handoffRevision, 1, "nothing frozen yet");
  assert.ok(existsSync(join(fx.dir, "approvals/003-amendment.json")));
  assert.equal(events(fx).filter((e) => e.type === "APPROVAL_RECORDED" && e.subject === "amendment").length, 1);
  const res = ok(cp(fx, ["resume", ID]));
  assert.equal(res.out.code, "amendment-applied", JSON.stringify(res.out));
  r = run(fx);
  assert.equal(r.handoffRevision, 2);
  assert.equal(r.pins.plan, hashOf(fx, "plan.md"));
  assert.equal(r.repair.step, "R2");
  assert.equal(events(fx).filter((e) => e.type === "APPROVAL_RECORDED" && e.subject === "amendment").length, 1, "no second approval record");
  assert.ok(events(fx).some((e) => e.type === "RECONCILED" && e.what === "amendment approval"));
  // A crash after the freeze and before the pins is finished the same way, without freezing twice.
}));

test("AS-37: a crash after the amended snapshot is frozen: cp resume completes the pins and carries the checkpoints", withFixture((fx) => {
  toAmendmentQuestion(fx);
  answerQuestion(fx);
  assert.equal(toProposal(fx).code, 0);
  assert.equal(cp(fx, ["approve", ID, "amendment", "--approver", "Pat"], { CP_CRASH_AT: "amend-after-freeze" }).code, 99);
  assert.equal(run(fx).handoffRevision, 2, "the freeze was saved");
  const res = ok(cp(fx, ["resume", ID]));
  assert.equal(res.out.code, "amendment-applied", JSON.stringify(res.out));
  assert.equal(events(fx).filter((e) => e.type === "FROZEN" && e.amendedBy === "A1").length, 1, "frozen once");
  assert.equal(run(fx).pins.plan, hashOf(fx, "plan.md"));
  assert.ok(readJ(fx, "evidence/checkpoints/P1.json").carried.length >= 1);
}));

test("amendments.review: fresh routes the amendment through cp-plan-review before the approval", withFixture((fx) => {
  toAmendmentQuestion(fx);
  const pinnedReview = run(fx).pins.planReview;
  answerQuestion(fx);
  const g = toProposal(fx);
  assert.equal(g.code, 0, JSON.stringify(g.out));
  let r = run(fx);
  assert.equal(r.stage, "plan-review", "the profile asks for a fresh review");
  assert.match(g.out.next, /plan-review/);
  assert.equal(cp(fx, ["approve", ID, "amendment", "--approver", "Pat"]).out.code, "out-of-order");
  ok(cp(fx, ["start", ID, "plan-review"]));
  skillPlanReview(fx, { k: 2, attempt: 2 });
  const rv = cp(fx, ["gate", ID, "plan-review"]);
  assert.equal(rv.code, 0, JSON.stringify(rv.out));
  r = run(fx);
  assert.equal(r.stage, "plan-approval");
  assert.equal(r.amendment.proposed.review.path, "reviews/plan-review-r2.md");
  assert.deepEqual(r.pins.planReview, pinnedReview, "the pinned plan review is untouched");
  const d = cp(fx, ["decision", ID]).out.decision;
  assert.equal(d.subject, "amendment");
  assert.equal(d.amendment.review.path, "reviews/plan-review-r2.md");
  assert.ok(d.refs.some((x) => x.path === "reviews/plan-review-r2.md"));
  const a = ok(cp(fx, ["decide", ID, "--key", d.key, "--response", "approve", "--by", "Pat"]));
  assert.equal(a.out.code, "amendment-applied");
  assert.equal(run(fx).pins.plan, hashOf(fx, "plan.md"));
}, { profile: { amendmentsReview: "fresh" } }));

test("a plan edited after the amendment passed I2 makes the approval stale: back to drafting, nothing recorded", withFixture((fx) => {
  toAmendmentQuestion(fx);
  answerQuestion(fx);
  assert.equal(toProposal(fx).code, 0);
  const d = cp(fx, ["decision", ID]).out.decision;
  writeFileSync(join(fx.dir, "plan.md"), read(fx, "plan.md").replace("Cold start:", "Cold start (edited):"));
  const r = cp(fx, ["decide", ID, "--key", d.key, "--response", "approve", "--by", "Pat"]);
  assert.equal(r.code, 13);
  assert.equal(r.out.code, "decision-stale");
  assert.equal(run(fx).amendment.status, "drafting");
  assert.equal(run(fx).stage, "planning");
  assert.ok(!existsSync(join(fx.dir, "approvals/003-amendment.json")));
}));

test("an all-amendment review finding opens an amendment with the question asked right away and the plan still pinned", withFixture((fx) => {
  toPrChecks(fx, { acs: ACS3 });
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ci", ID]));
  ok(cp(fx, ["start", ID, "impl-review"]));
  skillImplReview(fx, { routes: ["amendment"] });
  const g = cp(fx, ["gate", ID, "impl-review"]);
  assert.equal(g.out.code, "amendment-needed", JSON.stringify(g.out));
  const r = run(fx);
  assert.equal(r.amendment.returnTo, "pr-checks");
  assert.ok(r.pins.plan);
  assert.equal(r.status, "waiting");
  assert.equal(readJ(fx, "discovery/questions.json").questions[0].owner, "approver");
}));

// ---------------------------------------------------------------- review fixes: exit paths, carry guard, crash window

/** Open an amendment whose only item is FB1.1, drafted (plan.md edited), with the run back at pr-checks if cancelled. */
function toDraftedAmendment(fx) {
  toReady(fx);
  ok(cp(fx, ["revise", ID, "--by", "agent", "--reason", "code review found a rule problem", "--items", itemsFile(fx, TWO.slice(1))]));
  ok(cp(fx, ["start", ID, "implement"]));
  skillImplement(fx, "R1", { files: {}, flip: false, changedFiles: [], extra: { mode: "fix-feedback", feedbackOutcomes: [{ item: "FB1.1", outcome: "deferred", cites: "plan.md ## Overview", detail: "needs a product rule" }] } });
  assert.equal(cp(fx, ["gate", ID, "implement"]).out.code, "amendment-needed");
  answerQuestion(fx);
  assert.equal(toProposal(fx, { items: ["FB1.1"] }).code, 0);
}

test("cancelling an amendment by --drop restores plan.md from the base snapshot, so readiness never ships the unapproved draft", withFixture((fx) => {
  toDraftedAmendment(fx);
  const pinned = run(fx).pins.plan;
  assert.notEqual(hashOf(fx, "plan.md"), pinned, "cp-plan edited plan.md");
  ok(cp(fx, ["revise", ID, "--drop", "FB1.1", "--by", "Pat", "--reason", "the plan's rule stands"]));
  assert.equal(run(fx).amendment, null);
  assert.equal(hashOf(fx, "plan.md"), pinned, "plan.md is the approved plan again");
  assert.ok(events(fx).some((e) => e.type === "AMENDMENT_PLAN_RESTORED"));
}));

test("cancelling an amendment whose base snapshot was tampered blocks instead of leaving the draft", withFixture((fx) => {
  toDraftedAmendment(fx);
  writeFileSync(join(fx.dir, "amendments/A1.base-plan.md"), "not the plan\n");
  const x = cp(fx, ["revise", ID, "--drop", "FB1.1", "--by", "Pat", "--reason", "no"]);
  assert.equal(x.out.code, "amendment-plan-unrestorable", JSON.stringify(x.out));
  assert.equal(run(fx).status, "blocked");
  assert.ok(run(fx).amendment, "kept");
}));

test("readiness has a gap whenever plan.md differs from the approved pin", withFixture((fx) => {
  toPrChecks(fx, { acs: ACS3 });
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ci", ID]));
  ok(cp(fx, ["start", ID, "impl-review"]));
  skillImplReview(fx);
  ok(cp(fx, ["gate", ID, "impl-review"]));
  ok(cp(fx, ["qa", ID, "--manual", "--ac", "AC-2", "--result", "pass", "--by", "Pat"]));
  writeFileSync(join(fx.dir, "plan.md"), `${read(fx, "plan.md")}\nunapproved edit\n`);
  const x = cp(fx, ["ready", ID]);
  assert.equal(x.out.code, "evidence-missing", JSON.stringify(x.out));
  assert.match(x.out.reasons.join("\n"), /plan\.md equals the approved plan revision/);
}));

test("a crash after the amendment is saved repair-pending (stage still plan-approval): cp resume re-runs the tail and opens the R step", withFixture((fx) => {
  toAmendmentQuestion(fx);
  answerQuestion(fx);
  assert.equal(toProposal(fx).code, 0);
  assert.equal(cp(fx, ["approve", ID, "amendment", "--approver", "Pat"], { CP_CRASH_AT: "amend-after-applied" }).code, 99);
  let r = run(fx);
  assert.equal(r.amendment.status, "repair-pending");
  assert.equal(r.stage, "plan-approval");
  const res = ok(cp(fx, ["resume", ID]));
  assert.equal(res.out.code, "amendment-applied", JSON.stringify(res.out));
  r = run(fx);
  assert.equal(r.stage, "implementing");
  assert.equal(r.repair.step, "R2");
  assert.equal(r.amendment, null);
  assert.equal(events(fx).filter((e) => e.type === "AMENDMENT_APPLIED").length, 1, "applied once");
}));

test("a checkpoint made under other requirements is not carried by an amendment; one without a recorded requirements hash is recovered from the event log (0.3.1)", withFixture((fx) => {
  toAmendmentQuestion(fx);
  answerQuestion(fx);
  const p1 = readJ(fx, "evidence/checkpoints/P1.json");
  const r0 = run(fx).pins.requirements;
  assert.equal(p1.requirementsHash, r0, "recorded at checkpoint time");
  writeFileSync(join(fx.dir, "evidence/checkpoints/P1.json"), JSON.stringify({ ...p1, requirementsHash: `sha256:${"0".repeat(64)}` }));
  const p2 = readJ(fx, "evidence/checkpoints/P2.json");
  delete p2.requirementsHash;
  writeFileSync(join(fx.dir, "evidence/checkpoints/P2.json"), JSON.stringify(p2));
  assert.equal(toProposal(fx).code, 0);
  const d = cp(fx, ["decision", ID]).out.decision;
  ok(cp(fx, ["decide", ID, "--key", d.key, "--response", "approve", "--by", "Pat"]));
  assert.deepEqual(events(fx).filter((e) => e.type === "CHECKPOINT_CARRIED").map((e) => e.step), ["P2"]);
  const skipped = events(fx).find((e) => e.type === "CHECKPOINT_CARRY_SKIPPED").reasons.join("\n");
  assert.match(skipped, /P1 was made under other requirements/);
  const p2After = readJ(fx, "evidence/checkpoints/P2.json");
  assert.equal(p2After.requirementsHash, r0, "the snapshot in force at P2's checkpoint commit, written back");
  assert.match(p2After.recovered.requirementsHash, /FROZEN/);
}));

// ---------------------------------------------------------------- 0.3.1: legacy (pre-0.3.0) checkpoints

/** Make checkpoints look as a 0.2.x runner wrote them: planHash only, no requirementsHash or phaseHash. */
function legacyize(fx, ids = ["P1", "P2"]) {
  for (const id of ids) {
    const f = join(fx.dir, `evidence/checkpoints/${id}.json`);
    const rec = JSON.parse(readFileSync(f, "utf8"));
    delete rec.requirementsHash;
    delete rec.phaseHash;
    delete rec.recovered;
    writeFileSync(f, JSON.stringify(rec, null, 2));
  }
}
/** skillAmend always adds a line to Phase 2; this takes it out again, so the amendment changes only the Overview rule. */
const KEEP_PHASES = (t) => t.replace("Skill: implement\n\nCold start: a user with little history gets the cold-start state, not an overload flag.\n", "Skill: implement\n");
const carriedSteps = (fx) => events(fx).filter((e) => e.type === "CHECKPOINT_CARRIED").map((e) => e.step);
function approveAmendment(fx) {
  const d = cp(fx, ["decision", ID]).out.decision;
  assert.equal(d.kind, "approval");
  return ok(cp(fx, ["decide", ID, "--key", d.key, "--response", "approve", "--by", "Pat"]));
}
/** Rewrite events.jsonl line by line. */
function editEvents(fx, fn) {
  const p = join(fx.dir, "events.jsonl");
  const lines = readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  writeFileSync(p, `${lines.map(fn).filter(Boolean).map((e) => JSON.stringify(e)).join("\n")}\n`);
}

test("0.3.1 regression: an amendment over legacy checkpoints, same requirements and phase text, carries every phase and opens the R step", withFixture((fx) => {
  toAmendmentQuestion(fx);
  answerQuestion(fx);
  legacyize(fx);
  assert.equal(toProposal(fx, { acs: false, affected: [], planEdit: KEEP_PHASES }).code, 0);
  const a = approveAmendment(fx);
  const r = run(fx);
  assert.deepEqual(carriedSteps(fx), ["P1", "P2"]);
  assert.equal(events(fx).filter((e) => e.type === "CHECKPOINT_CARRY_SKIPPED").length, 0);
  assert.equal(r.stage, "implementing");
  assert.equal(r.amendment, null, "the R step is open");
  assert.equal(r.repair.step, "R2");
  assert.equal(r.currentStep, "R2");
  assert.match(a.out.next, new RegExp(`^cp start ${ID} implement\\b`));
  for (const cmd of [["status", ID], ["resume", ID], ["decision", ID]]) assert.equal(cp(fx, cmd).out.next, `cp start ${ID} implement R2`, cmd[0]);
  for (const id of ["P1", "P2"]) {
    const rec = readJ(fx, `evidence/checkpoints/${id}.json`);
    assert.equal(rec.requirementsHash, r.pins.requirements);
    assert.match(rec.phaseHash, /^sha256:[0-9a-f]{64}$/);
    assert.match(rec.recovered.requirementsHash, /^events\.jsonl line \d+ \(FROZEN handoff\); agrees with amendments\/A1\.base-plan\.md/);
    assert.equal(rec.recovered.phaseHash, "amendments/A1.base-plan.md");
    assert.equal(rec.carried.at(-1).planHash, r.pins.plan);
  }
  assert.ok(events(fx).filter((e) => e.type === "CHECKPOINT_CARRIED").every((e) => e.recovered?.phaseHash === "amendments/A1.base-plan.md"));
  ok(cp(fx, ["start", ID, "implement", "R2"]));
}));

test("0.3.1 regression: a legacy checkpoint made under requirements that really changed is still skipped", withFixture(async (fx) => {
  toAmendmentQuestion(fx);
  answerQuestion(fx);
  legacyize(fx);
  const r0 = run(fx).pins.requirements;
  assert.equal(toProposal(fx, { acs: false, affected: [], planEdit: KEEP_PHASES }).code, 0);
  const { RunCtx } = await import("../lib/state.mjs");
  const { carryCheckpoints } = await import("../lib/commands/steps.mjs");
  const ctx = new RunCtx(fx.repo, ID).load();
  ctx.run.pins.plan = hashOf(fx, "plan.md");
  ctx.run.pins.requirements = `sha256:${"e".repeat(64)}`; // the snapshot in force now is not the one P1 and P2 were built under
  const c = carryCheckpoints(ctx, ctx.run.amendment.basePlan, "approvals/099-amendment.json");
  assert.deepEqual([...c], []);
  assert.deepEqual(c.skipped, ["P1 was made under other requirements: re-implement", "P2 was made under other requirements: re-implement"]);
  assert.equal(readJ(fx, "evidence/checkpoints/P1.json").requirementsHash, r0, "the recovered fact is recorded, the carry is not");
  assert.equal(readJ(fx, "evidence/checkpoints/P1.json").carried, undefined);
}));

test("0.3.1 regression: without event evidence of the snapshot a legacy checkpoint is skipped; once the evidence is back, cp resume recovers the stuck run once", withFixture((fx) => {
  toAmendmentQuestion(fx);
  answerQuestion(fx);
  legacyize(fx);
  assert.equal(toProposal(fx, { acs: false, affected: [], planEdit: KEEP_PHASES }).code, 0);
  // The event log lacks the snapshot (FROZEN without its requirements hash): nothing can be shown, so nothing carries.
  const hidden = [];
  editEvents(fx, (e) => { if (e.type === "FROZEN") { hidden.push(e.requirements); const { requirements, ...rest } = e; return rest; } return e; });
  approveAmendment(fx);
  let r = run(fx);
  assert.deepEqual(carriedSteps(fx), []);
  assert.match(events(fx).find((e) => e.type === "CHECKPOINT_CARRY_SKIPPED").reasons.join("\n"), /P1 has no recorded requirements hash and the event log does not show the snapshot it was made under: re-implement/);
  assert.equal(r.currentStep, "P1");
  assert.equal(readJ(fx, "evidence/checkpoints/P1.json").requirementsHash, undefined);
  // Now make it exactly what 0.3.0 left in RunReady: the 0.3.0 skip reasons, no hash written back, and the snapshot event intact.
  const legacyReasons = ["P1 has no recorded requirements hash: re-implement", "P2 has no recorded requirements hash: re-implement"];
  editEvents(fx, (e) => {
    if (e.type === "FROZEN") return { ...e, requirements: hidden.shift() };
    if (e.type === "CHECKPOINT_CARRY_SKIPPED") return { ...e, reasons: legacyReasons };
    if (e.type === "AMENDMENT_APPLIED") return { ...e, skipped: legacyReasons };
    return e;
  });
  legacyize(fx);
  assert.equal(cp(fx, ["status", ID]).out.next.split("   ")[0], `cp resume ${ID}`, "status names the supported way out, not a rebuild of P1");
  const res = ok(cp(fx, ["resume", ID]));
  assert.equal(res.out.code, "amendment-applied", JSON.stringify(res.out));
  assert.match(res.out.reasons.join("\n"), /carried forward .*P1, P2/);
  r = run(fx);
  assert.equal(r.amendment, null);
  assert.equal(r.repair.step, "R2");
  assert.equal(r.currentStep, "R2");
  assert.deepEqual(carriedSteps(fx), ["P1", "P2"]);
  assert.ok(events(fx).filter((e) => e.type === "CHECKPOINT_CARRIED").every((e) => e.reconciled === true && e.recovered.requirementsHash));
  assert.equal(res.out.next.split("   ")[0], `cp start ${ID} implement`);
  assert.equal(cp(fx, ["status", ID]).out.next, `cp start ${ID} implement R2`);
  // Idempotent: a second resume changes nothing.
  const before = { events: events(fx).length, p1: readJ(fx, "evidence/checkpoints/P1.json").carried.length, run: run(fx) };
  const again = ok(cp(fx, ["resume", ID]));
  assert.equal(again.out.next, `cp start ${ID} implement R2`);
  assert.deepEqual(carriedSteps(fx), ["P1", "P2"]);
  assert.equal(events(fx).filter((e) => e.type === "RECONCILED" && e.what === "legacy checkpoint carry").length, 1);
  assert.equal(events(fx).length, before.events);
  assert.equal(readJ(fx, "evidence/checkpoints/P1.json").carried.length, before.p1);
  assert.deepEqual({ ...run(fx), updatedAt: null }, { ...before.run, updatedAt: null });
  ok(cp(fx, ["start", ID, "implement", "R2"]));
}));

test("needs-replan from a phase while the amendment is repair-pending clears the amendment, so cp start plan works", withFixture((fx) => {
  toAmendmentQuestion(fx);
  answerQuestion(fx);
  const phase3 = "## Phase 3: Step 3\n\nSkill: implement\n\n### Success Criteria:\n\n#### Automated Verification:\n\n- Tests pass for step 3\n\n---\n\n";
  assert.equal(toProposal(fx, {
    newPhases: ["P3"], scopeAdded: ["lib/**"],
    planEdit: (t) => t.replace("## References", `${phase3}## References`).replace(/\s*$/, "\n\n### Phase 3: Step 3\n\n#### Automated\n\n- [ ] 3.1 Tests pass for step 3\n").replace('allowed: ["src/orders/**", "tests/**"]', 'allowed: ["src/orders/**", "tests/**", "lib/**"]'),
  }).code, 0);
  const d = cp(fx, ["decision", ID]).out.decision;
  ok(cp(fx, ["decide", ID, "--key", d.key, "--response", "approve", "--by", "Pat"]));
  assert.equal(run(fx).amendment.status, "repair-pending");
  ok(cp(fx, ["start", ID, "implement", "P3"]));
  handoff(fx, { step: "P3", skill: "cp-implement", inputs: ["plan.md"], status: "blocked", blockers: [{ code: "needs-replan", detail: "P3 cannot be done under this plan" }] });
  const g = cp(fx, ["gate", ID, "implement"]);
  assert.equal(g.out.code, "needs-replan", JSON.stringify(g.out));
  const r = run(fx);
  assert.equal(r.amendment, null);
  assert.equal(r.pins.plan, null);
  assert.ok(events(fx).some((e) => e.type === "AMENDMENT_REFUSED"));
  assert.notEqual(cp(fx, ["start", ID, "plan"]).out.code, "amendment-pending");
}));
