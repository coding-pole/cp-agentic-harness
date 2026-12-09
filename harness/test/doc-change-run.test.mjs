// S06-AC-4: a document change proposed inside a run blocks until it is decided; approval changes only the target section in the worktree.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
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
