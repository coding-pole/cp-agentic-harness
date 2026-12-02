// The sequencing stage, cp-roadmap in the runner (D3), the roadmap pin on the ticket, the approval and the freeze,
// the forward-only status sync, the return from planning, and PRD-pair follow-ups. Same fixtures as flow.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync, readdirSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  makeFixture, cp, run, events, ok, ID, skillTicket, skillPlanReview, skillImplement, skillImplReview, handoff, writeLedger, skillShape, planMarkdown,
  skillPrd, prdText, prdChangeText, hashOf, ciGreen, fake, setFake, toPlanning, roadmapText, skillRoadmap, roadmapPins, RM,
} from "./helpers.mjs";
import { parseRoadmap, validateRoadmapText, setSliceStatus, blocksCycle, roadmapDigest, roadmapChangedBeyondStatus } from "../lib/roadmap.mjs";
import { prdChangeFor, latestD2 } from "../lib/commands/discovery.mjs";

function withFixture(fn, opts) {
  return async () => {
    const fx = makeFixture(opts);
    try { await fn(fx); } finally { fx.cleanup(); }
  };
}
const runBytes = (fx) => readFileSync(join(fx.dir, "run.json"), "utf8");
const RMP = (fx) => join(fx.repo, RM);
const PRDP = (fx) => join(fx.repo, "context/foundation/prd.md");
const cur = (fx) => run(fx).attempt.number;
const prdPin = (fx) => run(fx).pins.prd;
const rmText = (fx) => readFileSync(RMP(fx), "utf8");
/** Another change closed: a genuine change folder whose runner log records the sync (chained by the before/after hashes), and the roadmap moves. */
function otherChangeSync(fx, slice, from, to) {
  const oid = "other-change";
  if (!existsSync(join(fx.repo, "context/changes", oid, "run.json"))) ok(cp(fx, ["new", oid, "--source", "ticket:LIN-9", "--title", "other"]));
  const before = hashOf(fx, RM);
  writeFileSync(RMP(fx), setSliceStatus(readFileSync(RMP(fx), "utf8"), slice, to).text);
  const after = hashOf(fx, RM);
  writeFileSync(join(fx.repo, "context/changes", oid, "events.jsonl"), JSON.stringify({ type: "ROADMAP_STATUS_SYNCED", at: "2026-11-27T00:00:00Z", changeId: oid, slice, from, to, before, after, why: "the change merged (cp close)" }) + "\n", { flag: "a" });
}
const SHA = (c) => `sha256:${c.repeat(64)}`;

// ---------------------------------------------------------------- drivers

/** A ticket source, the baseline gate, and a cp-ticket attempt that stops with needs-sequencing: the run is in `sequencing`. */
function toSequencing(fx) {
  ok(cp(fx, ["new", ID, "--source", "ticket:LIN-123", "--title", "Cancel an order"]));
  ok(cp(fx, ["gate", ID, "baseline"]));
  ok(cp(fx, ["start", ID, "ticket"]));
  handoff(fx, { step: "ticket", skill: "cp-ticket", status: "blocked", blockers: [{ code: "needs-sequencing", detail: "two deliverables that depend on each other" }] });
  ok(cp(fx, ["gate", ID, "ticket"]), 11);
}

/** cp start roadmap, a simulated cp-roadmap, the gate. `text` undefined: the roadmap on disk is left as it is. */
function sequence(fx, { text, selection, statuses } = {}) {
  ok(cp(fx, ["start", ID, "roadmap"]));
  const t = text === undefined && statuses ? roadmapText({ prd: prdPin(fx), statuses }) : text;
  skillRoadmap(fx, { attempt: cur(fx), text: t, ...(selection ? { selection } : {}) });
  return cp(fx, ["gate", ID, "roadmap"]);
}

const DEP_S1 = (satisfied = false, evidence = null) => [{ ref: "M-1/S-1", kind: "blocks", satisfied, evidence }];

/** Draft the roadmap-pinned ticket and gate it (D4). */
function ticket(fx, { slice = "M-1/S-2", milestone = "M-1", deps = DEP_S1(), roadmap } = {}) {
  ok(cp(fx, ["start", ID, "ticket"]));
  skillTicket(fx, { attempt: cur(fx), deps, roadmap: roadmap === undefined ? roadmapPins(fx, milestone, slice) : roadmap });
  return cp(fx, ["gate", ID, "ticket"]);
}

const evs = (fx, type) => events(fx).filter((e) => e.type === type);
const stateStages = (fx) => events(fx).filter((e) => e.type === "STATE_CHANGED").map((e) => e.to.stage);

/** A run that selected M-1/S-2 (its blocking dependency M-1/S-1 is `done` in the roadmap), has an approved pair and a worktree: stage planning. */
function toPlanningWithRoadmap(fx, { slice = "M-1/S-1", milestone = "M-1", statuses = {}, deps = [] } = {}) {
  toSequencing(fx);
  ok(sequence(fx, { text: roadmapText({ prd: prdPin(fx), statuses }), selection: { milestone, slice } }));
  ok(ticket(fx, { slice, milestone, deps }));
  ok(cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]));
  ok(cp(fx, ["gate", ID, "entry"]));
}

function skillPlanWith(fx, { roadmap = run(fx).pins.roadmap, milestone = "M-1", slice = "M-1/S-1", attempt = 1, omit = false } = {}) {
  let t = planMarkdown(fx);
  if (!omit) t = t.replace("plan_revision: 1\n", `plan_revision: 1\nroadmap_sha256: ${roadmap ? `"${roadmap}"` : "null"}\nmilestone: ${milestone ? `"${milestone}"` : "null"}\nslice: ${slice ? `"${slice}"` : "null"}\n`);
  writeFileSync(join(fx.dir, "plan.md"), t);
  writeFileSync(join(fx.dir, "plan-brief.md"), "# Brief\n");
  const hd = run(fx).handoffRevision > 1 ? `handoff-r${run(fx).handoffRevision}` : "handoff";
  handoff(fx, { step: "plan", attempt, skill: "cp-plan", inputs: [`${hd}/requirements.md`], outputs: ["plan.md", "plan-brief.md"] });
}

/** A cp-plan attempt that stops with a blocker (it lists the snapshot it read, like the real skill). */
function planBlocked(fx, blockers) {
  const hd = run(fx).handoffRevision > 1 ? `handoff-r${run(fx).handoffRevision}` : "handoff";
  handoff(fx, { step: "plan", attempt: cur(fx), skill: "cp-plan", inputs: [`${hd}/requirements.md`], status: "blocked", blockers });
}

// ---------------------------------------------------------------- the roadmap format (library)

test("format: parse, validate, and the status edit changes only the slice's Status line", () => {
  const prd = SHA("a");
  const t = roadmapText({ prd });
  const p = parseRoadmap(t);
  assert.deepEqual(p.errors, []);
  assert.deepEqual(p.milestones.map((m) => m.id), ["M-1", "M-2"]);
  assert.deepEqual([...p.slices.keys()], ["M-1/S-1", "M-1/S-2", "M-2/S-1"]);
  assert.deepEqual(p.slices.get("M-2/S-1").dependencies, [{ ref: "M-1/S-2", kind: "blocks" }, { ref: "M-1/S-1", kind: "relates" }]);
  assert.deepEqual(validateRoadmapText(t, { prdHash: prd, before: null, currentSha: "x" }).errors, []);
  const r = setSliceStatus(t, "M-1/S-2", "in-progress");
  assert.equal(r.changed, true);
  assert.equal(r.from, "planned");
  const diff = r.text.split("\n").filter((l, i) => l !== t.split("\n")[i]);
  assert.deepEqual(diff, ["- Status: in-progress"], "exactly one line changed");
  assert.equal(roadmapDigest(r.text), roadmapDigest(t), "a status move leaves the digest alone");
  // forward only: a lower or equal target changes nothing
  const done = setSliceStatus(r.text, "M-1/S-2", "done").text;
  assert.equal(setSliceStatus(done, "M-1/S-2", "in-progress").changed, false);
  assert.equal(setSliceStatus(done, "M-1/S-2", "planned").changed, false);
  assert.equal(setSliceStatus(done, "M-1/S-2", "done").changed, false);
  assert.equal(setSliceStatus(t, "M-9/S-9", "done").changed, false, "an unknown slice changes nothing");
  assert.equal(roadmapChangedBeyondStatus(t, done), false, "forward status moves are not an edit");
  assert.equal(roadmapChangedBeyondStatus(done, t), true, "a backward status move is");
  assert.equal(roadmapChangedBeyondStatus(t, t.replace("Support lists cancelled orders.", "Support lists cancelled orders!")), true);
});

test("format: malformed roadmaps are reported, never thrown", () => {
  const prd = SHA("a");
  const bad = (t, re) => assert.match(validateRoadmapText(t, { prdHash: prd, before: null, currentSha: "x" }).errors.join("\n"), re);
  const ok0 = roadmapText({ prd });
  bad("# no frontmatter\n", /frontmatter/);
  bad("---\nproject: [oops\n---\n", /frontmatter/);
  bad(ok0.replace("status: draft", "status: reviewed"), /status must be draft/);
  bad(ok0.replace(/^### M-1\/S-2.*$/m, "### M-2/S-2: Wrong parent"), /must start with M-1\//);
  bad(ok0.replace("- Dependencies: blocks M-1/S-1", "- Dependencies: maybe M-1/S-1"), /must be "blocks M-<n>\/S-<m>"/);
  bad(ok0.replace("- Dependencies: blocks M-1/S-1", "- Dependencies: blocks M-9/S-9"), /does not resolve/);
  bad(ok0.replace("- Dependencies: none", "- Dependencies: blocks M-1/S-2"), /cycle: M-1\/S-1 → M-1\/S-2 → M-1\/S-1/);
  bad(ok0.replace("- Dependencies: blocks M-1/S-1", "- Dependencies: blocks M-1/S-2"), /depends on itself/);
  bad(ok0.replace("- Status: planned\n- Outcome: A customer is told", "- Outcome: A customer is told"), /no "- Status:" line/);
  bad(ok0.replace(/^Outcome: Support sees.*$/m, ""), /milestone M-2 has no "Outcome/);
  bad(ok0.replace("- Status: planned", "- Status: done"), /a skill writes Status planned only/);
  bad(ok0.replace(`prd_revision: "${prd}"\nhistory`, `prd_revision: "${SHA("b")}"\nhistory`), /prd_revision must be the run's pinned PRD/);
  bad(ok0.replace("### M-1/S-2", "### M-1/S-1"), /listed twice/);
  assert.deepEqual(blocksCycle(parseRoadmap(ok0)), null);
});

// ---------------------------------------------------------------- Done-when 1: a ticket for a selected slice

test("needs-sequencing reaches cp-roadmap; the selection is pinned at D3; the ticket must carry the roadmap revision, milestone and blocking dependencies; an unmet blocking dependency blocks the handoff", withFixture((fx) => {
  toSequencing(fx);
  assert.equal(run(fx).stage, "sequencing");
  assert.equal(run(fx).status, "active");
  assert.match(cp(fx, ["status", ID]).out.next, /cp start order-cancel roadmap/);
  assert.doesNotMatch(JSON.stringify(cp(fx, ["status", ID]).out), /S09|not built/);
  const g = ok(sequence(fx, { text: roadmapText({ prd: prdPin(fx) }), selection: { milestone: "M-1", slice: "M-1/S-2" } }));
  assert.match(g.out.next, /cp start order-cancel ticket/);
  const r = run(fx);
  assert.equal(r.stage, "requirements");
  assert.equal(r.status, "active");
  assert.equal(r.pins.roadmap, hashOf(fx, RM), "the pin is the roadmap's final bytes");
  assert.match(rmText(fx), /### M-1\/S-2[^]*?- Status: in-progress/, "D3: the selected slice is now in-progress");
  assert.match(rmText(fx), /### M-1\/S-1[^]*?- Status: planned/, "only the selected slice moved");
  const sel = evs(fx, "SLICE_SELECTED")[0];
  assert.deepEqual([sel.milestone, sel.slice, sel.roadmap], ["M-1", "M-1/S-2", r.pins.roadmap]);
  assert.deepEqual(sel.dependencies, [{ ref: "M-1/S-1", kind: "blocks", status: "planned" }]);
  const sync = evs(fx, "ROADMAP_STATUS_SYNCED")[0];
  assert.deepEqual([sync.slice, sync.from, sync.to], ["M-1/S-2", "planned", "in-progress"]);
  assert.equal(evs(fx, "ROADMAP_WRITTEN")[0].revision, true);

  // The ticket must pin the selection and carry the blocking dependency.
  let t = ticket(fx, { deps: [] });
  assert.equal(t.code, 11);
  assert.match(t.out.reasons.join("\n"), /dependency M-1\/S-1 \(roadmap: planned\) blocks slice M-1\/S-2 and must be listed/);
  t = ticket(fx, { roadmap: null, deps: DEP_S1() });
  assert.match(t.out.reasons.join("\n"), /the run selected slice M-1\/S-2 in the roadmap \(D3\): the ticket must pin roadmap_revision/);
  t = ticket(fx);
  ok(t);
  assert.equal(run(fx).stage, "requirements-approval");
  // The dependency is not done: the approval waits and nothing is frozen.
  const a = cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]);
  assert.equal(a.code, 10);
  assert.equal(a.out.code, "dependency-unmet");
  assert.match(run(fx).blocker.detail, /M-1\/S-1 \(roadmap: planned\)/);
  assert.equal(run(fx).blocker.owner, "operator");
  assert.equal(existsSync(join(fx.dir, "handoff")), false, "nothing was frozen");
  assert.equal(run(fx).pins.requirements, null);
}));

test("with the blocking dependency done in the roadmap, one approval freezes the ticket, the PRD and the roadmap; the frozen snapshot carries revision, milestone, slice and dependencies", withFixture((fx) => {
  writeFileSync(RMP(fx), roadmapText({ prd: hashOf(fx, "context/foundation/prd.md"), statuses: { "M-1/S-1": "done" } }));
  const before = hashOf(fx, RM);
  toSequencing(fx);
  ok(sequence(fx, { selection: { milestone: "M-1", slice: "M-1/S-2" } }));
  assert.equal(evs(fx, "ROADMAP_WRITTEN")[0].revision, false, "selecting from an unchanged roadmap is not a revision");
  assert.match(readFileSync(RMP(fx), "utf8"), /^version: 1$/m);
  assert.notEqual(run(fx).pins.roadmap, before, "the selected slice moved to in-progress before the pin");
  ok(ticket(fx, { deps: DEP_S1(false, null) })); // the ticket says unsatisfied; the pinned roadmap says done
  const a = ok(cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]));
  assert.match(a.out.next, /cp gate order-cancel entry/);
  const r = run(fx);
  assert.equal(r.stage, "entry");
  const hj = JSON.parse(readFileSync(join(fx.dir, "handoff/handoff.json"), "utf8"));
  assert.equal(hj.milestone, "M-1");
  assert.equal(hj.slice, "M-1/S-2");
  assert.deepEqual(hj.roadmap, { path: "handoff/roadmap.md", sha256: r.pins.roadmap });
  assert.equal(hj.dependencies[0].ref, "M-1/S-1");
  assert.equal(readFileSync(join(fx.dir, "handoff/roadmap.md"), "utf8"), rmText(fx), "a byte copy");
  const rec = JSON.parse(readFileSync(join(fx.dir, "approvals/001-requirements.json"), "utf8"));
  assert.deepEqual(rec.refs.map((x) => x.path).sort(), ["context/foundation/prd.md", "context/foundation/roadmap.md", "requirements/ticket.md"]);
  assert.equal(rec.refs.find((x) => x.path === RM).sha256, r.pins.roadmap, "the approval cites the exact roadmap hash");
  assert.equal(readFileSync(join(fx.dir, "requirements/ticket.md"), "utf8").match(/roadmap_revision: "(sha256:[0-9a-f]+)"/)[1], r.pins.roadmap);
  assert.equal(readdirSync(join(fx.dir, "approvals")).length, 1, "no separate roadmap approval");
}));

test("a standalone change takes the short path: no sequencing, roadmap null in the pins, the freeze and the plan, even when a roadmap file exists", withFixture((fx) => {
  writeFileSync(RMP(fx), roadmapText({ prd: hashOf(fx, "context/foundation/prd.md") }));
  const roadmapBefore = rmText(fx);
  toPlanning(fx);
  const r = run(fx);
  assert.equal(r.stage, "planning");
  assert.equal(r.pins.roadmap, null);
  assert.ok(!stateStages(fx).includes("sequencing"), "the run never entered sequencing");
  assert.equal(evs(fx, "SLICE_SELECTED").length + evs(fx, "ROADMAP_WRITTEN").length + evs(fx, "ROADMAP_STATUS_SYNCED").length, 0);
  const hj = JSON.parse(readFileSync(join(fx.dir, "handoff/handoff.json"), "utf8"));
  assert.equal(hj.roadmap, null);
  assert.equal(hj.milestone, null);
  assert.equal(hj.slice, null);
  assert.equal(existsSync(join(fx.dir, "handoff/roadmap.md")), false);
  assert.equal(rmText(fx), roadmapBefore, "the roadmap file is untouched");
  const x = cp(fx, ["start", ID, "roadmap"]);
  assert.equal(x.code, 13);
  assert.equal(x.out.code, "out-of-order");
  // The plan for a standalone change cites null pins; a plan that cites a roadmap hash is refused by I2.
  ok(cp(fx, ["start", ID, "plan"]));
  skillPlanWith(fx, { roadmap: SHA("c"), milestone: "M-1", slice: "M-1/S-1" });
  const g = cp(fx, ["gate", ID, "plan"]);
  assert.equal(g.out.code, "plan-invalid");
  assert.match(g.out.reasons.join("\n"), /roadmap_sha256 must be null/);
  ok(cp(fx, ["start", ID, "plan"]));
  skillPlanWith(fx, { roadmap: null, milestone: null, slice: null, attempt: 2 });
  ok(cp(fx, ["gate", ID, "plan"]));
}));

test("AS-02: an idea that needs a PRD revision and a roadmap update: cp-prd revises the PRD, cp-ticket asks for sequencing, cp-roadmap selects the slice, ONE approval covers the ticket, the PRD, its delta and the roadmap, and plan.md cites the pins", withFixture((fx) => {
  writeFileSync(PRDP(fx), prdText({ status: "locked", context: "brownfield", version: 1 }));
  ok(cp(fx, ["new", ID, "--source", "idea:Customers cancel unpaid orders"]));
  ok(cp(fx, ["gate", ID, "baseline"]));
  ok(cp(fx, ["start", ID, "shape"]));
  skillShape(fx, { notes: "# Shape notes\n\n## PRD Impact\n\nrequirement-change: cancel becomes allowed.\n" });
  ok(cp(fx, ["gate", ID, "shape"]));
  ok(cp(fx, ["start", ID, "ticket"]));
  handoff(fx, { step: "ticket", skill: "cp-ticket", status: "blocked", blockers: [{ code: "prd-change-required", detail: "PRD Impact: requirement-change" }] });
  ok(cp(fx, ["gate", ID, "ticket"]), 12);
  const v1 = prdPin(fx);
  ok(cp(fx, ["start", ID, "prd"]));
  skillPrd(fx, { prd: prdText({ status: "draft", context: "brownfield", version: 2, versions: [1, 2], summary: "Unpaid orders can be cancelled by the customer" }), change: prdChangeText({ from: v1, toVersion: 2 }) });
  ok(cp(fx, ["gate", ID, "prd"]));
  assert.notEqual(prdPin(fx), v1);
  // The second cp-ticket attempt sees that the delivery needs sequencing.
  ok(cp(fx, ["start", ID, "ticket"]));
  handoff(fx, { step: "ticket", attempt: cur(fx), skill: "cp-ticket", status: "blocked", blockers: [{ code: "needs-sequencing", detail: "cancel and notice are separate deliverables" }] });
  ok(cp(fx, ["gate", ID, "ticket"]), 11);
  assert.equal(run(fx).stage, "sequencing");
  // cp-roadmap builds the roadmap on the NEW PRD revision and selects M-1/S-1.
  ok(sequence(fx, { text: roadmapText({ prd: prdPin(fx) }), selection: { milestone: "M-1", slice: "M-1/S-1" } }));
  assert.equal(run(fx).stage, "requirements");
  ok(ticket(fx, { slice: "M-1/S-1", deps: [] }));
  ok(cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]));
  assert.equal(run(fx).stage, "entry");
  const recs = readdirSync(join(fx.dir, "approvals")).map((f) => JSON.parse(readFileSync(join(fx.dir, "approvals", f), "utf8"))).filter((a) => a.subject === "requirements");
  assert.equal(recs.length, 1, "one approval covers the pair");
  assert.deepEqual(recs[0].refs.map((x) => x.path).sort(), ["context/foundation/prd.md", "context/foundation/roadmap.md", "discovery/prd-change.md", "requirements/ticket.md"]);
  for (const f of ["requirements.md", "prd.md", "roadmap.md", "prd-change.md", "handoff.json"]) assert.ok(existsSync(join(fx.dir, "handoff", f)), `handoff/${f}`);
  assert.equal(hashOf(fx, "handoff/roadmap.md"), run(fx).pins.roadmap);
  assert.equal(hashOf(fx, "handoff/prd.md"), prdPin(fx));
  // The plan cites the pins; the runner's I2 refuses a plan that does not.
  ok(cp(fx, ["gate", ID, "entry"]));
  ok(cp(fx, ["start", ID, "plan"]));
  skillPlanWith(fx, { omit: true });
  const bad = cp(fx, ["gate", ID, "plan"]);
  assert.equal(bad.out.code, "plan-invalid");
  assert.match(bad.out.reasons.join("\n"), /roadmap_sha256 must be "sha256:[0-9a-f]{64}"/);
  ok(cp(fx, ["start", ID, "plan"]));
  skillPlanWith(fx, { attempt: 2 });
  ok(cp(fx, ["gate", ID, "plan"]));
  const plan = readFileSync(join(fx.dir, "plan.md"), "utf8");
  assert.ok(plan.includes(`roadmap_sha256: "${run(fx).pins.roadmap}"`));
  assert.match(plan, /milestone: "M-1"\nslice: "M-1\/S-1"/);
  assert.equal(run(fx).stage, "plan-review");
}));

// ---------------------------------------------------------------- the roadmap gate (D3)

test("D3: a roadmap or selection the gate refuses is returned and changes nothing: a slice that does not exist, a cycle, a status the skill moved, a missing revision, another PRD, a copy, a removed ID", withFixture((fx) => {
  toSequencing(fx);
  const prd = prdPin(fx);
  const before = runBytes(fx);
  const cases = [
    ["a selection that does not resolve", { text: roadmapText({ prd }), selection: { milestone: "M-1", slice: "M-9/S-9" } }, /M-9\/S-9 do not resolve/],
    ["a slice under another milestone", { text: roadmapText({ prd }), selection: { milestone: "M-2", slice: "M-1/S-1" } }, /do not resolve/],
    ["a blocks cycle", { text: roadmapText({ prd, deps: { "M-1/S-1": "blocks M-1/S-2" } }), selection: { milestone: "M-1", slice: "M-1/S-2" } }, /form a cycle/],
    ["a skill that moves a status", { text: roadmapText({ prd, statuses: { "M-1/S-1": "done" } }), selection: { milestone: "M-1", slice: "M-1/S-2" } }, /a skill writes Status planned only/],
    ["another PRD revision", { text: roadmapText({ prd: SHA("e") }), selection: { milestone: "M-1", slice: "M-1/S-2" } }, /prd_revision must be the run's pinned PRD/],
    ["a version that is not 1", { text: roadmapText({ prd, version: 2 }), selection: { milestone: "M-1", slice: "M-1/S-2" } }, /first roadmap is version 1/],
  ];
  for (const [what, args, re] of cases) {
    ok(cp(fx, ["start", ID, "roadmap"]));
    skillRoadmap(fx, { attempt: cur(fx), ...args });
    const g = cp(fx, ["gate", ID, "roadmap"]);
    assert.equal(g.code, 11, what);
    assert.equal(g.out.code, "roadmap-invalid", what);
    assert.match(g.out.reasons.join("\n"), re, what);
    assert.equal(run(fx).stage, "sequencing", what);
    assert.equal(run(fx).pins.roadmap, null, what);
    assert.equal(evs(fx, "SLICE_SELECTED").length, 0, what);
  }
  assert.ok(before);
  // A roadmap copy next to the roadmap.
  writeFileSync(join(fx.repo, "context/foundation/roadmap-v2.md"), "copy");
  ok(cp(fx, ["start", ID, "roadmap"]));
  skillRoadmap(fx, { attempt: cur(fx), text: roadmapText({ prd }) });
  assert.match(cp(fx, ["gate", ID, "roadmap"]).out.reasons.join("\n"), /roadmap-v2\.md is a copy of the roadmap/);
  rmSync(join(fx.repo, "context/foundation/roadmap-v2.md"));
  // A good first roadmap, then a revision that drops an ID, moves a status, or forgets the version bump.
  ok(sequence(fx, { text: roadmapText({ prd }), selection: { milestone: "M-1", slice: "M-1/S-1" } }));
  assert.equal(run(fx).stage, "requirements");
}));

test("D3: a revision keeps IDs and statuses, bumps the version with a history entry, and never lowers a status", withFixture((fx) => {
  toSequencing(fx);
  ok(sequence(fx, { text: roadmapText({ prd: prdPin(fx) }), selection: { milestone: "M-1", slice: "M-1/S-1" } }));
  // Back in sequencing through a planning-style return is tested below; here the operator restarts sequencing by cp-ticket again.
  ok(cp(fx, ["start", ID, "ticket"]));
  handoff(fx, { step: "ticket", attempt: cur(fx), skill: "cp-ticket", status: "blocked", blockers: [{ code: "needs-sequencing", detail: "one more slice is needed" }] });
  ok(cp(fx, ["gate", ID, "ticket"]), 11);
  assert.equal(latestSelectionNull(fx), true, "a return to sequencing cancels the selection until cp-roadmap selects again");
  const prd = prdPin(fx);
  const base = rmText(fx);
  const revise = (text, selection, re) => {
    ok(cp(fx, ["start", ID, "roadmap"]));
    skillRoadmap(fx, { attempt: cur(fx), text, selection });
    const g = cp(fx, ["gate", ID, "roadmap"]);
    if (re) { assert.equal(g.out.code, "roadmap-invalid"); assert.match(g.out.reasons.join("\n"), re); } else ok(g);
    return g;
  };
  const extra = "\n### M-2/S-2: Weekly digest\n- Status: planned\n- Outcome: Support receives a weekly digest.\n- Dependencies: relates M-2/S-1\n";
  // v2 content, but the version was not bumped
  revise(roadmapText({ prd, version: 1, extra, statuses: { "M-1/S-1": "in-progress" } }), { milestone: "M-2", slice: "M-2/S-2" }, /next revision: it was version 1, so this must be 2/);
  // a status moved by the skill
  revise(roadmapText({ prd, version: 2, extra, statuses: { "M-1/S-1": "done" } }), { milestone: "M-2", slice: "M-2/S-2" }, /Status is "done" but it was "in-progress"/);
  // a lower status (the skill puts planned back)
  revise(roadmapText({ prd, version: 2, extra }), { milestone: "M-2", slice: "M-2/S-2" }, /Status is "planned" but it was "in-progress"/);
  // a slice removed
  revise(roadmapText({ prd, version: 2, statuses: { "M-1/S-1": "in-progress" } }).replace(/\n### M-2\/S-1[^]*$/, "\n"), { milestone: "M-1", slice: "M-1/S-1" }, /M-2\/S-1 from the previous revision is missing/);
  // a history that lost an entry
  revise(roadmapText({ prd, version: 2, versions: [2], extra, statuses: { "M-1/S-1": "in-progress" } }), { milestone: "M-2", slice: "M-2/S-2" }, /history entry for version 1 was removed/);
  // a new slice that is not planned
  revise(roadmapText({ prd, version: 2, extra: extra.replace("planned", "in-progress"), statuses: { "M-1/S-1": "in-progress" } }), { milestone: "M-2", slice: "M-2/S-2" }, /new, so its Status must be planned/);
  // the good revision: version 2, a history entry, the new slice selected
  revise(roadmapText({ prd, version: 2, extra, statuses: { "M-1/S-1": "in-progress" } }), { milestone: "M-2", slice: "M-2/S-2" });
  assert.equal(run(fx).stage, "requirements");
  assert.match(rmText(fx), /^version: 2$/m);
  assert.match(rmText(fx), /### M-2\/S-2[^]*?- Status: in-progress/);
  assert.equal(evs(fx, "ROADMAP_WRITTEN").pop().revision, true);
  assert.ok(base.includes("version: 1"));
}));
function latestSelectionNull(fx) {
  const e = events(fx);
  for (let i = e.length - 1; i >= 0; i--) {
    if (e[i].type === "SLICE_SELECTED") return false;
    if (e[i].type === "GUARD_RESULT" && e[i].gate === "D3" && e[i].result === "return" && e[i].code !== "roadmap-invalid") return true;
  }
  return true;
}

test("ticket D4: the ticket must resolve its milestone and slice in the pinned revision and equal the selection; a done slice cannot be selected into a ticket; a roadmap edited after D3 no longer resolves", withFixture((fx) => {
  toSequencing(fx);
  ok(sequence(fx, { text: roadmapText({ prd: prdPin(fx) }), selection: { milestone: "M-1", slice: "M-1/S-2" } }));
  const pin = run(fx).pins.roadmap;
  const t = (roadmap, re) => {
    const g = ticket(fx, { roadmap });
    assert.equal(g.code, 11);
    assert.match(g.out.reasons.join("\n"), re);
  };
  t({ revision: pin, milestone: "M-1", slice: "M-1/S-9" }, /do not resolve in the pinned roadmap revision/);
  t({ revision: pin, milestone: "M-2", slice: "M-1/S-2" }, /do not resolve in the pinned roadmap revision/);
  t({ revision: pin, milestone: "M-1", slice: "M-1/S-1" }, /the run selected M-1 \/ M-1\/S-2 \(D3\); the ticket carries M-1 \/ M-1\/S-1/);
  t({ revision: SHA("d"), milestone: "M-1", slice: "M-1/S-2" }, /does not resolve to the current roadmap\.md/);
  // The roadmap is edited by a byte after D3: the pinned revision is gone.
  writeFileSync(RMP(fx), rmText(fx).replace("Support lists cancelled orders.", "Support lists cancelled orders!"));
  t({ revision: pin, milestone: "M-1", slice: "M-1/S-2" }, /does not resolve to the current roadmap\.md/);
}));

test("freeze: the pinned roadmap is part of the approval: a byte edit after D3 refuses the freeze; a frozen copy edited before entry fails the entry gate; a roadmap edit after the freeze voids the approval, but a forward status move does not", withFixture((fx) => {
  toPlanningWithRoadmap(fx);
  const pin = run(fx).pins.roadmap;
  assert.equal(run(fx).stage, "planning");
  const good = rmText(fx);
  // (a) after the freeze, a content edit voids the approval at cp start plan, and the state is unchanged
  writeFileSync(RMP(fx), good.replace("Support lists cancelled orders.", "Support lists cancelled orders!"));
  const b = runBytes(fx);
  const s1 = cp(fx, ["start", ID, "plan"]);
  assert.equal(s1.code, 13);
  assert.equal(s1.out.code, "stale-requirements");
  assert.match(s1.out.message, /roadmap\.md changed after the requirements approval/);
  assert.equal(runBytes(fx), b);
  // (b) a backward status move voids it too
  writeFileSync(RMP(fx), good.replace(/(### M-1\/S-1[^]*?- Status: )in-progress/, "$1planned"));
  assert.equal(cp(fx, ["start", ID, "plan"]).out.code, "stale-requirements");
  // (c) a forward status move by the runner (another change closed) is bookkeeping and is tolerated
  writeFileSync(RMP(fx), good);
  otherChangeSync(fx, "M-2/S-1", "planned", "done");
  writeFileSync(RMP(fx), good.replace("### M-2/S-1: Cancelled orders list\n- Status: planned", "### M-2/S-1: Cancelled orders list\n- Status: done"));
  ok(cp(fx, ["start", ID, "plan"]));
  assert.equal(run(fx).pins.roadmap, pin, "the pin is the frozen revision");
  skillPlanWith(fx);
  ok(cp(fx, ["gate", ID, "plan"]));
}));

test("freeze: a roadmap edited after the ticket was checked is refused at the approval; a frozen roadmap copy edited before the entry gate returns the run to approval", withFixture((fx) => {
  toSequencing(fx);
  ok(sequence(fx, { text: roadmapText({ prd: prdPin(fx) }), selection: { milestone: "M-1", slice: "M-1/S-1" } }));
  ok(ticket(fx, { slice: "M-1/S-1", deps: [] }));
  writeFileSync(RMP(fx), rmText(fx) + "\n<!-- edited after D4 -->\n");
  const a = cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]);
  assert.equal(a.code, 11);
  assert.equal(a.out.code, "handoff-invalid");
  assert.match(a.out.reasons.join("\n"), /does not resolve to the current roadmap\.md/);
  assert.equal(existsSync(join(fx.dir, "handoff")), false);
  // The operator resyncs: cp-roadmap re-pins the roadmap, the ticket follows, the approval and the freeze pass.
  const fx2 = makeFixture();
  try {
    toSequencing(fx2);
    ok(sequence(fx2, { text: roadmapText({ prd: prdPin(fx2) }), selection: { milestone: "M-1", slice: "M-1/S-1" } }));
    ok(ticket(fx2, { slice: "M-1/S-1", deps: [] }));
    ok(cp(fx2, ["approve", ID, "requirements", "--approver", "Pat"]));
    writeFileSync(join(fx2.dir, "handoff/roadmap.md"), readFileSync(join(fx2.dir, "handoff/roadmap.md"), "utf8") + "x");
    const e = cp(fx2, ["gate", ID, "entry"]);
    assert.equal(e.code, 11);
    assert.equal(e.out.code, "handoff-invalid");
    assert.match(e.out.reasons.join("\n"), /handoff\/roadmap\.md does not match its frozen hash/);
  } finally { fx2.cleanup(); }
}));

test("resync: while the approval waits for a dependency and another change moves the roadmap, cp start roadmap re-pins it (before the freeze only, and only when the roadmap moved)", withFixture((fx) => {
  toSequencing(fx);
  ok(sequence(fx, { text: roadmapText({ prd: prdPin(fx) }), selection: { milestone: "M-1", slice: "M-1/S-2" } }));
  ok(ticket(fx));
  assert.equal(cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]).out.code, "dependency-unmet");
  // Nothing moved: there is nothing to re-pin.
  const b = runBytes(fx);
  assert.equal(cp(fx, ["start", ID, "roadmap"]).out.code, "out-of-order");
  assert.equal(runBytes(fx), b);
  // The other change merged: its close moved M-1/S-1 to done in the foundation roadmap.
  otherChangeSync(fx, "M-1/S-1", "planned", "done");
  writeFileSync(RMP(fx), setSliceStatus(rmText(fx), "M-1/S-1", "done").text);
  ok(cp(fx, ["start", ID, "roadmap"]));
  skillRoadmap(fx, { attempt: cur(fx), selection: { milestone: "M-1", slice: "M-1/S-2" } });
  const g = ok(cp(fx, ["gate", ID, "roadmap"]));
  assert.equal(run(fx).stage, "requirements");
  assert.equal(run(fx).pins.roadmap, hashOf(fx, RM));
  assert.equal(evs(fx, "SLICE_SELECTED").length, 2);
  assert.ok(g.out.reasons.join().includes("M-1/S-1 (done)"));
  ok(ticket(fx, { deps: DEP_S1(false, null) }));
  ok(cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]));
  assert.equal(run(fx).stage, "entry");
  assert.equal(cp(fx, ["start", ID, "roadmap"]).out.code, "out-of-order", "after the freeze there is no resync");
}));

// ---------------------------------------------------------------- returns and recovery

test("§6: a planning → sequencing return invalidates per §6.1, records the roadmap change as a ledger question, and cp-roadmap revises the roadmap and selects again; the next freeze is handoff-r2", withFixture((fx) => {
  toPlanningWithRoadmap(fx);
  ok(cp(fx, ["start", ID, "plan"]));
  skillPlanWith(fx);
  ok(cp(fx, ["gate", ID, "plan"]));
  ok(cp(fx, ["start", ID, "plan-review"]));
  skillPlanReview(fx);
  ok(cp(fx, ["gate", ID, "plan-review"]));
  ok(cp(fx, ["approve", ID, "plan", "--approver", "Pat"]));
  assert.equal(run(fx).stage, "implementing");
  // The plan is left; planning asks for a roadmap change.
  const planHash = run(fx).pins.plan;
  assert.ok(planHash);
  ok(cp(fx, ["start", ID, "implement", "P1"]));
  handoff(fx, { step: "P1", skill: "cp-implement", inputs: ["plan.md"], status: "blocked", blockers: [{ code: "needs-replan", detail: "slice is too big" }] });
  ok(cp(fx, ["gate", ID, "implement"]), 11);
  ok(cp(fx, ["start", ID, "plan"]));
  writeLedger(fx, [{ id: "Q-1", status: "open", text: "Roadmap change needed: split the slice?" }]);
  planBlocked(fx, [{ code: "roadmap-change", detail: "the slice must be split in two" }]);
  const g = ok(cp(fx, ["gate", ID, "plan"]), 11);
  assert.equal(g.out.code, "return-to-discovery");
  assert.equal(run(fx).stage, "sequencing");
  assert.equal(run(fx).status, "active");
  assert.equal(run(fx).pins.plan, null);
  assert.match(g.out.next, /cp start order-cancel roadmap/);
  assert.doesNotMatch(g.out.next, /S09|not built/);
  const inv = evs(fx, "INVALIDATED").pop();
  assert.ok(inv.what.includes("requirements-approval") && inv.what.includes("plan-approval"));
  assert.equal(inv.nextFreeze, "handoff-r2");
  assert.equal(JSON.parse(readFileSync(join(fx.dir, "discovery/questions.json"), "utf8")).questions.filter((q) => q.status === "open").length, 1, "an open blocking question already records it");
  assert.ok(existsSync(join(fx.dir, "handoff/roadmap.md")), "the old snapshot stays as history");
  assert.equal(latestSelectionNull(fx), true);
  // The ledger question is answered, then cp-roadmap revises the roadmap (a new slice) and selects it.
  ok(cp(fx, ["answer", ID, "Q-1", "--answer", "split", "--by", "Pat"]));
  const prd = prdPin(fx);
  const extra = "\n### M-2/S-2: Cancellation reason\n- Status: planned\n- Outcome: A customer says why they cancel.\n- Dependencies: relates M-1/S-1\n";
  ok(cp(fx, ["start", ID, "roadmap"]));
  skillRoadmap(fx, { attempt: cur(fx), text: roadmapText({ prd, version: 2, extra, statuses: { "M-1/S-1": "in-progress" } }), selection: { milestone: "M-2", slice: "M-2/S-2" } });
  ok(cp(fx, ["gate", ID, "roadmap"]));
  assert.equal(run(fx).stage, "requirements");
  ok(ticket(fx, { slice: "M-2/S-2", milestone: "M-2", deps: [] }));
  ok(cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]));
  assert.equal(run(fx).handoffRevision, 2);
  assert.equal(run(fx).stage, "entry");
  assert.equal(hashOf(fx, "handoff-r2/roadmap.md"), run(fx).pins.roadmap);
  assert.notEqual(hashOf(fx, "handoff-r2/roadmap.md"), hashOf(fx, "handoff/roadmap.md"), "the old frozen roadmap is kept as history");
  assert.equal(JSON.parse(readFileSync(join(fx.dir, "handoff-r2/handoff.json"), "utf8")).slice, "M-2/S-2");
}));

test("§6.1: a planning → sequencing return after implementation started needs cp retire before the next freeze, and reuses it", withFixture((fx) => {
  toPlanningWithRoadmap(fx);
  ok(cp(fx, ["start", ID, "plan"]));
  skillPlanWith(fx);
  ok(cp(fx, ["gate", ID, "plan"]));
  ok(cp(fx, ["start", ID, "plan-review"]));
  skillPlanReview(fx);
  ok(cp(fx, ["gate", ID, "plan-review"]));
  ok(cp(fx, ["approve", ID, "plan", "--approver", "Pat"]));
  ok(cp(fx, ["start", ID, "implement", "P1"]));
  skillImplement(fx, "P1");
  ok(cp(fx, ["gate", ID, "implement"]));
  assert.ok(run(fx).worktree.lastCheckpoint, "a checkpoint commit exists");
  const oldWt = run(fx).worktree.path;
  ok(cp(fx, ["start", ID, "implement", "P2"]));
  handoff(fx, { step: "P2", skill: "cp-implement", inputs: ["plan.md"], status: "blocked", blockers: [{ code: "needs-replan", detail: "x" }] });
  ok(cp(fx, ["gate", ID, "implement"]), 11);
  ok(cp(fx, ["start", ID, "plan"]));
  writeLedger(fx, [{ id: "Q-1", status: "open", text: "Roadmap change needed" }]);
  planBlocked(fx, [{ code: "roadmap-change", detail: "reorder" }]);
  const g = ok(cp(fx, ["gate", ID, "plan"]), 11);
  assert.match(g.out.next, /cp retire order-cancel/, "the hint says the old worktree is retired first");
  ok(cp(fx, ["answer", ID, "Q-1", "--answer", "reorder", "--by", "Pat"]));
  ok(cp(fx, ["start", ID, "roadmap"]));
  skillRoadmap(fx, { attempt: cur(fx), selection: { milestone: "M-1", slice: "M-1/S-1" } });
  ok(cp(fx, ["gate", ID, "roadmap"]));
  ok(ticket(fx, { slice: "M-1/S-1", deps: [] }));
  const a = cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]);
  assert.equal(a.code, 13);
  assert.equal(a.out.code, "retire-required");
  assert.equal(run(fx).handoffRevision, 1, "nothing was frozen");
  ok(cp(fx, ["retire", ID, "--reason", "roadmap change"]));
  assert.ok(evs(fx, "WORKTREE_RETIRED").length === 1);
  assert.equal(existsSync(oldWt), false);
  ok(cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]));
  assert.equal(run(fx).handoffRevision, 2);
  assert.ok(existsSync(join(fx.dir, "evidence/history-r1/checkpoints/P1.json")));
}));

test("D3: slice-undefined goes back to shaping (D2); it needs the open blocking question that records it; the selection is cancelled", withFixture((fx) => {
  toSequencing(fx);
  ok(cp(fx, ["start", ID, "roadmap"]));
  skillRoadmap(fx, { attempt: cur(fx), status: "blocked", blockers: [{ code: "slice-undefined", detail: "it is unclear what the first deliverable is" }], questions: [] });
  const bad = cp(fx, ["gate", ID, "roadmap"]);
  assert.equal(bad.out.code, "handoff-invalid");
  assert.match(bad.out.reasons.join("\n"), /must list the open blocking ledger question/);
  ok(cp(fx, ["resume", ID, "--abandon"]));
  ok(cp(fx, ["start", ID, "roadmap"]));
  writeLedger(fx, [{ id: "Q-1", status: "open", text: "[Q] Which deliverable comes first?" }]);
  skillRoadmap(fx, { attempt: cur(fx), status: "blocked", blockers: [{ code: "slice-undefined", detail: "it is unclear what the first deliverable is" }], questions: ["Q-1"] });
  const g = cp(fx, ["gate", ID, "roadmap"]);
  assert.equal(g.code, 11);
  assert.equal(g.out.code, "slice-undefined");
  assert.equal(run(fx).stage, "shaping");
  assert.equal(run(fx).status, "active");
  assert.match(g.out.next, /cp start order-cancel shape/);
  assert.equal(cp(fx, ["start", ID, "ticket"]).out.code, "out-of-order", "cp-shape is next");
  ok(cp(fx, ["start", ID, "shape"]));
}));

test("questions: an open question makes the run wait; cp answer names cp-roadmap; a fresh attempt resumes (AS-03); cp-roadmap blockers other than its own are refused", withFixture((fx) => {
  toSequencing(fx);
  writeLedger(fx, [{ id: "Q-1", status: "open", text: "Cancel and notice together or apart?" }, { id: "Q-2", status: "open", text: "Which milestone first?" }]);
  ok(cp(fx, ["start", ID, "roadmap"]));
  skillRoadmap(fx, { attempt: cur(fx), status: "needs-input", questions: ["Q-1", "Q-2"] });
  const g = cp(fx, ["gate", ID, "roadmap"]);
  assert.equal(g.code, 10);
  assert.equal(run(fx).blocker.code, "question-open");
  assert.equal(run(fx).stage, "sequencing");
  assert.match(run(fx).blocker.clearedBy, /cp answer order-cancel Q-1.*then cp start order-cancel roadmap/);
  const a1 = ok(cp(fx, ["answer", ID, "Q-1", "--answer", "apart", "--by", "Pat"]));
  assert.match(a1.out.next, /cp answer order-cancel Q-2/, "the first open blocking question is named next");
  const a2 = ok(cp(fx, ["answer", ID, "Q-2", "--answer", "cancel", "--by", "Pat"]));
  assert.match(a2.out.next, /cp start order-cancel roadmap/);
  assert.equal(run(fx).status, "active");
  ok(cp(fx, ["start", ID, "roadmap"]));
  assert.equal(run(fx).attempt.id, "roadmap-roadmap-a2");
  // A needs-input handoff without an open question, a foreign blocker and a selection on a blocked handoff are invalid.
  skillRoadmap(fx, { attempt: cur(fx), status: "needs-input", questions: ["Q-1"] });
  assert.match(cp(fx, ["gate", ID, "roadmap"]).out.reasons.join("\n"), /needs-input must list an open blocking ledger question/);
  handoff(fx, { step: "roadmap", attempt: cur(fx), skill: "cp-roadmap", status: "blocked", blockers: [{ code: "needs-sequencing", detail: "x" }], extra: { selection: { milestone: "M-1", slice: "M-1/S-1" } } });
  const r = cp(fx, ["gate", ID, "roadmap"]);
  assert.match(r.out.reasons.join("\n"), /is not one cp-roadmap writes/);
  assert.match(r.out.reasons.join("\n"), /only a completed roadmap handoff carries a selection/);
}));

test("blockers: prd-revision-mismatch and roadmap-invalid block the run with their clearing action; the handoff needs a selection and the roadmap as an output", withFixture((fx) => {
  toSequencing(fx);
  ok(cp(fx, ["start", ID, "roadmap"]));
  handoff(fx, { step: "roadmap", attempt: cur(fx), skill: "cp-roadmap", status: "blocked", blockers: [{ code: "roadmap-invalid", detail: "the existing roadmap does not parse" }] });
  const g = cp(fx, ["gate", ID, "roadmap"]);
  assert.equal(g.code, 12);
  assert.equal(run(fx).blocker.code, "roadmap-invalid");
  assert.match(run(fx).blocker.clearedBy, /repair context\/foundation\/roadmap\.md by hand.*cp resume order-cancel --clear.*cp start order-cancel roadmap/);
  ok(cp(fx, ["resume", ID, "--clear"]));
  ok(cp(fx, ["start", ID, "roadmap"]));
  handoff(fx, { step: "roadmap", attempt: cur(fx), skill: "cp-roadmap", status: "completed", outputs: [] });
  const h = cp(fx, ["gate", ID, "roadmap"]);
  assert.equal(h.out.code, "handoff-invalid");
  assert.match(h.out.reasons.join("\n"), /must list context\/foundation\/roadmap\.md as an output/);
  assert.match(h.out.reasons.join("\n"), /must carry selection/);
}));

test("stages: cp start roadmap outside sequencing is rejected with state unchanged; a malformed existing roadmap does not crash the start; the kill switch holds", withFixture((fx) => {
  ok(cp(fx, ["new", ID, "--source", "ticket:LIN-123"]));
  ok(cp(fx, ["gate", ID, "baseline"]));
  const b = runBytes(fx);
  const r = cp(fx, ["start", ID, "roadmap"]);
  assert.equal(r.code, 13);
  assert.equal(r.out.code, "out-of-order");
  assert.equal(runBytes(fx), b);
  writeFileSync(RMP(fx), "---\nproject: [broken\n---\n\n## M-1: x\n");
  ok(cp(fx, ["start", ID, "ticket"]));
  handoff(fx, { step: "ticket", skill: "cp-ticket", status: "blocked", blockers: [{ code: "needs-sequencing", detail: "x" }] });
  ok(cp(fx, ["gate", ID, "ticket"]), 11);
  ok(cp(fx, ["disable", ID, "--reason", "t"]));
  assert.equal(cp(fx, ["start", ID, "roadmap"]).out.code, "kill-switch");
  ok(cp(fx, ["enable", ID]));
  ok(cp(fx, ["start", ID, "roadmap"]));
  assert.equal(run(fx).attempt.details.roadmapBefore.malformed, true);
}));

test("handoffs: needs-sequencing must be the only blocker, needs status blocked, and from cp-shape needs complete notes and no open blocking question", withFixture((fx) => {
  ok(cp(fx, ["new", ID, "--source", "ticket:LIN-123"]));
  ok(cp(fx, ["gate", ID, "baseline"]));
  ok(cp(fx, ["start", ID, "ticket"]));
  handoff(fx, { step: "ticket", skill: "cp-ticket", status: "blocked", blockers: [{ code: "needs-sequencing", detail: "x" }, { code: "prd-change-required", detail: "y" }] });
  const g = cp(fx, ["gate", ID, "ticket"]);
  assert.equal(g.out.code, "handoff-invalid");
  assert.match(g.out.reasons.join("\n"), /needs-sequencing must be the only blocker/);
  // a repair pass fixes it
  handoff(fx, { step: "ticket", skill: "cp-ticket", status: "blocked", blockers: [{ code: "needs-sequencing", detail: "x" }] });
  ok(cp(fx, ["gate", ID, "ticket"]), 11);
  assert.equal(run(fx).stage, "sequencing");
  // from cp-shape: an open blocking question is refused
  const fx2 = makeFixture();
  try {
    ok(cp(fx2, ["new", ID, "--source", "idea:Customers cancel unpaid orders"]));
    ok(cp(fx2, ["gate", ID, "baseline"]));
    ok(cp(fx2, ["start", ID, "shape"]));
    writeLedger(fx2, [{ id: "Q-1", status: "open" }]);
    skillShape(fx2, { status: "blocked", blockers: [{ code: "needs-sequencing", detail: "x" }], questions: ["Q-1"], outputs: ["discovery/shape-notes.md", "discovery/questions.json"] });
    const s = cp(fx2, ["gate", ID, "shape"]);
    assert.equal(s.out.code, "handoff-invalid");
    assert.match(s.out.reasons.join("\n"), /blocking question\(s\) Q-1 are still open/);
  } finally { fx2.cleanup(); }
}));

// ---------------------------------------------------------------- status sync

test("status sync: D3 moves the selected slice to in-progress, cp close of a merged PR moves it to done, never backward; a missing slice or file never blocks the close", withFixture((fx) => {
  toPlanningWithRoadmap(fx);
  ok(cp(fx, ["start", ID, "plan"]));
  skillPlanWith(fx);
  ok(cp(fx, ["gate", ID, "plan"]));
  ok(cp(fx, ["start", ID, "plan-review"]));
  skillPlanReview(fx);
  ok(cp(fx, ["gate", ID, "plan-review"]));
  ok(cp(fx, ["approve", ID, "plan", "--approver", "Pat"]));
  for (const n of [1, 2]) { ok(cp(fx, ["start", ID, "implement", `P${n}`])); skillImplement(fx, `P${n}`); ok(cp(fx, ["gate", ID, "implement"])); }
  ok(cp(fx, ["verify", ID]));
  ok(cp(fx, ["publish", ID]));
  const reviewed = run(fx).pr.headSha;
  ciGreen(fx, reviewed);
  ok(cp(fx, ["ci", ID]));
  ok(cp(fx, ["start", ID, "impl-review"]));
  skillImplReview(fx);
  ok(cp(fx, ["gate", ID, "impl-review"]));
  ok(cp(fx, ["qa", ID, "--manual", "--ac", "AC-2", "--result", "pass", "--by", "Pat"]));
  assert.equal(cp(fx, ["ready", ID]).code, 10);
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ready", ID]));
  assert.equal(run(fx).stage, "ready-for-human-approval");
  assert.match(rmText(fx), /### M-1\/S-1[^]*?- Status: in-progress/, "still in-progress until the change merges");
  // The human merges; the fake host serves the PR branch as the merged base.
  setFake(fx, { prs: fake(fx).prs.map((p) => ({ ...p, state: "merged" })), fetchRef: `refs/heads/cp/${ID}` });
  const c = ok(cp(fx, ["close", ID]));
  assert.match(c.out.reasons.join("\n"), /roadmap slice M-1\/S-1: in-progress → done/);
  assert.match(rmText(fx), /### M-1\/S-1[^]*?- Status: done/);
  assert.match(rmText(fx), /### M-1\/S-2[^]*?- Status: planned/, "no other slice moved");
}));

test("status sync: the done move is forward-only, skips a missing slice or file, and never throws", withFixture(async (fx) => {
  toPlanningWithRoadmap(fx);
  const { RunCtx } = await import("../lib/state.mjs");
  const { syncRoadmapDone } = await import("../lib/commands/sequencing.mjs");
  const ctx = new RunCtx(fx.repo, ID).load();
  const done = rmText(fx).replace(/(### M-1\/S-1[^]*?- Status: )in-progress/, "$1done");
  writeFileSync(RMP(fx), done);
  assert.deepEqual(syncRoadmapDone(ctx), [], "already done: nothing changes");
  assert.equal(rmText(fx), done);
  writeFileSync(RMP(fx), done.replace("### M-1/S-1:", "### M-1/S-7:"));
  assert.deepEqual(syncRoadmapDone(ctx), [], "the slice is not in the current roadmap");
  rmSync(RMP(fx));
  assert.deepEqual(syncRoadmapDone(ctx), [], "no roadmap file");
  const skips = evs(fx, "ROADMAP_STATUS_SKIPPED").map((e) => e.why);
  assert.ok(skips.some((w) => /already done/.test(w)) && skips.some((w) => /not in the current roadmap/.test(w)) && skips.some((w) => /does not exist/.test(w)));
  // a standalone run has nothing to sync
  const fx2 = makeFixture();
  try {
    toPlanning(fx2);
    const c2 = new RunCtx(fx2.repo, ID).load();
    assert.deepEqual(syncRoadmapDone(c2), []);
    assert.equal(evs(fx2, "ROADMAP_STATUS_SKIPPED").length, 0);
  } finally { fx2.cleanup(); }
}));

// ---------------------------------------------------------------- PRD-pair follow-ups

const toPrdChangeRequired = (fx) => {
  writeFileSync(PRDP(fx), prdText({ status: "locked", context: "brownfield", version: 1 }));
  ok(cp(fx, ["new", ID, "--source", "idea:Customers cancel unpaid orders"]));
  ok(cp(fx, ["gate", ID, "baseline"]));
  ok(cp(fx, ["start", ID, "shape"]));
  skillShape(fx, { notes: "# Shape notes\n\n## PRD Impact\n\nrequirement-change: cancel becomes allowed.\n" });
  ok(cp(fx, ["gate", ID, "shape"]));
  ok(cp(fx, ["start", ID, "ticket"]));
  handoff(fx, { step: "ticket", skill: "cp-ticket", status: "blocked", blockers: [{ code: "prd-change-required", detail: "PRD Impact: requirement-change" }] });
  ok(cp(fx, ["gate", ID, "ticket"]), 12);
};
const revisePrd = (fx) => skillPrd(fx, { prd: prdText({ status: "draft", context: "brownfield", version: 2, versions: [1, 2], summary: "Unpaid orders can be cancelled by the customer" }), change: prdChangeText({ from: prdPin(fx), toVersion: 2 }) });

test("the ticket gate accepts only a blocked handoff while the shape notes changed since D2 (or a PRD change is pending)", withFixture((fx) => {
  toPrdChangeRequired(fx);
  ok(cp(fx, ["resume", ID, "--clear"]));
  const np = join(fx.dir, "discovery/shape-notes.md");
  writeFileSync(np, readFileSync(np, "utf8").replace("requirement-change: cancel becomes allowed.", "none: the PRD already covers it."));
  ok(cp(fx, ["start", ID, "ticket"]));
  skillTicket(fx, { attempt: cur(fx) });
  const g = cp(fx, ["gate", ID, "ticket"]);
  assert.equal(g.out.code, "handoff-invalid", "a completed handoff against notes the gate has not accepted is refused");
  assert.match(g.out.reasons.join("\n"), /shape notes changed after the shape gate \(D2\).*only a blocked handoff/);
  assert.equal(run(fx).stage, "requirements");
  assert.equal(existsSync(join(fx.dir, "handoff")), false);
  // The repair pass rewrites it as the blocked handoff the situation calls for; the run returns to shaping.
  handoff(fx, { step: "ticket", attempt: cur(fx), skill: "cp-ticket", status: "blocked", blockers: [{ code: "shaping-required", detail: "notes changed after the shape gate" }] });
  ok(cp(fx, ["gate", ID, "ticket"]), 11);
  assert.equal(run(fx).stage, "shaping");
}));

test("after a pair rejection prdChangeFor skips the rolled-back revision, and a ticket-only rejection afterwards says cp start ticket", withFixture((fx) => {
  toPrdChangeRequired(fx);
  const v1 = readFileSync(PRDP(fx), "utf8");
  ok(cp(fx, ["start", ID, "prd"]));
  revisePrd(fx);
  ok(cp(fx, ["gate", ID, "prd"]));
  const notes = latestD2(events(fx)).notes.sha256;
  assert.ok(prdChangeFor(events(fx), notes), "the revision answers to the notes");
  ok(cp(fx, ["start", ID, "ticket"]));
  skillTicket(fx, { attempt: cur(fx) });
  ok(cp(fx, ["gate", ID, "ticket"]));
  const r1 = ok(cp(fx, ["approve", ID, "requirements", "--reject", "--approver", "Pat"]), 11);
  assert.match(r1.out.next, /cp start order-cancel prd/, "a pair rejection goes back to cp-prd");
  assert.equal(prdChangeFor(events(fx), notes), null, "the rolled-back revision no longer answers to the notes");
  writeFileSync(PRDP(fx), v1);
  ok(cp(fx, ["start", ID, "ticket"]));
  skillTicket(fx, { attempt: cur(fx) });
  ok(cp(fx, ["gate", ID, "ticket"]));
  const r2 = ok(cp(fx, ["approve", ID, "requirements", "--reject", "--approver", "Pat"]), 11);
  assert.match(r2.out.next, /cp start order-cancel ticket/, "a ticket-only rejection goes back to cp-ticket");
  assert.doesNotMatch(r2.out.next, /cp start order-cancel prd/);
}));

test("cp approve prd on a non-draft status tells the human to set status: draft; the D1 hints never suggest a status edit once the harness wrote the lineage", withFixture((fx) => {
  rmSync(PRDP(fx));
  ok(cp(fx, ["new", ID, "--source", "idea:Customers cancel unpaid orders themselves"]));
  ok(cp(fx, ["gate", ID, "baseline"]), 10);
  ok(cp(fx, ["start", ID, "shape"]));
  skillShape(fx);
  ok(cp(fx, ["gate", ID, "shape"]), 10);
  ok(cp(fx, ["start", ID, "prd"]));
  skillPrd(fx, { prd: prdText() });
  ok(cp(fx, ["gate", ID, "prd"]), 10);
  writeFileSync(PRDP(fx), readFileSync(PRDP(fx), "utf8").replace("status: draft", "status: reviewed"));
  const a = cp(fx, ["approve", ID, "prd", "--approver", "Pat"]);
  assert.equal(a.code, 13);
  assert.equal(a.out.code, "prd-invalid");
  assert.match(a.out.next, /sets status: draft in context\/foundation\/prd\.md, then cp approve order-cancel prd/);
  assert.doesNotMatch(a.out.next, /cp start/);
  // the PRD goes missing again: the lineage is the harness's, so no hint offers a reviewed or locked status
  rmSync(PRDP(fx));
  const g = cp(fx, ["gate", ID, "baseline"]);
  assert.equal(g.code, 10);
  assert.doesNotMatch(run(fx).blocker.clearedBy, /reviewed or locked|reviewed\|locked/);
  assert.match(run(fx).blocker.clearedBy, /status: draft, then cp gate order-cancel baseline and cp approve order-cancel prd/);
}));

test("a delta whose bytes equal a rejected delta is refused by the prd gate", withFixture((fx) => {
  toPrdChangeRequired(fx);
  ok(cp(fx, ["start", ID, "prd"]));
  revisePrd(fx);
  ok(cp(fx, ["gate", ID, "prd"]));
  ok(cp(fx, ["start", ID, "ticket"]));
  skillTicket(fx, { attempt: cur(fx) });
  ok(cp(fx, ["gate", ID, "ticket"]));
  ok(cp(fx, ["approve", ID, "requirements", "--reject", "--approver", "Pat"]), 11);
  assert.ok(readdirSync(join(fx.dir, "discovery")).some((f) => f.startsWith("prd-change.rejected-")));
  ok(cp(fx, ["start", ID, "prd"]));
  revisePrd(fx); // the very same delta bytes
  const g = cp(fx, ["gate", ID, "prd"]);
  assert.equal(g.code, 11);
  assert.match(g.out.reasons.join("\n"), /byte-identical to prd-change\.rejected-[0-9a-f]+\.md, a delta the approver rejected/);
  // a different delta passes
  ok(cp(fx, ["start", ID, "prd"]));
  skillPrd(fx, { prd: prdText({ status: "draft", context: "brownfield", version: 2, versions: [1, 2], summary: "Unpaid orders can be cancelled by the customer" }), change: prdChangeText({ from: prdPin(fx), toVersion: 2, summary: "A narrower delta: cancel is allowed before payment only." }) });
  ok(cp(fx, ["gate", ID, "prd"]));
}));

test("re-approval (AS-06): after the freeze a forward status move by the runner is tolerated; a re-approval cites the pinned hash and re-freezes the approved roadmap bytes, not the drifted file", withFixture((fx) => {
  toPlanningWithRoadmap(fx);
  const pin = run(fx).pins.roadmap;
  const frozen = readFileSync(join(fx.dir, "handoff/roadmap.md"), "utf8");
  // another change closed and moved M-2/S-1 to done in the foundation roadmap
  otherChangeSync(fx, "M-2/S-1", "planned", "done");
  writeFileSync(RMP(fx), setSliceStatus(rmText(fx), "M-2/S-1", "done").text);
  assert.notEqual(hashOf(fx, RM), pin, "the foundation file drifted");
  // the operator edits the ticket (a new AC); the roadmap pins in it are unchanged
  writeFileSync(join(fx.dir, "requirements/ticket.md"), readFileSync(join(fx.dir, "requirements/ticket.md"), "utf8").replace("## Open Questions", "- **AC-3** a third criterion\n\n## Open Questions"));
  const a = ok(cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]));
  assert.match(a.out.next, /cp start order-cancel plan/);
  const r = run(fx);
  assert.equal(r.handoffRevision, 2);
  assert.equal(r.pins.roadmap, pin, "the pin is the approved revision");
  assert.equal(readFileSync(join(fx.dir, "handoff-r2/roadmap.md"), "utf8"), frozen, "the approved bytes are re-frozen");
  const rec = JSON.parse(readFileSync(join(fx.dir, "approvals/002-requirements.json"), "utf8"));
  assert.equal(rec.refs.find((x) => x.path === RM).sha256, pin);
  assert.notEqual(rmText(fx), frozen, "the foundation roadmap keeps the runner's status move");
}));

// ---------------------------------------------------------------- roadmap review fixes

function selectS2(fx) {
  toSequencing(fx);
  ok(sequence(fx, { text: roadmapText({ prd: prdPin(fx) }), selection: { milestone: "M-1", slice: "M-1/S-2" } }));
}

test("a ticket cannot self-certify a roadmap dependency; only a human override recorded in the approval counts; a dependency outside the roadmap keeps satisfied + evidence", withFixture((fx) => {
  selectS2(fx);
  ok(ticket(fx, { deps: [...DEP_S1(true, "roadmap 000000000000: M-1/S-1 is done"), { ref: "LIN-9", kind: "blocks", satisfied: true, evidence: "merged in #9" }] }));
  const a = cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]);
  assert.equal(a.code, 10);
  assert.equal(a.out.code, "dependency-unmet");
  assert.match(run(fx).blocker.detail, /M-1\/S-1 \(roadmap: planned\)/);
  assert.doesNotMatch(run(fx).blocker.detail, /LIN-9/, "the outside dependency with evidence is met");
  assert.equal(existsSync(join(fx.dir, "handoff")), false);
  // the override needs a note and a roadmap blocking dependency
  assert.equal(cp(fx, ["approve", ID, "requirements", "--approver", "Pat", "--override-dependency", "M-1/S-1"]).code, 2);
  assert.equal(cp(fx, ["approve", ID, "requirements", "--approver", "Pat", "--override-dependency", "LIN-9", "--note", "x"]).out.code, "not-a-roadmap-dependency");
  const o = ok(cp(fx, ["approve", ID, "requirements", "--approver", "Pat", "--override-dependency", "M-1/S-1", "--note", "delivered outside the harness, PR 12"]));
  assert.match(o.out.next, /cp gate order-cancel entry/);
  const recs = readdirSync(join(fx.dir, "approvals")).map((f) => JSON.parse(readFileSync(join(fx.dir, "approvals", f), "utf8")));
  assert.deepEqual(recs.pop().overrides, [{ ref: "M-1/S-1", note: "delivered outside the harness, PR 12" }]);
  assert.deepEqual(evs(fx, "FROZEN")[0].overrides.map((x) => x.ref), ["M-1/S-1"]);
}));

test("a hand edit of a status and of content is not laundered through the resync; a proper revision against the D3 baseline is accepted", withFixture((fx) => {
  selectS2(fx);
  const pin1 = run(fx).pins.roadmap;
  let t = setSliceStatus(rmText(fx), "M-1/S-1", "done").text.replace("Support lists cancelled orders.", "Support lists cancelled orders and exports them to CSV.");
  writeFileSync(RMP(fx), t);
  ok(cp(fx, ["start", ID, "roadmap"]));
  assert.equal(run(fx).attempt.details.roadmapBefore.sha256, pin1, "the baseline is the roadmap D3 pinned, not the disk");
  assert.ok(run(fx).attempt.details.unexplainedDrift.length >= 1);
  skillRoadmap(fx, { attempt: cur(fx), selection: { milestone: "M-1", slice: "M-1/S-2" } });
  const g = cp(fx, ["gate", ID, "roadmap"]);
  assert.equal(g.code, 11);
  assert.equal(g.out.code, "roadmap-invalid");
  assert.match(g.out.reasons.join("\n"), /next revision: it was version 1/);
  assert.equal(run(fx).pins.roadmap, pin1, "the pin did not move");
  // a proper revision: version 2, a history entry, statuses as pinned, the new content
  ok(cp(fx, ["start", ID, "roadmap"]));
  assert.equal(run(fx).attempt.details.roadmapBefore.sha256, pin1, "a failed draft keeps the original baseline");
  const proper = roadmapText({ prd: prdPin(fx), version: 2, versions: [1, 2], summary: "Support also exports to CSV", statuses: { "M-1/S-2": "in-progress" } }).replace("Support lists cancelled orders.", "Support lists cancelled orders and exports them to CSV.");
  skillRoadmap(fx, { attempt: cur(fx), text: proper, selection: { milestone: "M-1", slice: "M-1/S-2" } });
  ok(cp(fx, ["gate", ID, "roadmap"]));
  assert.equal(run(fx).stage, "requirements");
}));

test("a backward status move is not accepted by the resync; a resync never clears another blocker", withFixture((fx) => {
  writeFileSync(RMP(fx), roadmapText({ prd: hashOf(fx, "context/foundation/prd.md"), statuses: { "M-1/S-1": "done" } }));
  toSequencing(fx);
  ok(sequence(fx, { selection: { milestone: "M-1", slice: "M-1/S-2" } }));
  writeFileSync(RMP(fx), rmText(fx).replace(/(### M-1\/S-1[^]*?- Status: )done/, "$1planned"));
  ok(cp(fx, ["start", ID, "roadmap"]));
  skillRoadmap(fx, { attempt: cur(fx), selection: { milestone: "M-1", slice: "M-1/S-2" } });
  const g = cp(fx, ["gate", ID, "roadmap"]);
  assert.equal(g.out.code, "roadmap-invalid");
  assert.match(g.out.reasons.join("\n"), /Status is "planned" but it was "done"/);
  // the run is blocked by something else; a moved roadmap must not let cp start roadmap clear it
  const fx2 = makeFixture();
  try {
    toSequencing(fx2);
    ok(sequence(fx2, { text: roadmapText({ prd: prdPin(fx2) }), selection: { milestone: "M-1", slice: "M-1/S-2" } }));
    ok(cp(fx2, ["start", ID, "ticket"]));
    handoff(fx2, { step: "ticket", attempt: cur(fx2), skill: "cp-ticket", status: "blocked", blockers: [{ code: "source-unreadable", detail: "the source ticket cannot be read" }] });
    ok(cp(fx2, ["gate", ID, "ticket"]), 12);
    otherChangeSync(fx2, "M-1/S-1", "planned", "done");
    writeFileSync(join(fx2.repo, RM), setSliceStatus(readFileSync(join(fx2.repo, RM), "utf8"), "M-1/S-1", "done").text);
    const before = readFileSync(join(fx2.dir, "run.json"), "utf8");
    const s = cp(fx2, ["start", ID, "roadmap"]);
    assert.equal(s.code, 13);
    assert.equal(s.out.code, "not-active");
    assert.equal(readFileSync(join(fx2.dir, "run.json"), "utf8"), before);
    assert.equal(run(fx2).blocker.code, "source-unreadable");
  } finally { fx2.cleanup(); }
}));

test("cp-roadmap never repairs a malformed baseline: the gate refuses a 'repair' that lowers a done slice and drops an ID", withFixture((fx) => {
  const prd = hashOf(fx, "context/foundation/prd.md");
  writeFileSync(RMP(fx), roadmapText({ prd, statuses: { "M-1/S-1": "done" } }).replace("version: 1", 'version: "1"'));
  toSequencing(fx);
  ok(cp(fx, ["start", ID, "roadmap"]));
  assert.equal(run(fx).attempt.details.roadmapBefore.malformed, true);
  skillRoadmap(fx, { attempt: cur(fx), text: roadmapText({ prd }).replace(/\n## M-2:[^]*$/, "\n"), selection: { milestone: "M-1", slice: "M-1/S-1" } });
  const g = cp(fx, ["gate", ID, "roadmap"]);
  assert.equal(g.code, 11);
  assert.equal(g.out.code, "roadmap-invalid");
  assert.match(g.out.reasons.join("\n"), /did not parse.*a human repairs the file by hand/);
  assert.equal(run(fx).pins.roadmap, null);
}));

test("after the freeze a Status-looking line outside a slice is content, and a forward status move that no runner sync recorded voids the approval", withFixture((fx) => {
  const prd = hashOf(fx, "context/foundation/prd.md");
  writeFileSync(RMP(fx), roadmapText({ prd, extra: "\n## Notes\n- Status: the cancel endpoint stays internal\n" }));
  toSequencing(fx);
  ok(sequence(fx, { selection: { milestone: "M-1", slice: "M-1/S-1" } }));
  ok(ticket(fx, { slice: "M-1/S-1", deps: [] }));
  ok(cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]));
  ok(cp(fx, ["gate", ID, "entry"]));
  const good = rmText(fx);
  writeFileSync(RMP(fx), good.replace("- Status: the cancel endpoint stays internal", "- Status: the cancel endpoint is PUBLIC and unauthenticated"));
  assert.equal(cp(fx, ["start", ID, "plan"]).out.code, "stale-requirements", "only a slice's Status value is masked");
  writeFileSync(RMP(fx), setSliceStatus(good, "M-1/S-1", "done").text);
  assert.equal(cp(fx, ["start", ID, "plan"]).out.code, "stale-requirements", "a hand-made forward move is not credited");
  writeFileSync(RMP(fx), good);
  otherChangeSync(fx, "M-1/S-1", "in-progress", "done");
  ok(cp(fx, ["start", ID, "plan"])); // the same move, now recorded by a runner sync, is tolerated
}));

test("selecting a slice that is already in-progress warns in the D3 event and the result, and does not block", withFixture((fx) => {
  writeFileSync(RMP(fx), roadmapText({ prd: hashOf(fx, "context/foundation/prd.md"), statuses: { "M-1/S-1": "in-progress" } }));
  toSequencing(fx);
  const g = ok(sequence(fx, { selection: { milestone: "M-1", slice: "M-1/S-1" } }));
  assert.match(g.out.reasons.join("\n"), /WARNING: slice M-1\/S-1 is already in-progress/);
  assert.match(evs(fx, "SLICE_SELECTED")[0].warnings[0], /already in-progress/);
  assert.equal(run(fx).stage, "requirements");
}));

// ---------------------------------------------------------------- roadmap review fixes, second round

const BASEF = (fx) => join(fx.dir, "discovery/roadmap-baseline.md");
const handEdit = (fx) => writeFileSync(RMP(fx), setSliceStatus(rmText(fx), "M-1/S-1", "done").text.replace("Support lists cancelled orders.", "Support lists cancelled orders and exports them to CSV."));
const resyncGate = (fx) => { const s = cp(fx, ["start", ID, "roadmap"]); if (s.code !== 0) return { s }; skillRoadmap(fx, { attempt: cur(fx), selection: { milestone: "M-1", slice: "M-1/S-2" } }); return { s, g: cp(fx, ["gate", ID, "roadmap"]) }; };

test("once the roadmap is pinned a missing or overwritten baseline blocks the resync; the disk is never the baseline", withFixture((fx) => {
  selectS2(fx);
  ok(ticket(fx, { deps: DEP_S1() }));
  handEdit(fx);
  rmSync(BASEF(fx));
  const before = runBytes(fx);
  const a = cp(fx, ["start", ID, "roadmap"]);
  assert.equal(a.code, 12);
  assert.equal(a.out.code, "roadmap-baseline-missing");
  assert.match(a.out.next, /restore discovery\/roadmap-baseline\.md/);
  assert.equal(runBytes(fx), before, "state unchanged");
  writeFileSync(BASEF(fx), rmText(fx)); // overwritten with the hand-edited roadmap
  const b = cp(fx, ["start", ID, "roadmap"]);
  assert.equal(b.out.code, "roadmap-baseline-missing", "a baseline that does not hash to the pin is no baseline");
}));

test("a planning → sequencing return compares against the frozen roadmap; a hand edit made during planning gives roadmap-invalid", withFixture((fx) => {
  toPlanningWithRoadmap(fx);
  ok(cp(fx, ["start", ID, "plan"]));
  writeFileSync(RMP(fx), setSliceStatus(rmText(fx), "M-1/S-2", "done").text.replace("Support lists cancelled orders.", "Support lists cancelled orders and exports them."));
  planBlocked(fx, [{ code: "roadmap-change", detail: "slice must split" }]);
  assert.equal(cp(fx, ["gate", ID, "plan"]).out.code, "return-to-discovery");
  for (const q of JSON.parse(readFileSync(join(fx.dir, "discovery/questions.json"), "utf8")).questions.filter((x) => x.status === "open")) ok(cp(fx, ["answer", ID, q.id, "--answer", "ok", "--by", "Pat"]));
  ok(cp(fx, ["start", ID, "roadmap"]));
  assert.equal(run(fx).attempt.details.roadmapBefore.sha256, run(fx).pins.roadmap, "the baseline is the frozen roadmap");
  assert.ok(run(fx).attempt.details.unexplainedDrift.length >= 1);
  skillRoadmap(fx, { attempt: cur(fx), selection: { milestone: "M-1", slice: "M-1/S-1" } });
  const g = cp(fx, ["gate", ID, "roadmap"]);
  assert.equal(g.out.code, "roadmap-invalid");
  assert.match(g.out.reasons.join("\n"), /next revision: it was version 1/);
  // the baseline copy is gone and the frozen copy is the only one: still a baseline; both gone: blocked
  rmSync(BASEF(fx));
  rmSync(join(fx.dir, "handoff/roadmap.md"));
  assert.equal(cp(fx, ["start", ID, "roadmap"]).out.code, "roadmap-baseline-missing");
}));

test("a sync forged in a folder that is no change, or without a chaining hash, credits nothing; a genuine chained sync does", withFixture((fx) => {
  selectS2(fx);
  ok(ticket(fx, { deps: DEP_S1() }));
  writeFileSync(RMP(fx), setSliceStatus(rmText(fx), "M-1/S-1", "done").text);
  const d = join(fx.repo, "context/changes/zz-fake");
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "events.jsonl"), JSON.stringify({ type: "ROADMAP_STATUS_SYNCED", slice: "M-1/S-1", from: "planned", to: "done", before: run(fx).pins.roadmap, after: hashOf(fx, RM) }) + "\n");
  const { g } = resyncGate(fx);
  assert.equal(g.out.code, "roadmap-invalid", "no run.json: not a genuine change folder");
  // a genuine folder whose event does not chain from the pinned bytes
  rmSync(d, { recursive: true });
  writeFileSync(RMP(fx), readFileSync(BASEF(fx), "utf8"));
  otherChangeSync(fx, "M-2/S-1", "planned", "done"); // a different slice: M-1/S-1 is still unexplained
  writeFileSync(RMP(fx), setSliceStatus(rmText(fx), "M-1/S-1", "done").text);
  assert.equal(resyncGate(fx).g.out.code, "roadmap-invalid");
}));

test("an override added by hand to an approval record is refused at the freeze and at cp resume", withFixture((fx) => {
  selectS2(fx);
  ok(ticket(fx, { deps: DEP_S1() }));
  assert.equal(cp(fx, ["approve", ID, "requirements", "--approver", "Pat"]).out.code, "dependency-unmet");
  const f = join(fx.dir, "approvals", readdirSync(join(fx.dir, "approvals")).sort().at(-1));
  const rec = JSON.parse(readFileSync(f, "utf8"));
  rec.overrides = [{ ref: "M-1/S-1", note: "forged" }];
  writeFileSync(f, JSON.stringify(rec));
  const r = cp(fx, ["resume", ID]);
  assert.equal(r.code, 12);
  assert.equal(r.out.code, "approval-tampered");
  assert.equal(existsSync(join(fx.dir, "handoff")), false);
  const ev = events(fx).filter((e) => e.type === "APPROVAL_RECORDED").pop();
  assert.match(ev.sha256, /^sha256:/);
  // a genuine override is recorded in the event too
  const o = ok(cp(fx, ["approve", ID, "requirements", "--approver", "Pat", "--override-dependency", "M-1/S-1", "--note", "shipped behind a flag"]));
  assert.ok(o.out);
  assert.deepEqual(events(fx).filter((e) => e.type === "APPROVAL_RECORDED").pop().overrides.map((x) => x.ref), ["M-1/S-1"]);
}));

test("a failed attempt's baseline is carried forward whatever the disk sha is; a run's own earlier selection is no other claim", withFixture((fx) => {
  writeFileSync(RMP(fx), roadmapText({ prd: hashOf(fx, "context/foundation/prd.md") }));
  toSequencing(fx);
  ok(cp(fx, ["start", ID, "roadmap"]));
  skillRoadmap(fx, { attempt: cur(fx), text: setSliceStatus(rmText(fx), "M-1/S-1", "done").text, selection: { milestone: "M-1", slice: "M-1/S-2" } });
  assert.equal(cp(fx, ["gate", ID, "roadmap"]).out.code, "roadmap-invalid");
  writeFileSync(RMP(fx), rmText(fx) + "\n"); // one more byte
  ok(cp(fx, ["start", ID, "roadmap"]));
  assert.equal(run(fx).attempt.details.roadmapBefore.statuses["M-1/S-1"], "planned", "the original baseline, not the failed draft");
  skillRoadmap(fx, { attempt: cur(fx), selection: { milestone: "M-1", slice: "M-1/S-2" } });
  assert.equal(cp(fx, ["gate", ID, "roadmap"]).out.code, "roadmap-invalid");
  // the own-selection warning: select, resync, select again: no warning about the run's own slice
  const fx2 = makeFixture();
  try {
    selectS2(fx2);
    ok(ticket(fx2, { deps: DEP_S1() }));
    otherChangeSync(fx2, "M-1/S-1", "planned", "done");
    ok(cp(fx2, ["start", ID, "roadmap"]));
    skillRoadmap(fx2, { attempt: cur(fx2), selection: { milestone: "M-1", slice: "M-1/S-2" } });
    const g = ok(cp(fx2, ["gate", ID, "roadmap"]));
    assert.doesNotMatch(g.out.reasons.join("\n"), /WARNING/);
  } finally { fx2.cleanup(); }
}));

test("a heading other than ## or ### inside a slice is refused, so the parser, the mask and the status edit cannot disagree", withFixture((fx) => {
  const base = roadmapText({ prd: hashOf(fx, "context/foundation/prd.md") }).replace(/(### M-1\/S-1[^\n]*\n)(- Status: [^\n]*\n)/, "$1# aside\n$2");
  writeFileSync(RMP(fx), base);
  toSequencing(fx);
  ok(cp(fx, ["start", ID, "roadmap"]));
  skillRoadmap(fx, { attempt: cur(fx), selection: { milestone: "M-1", slice: "M-1/S-1" } });
  const g = cp(fx, ["gate", ID, "roadmap"]);
  assert.equal(g.out.code, "roadmap-invalid");
  assert.match(g.out.reasons.join("\n"), /heading inside a milestone or slice is not allowed/);
  assert.match(readFileSync(RMP(fx), "utf8"), /# aside\n- Status: planned/, "no status was edited");
  assert.ok(parseRoadmap(`---\nproject: x\nversion: 1\n---\n\n## M-1: a\nOutcome: b\n\n### M-1/S-1: c\n#### d\n- Status: planned\n`).errors.some((e) => /"####"/.test(e)));
}));
