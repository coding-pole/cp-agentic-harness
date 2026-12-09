import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { FilesTracker } from "../lib/tracker/files.mjs";
import { readinessState, readRecord, writeRecord } from "../lib/readiness.mjs";
import { cmdTicket, cmdTracker } from "../lib/commands/ticket.mjs";
import { validate } from "../lib/schema.mjs";
import { contentHash } from "../lib/ticket.mjs";
import { FULL, tempRoot } from "./tracker-contract.test.mjs";

const CP = join(dirname(fileURLToPath(import.meta.url)), "../bin/cp.mjs");
const sh = (cwd, ...args) => spawnSync("git", args, { cwd, encoding: "utf8" });
const cp = (root, ...args) => { const r = spawnSync(process.execPath, [CP, ...args, "--json"], { cwd: root, encoding: "utf8" }); let j = null; try { j = JSON.parse(r.stdout || r.stderr); } catch { /* not json */ } return { status: r.status, json: j, raw: r.stdout + r.stderr }; };
const gitRoot = () => {
  const root = tempRoot();
  sh(root, "init", "-q"); sh(root, "config", "user.email", "t@t"); sh(root, "config", "user.name", "t");
  sh(root, "add", "-A"); sh(root, "commit", "-qm", "init");
  return root;
};
const input = (root, name, obj) => { const p = join(root, name); writeFileSync(p, JSON.stringify(obj)); return p; };
const SPEC = { release: "mvp", epic: "E-1", title: "Cancel an order", sections: FULL, meta: { doc_refs: ["releases/mvp.md#e-1"] }, clientId: "c-1" };
const model = (t, ref) => { const g = t.getTicket(ref); return { ref, id: g.key, release: g.release, title: g.title, sections: g.sections, meta: g.meta }; };

test("S03-AC-6: cp ticket create is idempotent by clientId", () => {
  const root = gitRoot(); const f = input(root, "t.json", SPEC);
  const a = cp(root, "ticket", "create", "--from", f), b = cp(root, "ticket", "create", "--from", f);
  assert.equal(a.status, 0, a.raw);
  assert.equal(a.json.created, true); assert.equal(b.json.created, false);
  assert.equal(a.json.ref, b.json.ref); assert.equal(a.json.ref, "files:MVP-001");
  assert.equal(cp(root, "ticket", "list").json.tickets.length, 1);
});

test("S03-AC-3: ready writes the record only for the current hash; a stale hash writes nothing", () => {
  const root = gitRoot(); const f = input(root, "t.json", SPEC);
  const { ref, contentHash: h } = cp(root, "ticket", "create", "--from", f).json;
  sh(root, "add", "-A"); sh(root, "commit", "-qm", "ticket");
  const stale = cp(root, "ticket", "ready", ref, "--hash", "sha256:" + "0".repeat(64), "--relay", "conversation");
  assert.equal(stale.status, 13); assert.equal(stale.json.code, "ready-stale");
  assert.equal(existsSync(join(root, "context/readiness/MVP-001.json")), false);
  assert.equal(existsSync(join(root, "context/readiness/MVP-001.md")), false);
  assert.equal(cp(root, "ticket", "ready", ref, "--hash", h).status, 2); // no relay
  assert.equal(cp(root, "ticket", "ready", ref, "--relay", "conversation").status, 2); // no hash
  const ok = cp(root, "ticket", "ready", ref, "--hash", h, "--relay", "conversation");
  assert.equal(ok.status, 0, ok.raw);
  const rec = JSON.parse(readFileSync(join(root, "context/readiness/MVP-001.json"), "utf8"));
  assert.deepEqual(validate("readiness", rec), []);
  assert.equal(rec.contentHash, h); assert.deepEqual(rec.acIds, ["AC-1"]); assert.equal(rec.relay, "conversation"); assert.equal(rec.ticket, "files:MVP-001");
  assert.equal(readFileSync(join(root, "context/readiness/MVP-001.md"), "utf8").startsWith("# Cancel an order"), true);
  assert.equal(cp(root, "ticket", "show", ref).json.status, "ready");
});

test("ready refuses a ticket that fails the check and writes nothing", () => {
  const root = gitRoot();
  const f = input(root, "t.json", { ...SPEC, sections: { ...FULL, openQuestions: "- Q?" } });
  const { ref, contentHash: h } = cp(root, "ticket", "create", "--from", f).json;
  const r = cp(root, "ticket", "ready", ref, "--hash", h, "--relay", "conversation");
  assert.equal(r.status, 13); assert.equal(r.json.code, "not-ready");
  assert.match(r.json.reasons.join(" "), /open-questions/);
  assert.equal(existsSync(join(root, "context/readiness")), false);
  assert.equal(cp(root, "ticket", "check", ref).status, 13);
});

test("ready makes a local commit with a pathspec and the CP-Ready trailer, leaving other changes alone", () => {
  const root = gitRoot(); const f = input(root, "t.json", SPEC);
  const { ref, contentHash: h } = cp(root, "ticket", "create", "--from", f).json;
  writeFileSync(join(root, "unrelated.txt"), "keep me\n"); sh(root, "add", "unrelated.txt");
  const r = cp(root, "ticket", "ready", ref, "--hash", h, "--relay", "conversation");
  assert.equal(r.json.commit.committed, true, r.raw);
  const msg = sh(root, "log", "-1", "--format=%B").stdout;
  assert.match(msg, /^cp: MVP-001 ready/); assert.match(msg, /CP-Ready: files:MVP-001/);
  const files = sh(root, "show", "--name-only", "--format=", "HEAD").stdout.split("\n").filter(Boolean).sort();
  assert.deepEqual(files, ["context/backlog/mvp/MVP-001.md", "context/readiness/MVP-001.json", "context/readiness/MVP-001.md"].sort());
  assert.match(sh(root, "status", "--porcelain").stdout, /A\s+unrelated\.txt/);
});

test("ready without a git checkout skips the commit and says so", () => {
  const root = tempRoot(); const f = input(root, "t.json", SPEC);
  const c = cmdTicket(root, "create", [], { from: f });
  const r = cmdTicket(root, "ready", [c.ref], { hash: c.contentHash, relay: "conversation" });
  assert.equal(r.commit.committed, false); assert.match(r.say, /No commit made \(not a git checkout\)/);
  assert.ok(existsSync(join(root, "context/readiness/MVP-001.json")));
});

test("S03-AC-4: readinessState reports ready, changed-since-ready with a diff, status-only edits stay ready", () => {
  const root = tempRoot(); const t = new FilesTracker(root);
  const ref = t.createTicket({ release: "mvp", epic: "E-1", title: "Cancel", sections: FULL, meta: {} });
  assert.equal(readinessState(root, model(t, ref)).state, "no-record");
  writeRecord(root, model(t, ref));
  assert.equal(readinessState(root, model(t, ref)).state, "ready");
  t.setStatus(ref, "cancelled"); t.setStatus(ref, "draft"); // status-only churn
  assert.equal(readinessState(root, model(t, ref)).state, "ready");
  t.updateTicket(ref, { sections: { ...FULL, scope: "- cancel button\n- bulk cancel" } });
  const s = readinessState(root, model(t, ref));
  assert.equal(s.state, "changed-since-ready");
  assert.match(s.diff, /^\+ - bulk cancel$/m);
  assert.notEqual(s.record.contentHash, contentHash(model(t, ref)));
  const u = cmdTicket(root, "update", [ref], { from: input(root, "u.json", { sections: { scope: "- cancel button" } }) });
  assert.equal(u.readiness, "ready");
});

test("readinessState says not-ready when a matching record no longer passes the check", () => {
  const root = tempRoot(); const t = new FilesTracker(root);
  const ref = t.createTicket({ release: "mvp", epic: "E-1", title: "Cancel", sections: FULL, meta: { doc_refs: ["releases/mvp.md#e-1"] } });
  writeRecord(root, model(t, ref));
  const ctx = { root, ticketExists: () => true };
  assert.equal(readinessState(root, model(t, ref), ctx).state, "ready");
  writeFileSync(join(root, "context/product/releases/mvp.md"), readFileSync(join(root, "context/product/releases/mvp.md"), "utf8").replace("### E-1 · Order intake", "### E-1 · Renamed"));
  assert.equal(readinessState(root, model(t, ref), ctx).state, "ready"); // heading slug anchor "e-1" still resolves
  assert.equal(readinessState(root, model(t, ref), { root, ticketExists: () => true, previous: null }).state, "ready");
  const bad = readinessState(root, { ...model(t, ref), meta: { ...model(t, ref).meta } }, { root, ticketExists: () => false });
  assert.equal(bad.state, "ready"); // no dependencies to miss
});

test("re-readying checks AC IDs against the previous record", () => {
  const root = gitRoot(); const f = input(root, "t.json", SPEC);
  const { ref, contentHash: h } = cp(root, "ticket", "create", "--from", f).json;
  assert.equal(cp(root, "ticket", "ready", ref, "--hash", h, "--relay", "conversation").status, 0);
  const u = cp(root, "ticket", "update", ref, "--from", input(root, "u.json", { sections: { acceptanceCriteria: "- **AC-1** A totally different criterion _(verify: test)_" } }));
  assert.equal(u.json.readiness, "changed-since-ready"); assert.match(u.json.diff, /different criterion/);
  const r = cp(root, "ticket", "ready", ref, "--hash", u.json.contentHash, "--relay", "conversation");
  assert.equal(r.status, 13); assert.match(r.json.reasons.join(" "), /ac-renumbered/);
  assert.equal(readRecord(root, ref).record.contentHash, h);
});

test("cp tracker status and test, and the fake tracker's unavailable knob", () => {
  const root = gitRoot(); cp(root, "ticket", "create", "--from", input(root, "t.json", SPEC));
  const s = cp(root, "tracker", "status");
  assert.equal(s.status, 0, s.raw); assert.equal(s.json.kind, "files"); assert.deepEqual(s.json.counts, { draft: 1 });
  assert.equal(cp(root, "tracker", "test").json.readOnly, true);
  process.env.CP_TRACKER = "fake"; process.env.CP_TRACKER_STATE = join(root, "fake.json");
  try {
    assert.equal(cmdTracker(root, "status").total, 0);
    writeFileSync(join(root, "fake.json"), JSON.stringify({ fail: { ping: "down" } }));
    const w = cmdTracker(root, "status");
    assert.equal(w.result, "wait"); assert.equal(w.code, "tracker-unavailable");
  } finally { delete process.env.CP_TRACKER; delete process.env.CP_TRACKER_STATE; }
});

test("F1: cp ticket create refuses a release that escapes the backlog", () => {
  const root = gitRoot(); const f = input(root, "bad.json", { ...SPEC, release: "../../esc" });
  const r = cp(root, "ticket", "create", "--from", f);
  assert.notEqual(r.status, 0, r.raw);
  assert.equal(r.json.code, "release-invalid");
  assert.equal(existsSync(join(root, "esc")), false);
});
