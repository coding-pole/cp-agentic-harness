import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FilesTracker } from "../lib/tracker/files.mjs";
import { getTracker, profileSettings } from "../lib/tracker/index.mjs";
import { contentHash } from "../lib/ticket.mjs";
import { writeRecord } from "../lib/readiness.mjs";
import { FULL, tempRoot } from "./tracker-contract.test.mjs";

const mk = (t, extra = {}) => t.createTicket({ release: "mvp", epic: "E-1", title: "Cancel", sections: FULL, meta: {}, ...extra });
const model = (t, ref) => { const g = t.getTicket(ref); return { ref, id: g.key, release: g.release, title: g.title, sections: g.sections, meta: g.meta }; };
const writeRun = (root, id, run) => { mkdirSync(join(root, "context/changes", id), { recursive: true }); writeFileSync(join(root, "context/changes", id, "run.json"), JSON.stringify(run)); };

test("S03-AC-5: IDs are per release and never reused after a delete", () => {
  const root = tempRoot(); const t = new FilesTracker(root);
  assert.match(mk(t), /MVP-001$/); assert.match(mk(t), /MVP-002$/);
  const third = mk(t);
  assert.match(third, /MVP-003$/);
  rmSync(join(root, "context/backlog/mvp/MVP-003.md"));
  assert.match(mk(t), /MVP-004$/);
  assert.equal(readFileSync(join(root, "context/backlog/mvp/.seq"), "utf8").trim(), "4");
  // the high-water mark also survives losing the .seq file
  rmSync(join(root, "context/backlog/mvp/.seq"));
  assert.match(mk(t), /MVP-005$/);
  // another release numbers on its own
  assert.match(t.createTicket({ release: "unplanned", title: "x", sections: FULL }), /UNPLANNED-001$/);
});

test("S03-AC-5: status is derived from cancelled flag, readiness record and runs", () => {
  const root = tempRoot(); const t = new FilesTracker(root);
  const ref = mk(t);
  assert.equal(t.getTicket(ref).status, "draft");
  writeRecord(root, model(t, ref));
  assert.equal(t.getTicket(ref).status, "ready");
  t.updateTicket(ref, { title: "Edited" }); // content changed since ready
  assert.equal(t.getTicket(ref).status, "draft");
  writeRecord(root, model(t, ref));
  const run = (stage, status = "active") => ({ source: { kind: "ticket", ref, revision: contentHash(model(t, ref)) }, stage, status });
  writeRun(root, "a", run("intake"));
  assert.equal(t.getTicket(ref).status, "ready");
  writeRun(root, "a", run("implementing"));
  assert.equal(t.getTicket(ref).status, "in-progress");
  writeRun(root, "a", run("pr-checks"));
  assert.equal(t.getTicket(ref).status, "in-review");
  writeRun(root, "a", run("ready-for-human-approval", "waiting"));
  assert.equal(t.getTicket(ref).status, "in-review");
  writeRun(root, "a", run("closed", "closed")); // abandoned
  assert.equal(t.getTicket(ref).status, "ready");
  writeRun(root, "a", run("closed", "done"));
  assert.equal(t.getTicket(ref).status, "done");
  t.setStatus(ref, "cancelled");
  assert.equal(t.getTicket(ref).status, "cancelled");
  assert.equal(t.listTickets({ status: "cancelled" }).length, 1);
});

test("ensureRelease and ensureEpic validate against the release document", () => {
  const t = new FilesTracker(tempRoot());
  assert.throws(() => t.ensureRelease({ id: "ghost" }), (e) => e.code === "release-unknown");
  assert.doesNotThrow(() => t.ensureRelease({ id: "unplanned" }));
  assert.throws(() => t.ensureEpic({ release: "mvp", epicId: "E-9" }), (e) => e.code === "epic-unknown");
  assert.doesNotThrow(() => t.ensureEpic({ release: "mvp", epicId: "E-2" }));
});

test("ticket files carry the frontmatter of contracts §4.6 and comments stay out of the listing", () => {
  const root = tempRoot(); const t = new FilesTracker(root);
  const ref = mk(t, { meta: { dependencies: [] } });
  const text = readFileSync(join(root, "context/backlog/mvp/MVP-001.md"), "utf8");
  assert.match(text, /^---\nid: MVP-001\nrelease: mvp\nepic: E-1\nstatus: draft\n/);
  t.comment(ref, "note");
  assert.ok(existsSync(join(root, "context/backlog/mvp/MVP-001.comments.md")));
  assert.equal(t.listTickets().length, 1);
});

test("S03-AC-6: a crash between recording the client ID and writing the file retries onto the same ID", () => {
  const root = tempRoot(); const t = new FilesTracker(root);
  const a = mk(t, { meta: { client_id: "k1" } });
  rmSync(join(root, "context/backlog/mvp/MVP-001.md")); // simulate the file never having been written
  const b = mk(t, { meta: { client_id: "k1" } });
  assert.equal(a, b);
  assert.equal(t.listTickets().length, 1);
});

test("profile v2 settings have defaults and a v1 profile means files", () => {
  const d = profileSettings(null);
  assert.deepEqual([d.tracker.kind, d.backlog.unplanned_release, d.parallel.max_active_runs, d.qa.port_range], ["files", "unplanned", 1, null]);
  const v2 = profileSettings({ tracker: { kind: "github" }, backlog: { unplanned_release: "misc" }, parallel: { max_active_runs: 3 }, qa: { port_range: [4300, 4399] } });
  assert.deepEqual([v2.tracker.kind, v2.backlog.unplanned_release, v2.parallel.max_active_runs, v2.qa.port_range], ["github", "misc", 3, [4300, 4399]]);
  assert.ok(getTracker({ kind: "ignored" }, tempRoot()) instanceof FilesTracker);
  // S06-F1: kind none is the files tracker. github and linear are real adapters now and need their settings.
  assert.ok(getTracker({ tracker: { kind: "none" } }, tempRoot()) instanceof FilesTracker);
  assert.equal(profileSettings({ tracker: { kind: "none" } }).tracker.kind, "files");
  assert.throws(() => getTracker({ tracker: { kind: "linear" } }, tempRoot()), (e) => e.code === "tracker-config");
  assert.equal(getTracker({ tracker: { kind: "linear", linear: { team: "ENG" } } }, tempRoot()).kind, "linear");
  assert.equal(getTracker({ tracker: { kind: "github", github: { repo: "o/r" } } }, tempRoot()).kind, "github");
  assert.equal(getTracker({ tracker: { kind: "github" }, repository: { id: "acme/app" } }, tempRoot()).repo, "acme/app");
});

test("CP_TRACKER=fake selects the fake tracker with CP_TRACKER_STATE", () => {
  const root = tempRoot();
  process.env.CP_TRACKER = "fake"; process.env.CP_TRACKER_STATE = join(root, "s.json");
  try {
    const tr = getTracker(null, root);
    assert.equal(tr.kind, "fake");
    tr.ensureRelease({ id: "mvp" });
    assert.ok(existsSync(join(root, "s.json")));
  } finally { delete process.env.CP_TRACKER; delete process.env.CP_TRACKER_STATE; }
});

test("F1: a release ID that is not a plain slug is refused everywhere", () => {
  const root = tempRoot(); const t = new FilesTracker(root);
  for (const bad of ["../../esc", "a/b", "a\\b", "..", ".", "Mvp", "-x", "a..b", "", 5]) {
    const args = { release: bad, title: "x", sections: FULL };
    if (bad === "") { assert.throws(() => t.createTicket(args), { code: "usage" }); continue; }
    assert.throws(() => t.createTicket(args), { code: "release-invalid" }, String(bad));
    assert.throws(() => t.nextId(bad), { code: "release-invalid" });
    assert.throws(() => t.releaseDir(bad), { code: "release-invalid" });
    assert.throws(() => t.ensureRelease({ id: bad }), { code: "release-invalid" });
  }
  assert.equal(existsSync(join(root, "esc")), false);
  assert.equal(existsSync(join(root, "context/esc")), false);
});

test("F2: clientId cannot reach inherited properties; a corrupt index entry is an error", () => {
  const root = tempRoot(); const t = new FilesTracker(root);
  for (const id of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    const ref = mk(t, { meta: { client_id: id } });
    assert.match(ref, /^files:MVP-\d+$/, id);
    assert.equal(mk(t, { meta: { client_id: id } }), ref); // idempotent, not bogus
  }
  for (const bad of ["a/b", "", " x", 7, "x".repeat(200)]) {
    if (bad === "") continue;
    assert.throws(() => mk(t, { meta: { client_id: bad } }), { code: "client-id-invalid" }, String(bad));
  }
  writeFileSync(join(root, "context/backlog/.clients.json"), JSON.stringify({ broken: "../../x", other: 5 }));
  assert.throws(() => mk(t, { meta: { client_id: "broken" } }), { code: "clients-index-corrupt" });
  assert.throws(() => mk(t, { meta: { client_id: "other" } }), { code: "clients-index-corrupt" });
});

test("F3: createTicketResult says whether the ticket was created", () => {
  const t = new FilesTracker(tempRoot());
  const a = t.createTicketResult({ release: "mvp", title: "x", sections: FULL, meta: { client_id: "k1" } });
  const b = t.createTicketResult({ release: "mvp", title: "x", sections: FULL, meta: { client_id: "k1" } });
  assert.deepEqual([a.created, b.created, a.ref === b.ref], [true, false, true]);
});
