// S06-AC-4: a document change proposed inside a run blocks until it is decided; approval changes only the target section in the worktree.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import {
  makeFixture, cp, run, events, ok, ID, toImplementing, skillImplement, handoff, wt,
} from "./helpers.mjs";
import { fileHash } from "../lib/util.mjs";

function withFixture(fn, opts) {
  return async () => {
    const fx = makeFixture(opts);
    try { await fn(fx); } finally { fx.cleanup(); }
  };
}
const TARGET = "context/product/releases/mvp.md";
const NEW_TEXT = "Outcome: staff can cancel all or part of an order\nCapabilities:\n- cancel an order\n- cancel part of an order\nDepends on: E-1\nOrder: 2\n";
const sh = (cwd, ...a) => execFileSync(a[0], a.slice(1), { cwd, encoding: "utf8" }).trim();

function proposal(fx, over = {}) {
  const f = join(fx.base, `dc-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(f, JSON.stringify({ doc: "release", release: "mvp", section: "E-2", reason: "Cancellation also covers partial cancels", level_justification: "The epic outcome changes, so the release scope holds it", new_text: NEW_TEXT, ...over }));
  return cp(fx, ["doc-change", "propose", "--run", ID, "--from", f]);
}

/** An implement step that stops because a document above the ticket has to change. */
function toPending(fx) {
  toImplementing(fx);
  ok(cp(fx, ["start", ID, "implement", "P1"]));
  const p = proposal(fx);
  assert.equal(p.code, 0, p.stdout + p.stderr);
  assert.equal(p.out.id, "D1");
  handoff(fx, {
    step: "P1", skill: "cp-implement", inputs: ["plan.md"], status: "needs-input",
    extra: { docChanges: [{ target: TARGET, section: "E-2", patchPath: "doc-changes/D1.patch", reason: "Cancellation also covers partial cancels", level: "release" }] },
  });
  return cp(fx, ["gate", ID, "implement"]);
}

test("S06-AC-4: the step blocks until decided; approval changes only the target section in the worktree, updates pins.docs, passes the scope gate and the commit is on the PR branch", withFixture((fx) => {
  const g = toPending(fx);
  assert.equal(g.code, 10, JSON.stringify(g.out));
  assert.equal(run(fx).status, "waiting");
  assert.equal(run(fx).blocker.code, "doc-change-pending");
  assert.notEqual(cp(fx, ["advance", ID]).out.kind, "skill", "the next step does not run while the change waits");
  const before = readFileSync(join(wt(fx), TARGET), "utf8");
  const primaryBefore = readFileSync(join(fx.repo, TARGET), "utf8");
  const pinBefore = run(fx).pins.docs[TARGET];
  const d = cp(fx, ["decision", ID]).out.decision;
  assert.equal(d.subject, "doc-change");
  assert.match(JSON.stringify(d), /cancel part of an order/);
  ok(cp(fx, ["decide", ID, "--key", d.key, "--response", "approve"]));
  const after = readFileSync(join(wt(fx), TARGET), "utf8");
  assert.notEqual(after, before);
  assert.match(after, /cancel part of an order/);
  assert.equal(readFileSync(join(fx.repo, TARGET), "utf8"), primaryBefore, "the primary checkout is untouched until the PR merges");
  assert.match(after, /^version: 2$/m);
  assert.match(after, new RegExp(`by_change: "?${ID}`));
  // only the target section differs: the text before it and from the next heading on is byte-identical
  const body = (t) => t.replace(/^---[\s\S]*?\n---\n/, "");
  const head = (t) => body(t).split("### E-2")[0];
  const tail = (t) => "## Out of Scope" + body(t).split("## Out of Scope")[1];
  assert.equal(head(after), head(before));
  assert.equal(tail(after), tail(before));
  const r = run(fx);
  assert.equal(r.status, "active");
  assert.notEqual(r.pins.docs[TARGET], pinBefore);
  assert.equal(r.pins.docs[TARGET], fileHash(join(wt(fx), TARGET)));
  assert.ok(events(fx).some((e) => e.type === "DOC_CHANGE_APPLIED" && e.id === "D1"));
  // the step runs again and its checkpoint carries the document: the scope gate passes
  ok(cp(fx, ["start", ID, "implement", "P1"]));
  skillImplement(fx, "P1", { attempt: run(fx).attempt.number, changedFiles: ["src/orders/P1.js", TARGET] });
  const c = ok(cp(fx, ["gate", ID, "implement"]));
  assert.equal(c.out.result, "pass", JSON.stringify(c.out));
  assert.ok(existsSync(join(fx.dir, "evidence/checkpoints/P1.json")));
  const files = sh(wt(fx), "git", "log", "--name-only", "--format=", `${run(fx).repository.baseSha}..HEAD`).split("\n");
  assert.ok(files.includes(TARGET), "the document is in a commit on the PR branch");
}));

test("S06-AC-4: a rejection leaves the documents untouched and the step runs again", withFixture((fx) => {
  const g = toPending(fx);
  assert.equal(g.code, 10);
  const before = readFileSync(join(wt(fx), TARGET), "utf8");
  const pinBefore = run(fx).pins.docs[TARGET];
  const d = cp(fx, ["decision", ID]).out.decision;
  const rj = cp(fx, ["decide", ID, "--key", d.key, "--response", "reject"]);
  assert.ok([0, 11].includes(rj.code), JSON.stringify(rj.out));
  assert.equal(readFileSync(join(wt(fx), TARGET), "utf8"), before);
  assert.equal(run(fx).pins.docs[TARGET], pinBefore);
  assert.equal(run(fx).status, "active");
  assert.match(readFileSync(join(fx.dir, "doc-changes/D1.md"), "utf8"), /status: rejected/);
}));

test("a proposal that names a path outside the documents, an unknown section or no reason is refused", withFixture((fx) => {
  toImplementing(fx);
  ok(cp(fx, ["start", ID, "implement", "P1"]));
  assert.notEqual(proposal(fx, { doc: "adr", adr: "../../../etc/passwd" }).code, 0);
  assert.notEqual(proposal(fx, { doc: "adr", adr: "ADR-0001-../x.md" }).code, 0);
  assert.notEqual(proposal(fx, { release: "../mvp" }).code, 0);
  assert.notEqual(proposal(fx, { section: "No such section" }).code, 0);
  assert.notEqual(proposal(fx, { reason: "" }).code, 0);
  assert.equal(existsSync(join(fx.dir, "doc-changes/D1.md")), false);
}));

test("a handoff that lists a change that was never proposed, or with a completed status, does not pass the gate", withFixture((fx) => {
  toImplementing(fx);
  ok(cp(fx, ["start", ID, "implement", "P1"]));
  handoff(fx, { step: "P1", skill: "cp-implement", inputs: ["plan.md"], status: "needs-input", extra: { docChanges: [{ target: TARGET, section: "E-2", patchPath: "doc-changes/D9.patch", reason: "x", level: "release" }] } });
  const g = cp(fx, ["gate", ID, "implement"]);
  assert.notEqual(g.code, 0);
  assert.notEqual(run(fx).blocker?.code, "doc-change-pending");
}));

// ---- crash between the applied document and the run state (CP_CRASH_AT=doc-change-after-apply)

const versionOf = (fx) => Number(readFileSync(join(wt(fx), TARGET), "utf8").match(/^version: (\d+)$/m)[1]);
const historyOf = (fx) => (readFileSync(join(wt(fx), TARGET), "utf8").match(new RegExp(`by_change: "?${ID}"?`, "g")) || []).length;
const E1_TEXT = "Outcome: staff can create and edit orders\nCapabilities:\n- create an order\n- list orders\nDepends on: none\nOrder: 1\n";

/** Two proposals (D1 on E-2, D2 on E-1) listed in one handoff; the run waits on them. */
function toPendingTwo(fx) {
  toImplementing(fx);
  ok(cp(fx, ["start", ID, "implement", "P1"]));
  assert.equal(proposal(fx).out.id, "D1");
  assert.equal(proposal(fx, { section: "E-1", new_text: E1_TEXT }).out.id, "D2");
  handoff(fx, {
    step: "P1", skill: "cp-implement", inputs: ["plan.md"], status: "needs-input",
    extra: { docChanges: [
      { target: TARGET, section: "E-2", patchPath: "doc-changes/D1.patch", reason: "Cancellation also covers partial cancels", level: "release" },
      { target: TARGET, section: "E-1", patchPath: "doc-changes/D2.patch", reason: "Cancellation also covers partial cancels", level: "release" },
    ] },
  });
  return cp(fx, ["gate", ID, "implement"]);
}

for (const multi of [false, true]) {
  test(`a crash after the document and the approved status were written is finished by cp resume: one version bump, the pin follows${multi ? ", the second proposal is left alone" : ""}`, withFixture((fx) => {
    assert.equal((multi ? toPendingTwo(fx) : toPending(fx)).code, 10);
    const pinBefore = run(fx).pins.docs[TARGET];
    const d = cp(fx, ["decision", ID]).out.decision;
    assert.equal(d.docChange.id, "D1");
    const crashed = cp(fx, ["decide", ID, "--key", d.key, "--response", "approve"], { CP_CRASH_AT: "doc-change-after-apply" });
    assert.equal(crashed.code, 99, crashed.stdout + crashed.stderr);
    // The crash left the document applied and D1 approved, with the run still waiting and the pin on the old document.
    assert.equal(versionOf(fx), 2);
    assert.match(readFileSync(join(fx.dir, "doc-changes/D1.md"), "utf8"), /status: approved/);
    assert.equal(run(fx).status, "waiting");
    assert.equal(run(fx).pins.docs[TARGET], pinBefore);
    assert.equal(events(fx).some((e) => e.type === "DOC_CHANGE_APPLIED"), false);

    const resumed = ok(cp(fx, ["resume", ID]));
    assert.equal(resumed.out.code, "applied", JSON.stringify(resumed.out));
    const r = run(fx);
    assert.equal(r.status, "active");
    assert.equal(r.pins.docs[TARGET], fileHash(join(wt(fx), TARGET)), "the pin follows the applied document");
    assert.notEqual(r.pins.docs[TARGET], pinBefore);
    assert.equal(versionOf(fx), 2, "the version was bumped once, not again by the resume");
    assert.equal(historyOf(fx), 1, "one history entry for this change");
    assert.equal(events(fx).filter((e) => e.type === "DOC_CHANGE_APPLIED" && e.id === "D1").length, 1);
    assert.equal(events(fx).filter((e) => e.type === "RECONCILED" && e.what === "doc-change approval").length, 1);
    if (multi) assert.match(readFileSync(join(fx.dir, "doc-changes/D2.md"), "utf8"), /status: proposed/, "the other proposal is untouched");
    // The next action is the step again (not a decision, not a wait), and a second resume changes nothing.
    const next = ok(cp(fx, ["next", ID]));
    assert.notEqual(next.out.kind, "decision", JSON.stringify(next.out));
    assert.notEqual(next.out.kind, "wait", JSON.stringify(next.out));
    ok(cp(fx, ["resume", ID]));
    assert.equal(versionOf(fx), 2);
    assert.equal(events(fx).filter((e) => e.type === "DOC_CHANGE_APPLIED").length, 1);
  }));
}

test("a crash after the approval was recorded (nothing applied yet) is finished by cp resume, and the approved patch identity is checked", withFixture((fx) => {
  assert.equal(toPendingTwo(fx).code, 10);
  const d = cp(fx, ["decision", ID]).out.decision;
  assert.equal(cp(fx, ["decide", ID, "--key", d.key, "--response", "approve"], { CP_CRASH_AT: "doc-change-after-approval-record" }).code, 99);
  assert.equal(versionOf(fx), 1, "nothing was applied");
  const resumed = ok(cp(fx, ["resume", ID]));
  assert.equal(resumed.out.code, "applied", JSON.stringify(resumed.out));
  assert.equal(versionOf(fx), 2);
  assert.equal(run(fx).status, "active");
  assert.match(readFileSync(join(fx.dir, "doc-changes/D2.md"), "utf8"), /status: proposed/);
}));

test("resume saves the pin and clears the wait after the applied event was logged", withFixture((fx) => {
  assert.equal(toPending(fx).code, 10);
  const d = cp(fx, ["decision", ID]).out.decision;
  assert.equal(cp(fx, ["decide", ID, "--key", d.key, "--response", "approve"], { CP_CRASH_AT: "doc-change-after-applied-event" }).code, 99);
  assert.equal(run(fx).status, "waiting");
  assert.equal(ok(cp(fx, ["resume", ID])).out.code, "applied");
  assert.equal(run(fx).status, "active");
  assert.equal(run(fx).pins.docs[TARGET], fileHash(join(wt(fx), TARGET)));
  assert.equal(versionOf(fx), 2);
  assert.equal(events(fx).filter((e) => e.type === "DOC_CHANGE_APPLIED").length, 1);
}));

test("a recorded approval for another patch than the proposal on disk is not applied by cp resume", withFixture((fx) => {
  assert.equal(toPending(fx).code, 10);
  const d = cp(fx, ["decision", ID]).out.decision;
  assert.equal(cp(fx, ["decide", ID, "--key", d.key, "--response", "approve"], { CP_CRASH_AT: "doc-change-after-apply" }).code, 99);
  const f = join(fx.dir, "approvals", readdirSync(join(fx.dir, "approvals")).find((n) => /doc-change/.test(n)));
  const a = JSON.parse(readFileSync(f, "utf8"));
  writeFileSync(f, JSON.stringify({ ...a, docChange: { ...a.docChange, patchSha256: `sha256:${"0".repeat(64)}` } }));
  const resumed = cp(fx, ["resume", ID]);
  assert.notEqual(resumed.out.code, "applied", JSON.stringify(resumed.out));
  assert.equal(run(fx).status, "waiting");
  assert.equal(versionOf(fx), 2, "and nothing was applied a second time");
}));

test("a crash after a rejection was recorded is finished by cp resume: the proposal is rejected and the document unchanged", withFixture((fx) => {
  assert.equal(toPending(fx).code, 10);
  const before = readFileSync(join(wt(fx), TARGET), "utf8");
  const d = cp(fx, ["decision", ID]).out.decision;
  assert.equal(cp(fx, ["decide", ID, "--key", d.key, "--response", "reject"], { CP_CRASH_AT: "doc-change-after-approval-record" }).code, 99);
  const resumed = ok(cp(fx, ["resume", ID]), 11);
  assert.equal(resumed.out.code, "rejected", JSON.stringify(resumed.out));
  assert.equal(readFileSync(join(wt(fx), TARGET), "utf8"), before);
  assert.match(readFileSync(join(fx.dir, "doc-changes/D1.md"), "utf8"), /status: rejected/);
  assert.equal(run(fx).status, "active");
  assert.equal(events(fx).filter((e) => e.type === "DOC_CHANGE_REJECTED").length, 1);
}));
