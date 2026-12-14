// Adapter-agnostic tracker contract (reused by S07 for github and linear). Parameterized by adapter factory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FilesTracker } from "../lib/tracker/files.mjs";
import { FakeTracker } from "../lib/tracker/fake.mjs";
import { GithubTracker } from "../lib/tracker/github.mjs";
import { LinearTracker } from "../lib/tracker/linear.mjs";
import { parseTicket, canonical, SECTION_KEYS } from "../lib/ticket.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const RELEASE_FIXTURE = join(HERE, "fixtures/v2/docs/valid/release.md");

export function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), "cp-s03-"));
  mkdirSync(join(root, "context/product/releases"), { recursive: true });
  copyFileSync(RELEASE_FIXTURE, join(root, "context/product/releases/mvp.md"));
  return root;
}

export const BIN_DIR = join(HERE, "bin");

/**
 * Put the recorded-CLI shims (test/bin/gh, test/bin/linear) first on PATH and point them at a fresh state file. Nothing in a
 * test using this reaches the network. Returns { state(), setState(fn), calls(), statePath }.
 */
export function shimEnv({ repo = "o/r", states } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cp-shim-"));
  const statePath = join(dir, "shim.json");
  process.env.PATH = `${BIN_DIR}:${process.env.PATH.split(":").filter((p) => p !== BIN_DIR).join(":")}`;
  process.env.CP_SHIM_STATE = statePath;
  process.env.CP_SHIM_REPO = repo;
  process.env.CP_TRACKER_READBACK_DELAY_MS = "0";
  if (states) writeFileSync(statePath, JSON.stringify({ states: JSON.parse(readFileSync(join(HERE, "fixtures/tracker/linear", states), "utf8")) }));
  const state = () => JSON.parse(readFileSync(statePath, "utf8"));
  return { statePath, state, setState: (fn) => { const s = state(); fn(s); writeFileSync(statePath, JSON.stringify(s)); }, calls: () => state().calls, shimDir: dir };
}

export const FULL = {
  outcome: "Staff can cancel an order.", scope: "- cancel button", exclusions: "- refunds",
  acceptanceCriteria: "- **AC-1** Cancelling shows a confirmation _(verify: test)_", technicalNotes: "", openQuestions: "None.",
};

export const ADAPTERS = {
  files: () => { const root = tempRoot(); return { tracker: new FilesTracker(root), root }; },
  fake: () => { const root = tempRoot(); return { tracker: new FakeTracker(join(root, "fake.json")), root }; },
  github: () => { const shim = shimEnv(); return { tracker: new GithubTracker({ repo: "o/r" }), root: tempRoot(), shim, sequentialIds: false, missingRef: "github:999", missingKey: "999" }; },
  linear: () => { const shim = shimEnv(); return { tracker: new LinearTracker({ team: "RUN" }), root: tempRoot(), shim, sequentialIds: false, missingRef: "linear:RUN-999", missingKey: "RUN-999" }; },
};

export function runContract(name, make) {
  const create = (t, extra = {}) => t.createTicket({ release: "mvp", epic: "E-1", title: "Cancel an order", sections: FULL, meta: {}, ...extra });
  const T = (s, fn) => test(`S03-AC-7 [${name}]: ${s}`, () => { const env = make(); env.tracker.ensureRelease({ id: "mvp" }); return fn(env.tracker, env); });

  T("create then get round-trips title, sections and meta", (t) => {
    const ref = create(t, { meta: { dependencies: [], doc_refs: ["releases/mvp.md#e-1"] } });
    const g = t.getTicket(ref);
    assert.equal(g.title, "Cancel an order");
    assert.equal(g.ref, ref);
    assert.equal(g.status, "draft");
    assert.equal(g.sections.outcome, FULL.outcome);
    assert.deepEqual(g.meta.doc_refs, ["releases/mvp.md#e-1"]);
    assert.equal(g.meta.epic, "E-1");
    const parsed = parseTicket(g.body);
    assert.equal(canonical({ ...parsed, title: g.title }).includes("Staff can cancel an order."), true);
    assert.match(g.body, /```cp-meta/);
  });

  T("IDs are per release, sequential and never reused", (t, env) => {
    t.ensureRelease({ id: "mvp" });
    const a = create(t), b = create(t);
    if (env.sequentialIds !== false) { assert.match(a, /MVP-001$/); assert.match(b, /MVP-002$/); } // a tracker keys its own tickets
    assert.match(a, /^(files|fake|github|linear):/);
    assert.notEqual(a, b);
  });

  T("createTicketResult says whether a retry found the first result", (t) => {
    const first = t.createTicketResult({ release: "mvp", epic: "E-1", title: "Cancel an order", sections: FULL, meta: { client_id: "c-r" } });
    const again = t.createTicketResult({ release: "mvp", epic: "E-1", title: "Cancel an order", sections: FULL, meta: { client_id: "c-r" } });
    assert.equal(first.created, true);
    assert.equal(again.created, false);
    assert.equal(again.ref, first.ref);
    assert.equal(t.createTicketResult({ release: "mvp", epic: "E-1", title: "Other", sections: FULL, meta: {} }).created, true);
  });

  T("createTicket is idempotent by client_id", (t) => {
    const a = create(t, { meta: { client_id: "c-1" } });
    const b = create(t, { meta: { client_id: "c-1" } });
    const c = create(t, { meta: { client_id: "c-2" } });
    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.equal(t.listTickets({ release: "mvp" }).length, 2);
  });

  T("listTickets filters by release, epic and status", (t) => {
    create(t); create(t, { epic: "E-2" });
    assert.equal(t.listTickets({ release: "mvp" }).length, 2);
    assert.equal(t.listTickets({ epic: "E-2" }).length, 1);
    assert.equal(t.listTickets({ status: "draft" }).length, 2);
    assert.equal(t.listTickets({ status: "done" }).length, 0);
    assert.equal(t.listTickets({ release: "other" }).length, 0);
  });

  T("updateTicket changes title, sections and meta", (t) => {
    const ref = create(t);
    t.updateTicket(ref, { title: "New title", sections: { ...FULL, outcome: "Changed." }, meta: { dependencies: [], light_candidate: true } });
    const g = t.getTicket(ref);
    assert.equal(g.title, "New title");
    assert.equal(g.sections.outcome, "Changed.");
    assert.equal(g.meta.light_candidate, true);
    assert.equal(g.meta.epic, "E-1");
  });

  T("setStatus cancelled is reflected and reversible", (t) => {
    const ref = create(t);
    assert.equal(t.setStatus(ref, "cancelled"), "cancelled");
    assert.equal(t.getTicket(ref).status, "cancelled");
    t.setStatus(ref, "draft");
    assert.notEqual(t.getTicket(ref).status, "cancelled");
  });

  T("a missing ticket is a ticket-not-found rejection", (t, env) => {
    assert.throws(() => t.getTicket(env.missingRef || "files:MVP-999"), (e) => e.code === "ticket-not-found");
    assert.equal(t.hasTicket(env.missingKey || "MVP-999"), false);
  });

  T("comments are deduped by marker", (t) => {
    const ref = create(t);
    assert.equal(t.comment(ref, "hello\n<!-- cp:x:ready -->"), true);
    assert.equal(t.comment(ref, "hello again\n<!-- cp:x:ready -->"), false);
    assert.equal(t.comment(ref, "other\n<!-- cp:x:done -->"), true);
  });

  T("ensureRelease and ensureEpic are idempotent", (t) => {
    assert.equal(t.ensureRelease({ id: "mvp" }), t.ensureRelease({ id: "mvp" }));
    assert.equal(t.ensureEpic({ release: "mvp", epicId: "E-1", title: "Order intake" }), t.ensureEpic({ release: "mvp", epicId: "E-1", title: "Order intake" }));
    assert.ok(t.listReleases().some((r) => r.id === "mvp"));
  });

  T("every section key survives a round trip", (t) => {
    const ref = create(t, { sections: { ...FULL, technicalNotes: "Use the queue." } });
    const g = t.getTicket(ref);
    for (const k of SECTION_KEYS) assert.equal(g.sections[k], { ...FULL, technicalNotes: "Use the queue." }[k], k);
  });
}

// Registered only when this file is the test entry point, so other test files can import the helpers without re-running it.
const MAIN = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (MAIN) for (const [name, make] of Object.entries(ADAPTERS)) runContract(name, make);
if (MAIN) test("S03-AC-7: the contract runs for every adapter, github and linear against the recorded CLI shims (S07-AC-2)", () => assert.deepEqual(Object.keys(ADAPTERS), ["files", "fake", "github", "linear"]));

if (MAIN) test("S03-AC-7 [fake]: unavailable raises tracker-unavailable; a partial write may have happened", () => {
  const { tracker } = ADAPTERS.fake();
  tracker.ensureRelease({ id: "mvp" });
  const s = tracker.load(); s.fail.listTickets = "offline"; tracker.save(s);
  assert.throws(() => tracker.listTickets(), (e) => e.code === "tracker-unavailable" && e.result === "wait");
  const s2 = tracker.load(); s2.fail = {}; s2.partial.createTicket = true; tracker.save(s2);
  assert.throws(() => tracker.createTicket({ release: "mvp", title: "T", sections: FULL, meta: { client_id: "k" } }), (e) => e.code === "tracker-unavailable");
  const s3 = tracker.load(); s3.partial = {}; tracker.save(s3);
  assert.equal(tracker.listTickets().length, 1);
  const retry = tracker.createTicket({ release: "mvp", title: "T", sections: FULL, meta: { client_id: "k" } });
  assert.equal(tracker.listTickets().length, 1);
  assert.match(retry, /MVP-001/);
  tracker.foreignEdit(retry, { title: "Edited by someone" });
  assert.equal(tracker.getTicket(retry).title, "Edited by someone");
});
