// S06 intake: a run starts from a ticket, and the readiness record decides whether a human is asked (S06-AC-1, -2, -3, -6).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  makeFixture, cp, run, events, ok, ID, readyTicket, draftTicket, newRun, editTicket, groomInRun, hashOf,
} from "./helpers.mjs";

function withFixture(fn, opts) {
  return async () => {
    const fx = makeFixture(opts);
    try { await fn(fx); } finally { fx.cleanup(); }
  };
}

test("S06-AC-1: a ready, unchanged ticket reaches entry with no human decision; handoff/requirements.md equals the readiness snapshot", withFixture((fx) => {
  const ref = readyTicket(fx);
  const n = ok(newRun(fx, { ref }));
  assert.equal(n.out.changeId, ID);
  const g = ok(cp(fx, ["gate", ID, "intake"]));
  assert.equal(g.out.result, "pass");
  const r = run(fx);
  assert.equal(r.stage, "entry");
  assert.equal(r.source.kind, "ticket");
  assert.equal(r.source.ref, ref);
  assert.equal(r.handoffRevision, 1);
  assert.equal(events(fx).filter((e) => e.type === "APPROVAL_RECORDED").length, 0, "no human decision was needed");
  const key = ref.replace(/^files:/, "");
  const snapshot = readFileSync(join(fx.repo, "context/readiness", `${key}.md`), "utf8");
  assert.equal(readFileSync(join(fx.dir, "handoff/requirements.md"), "utf8"), snapshot);
  assert.equal(r.pins.requirements, hashOf(fx, "handoff/requirements.md"));
  assert.equal(r.source.revision, r.pins.requirements);
  assert.equal(ok(cp(fx, ["gate", ID, "entry"])).out.result, "pass");
  assert.equal(run(fx).stage, "planning");
}));

test("S06-AC-2: a ticket edited after ready asks for a requirements decision with a diff; approval re-records readiness and freezes; rejection routes to grooming", withFixture((fx) => {
  const ref = readyTicket(fx);
  ok(newRun(fx, { ref }));
  editTicket(fx, { outcome: "Customers and admins can cancel an open order." });
  const g = cp(fx, ["gate", ID, "intake"]);
  assert.equal(g.code, 10, JSON.stringify(g.out));
  assert.equal(run(fx).stage, "requirements-approval");
  assert.equal(run(fx).blocker.code, "ready-changed");
  const d = cp(fx, ["decision", ID]).out.decision;
  assert.equal(d.subject, "requirements");
  assert.equal(d.reapproval, true);
  assert.match(d.diff, /admins/);
  // rejection: the ticket goes back to grooming and nothing is frozen
  const rj = cp(fx, ["decide", ID, "--key", d.key, "--response", "reject"]);
  assert.equal(rj.code, 11, JSON.stringify(rj.out));
  assert.equal(existsSync(join(fx.dir, "handoff")), false, "nothing is frozen");
  assert.equal(run(fx).stage, "intake");
  const next = cp(fx, ["next", ID]).out;
  assert.equal(next.kind, "skill");
  assert.equal(next.skill, "cp-groom");
  assert.match(JSON.stringify(next), /in-run/);
  // the same edit approved this time: a new readiness record, then the snapshot is frozen
  const g2 = groomInRun(fx);
  assert.equal(g2.code, 10, JSON.stringify(g2.out));
  const d2 = cp(fx, ["decision", ID]).out.decision;
  assert.notEqual(d2.key, d.key);
  const before = readFileSync(join(fx.repo, "context/readiness", `${ref.replace(/^files:/, "")}.json`), "utf8");
  ok(cp(fx, ["decide", ID, "--key", d2.key, "--response", "approve"]));
  const after = readFileSync(join(fx.repo, "context/readiness", `${ref.replace(/^files:/, "")}.json`), "utf8");
  assert.notEqual(after, before, "a new readiness record was written");
  const r = run(fx);
  assert.equal(r.stage, "entry");
  assert.equal(r.pins.requirements, hashOf(fx, "handoff/requirements.md"));
  assert.match(readFileSync(join(fx.dir, "handoff/requirements.md"), "utf8"), /admins/);
}));

test("S06-AC-3: a ticket that is not ready yields a cp-groom --in-run action; after the groom handoff and the readiness decision the run reaches entry", withFixture((fx) => {
  const ref = draftTicket(fx);
  ok(newRun(fx, { ref }));
  const g = cp(fx, ["gate", ID, "intake"]);
  assert.equal(g.code, 10, JSON.stringify(g.out));
  assert.equal(g.out.code, "grooming-required");
  const a = cp(fx, ["next", ID]).out;
  assert.equal(a.kind, "skill");
  assert.equal(a.skill, "cp-groom");
  assert.match(JSON.stringify(a), /in-run/);
  // grooming reports through its handoff; the human then confirms the content
  const gr = groomInRun(fx);
  assert.equal(gr.code, 10, JSON.stringify(gr.out));
  const d = cp(fx, ["decision", ID]).out.decision;
  assert.equal(d.subject, "requirements");
  ok(cp(fx, ["decide", ID, "--key", d.key, "--response", "approve"]));
  assert.equal(run(fx).stage, "entry");
  assert.ok(existsSync(join(fx.dir, "handoff/requirements.md")));
}));

test("a ticket that is not ready is accepted by a plain start and an unknown ticket is refused", withFixture((fx) => {
  const ref = draftTicket(fx);
  ok(newRun(fx, { ref }));
  assert.notEqual(cp(fx, ["new", "--ticket", "files:MVP-999", "--id", "other-change"]).code, 0);
  assert.notEqual(cp(fx, ["new", "--ticket", "../etc/passwd", "--id", "third"]).code, 0, "a path-like ticket reference is refused");
}));

test("S06-AC-6: a v1 run.json is refused with workflow-unsupported and a plain say; no v2 command changes it", withFixture((fx) => {
  const dir = join(fx.repo, "context/changes", "legacy-change");
  mkdirSync(dir, { recursive: true });
  const v1 = JSON.stringify({ schemaVersion: 1, changeId: "legacy-change", workflowVersion: "cp-workflow@1", stage: "shaping", status: "active" }, null, 2) + "\n";
  writeFileSync(join(dir, "run.json"), v1);
  for (const args of [["status", "legacy-change"], ["next", "legacy-change"], ["advance", "legacy-change"], ["gate", "legacy-change", "intake"], ["resume", "legacy-change"], ["retire", "legacy-change", "--reason", "x"]]) {
    const r = cp(fx, args);
    assert.notEqual(r.code, 0, args.join(" "));
    assert.equal(r.out.code, "workflow-unsupported", `${args.join(" ")}: ${JSON.stringify(r.out)}`);
    assert.ok(r.out.say && !/\bcp \w/.test(r.out.say), "a plain sentence without commands");
  }
  assert.equal(readFileSync(join(dir, "run.json"), "utf8"), v1, "the file is byte-identical");
  assert.deepEqual(readdirSyncSafe(dir), ["run.json"]);
}));

import { readdirSync } from "node:fs";
function readdirSyncSafe(d) { return readdirSync(d).sort(); }
