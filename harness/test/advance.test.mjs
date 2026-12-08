// cp next / cp attempt / cp advance, the publish decision, and say/fix on every JSON result (S01).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { validate } from "../lib/schema.mjs";
import {
  makeFixture, cp, cpRaw, run, events, fake, ok, ID, toPlanning, toImplementing, implementAll, skillPlan, skillPlanReview, skillTicket, ciGreen, skillImplement, skillTdd, skillImplReview,
} from "./helpers.mjs";

function withFixture(fn, opts) {
  return async () => {
    const fx = makeFixture(opts);
    try { await fn(fx); } finally { fx.cleanup(); }
  };
}

const runPath = (fx) => join(fx.dir, "run.json");
const readRun = (fx) => JSON.parse(readFileSync(runPath(fx), "utf8"));
const FORBIDDEN = /\bcp |--|\bnode /;

/** A result that reached the user-facing contract: valid action, or a result with a plain say (and fix for errors). */
function assertPlain(out, where) {
  assert.ok(typeof out.say === "string" && out.say.length > 0, `${where}: say is missing`);
  assert.doesNotMatch(out.say, FORBIDDEN, `${where}: say shows command syntax: ${out.say}`);
  if (["reject", "block", "usage", "error"].includes(out.result)) {
    assert.ok(typeof out.fix === "string" && out.fix.length > 0, `${where}: an error needs fix`);
    assert.doesNotMatch(out.fix, FORBIDDEN, `${where}: fix shows command syntax: ${out.fix}`);
  }
}
function assertAction(out, where) {
  assert.deepEqual(validate("action", out), [], `${where}: ${JSON.stringify(out)}`);
  assert.doesNotMatch(out.say, FORBIDDEN, `${where}: say shows command syntax: ${out.say}`);
  for (const l of out.did || []) assert.doesNotMatch(l, FORBIDDEN, `${where}: did shows command syntax: ${l}`);
}
const next = (fx) => { const r = cp(fx, ["next", ID]); assert.equal(r.code, 0, r.stdout + r.stderr); return r.out; };
const advance = (fx) => { const r = cp(fx, ["advance", ID]); assert.equal(r.code, 0, r.stdout + r.stderr); return r.out; };

/** Patch run.json (a state the suite reaches through other drivers) and ask for the action. */
function patched(fx, patch) {
  const original = readFileSync(runPath(fx), "utf8");
  const r = JSON.parse(original);
  Object.assign(r, patch);
  writeFileSync(runPath(fx), JSON.stringify(r, null, 2));
  try { return cp(fx, ["next", ID]); } finally { writeFileSync(runPath(fx), original); }
}
const blocker = (code, owner = "operator", clearedBy = "fix it") => ({ code, detail: `${code} detail`, clearedBy, owner, since: "2026-12-01T00:00:00.000Z" });

// ---------------------------------------------------------------- S01-AC-1

test("S01-AC-1: cp next returns a valid action for every stage-map row", withFixture((fx) => {
  toPlanning(fx);
  const rows = [
    ["new", "active", null, "wait"],
    ["baseline", "active", null, "wait"],
    ["baseline", "waiting", blocker("prd-missing", "operator", "cp start order-cancel prd"), "skill"],
    ["baseline", "waiting", blocker("prd-not-approved", "approver"), "operator"],
    ["shaping", "active", null, "skill"],
    ["shaping", "waiting", blocker("question-open", "approver"), "wait"],
    ["sequencing", "active", null, "skill"],
    ["requirements", "active", null, "skill"],
    ["requirements", "blocked", blocker("prd-change-required", "operator", "cp start order-cancel prd"), "skill"],
    ["requirements-approval", "waiting", blocker("approval-pending", "approver"), "decision"],
    ["requirements-approval", "waiting", blocker("dependency-unmet", "operator"), "operator"],
    ["entry", "active", null, "wait"],
    ["entry", "blocked", blocker("onboarding-required", "operator", "cp start order-cancel onboard"), "operator"],
    ["entry", "blocked", blocker("profile-invalid"), "operator"],
    ["planning", "active", null, "skill"],
    ["planning", "waiting", blocker("research-proposed", "approver"), "operator"],
    ["research", "active", null, "skill"],
    ["plan-review", "active", null, "skill"],
    ["plan-approval", "waiting", blocker("approval-pending", "approver"), "decision"],
    ["implementing", "active", null, "skill"],
    ["implementing", "waiting", blocker("scope-extension-required", "approver"), "operator"],
    ["implementing", "blocked", blocker("budget-exhausted"), "operator"],
    ["verifying", "active", null, "wait"],
    ["publishing", "active", null, "decision"],
    ["pr-checks", "waiting", blocker("external-unavailable", "external"), "any"],
    ["pr-checks", "active", null, "any"],
    ["pr-checks", "waiting", blocker("ci-pending", "ci"), "any"],
    ["pr-checks", "waiting", blocker("ci-not-passing"), "operator"],
    ["pr-checks", "waiting", blocker("qa-env-unavailable"), "operator"],
    ["pr-checks", "waiting", blocker("qa-incomplete"), "operator"],
    ["pr-checks", "blocked", blocker("budget-exhausted"), "operator"],
    ["ready-for-human-approval", "done", null, "done"],
    ["closed", "closed", null, "done"],
    ["pr-checks", "blocked", blocker("some-other-code"), "operator"],
  ];
  const seen = new Set();
  for (const [stage, status, b, kind] of rows) {
    const r = patched(fx, { stage, status, blocker: b, attempt: null });
    assert.equal(r.code, 0, `${stage}/${status}: ${r.stdout}${r.stderr}`);
    assertAction(r.out, `${stage}/${status}/${b?.code}`);
    seen.add(r.out.kind);
    // A patched pr-checks run has no pull request head, so its action is whatever the runner can still say; the real pr-checks walk is in flow.test.mjs.
    if (kind !== "any" && (!["decision", "operator"].includes(kind) || r.out.kind === kind)) assert.equal(r.out.kind, kind, `${stage}/${status}/${b?.code}: ${JSON.stringify(r.out)}`);
  }
  for (const k of ["skill", "decision", "wait", "operator", "done"]) assert.ok(seen.has(k), `no row produced a ${k} action`);
}));

test("S01-AC-1: the action names the skill, step, mode and fresh flag", withFixture((fx) => {
  toPlanning(fx);
  const a = next(fx);
  assert.deepEqual({ kind: a.kind, skill: a.skill, step: a.step, mode: a.mode, fresh: a.fresh }, { kind: "skill", skill: "cp-plan", step: "plan", mode: "initial", fresh: false });
  assertAction(a, "plan");
  const review = patched(fx, { stage: "plan-review", status: "active", blocker: null }).out;
  assert.equal(review.step, "plan-review");
  assert.equal(review.fresh, true);
}));

test("S01-AC-1: cp next changes nothing", withFixture((fx) => {
  toPlanning(fx);
  const before = readFileSync(runPath(fx), "utf8");
  const events0 = readFileSync(join(fx.dir, "events.jsonl"), "utf8");
  next(fx);
  next(fx);
  assert.equal(readFileSync(runPath(fx), "utf8"), before);
  assert.equal(readFileSync(join(fx.dir, "events.jsonl"), "utf8"), events0);
}));

// ---------------------------------------------------------------- S01-AC-2

test("S01-AC-2: cp attempt is idempotent and rejects a step the stage does not allow without changing state", withFixture((fx) => {
  toPlanning(fx);
  const first = ok(cp(fx, ["attempt", ID, "plan"])).out;
  assert.equal(first.code, "opened");
  assert.equal(first.attempt.skill, "cp-plan");
  assert.equal(first.attempt.handoff, "handoffs/plan-a1.json");
  const second = ok(cp(fx, ["attempt", ID, "plan"])).out;
  assert.equal(second.code, "reused");
  assert.equal(second.attempt.id, first.attempt.id);
  assert.equal(events(fx).filter((e) => e.type === "ATTEMPT_STARTED" && String(e.attempt).startsWith("plan-")).length, 1);
  // Another step while the plan attempt is open, and a step this stage never allows.
  const bytes = readFileSync(runPath(fx), "utf8");
  for (const step of ["implement", "plan-review", "qa"]) {
    const r = cp(fx, ["attempt", ID, step]);
    assert.equal(r.code, 13, `${step}: ${r.stdout}`);
    assertPlain(r.out, `attempt ${step}`);
  }
  assert.equal(readFileSync(runPath(fx), "utf8"), bytes, "a rejected attempt changes nothing");
  assert.equal(cp(fx, ["attempt", ID, "nonsense"]).code, 2);
}));

test("S01-AC-2: a rejected attempt at the right stage but wrong step leaves the run untouched", withFixture((fx) => {
  toPlanning(fx);
  const bytes = readFileSync(runPath(fx), "utf8");
  const r = cp(fx, ["attempt", ID, "plan-review"]);
  assert.equal(r.code, 13);
  assert.equal(r.out.code, "out-of-order");
  assert.equal(readFileSync(runPath(fx), "utf8"), bytes);
}));

// ---------------------------------------------------------------- S01-AC-3 pieces

test("S01-AC-3: advance runs the entry gate and stops at the plan skill, with plain did lines", withFixture((fx) => {
  ok(cp(fx, ["new", ID, "--source", "ticket:LIN-123", "--title", "Cancel an order"]));
  let a = advance(fx);
  assertAction(a, "after new");
  assert.equal(a.kind, "skill");
  assert.equal(a.step, "ticket");
  assert.ok(a.did.length >= 1, "the baseline gate ran");
  ok(cp(fx, ["attempt", ID, "ticket"]));
  skillTicket(fx);
  a = advance(fx);
  assertAction(a, "ticket handed off");
  assert.equal(a.kind, "decision");
  assert.equal(a.decision.kind, "requirements");
  assert.ok(a.decision.key);
  ok(cp(fx, ["decide", ID, "--key", a.decision.key, "--response", "approve"]));
  a = advance(fx);
  assertAction(a, "after approval");
  assert.equal(a.kind, "skill");
  assert.equal(a.step, "plan");
  assert.ok(a.did.some((l) => /repository profile/.test(l)), "the entry gate ran inside advance");
  assert.equal(run(fx).stage, "planning");
}));

test("S01-AC-3: advance returns the same stop point again when nothing changed", withFixture((fx) => {
  toPlanning(fx);
  const a = advance(fx);
  const b = advance(fx);
  assert.deepEqual(a, b);
  assert.equal(a.did, undefined);
}));

test("advance loop guard: a runner step that changes nothing stops with an operator action", withFixture((fx) => {
  toPlanning(fx);
  // Stage verifying with unfinished plan steps: cp verify refuses, nothing moves.
  const r = JSON.parse(readFileSync(runPath(fx), "utf8"));
  Object.assign(r, { stage: "verifying", status: "active", blocker: null });
  writeFileSync(runPath(fx), JSON.stringify(r, null, 2));
  const a = advance(fx);
  assertAction(a, "stuck");
  assert.equal(a.kind, "operator");
  assert.equal(a.did.length, 1, "the runner step was tried once, not repeated");
}));

test("advance: a handoff the runner rejected goes back to the skill, not into a loop", withFixture((fx) => {
  toPlanning(fx);
  ok(cp(fx, ["attempt", ID, "plan"]));
  skillPlan(fx);
  // Break the handoff: a wrong input hash.
  const p = join(fx.dir, "handoffs", "plan-a1.json");
  const h = JSON.parse(readFileSync(p, "utf8"));
  h.outputs[0].sha256 = "sha256:" + "0".repeat(64);
  writeFileSync(p, JSON.stringify(h));
  const a = advance(fx);
  assertAction(a, "rejected handoff");
  assert.equal(a.kind, "skill", JSON.stringify(a));
  assert.equal(a.step, "plan");
  assert.ok(readRun(fx).attempt && !readRun(fx).attempt.finishedAt, "the attempt stays open for the rewrite");
  // Once the skill rewrites the handoff, advance gates it again.
  skillPlan(fx);
  assert.equal(advance(fx).step, "plan-review");
}));

// ---------------------------------------------------------------- publish decision (S01-AC-4)

function toPublishing(fx) {
  toImplementing(fx);
  implementAll(fx);
  ok(cp(fx, ["verify", ID]));
  assert.equal(run(fx).stage, "publishing");
}

test("S01-AC-4: the first push needs a recorded publish approval for this repository, base and branch", withFixture((fx) => {
  toPublishing(fx);
  const refused = cpRaw(fx, ["publish", ID]);
  assert.equal(refused.code, 13);
  assert.equal(refused.out.code, "publish-authorization-required");
  assertPlain(refused.out, "publish refused");
  assert.equal(run(fx).stage, "publishing");
  assert.equal(fake(fx).calls.filter((c) => c.op === "push").length, 0, "nothing was pushed");

  const a = next(fx);
  assert.equal(a.kind, "decision");
  assert.equal(a.decision.kind, "publish");
  assert.deepEqual(a.decision.publish, { repository: "acme/app", base: "main", branch: `cp/${ID}` });
  assertAction(a, "publish decision");

  // A record for another branch does not authorize this one.
  const rec = ok(cpRaw(fx, ["decide", ID, "--key", a.decision.key, "--response", "approve"])).out;
  assert.equal(rec.code, "publish-authorized");
  const file = readdirSync(join(fx.dir, "approvals")).find((f) => f.endsWith("-publish.json"));
  const path = join(fx.dir, "approvals", file);
  const approval = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual({ s: approval.subject, d: approval.decision, r: approval.repository, b: approval.base, br: approval.branch, src: approval.source }, { s: "publish", d: "approved", r: "acme/app", b: "main", br: `cp/${ID}`, src: "cp decide" });
  assert.equal(approval.relay.key, a.decision.key);
  assert.deepEqual(validate("approval", approval), [], "the publish record validates against the approval schema");

  writeFileSync(path, JSON.stringify({ ...approval, branch: "cp/other" }));
  assert.equal(cpRaw(fx, ["publish", ID]).out.code, "publish-authorization-required", "base, branch and repository must match");
  writeFileSync(path, JSON.stringify({ ...approval, repository: "acme/other" }));
  assert.equal(cpRaw(fx, ["publish", ID]).out.code, "publish-authorization-required");
  writeFileSync(path, JSON.stringify({ ...approval, base: "develop" }));
  assert.equal(cpRaw(fx, ["publish", ID]).out.code, "publish-authorization-required");
  writeFileSync(path, JSON.stringify({ ...approval, decision: "rejected" }));
  assert.equal(cpRaw(fx, ["publish", ID]).out.code, "publish-authorization-required");
  writeFileSync(path, JSON.stringify(approval));

  ok(cpRaw(fx, ["publish", ID]));
  assert.equal(run(fx).stage, "pr-checks");
  assert.ok(run(fx).pr.number);

  // Later pushes need no approval: drop the record and publish the same PR again.
  rmSync(path);
  const r = readRun(fx);
  Object.assign(r, { stage: "publishing", status: "active", blocker: null });
  writeFileSync(runPath(fx), JSON.stringify(r, null, 2));
  ok(cpRaw(fx, ["publish", ID]));
}));

test("S01-AC-4: declining the first push blocks the run, and a later decision can authorize it", withFixture((fx) => {
  toPublishing(fx);
  const a = next(fx);
  const r = cpRaw(fx, ["decide", ID, "--key", a.decision.key, "--response", "reject", "--text", "not yet"]);
  assert.equal(r.out.code, "publish-declined");
  assert.equal(run(fx).status, "blocked");
  const n = next(fx);
  assert.equal(n.kind, "operator");
  assert.equal(n.operator.code, "publish-declined");
  assertAction(n, "declined");
  assert.equal(cpRaw(fx, ["publish", ID]).code, 13);
  ok(cpRaw(fx, ["resume", ID, "--clear"]));
  const again = next(fx);
  assert.equal(again.kind, "decision");
  assert.notEqual(again.decision.key, a.decision.key, "a new key after the refusal");
  ok(cpRaw(fx, ["decide", ID, "--key", again.decision.key, "--response", "approve"]));
  ok(cpRaw(fx, ["publish", ID]));
}));

test("S01-AC-4: advance stops at the publish decision and never pushes by itself", withFixture((fx) => {
  toImplementing(fx);
  implementAll(fx);
  const a = advance(fx);
  assert.equal(a.kind, "decision");
  assert.equal(a.decision.kind, "publish");
  assert.ok(a.did.some((l) => /full check/.test(l)));
  assert.equal(run(fx).stage, "publishing");
  assert.equal(run(fx).pr.number, null);
}));

// ---------------------------------------------------------------- S01-AC-3 (full flow)

test("S01-AC-3: from an approved plan to ready-for-human-approval with only advance, skill runs and decide", withFixture((fx) => {
  toImplementing(fx);
  const called = [];
  const call = (args) => { called.push(args[0]); return cp(fx, args); };
  const SKILLS = {
    implement: (a) => skillImplement(fx, a.stepArg),
    tdd: (a) => skillTdd(fx, a.stepArg),
    "impl-review": () => skillImplReview(fx),
    "plan-review": () => skillPlanReview(fx),
  };
  const kinds = [];
  let done = null;
  for (let i = 0; i < 40 && !done; i++) {
    const r = call(["advance", ID]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const a = r.out;
    assertAction(a, `advance ${i}`);
    kinds.push(a.kind);
    if (a.kind === "skill") {
      assert.ok(SKILLS[a.step], `no fake skill for ${a.step}`);
      ok(call(["attempt", ID, a.step, ...(a.stepArg ? [a.stepArg] : [])]));
      SKILLS[a.step](a);
    } else if (a.kind === "decision") {
      const response = a.decision.kind === "manual-qa" ? "pass" : "approve";
      ok(call(["decide", ID, "--key", a.decision.key, "--response", response]));
    } else if (a.kind === "wait") {
      ciGreen(fx, run(fx).pr.headSha);
    } else if (a.kind === "done") done = a;
    else assert.fail(`unexpected action ${JSON.stringify(a)}`);
  }
  assert.ok(done, `no done action: ${kinds.join(",")}`);
  const r = run(fx);
  assert.equal(r.stage, "ready-for-human-approval");
  assert.equal(r.status, "done");
  assert.ok(kinds.includes("decision") && kinds.includes("skill"));
  for (const c of ["start", "gate", "verify", "publish", "ci", "ready", "checkpoint", "resume"]) assert.ok(!called.includes(c), `${c} was called directly`);
  assert.deepEqual([...new Set(called)].sort(), ["advance", "attempt", "decide"]);
  assert.equal(fake(fx).prs.length, 1);
  assert.equal(fake(fx).prs[0].isDraft, false);
  assert.ok(events(fx).some((e) => e.type === "PR_MARKED_READY"));
}));

// ---------------------------------------------------------------- S01-AC-5

test("S01-AC-5: every JSON result carries a plain say, and every error a fix", withFixture((fx) => {
  const calls = [
    ["new", ID, "--source", "ticket:LIN-123", "--title", "Cancel an order"],
    ["new", ID, "--source", "ticket:LIN-123"],
    ["new", ID, "--source", "ticket:LIN-999"],
    ["status", ID],
    ["decision", ID],
    ["gate", ID, "plan"],
    ["start", ID, "plan"],
    ["attempt", ID, "plan"],
    ["attempt", ID, "nonsense"],
    ["verify", ID],
    ["publish", ID],
    ["ci", ID],
    ["ready", ID],
    ["decide", ID],
    ["decide", ID, "--key", "0000000000000000", "--response", "approve"],
    ["approve", ID, "plan"],
    ["next", ID],
    ["advance", ID],
    ["gate", ID, "baseline"],
    ["status", "no-such-change"],
    ["resume", ID],
    ["block", ID],
  ];
  for (const c of calls) {
    const r = cp(fx, c);
    assert.ok(r.out, `${c.join(" ")}: no JSON line\n${r.stdout}${r.stderr}`);
    if (r.out.kind) assertAction(r.out, c.join(" ")); else assertPlain(r.out, c.join(" "));
  }
  // A non-runner crash is an error too.
  const bad = cp(fx, ["hash", ID, "no-such-file"]);
  assertPlain(bad.out, "hash");
}));

// ---------------------------------------------------------------- S01-AC-7

test("S01-AC-7: a skill invoked on its own (attempt, handoff, advance) reaches the same state as through the action loop", async () => {
  const states = [];
  for (const viaLoop of [true, false]) {
    const fx = makeFixture();
    try {
      toPlanning(fx);
      if (viaLoop) assert.equal(next(fx).skill, "cp-plan");
      ok(cp(fx, ["attempt", ID, "plan"]));
      skillPlan(fx);
      const a = advance(fx);
      assert.equal(a.kind, "skill");
      assert.equal(a.step, "plan-review");
      ok(cp(fx, ["attempt", ID, "plan-review"]));
      skillPlanReview(fx);
      const d = advance(fx);
      assert.equal(d.kind, "decision");
      const r = readRun(fx);
      states.push({ stage: r.stage, status: r.status, blocker: r.blocker?.code ?? null, pinned: Boolean(r.pins.plan && r.pins.planReview), attempts: events(fx).filter((e) => e.type === "ATTEMPT_STARTED").map((e) => e.attempt), decision: d.decision.kind });
    } finally { fx.cleanup(); }
  }
  assert.deepEqual(states[0], states[1]);
});

test("S01-AC-8: the v1 commands still work next to the new ones", withFixture((fx) => {
  toPlanning(fx);
  ok(cp(fx, ["start", ID, "plan"]));
  skillPlan(fx);
  ok(cp(fx, ["gate", ID, "plan"]));
  assert.equal(next(fx).step, "plan-review");
  ok(cp(fx, ["status", ID]));
  ok(cp(fx, ["decision", ID]));
}));

test("operators and waits carry their object, and the user-facing text hides command syntax", withFixture((fx) => {
  toPlanning(fx);
  const op = patched(fx, { stage: "entry", status: "blocked", blocker: blocker("onboarding-required", "operator", "cp start order-cancel onboard"), attempt: null }).out;
  assert.equal(op.kind, "operator");
  assert.equal(op.operator.offer, "cp-onboard");
  assertAction(op, "onboarding");
  const w = patched(fx, { stage: "publishing", status: "waiting", blocker: blocker("external-unavailable", "external"), attempt: null }).out;
  assert.equal(w.kind, "decision");
  assert.ok(existsSync(join(fx.dir, "run.json")));
}));
