// Regression tests for the review of PR 17. The full suite passed with each of these bugs in place: it only wrote dependencies the
// way the tests did (qualified), never ran from a fresh clone, never crashed between the document and the run state of a document
// change, and never let a failed older status sync meet a newer one.
//   1  the file backlog moves to GitHub with its blocking dependencies as edges (real gh shim)
//   2  a bare dependency key (what release planning writes) and a qualified ref are one ticket for eligibility, intake and the UI
//   3  a merged run makes its ticket done in the files tracker, also in a fresh clone that has only the committed mirror
//   5  a queued older status never overrides a newer one
// (4, the document-change recovery, is in doc-change-run.test.mjs; the cp-queue entry point is in skills/cp-queue/test.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { makeFixture, cp, cpRaw, readyTicket, draftTicket, ok } from "./helpers.mjs";
import { FULL, shimEnv } from "./tracker-contract.test.mjs";
import { GithubTracker } from "../lib/tracker/github.mjs";
import { LinearTracker } from "../lib/tracker/linear.mjs";
import { FakeTracker } from "../lib/tracker/fake.mjs";
import { FilesTracker } from "../lib/tracker/files.mjs";
import { commonDir } from "../lib/git.mjs";
import { dependencyRef, qualifyRef, refId, sameRef } from "../lib/refs.mjs";
import { assertEligible, mergedTickets } from "../lib/commands/intake.mjs";
import { RunCtx } from "../lib/state.mjs";
import { carryPending, pendingProjectSyncs, pendingSyncs, retryPending, retryProjectSyncs, syncStatus, syncTicketStatus } from "../lib/tracker/sync.mjs";
import { loadProfileSettings } from "../lib/tracker/index.mjs";
import { loadBacklog } from "../ui/data/index.mjs";
import { ticketRunDirs } from "../lib/runs.mjs";
import { withProjectLock } from "../lib/tracker/sync.mjs";

const sh = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const PROFILE = ".cp/repository-profile.yaml";
const GITHUB = "\ntracker:\n  kind: github\n  github: { repo: o/r }\n";
const withProfile = (fx, extra) => appendFileSync(join(fx.repo, PROFILE), extra);
const forClone = (fx, repo) => ({ ...fx, repo });

/** Change a ticket's meta through the runner, the way grooming does. */
function setMeta(fx, ref, meta) {
  const f = join(fx.base, `meta-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(f, JSON.stringify({ meta }));
  const r = cpRaw(fx, ["ticket", "update", ref, "--from", f]);
  if (r.code !== 0) throw new Error(`ticket update failed\n${r.stdout}\n${r.stderr}`);
}

/** What `cp close` leaves for a merged run: the canonical copy in <git-common-dir>/cp/closed/<id>-<ms>/ with its CLOSED event. */
function archiveMerged(fx, id, { outcome = "merged", keepFolder = false } = {}) {
  const from = join(fx.repo, "context", "changes", id);
  const dest = join(commonDir(fx.repo), "cp", "closed", `${id}-${Date.now()}`);
  mkdirSync(join(dest, ".."), { recursive: true });
  cpSync(from, dest, { recursive: true });
  const run = JSON.parse(readFileSync(join(dest, "run.json"), "utf8"));
  writeFileSync(join(dest, "run.json"), JSON.stringify({ ...run, stage: "closed", status: "closed" }, null, 2));
  appendFileSync(join(dest, "events.jsonl"), `${JSON.stringify({ type: "CLOSED", outcome, pr: run.pr?.number ?? null })}\n`);
  if (!keepFolder) rmSync(from, { recursive: true, force: true });
}

/** A run whose PR merged and whose mirror is on the base branch at pr-checks, as the PR carried it. */
function commitMergedMirror(fx, id, number) {
  const f = join(fx.repo, "context", "changes", id, "run.json");
  const run = JSON.parse(readFileSync(f, "utf8"));
  writeFileSync(f, JSON.stringify({ ...run, stage: "pr-checks", status: "active", repository: { ...run.repository, baseBranch: "main" }, worktree: { ...run.worktree, path: join(fx.base, `gone-${id}`), branch: `cp/${id}` }, pr: { number } }, null, 2));
  sh(fx.repo, "add", "-A");
  sh(fx.repo, "commit", "-q", "-m", `merged mirror of ${id}`);
}

const cloneOf = (fx) => {
  const dir = join(fx.base, "clone");
  sh(fx.base, "clone", "-q", fx.repo, dir);
  sh(dir, "config", "user.name", "Fixture");
  sh(dir, "config", "user.email", "fixture@example.invalid");
  return dir;
};

// ================================================================ 1: migration keeps the blocking dependencies

test("migrate to GitHub: qualified and bare file dependencies become Depends-on edges, in dependency order, and retries repair and archive", () => {
  const shim = shimEnv();
  const fx = makeFixture();
  try {
    // File order A, B, C, D. D comes first in the tracker, then A (it depends on the later D), B (qualified, on A), C (bare, on B).
    const a = draftTicket(fx, { title: "First" }), b = draftTicket(fx, { title: "Second", deps: [a] });
    const c = draftTicket(fx, { title: "Third", deps: ["MVP-002"] }), d = draftTicket(fx, { title: "Fourth" });
    setMeta(fx, a, { dependencies: [d] });
    withProfile(fx, GITHUB);
    const dry = cpRaw(fx, ["tracker", "migrate", "--to", "github", "--dry-run"]);
    assert.equal(dry.code, 0, dry.stdout + dry.stderr);
    assert.deepEqual(dry.out.tickets.map((t) => t.ref), [d, a, b, c], "a ticket comes after the file tickets it depends on, whatever the spelling");
    assert.deepEqual(dry.out.dependencyProblems, []);

    const r = cpRaw(fx, ["tracker", "migrate", "--to", "github"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.out.tickets.map((t) => t.from), [d, a, b, c]);
    const key = Object.fromEntries(r.out.tickets.map((t) => [t.from, t.key]));
    assert.equal(r.out.complete, true);
    assert.deepEqual(r.out.dependencyProblems, []);
    const gh = new GithubTracker({ repo: "o/r" });
    const edges = (from) => gh.getTicket(`github:${key[from]}`).meta.dependencies;
    assert.deepEqual(edges(a), [key[d]]);
    assert.deepEqual(edges(b), [key[a]], "the qualified dependency became the key of its new ticket");
    assert.deepEqual(edges(c), [key[b]], "the bare dependency too");
    assert.match(shim.state().issues[key[b]].body, new RegExp(`^Depends on: #${key[a]}\\n`), "the edge is on the issue, not only in cp-meta");
    assert.match(readFileSync(join(fx.repo, "context/backlog/mvp/MVP-002.md"), "utf8"), /files:MVP-001/, "the file ticket is not rewritten");

    // An earlier run (or a person) left the tracker different: A lost its edge, B got an unrelated one. A retry adds what is missing,
    // keeps what somebody else added, creates nothing, and only then archives.
    shim.setState((s) => {
      s.issues[key[a]].body = s.issues[key[a]].body.replace(/^Depends on: [^\n]*\n\n/, "");
      s.issues[key[b]].body = s.issues[key[b]].body.replace(/^Depends on: [^\n]*\n/, `Depends on: #${key[d]}\n`);
    });
    const again = cpRaw(fx, ["tracker", "migrate", "--to", "github", "--archive"]);
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.equal(again.out.created, 0);
    assert.deepEqual(edges(a), [key[d]], "the missing edge was added again");
    assert.deepEqual(new Set(edges(b)), new Set([key[d], key[a]]), "the unrelated edge stays and the intended one is added");
    assert.deepEqual(again.out.tickets.find((t) => t.from === a).dependencies.added, [key[d]]);
    assert.deepEqual(again.out.archived, ["mvp"]);
    assert.ok(existsSync(join(fx.repo, "context/backlog/.moved/mvp/MVP-001.md")));
  } finally { fx.cleanup(); }
});

test("migrate to GitHub: a dependency that cannot move (cancelled, unknown) is kept as written, reported, and the file backlog is not archived", () => {
  const shim = shimEnv();
  const shimEnvBody = (key) => shim.state().issues[key].body;
  const fx = makeFixture();
  try {
    const x = draftTicket(fx, { title: "Cancelled one" });
    const y = draftTicket(fx, { title: "Waits for it", deps: [x] });
    new FilesTracker(fx.repo).setStatus(x, "cancelled");
    withProfile(fx, GITHUB);
    const dry = cpRaw(fx, ["tracker", "migrate", "--to", "github", "--dry-run"]);
    assert.equal(dry.out.dependencyProblems[0].reason, "cancelled");
    const r = cpRaw(fx, ["tracker", "migrate", "--to", "github", "--archive"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.out.complete, false);
    assert.equal(r.out.archived, null, "an edge that is not in the tracker keeps the file backlog in place");
    assert.deepEqual(r.out.dependencyProblems.map((p) => [p.ticket, p.dependency, p.reason]), [[y, x, "cancelled"]]);
    assert.match(r.out.say, /not archived/);
    assert.ok(existsSync(join(fx.repo, "context/backlog/mvp/MVP-002.md")));
    const moved = r.out.tickets.find((t) => t.from === y);
    assert.match(shimEnvBody(moved.key), /dependencies: \["files:MVP-001"\]/, "the dependency is still written on the ticket (cp-meta), not dropped");
  } finally { fx.cleanup(); }
});

// ================================================================ 2: one identity for bare and qualified references

test("refs: bare keys, qualified refs and the github alias have one identity per namespace, and namespaces are never mixed", () => {
  assert.equal(qualifyRef("MVP-001", "files"), "files:MVP-001");
  assert.equal(qualifyRef("42", "github"), "github:42");
  assert.equal(qualifyRef("#42", "github"), "github:42");
  assert.equal(qualifyRef("github:#42"), "github:42");
  assert.equal(qualifyRef("ENG-12", "linear"), "linear:ENG-12");
  assert.equal(qualifyRef("MVP-001", "fake"), "files:MVP-001", "the fake tracker's references are files:");
  assert.equal(qualifyRef("MVP-001", "github"), null, "a files key is not a GitHub number");
  assert.equal(qualifyRef("42", "files"), null);
  assert.equal(qualifyRef("#MVP-1", "files"), null);
  assert.equal(qualifyRef("jira:ABC-1", "files"), null);
  assert.equal(sameRef("github:#7", "github:7"), true);
  assert.equal(sameRef("7", "github:#7", "github"), true);
  assert.equal(sameRef("files:ENG-1", "linear:ENG-1"), false, "the same key in two trackers is two tickets");
  assert.equal(sameRef("ENG-1", "files:ENG-1", "linear"), false);
  assert.equal(refId("not a ref"), "not a ref", "an unparseable value only matches itself");
  assert.equal(dependencyRef({ kind: "github" }, "linear:ENG-1"), null);
  assert.equal(dependencyRef({ kind: "github" }, "#3"), "github:3");
  assert.equal(dependencyRef({ kind: "fake", prefix: "files" }, "MVP-001"), "files:MVP-001");
  assert.equal(dependencyRef(new FilesTracker("/nowhere"), "github:3"), null);
});

test("assertEligible: a bare dependency and the github:#N alias meet the run of that ticket, and unrelated namespaces do not", () => {
  const runs = [{ id: "run-a", run: { stage: "implementing", source: { kind: "ticket", ref: "github:#42" } } }];
  const github = { tracker: { kind: "github" }, parallel: { max_active_runs: 5 } };
  for (const dep of ["42", "#42", "github:42", "github:#42"]) {
    assert.throws(() => assertEligible("/nowhere", runs, "github:43", { meta: { dependencies: [dep] } }, github), (e) => e.code === "dependency-active", dep);
  }
  assert.doesNotThrow(() => assertEligible("/nowhere", runs, "github:43", { meta: { dependencies: ["41", "linear:42", "ENG-42"] } }, github), "other tickets and other namespaces are not that run");
  const linear = { tracker: { kind: "linear" }, parallel: { max_active_runs: 5 } };
  assert.doesNotThrow(() => assertEligible("/nowhere", [{ id: "r", run: { stage: "implementing", source: { ref: "files:ENG-7" } } }], "linear:ENG-8", { meta: { dependencies: ["ENG-7"] } }, linear), "a bare Linear key is not the files ticket of the same name");
});

test("files tracker: a bare dependency key (as release planning writes it) holds the next ticket while its prerequisite is in a run, and lets it through after the merge", async () => {
  const fx = makeFixture();
  try {
    withProfile(fx, "\nparallel: { max_active_runs: 3 }\n");
    const a = readyTicket(fx, { title: "Prerequisite" });
    const b = readyTicket(fx, { title: "Dependent", deps: [a.split(":")[1]] });
    assert.match(readFileSync(join(fx.repo, "context/backlog/mvp/MVP-002.md"), "utf8"), /^dependencies: \["MVP-001"\]$/m, "the dependency is stored bare");
    ok(cp(fx, ["new", "--ticket", a, "--id", "run-a"]));
    const blocked = cp(fx, ["new", "--ticket", b, "--id", "run-b"]);
    assert.equal(blocked.out.code, "dependency-active", JSON.stringify(blocked.out));
    // The UI says the same: the prerequisite is not done, whatever its spelling.
    const entry = async () => (await loadBacklog(fx.repo)).tickets.find((t) => t.ref === b);
    const e = await entry();
    assert.deepEqual(e.dependencies, [{ ref: a, status: "ready" }]);
    assert.equal(e.blocked, true);
    // The merge: cp close moved the canonical copy to the archive.
    archiveMerged(fx, "run-a");
    assert.equal(cpRaw(fx, ["ticket", "show", a]).out.status, "done");
    const after = await entry();
    assert.deepEqual(after.dependencies, [{ ref: a, status: "done" }]);
    assert.equal(after.blocked, false);
    assert.equal(after.eligibility.eligible, true, JSON.stringify(after.eligibility));
    ok(cp(fx, ["new", "--ticket", b, "--id", "run-b"]));
    const gate = ok(cp(fx, ["gate", "run-b", "intake"]));
    assert.equal(gate.out.result, "pass", JSON.stringify(gate.out));
  } finally { fx.cleanup(); }
});

test("github tracker: github:#N cannot start a second run of a ticket, resumes the first, and a bare issue number is the prerequisite of the run", () => {
  shimEnv();
  const fx = makeFixture();
  try {
    withProfile(fx, `${GITHUB}parallel: { max_active_runs: 3 }\n`);
    const gh = new GithubTracker({ repo: "o/r" });
    gh.ensureRelease({ id: "mvp", title: "MVP" });
    const a = gh.createTicketResult({ release: "mvp", epic: "E-1", title: "Prerequisite", sections: FULL, meta: { client_id: "a" } }).ref;
    const n = a.split(":")[1];
    const b = gh.createTicketResult({ release: "mvp", epic: "E-1", title: "Dependent", sections: FULL, meta: { client_id: "b", dependencies: [n] } }).ref;
    assert.deepEqual(gh.getTicket(b).meta.dependencies, [n], "planning writes the bare number");
    ok(cp(fx, ["new", "--ticket", a, "--id", "run-a"]));
    const alias = cp(fx, ["new", "--ticket", `github:#${n}`, "--id", "run-a2"]);
    assert.equal(alias.out.code, "ticket-active", "the alias does not start another run of the same ticket");
    const resumed = cp(fx, ["new", "--ticket", `github:#${n}`, "--id", "run-a"]);
    assert.equal(resumed.out.code, "resolved", "the alias resumes the run that recorded the plain form");
    assert.equal(JSON.parse(readFileSync(join(fx.repo, "context/changes/run-a/run.json"), "utf8")).source.ref, a, "the run's reference is not rewritten");
    const dependent = cp(fx, ["new", "--ticket", b, "--id", "run-b"]);
    assert.equal(dependent.out.code, "dependency-active", JSON.stringify(dependent.out));
  } finally { fx.cleanup(); }
});

// ================================================================ 3: merged runs are done, also in a fresh clone

test("files tracker: only a merged run makes the ticket done; abandoned, unmerged and active runs do not", () => {
  const fx = makeFixture();
  try {
    withProfile(fx, "\nparallel: { max_active_runs: 9 }\n");
    const t = new FilesTracker(fx.repo);
    const status = (ref) => t.getTicket(ref).status;
    const merged = readyTicket(fx, { title: "Merged" }), abandoned = readyTicket(fx, { title: "Abandoned" }), prClosed = readyTicket(fx, { title: "PR closed" });
    const active = readyTicket(fx, { title: "Active" }), review = readyTicket(fx, { title: "In review" });
    ok(cp(fx, ["new", "--ticket", merged, "--id", "run-merged"]));
    ok(cp(fx, ["new", "--ticket", abandoned, "--id", "run-abandoned"]));
    ok(cp(fx, ["new", "--ticket", prClosed, "--id", "run-pr-closed"]));
    ok(cp(fx, ["new", "--ticket", active, "--id", "run-active"]));
    ok(cp(fx, ["new", "--ticket", review, "--id", "run-review"]));
    const patch = (id, over) => {
      const f = join(fx.repo, "context/changes", id, "run.json");
      writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), ...over }, null, 2));
    };
    patch("run-active", { stage: "implementing" });
    patch("run-review", { stage: "pr-checks", pr: { number: 7 }, worktree: { path: fx.base, branch: "cp/run-review" } }); // its worktree is still there
    archiveMerged(fx, "run-merged");
    patch("run-abandoned", { stage: "closed", status: "closed" });
    patch("run-pr-closed", { stage: "closed", status: "closed" });
    archiveMerged(fx, "run-pr-closed", { outcome: "pr-closed", keepFolder: true });
    appendFileSync(join(fx.repo, "context/changes/run-abandoned/events.jsonl"), `${JSON.stringify({ type: "CLOSED", outcome: "abandoned", reason: "x" })}\n`);
    assert.equal(status(merged), "done");
    assert.equal(status(abandoned), "ready", "abandoned: back to ready");
    assert.equal(status(prClosed), "ready", "the PR closed without a merge");
    assert.equal(status(active), "in-progress");
    assert.equal(status(review), "in-review", "a mirror whose worktree still exists is a live run");
    assert.deepEqual([...mergedTickets(fx.repo)], [merged]);
    assert.deepEqual(t.listTickets({ status: "done" }).map((x) => x.ref), [merged], "the listing agrees with the single read");
  } finally { fx.cleanup(); }
});

test("fresh clone: the committed merged mirror alone makes the ticket done, opens the dependency gate and lets the backlog move to GitHub", () => {
  const shim = shimEnv();
  const fx = makeFixture();
  try {
    const a = readyTicket(fx, { title: "Merged prerequisite" });
    const b = readyTicket(fx, { title: "Dependent", deps: [a] }); // qualified, independent of how planning writes it
    ok(cp(fx, ["new", "--ticket", a, "--id", "run-a"]));
    commitMergedMirror(fx, "run-a", 11);
    const dir = cloneOf(fx);
    const here = forClone(fx, dir);
    const archive = join(commonDir(dir), "cp", "closed");
    assert.equal(existsSync(archive), false, "a fresh clone has no closed archive");
    assert.equal(cpRaw(here, ["ticket", "show", a]).out.status, "done");
    assert.deepEqual(cpRaw(here, ["ticket", "list", "--status", "done"]).out.tickets.map((t) => t.ref), [a]);
    // The dependency gate passes with no archive.
    ok(cpRaw(here, ["new", "--ticket", b, "--id", "run-b"]));
    const gate = ok(cpRaw(here, ["gate", "run-b", "intake"]));
    assert.equal(gate.out.result, "pass", JSON.stringify(gate.out));
    // The move to GitHub does not refuse for the merged run and creates the ticket as done, with the dependency as an edge.
    rmSync(join(dir, "context/changes/run-b"), { recursive: true, force: true });
    withProfile(here, GITHUB);
    const dry = cpRaw(here, ["tracker", "migrate", "--to", "github", "--dry-run"]);
    assert.equal(dry.code, 0, dry.stdout + dry.stderr);
    assert.equal(dry.out.tickets.find((t) => t.ref === a).readiness, "done");
    const r = cpRaw(here, ["tracker", "migrate", "--to", "github"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const key = Object.fromEntries(r.out.tickets.map((t) => [t.from, t.key]));
    const issue = shim.state().issues[key[a]];
    assert.deepEqual([issue.state, issue.stateReason], ["CLOSED", "COMPLETED"]);
    assert.match(shim.state().issues[key[b]].body, new RegExp(`^Depends on: #${key[a]}\\n`));
  } finally { fx.cleanup(); }
});

// ================================================================ 5: an older queued status never overrides a newer one

/** A run on a ticket of the fake tracker, and helpers to break and heal its status writes. */
function syncWorld() {
  const fx = makeFixture();
  const state = join(fx.base, "tracker.json");
  const env = { CP_TRACKER: "fake", CP_TRACKER_STATE: state };
  const saved = { t: process.env.CP_TRACKER, s: process.env.CP_TRACKER_STATE };
  Object.assign(process.env, env);
  const tracker = new FakeTracker(state);
  tracker.ensureRelease({ id: "mvp" });
  const ref = tracker.createTicketResult({ release: "mvp", epic: "E-1", title: "Cancel an order", sections: FULL, meta: {} }).ref;
  ok(cp(fx, ["new", "--ticket", ref, "--id", "run-s"], env));
  const raw = () => JSON.parse(readFileSync(state, "utf8"));
  const set = (fn) => { const s = raw(); fn(s); writeFileSync(state, JSON.stringify(s)); };
  const key = ref.split(":")[1];
  return {
    fx, ref, tracker, env,
    ctx: () => new RunCtx(fx.repo, "run-s").load(),
    down: () => set((s) => { s.fail = { setStatus: "down" }; }),
    allDown: () => set((s) => { s.fail = { "*": "down" }; }),
    up: () => set((s) => { s.fail = {}; }),
    status: () => raw().tickets[key].status,
    comments: () => raw().tickets[key].comments,
    pr: () => raw().tickets[key].pr,
    statusWrites: (from = 0) => raw().calls.filter((c) => c.op === "setStatus").slice(from).map((c) => c.args.status),
    done: () => { Object.assign(process.env, { CP_TRACKER: saved.t ?? "", CP_TRACKER_STATE: saved.s ?? "" }); if (saved.t === undefined) { delete process.env.CP_TRACKER; delete process.env.CP_TRACKER_STATE; } fx.cleanup(); },
  };
}

test("sync: a failed older status that is retried after a newer one succeeded never moves the ticket back; its comment and PR link are still written", () => {
  const w = syncWorld();
  try {
    w.down();
    assert.equal(syncStatus(w.ctx(), "started").pending, true);
    w.up();
    assert.deepEqual(syncStatus(w.ctx(), "pr-ready", { prUrl: "https://github.com/o/r/pull/9" }), { done: true });
    assert.equal(w.status(), "in-review");
    const before = w.statusWrites().length;
    const r = retryPending(w.ctx());
    assert.equal(r.retried, 1);
    assert.deepEqual(r.still, []);
    assert.equal(w.status(), "in-review", "the queued in-progress did not override the newer in-review");
    assert.deepEqual(w.statusWrites(before), [], "no status write at all for the superseded sync");
    assert.ok(w.comments().some((c) => c.includes("<!-- cp:run-s:started -->")), "its stage comment is kept");
  } finally { w.done(); }
});

test("sync: with the older status failing and a newer one failing too, a retry keeps the order, skips the older status and still writes its comment and PR link", () => {
  const w = syncWorld();
  try {
    w.allDown();
    syncStatus(w.ctx(), "started");
    syncStatus(w.ctx(), "published", { prUrl: "https://github.com/o/r/pull/9" });
    syncStatus(w.ctx(), "pr-ready", { prUrl: "https://github.com/o/r/pull/9" });
    assert.deepEqual(pendingSyncs(w.ctx()).map((p) => p.event), ["started", "published", "pr-ready"]);
    // A retry that fails again leaves the queue in transition order (a retry's own intent is not a fresh transition).
    assert.equal(retryPending(w.ctx()).retried, 0);
    assert.deepEqual(pendingSyncs(w.ctx()).map((p) => p.event), ["started", "published", "pr-ready"]);
    // Only the status writes fail: the older status is skipped, its comment and the PR link are written, the newer status stays queued.
    w.down();
    assert.equal(retryPending(w.ctx()).retried, 2);
    assert.deepEqual(pendingSyncs(w.ctx()).map((p) => p.event), ["pr-ready"]);
    assert.equal(w.pr(), "https://github.com/o/r/pull/9");
    assert.ok(w.comments().some((c) => c.includes("<!-- cp:run-s:started -->")));
    w.up();
    const before = w.statusWrites().length;
    assert.equal(retryPending(w.ctx()).retried, 1);
    assert.deepEqual(w.statusWrites(before), ["in-review"], "only the newer status is written");
    assert.equal(w.status(), "in-review");
    assert.ok(w.comments().some((c) => c.includes("<!-- cp:run-s:started -->")));
    assert.ok(w.comments().some((c) => c.includes("<!-- cp:run-s:pr-ready -->")));
    assert.deepEqual(pendingSyncs(w.ctx()), []);
  } finally { w.done(); }
});

test("sync: an older started never reopens a ticket whose merge was written, and a PR link queued with it is kept", () => {
  const w = syncWorld();
  try {
    w.down();
    syncStatus(w.ctx(), "started");
    w.up();
    syncStatus(w.ctx(), "published", { prUrl: "https://github.com/o/r/pull/9" });
    syncStatus(w.ctx(), "merged");
    assert.equal(w.status(), "done");
    retryPending(w.ctx());
    assert.equal(w.status(), "done");
    assert.equal(w.pr(), "https://github.com/o/r/pull/9");
  } finally { w.done(); }
});

test("sync: legitimate transitions back are newer transitions: abandoned after started, started again after abandoned", () => {
  const w = syncWorld();
  try {
    // started fails, the run is abandoned (ready) and that succeeds: the ticket stays ready.
    w.down();
    syncStatus(w.ctx(), "started");
    w.up();
    syncStatus(w.ctx(), "abandoned", { reason: "stopped" });
    retryPending(w.ctx());
    assert.equal(w.status(), "ready");
    // abandoned fails, the run starts again (a second started, in-progress) and that succeeds: the older abandoned does not win.
    const w2 = syncWorld();
    try {
      w2.down();
      syncStatus(w2.ctx(), "abandoned", { reason: "stopped" });
      w2.up();
      syncStatus(w2.ctx(), "started");
      assert.equal(w2.status(), "in-progress");
      retryPending(w2.ctx());
      assert.equal(w2.status(), "in-progress");
      assert.ok(w2.comments().some((c) => c.startsWith("Abandoned")), "the older comment is still written");
    } finally { w2.done(); }
    // both queued: the newer (abandoned, ready) is the one that is written.
    const w3 = syncWorld();
    try {
      w3.down();
      syncStatus(w3.ctx(), "started");
      syncStatus(w3.ctx(), "abandoned", { reason: "stopped" });
      w3.up();
      retryPending(w3.ctx());
      assert.equal(w3.status(), "ready");
    } finally { w3.done(); }
  } finally { w.done(); }
});

test("sync (project queue): a queued ready is not written over a newer carried merge, whose comment still is", () => {
  const w = syncWorld();
  try {
    const settings = loadProfileSettings(w.fx.repo);
    w.down();
    syncTicketStatus(w.fx.repo, w.tracker, "mvp", w.ref, "ready");
    syncStatus(w.ctx(), "merged");
    carryPending(w.fx.repo, w.ctx(), "merged");
    assert.deepEqual(pendingProjectSyncs(w.fx.repo).map((p) => p.event), ["ticket-ready", "merged"]);
    w.up();
    const before = w.statusWrites().length;
    assert.equal(retryProjectSyncs(w.fx.repo, w.tracker, settings), 2);
    assert.deepEqual(w.statusWrites(before), ["done"]);
    assert.equal(w.status(), "done");
    assert.ok(w.comments().some((c) => c.includes("<!-- cp:run-s:merged -->")));
  } finally { w.done(); }
});

// ================================================================ 6 (second review): migration retries never rewrite what somebody wrote on the ticket

const LINEAR = "\ntracker:\n  kind: linear\n  linear: { team: RUN }\n";
const NOTE = "\n## Production notes\n\nOperator note: rotate the signing key on Fridays.\nDepends on the pager rota (not a ticket).\n\n- keep this list\n";
const editCalls = (shim) => shim.calls().filter((c) => c.argv[0] === "issue" && c.argv[1] === "edit");

/** Three tickets moved to GitHub: d, a (on d), b (on a). Returns what the tests need. */
function movedToGithub() {
  const shim = shimEnv();
  const fx = makeFixture();
  const a = draftTicket(fx, { title: "First" }), b = draftTicket(fx, { title: "Second", deps: [a] }), d = draftTicket(fx, { title: "Third" });
  setMeta(fx, a, { dependencies: [d] });
  withProfile(fx, GITHUB);
  const first = cpRaw(fx, ["tracker", "migrate", "--to", "github"]);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const key = Object.fromEntries(first.out.tickets.map((t) => [t.from, t.key]));
  return { shim, fx, a, b, d, key, edges: (k) => new GithubTracker({ repo: "o/r" }).getTicket(`github:${k}`).meta.dependencies };
}

test("migrate to GitHub: repairing a missing edge keeps the operator's note, the unknown heading, the title and the labels byte for byte", () => {
  const { shim, fx, a, b, d, key, edges } = movedToGithub();
  try {
    // A lost its Depends-on line and gained a section and a label; B was changed to name another ticket and gained a note.
    let strippedA, labelsA, titleA, strippedB;
    shim.setState((s) => {
      const ia = s.issues[key[a]], ib = s.issues[key[b]];
      strippedA = ia.body.replace(/^Depends on: [^\n]*\n\n/, "") + NOTE;
      ia.body = strippedA; ia.labels.push("ops-owned"); labelsA = [...ia.labels]; titleA = ia.title;
      strippedB = ib.body.replace(/^Depends on: [^\n]*\n/, `Depends on: #${key[d]}\n`) + NOTE;
      ib.body = strippedB;
    });
    const before = editCalls(shim).length;
    const again = cpRaw(fx, ["tracker", "migrate", "--to", "github", "--archive"]);
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.equal(again.out.created, 0);
    assert.equal(again.out.complete, true);
    assert.deepEqual(again.out.archived, ["mvp"]);
    const issues = shim.state().issues;
    assert.equal(issues[key[a]].body, `Depends on: #${key[d]}\n\n${strippedA}`, "only the dependency line was added; every other byte, the note included, is as the operator left it");
    assert.ok(issues[key[a]].body.includes(NOTE), "the operator's section is intact");
    assert.equal(issues[key[a]].title, titleA);
    assert.deepEqual(issues[key[a]].labels, labelsA, "the labels stay");
    assert.deepEqual(edges(key[a]), [key[d]], "the missing edge is back");
    assert.equal(issues[key[b]].body, strippedB.replace(/^Depends on: #\d+\n/, `Depends on: #${key[d]}, #${key[a]}\n`), "B keeps the edge somebody put there and gets the intended one appended; its note stays");
    assert.deepEqual(new Set(edges(key[b])), new Set([key[d], key[a]]));
    assert.equal(editCalls(shim).length - before, 2, "one edit per repaired ticket, never a title or a label");
    assert.ok(editCalls(shim).slice(before).every((c) => !c.argv.some((x) => /^--(title|add-label|remove-label)/.test(x))), "the edit carries a body only");
    // A third run finds nothing to repair and writes nothing.
    const after = editCalls(shim).length;
    assert.equal(cpRaw(fx, ["tracker", "migrate", "--to", "github"]).code, 0);
    assert.equal(editCalls(shim).length, after);
    assert.equal(shim.state().issues[key[a]].body.includes(NOTE), true);
  } finally { fx.cleanup(); }
});

test("migrate to GitHub: a dependency line the harness cannot read unambiguously is left alone, reported, and keeps the backlog from being archived", () => {
  const { shim, fx, a, d, key } = movedToGithub();
  try {
    let body;
    shim.setState((s) => {
      // The line names something that is not an issue number, and the mirror is gone too: nothing can be trusted.
      body = s.issues[key[a]].body.replace(/^Depends on: [^\n]*\n\n/, "Depends on: the pager rota\n\n").replace(/^dependencies: .*$/m, "dependencies: []") + NOTE;
      s.issues[key[a]].body = body;
    });
    const r = cpRaw(fx, ["tracker", "migrate", "--to", "github", "--archive"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.out.complete, false);
    assert.equal(r.out.archived, null);
    assert.deepEqual(r.out.dependencyProblems.map((p) => [p.ticket, p.dependency, p.reason]), [[a, key[d], "ambiguous"]]);
    assert.match(r.out.say, /not archived/);
    assert.equal(shim.state().issues[key[a]].body, body, "nothing was changed on the ticket");
    assert.ok(existsSync(join(fx.repo, "context/backlog/mvp/MVP-001.md")));
  } finally { fx.cleanup(); }
});

test("GithubTracker.addDependsEdges: edits the one dependency line and its mirror, nothing else, and says when it cannot", () => {
  const add = (body, keys) => GithubTracker.addDependsEdges(body, keys);
  const mirror = '```cp-meta\nepic: E-1\ndependencies: ["4"]\nclient_id: "files:A"\n```\n';
  // appended to an existing line (a malformed entry stays), the mirror follows
  let r = add(`Depends on: #4, later\n\n## Outcome\nx\n\n${mirror}`, ["5", "#4", "files:MVP-1"]);
  assert.deepEqual(r.added, ["5"]);
  assert.equal(r.body, `Depends on: #4, later, #5\n\n## Outcome\nx\n\n${mirror.replace('["4"]', '["4","5"]')}`);
  // none is replaced; CRLF is kept; the rest is not touched
  r = add("Depends on: none\r\n\r\n## Notes\r\nfree text\r\n", ["7"]);
  assert.equal(r.body, "Depends on: #7\r\n\r\n## Notes\r\nfree text\r\n");
  // no line: added in front, the body follows unchanged; a line inside the cp-meta block is not the dependency line
  const plain = "## Outcome\nx\n\n```cp-meta\nnote: Depends on: not this\n```\n";
  r = add(plain, ["8", "9"]);
  assert.equal(r.body, `Depends on: #8, #9\n\n${plain}`);
  // nothing missing: no change at all
  assert.deepEqual(add("Depends on: #3\n\nbody\n", ["3"]), { body: "Depends on: #3\n\nbody\n", added: [], ambiguous: null });
  // ambiguous: two lines, or a line with no issue number
  for (const body of ["Depends on: #1\n\ntext\nDepends on: #2\n", "Depends on: the pager rota\n\ntext\n"]) {
    r = add(body, ["9"]);
    assert.equal(r.body, body);
    assert.deepEqual(r.added, []);
    assert.match(r.ambiguous, /Depends on/);
  }
});

test("GitHub dependencies in a fenced example are left untouched", () => {
  const body = "~~~text\r\nDepends on: #3\r\n~~~\r\n\r\n## Notes\r\nKeep this.\r\n";
  assert.deepEqual(GithubTracker.readDepends(body).deps, []);
  const result = GithubTracker.addDependsEdges(body, ["7"]);
  assert.equal(result.body, `Depends on: #7\r\n\r\n${body}`);
  assert.deepEqual(GithubTracker.readDepends(result.body).deps, ["7"]);
});

test("migrate replay: an interrupted additive write reads the current issue and a queued ticket update can still remove a dependency", () => {
  const { shim, fx, a, key, d, edges } = movedToGithub();
  try {
    const root = fx.repo;
    const gh = new GithubTracker({ repo: "o/r" });
    const settings = loadProfileSettings(root);
    const queueFile = join(root, "context", "tracker-cache", "sync-pending.jsonl");
    const queue = (op, redo) => { mkdirSync(join(root, "context", "tracker-cache"), { recursive: true }); appendFileSync(queueFile, `${JSON.stringify({ type: "intent", at: new Date().toISOString(), ticket: `github:${key[a]}`, event: `write-${op}`, op, redo, release: "mvp" })}\n`); };
    // The write was interrupted; meanwhile the edge was lost and the operator wrote a note.
    let stripped;
    shim.setState((s) => { stripped = s.issues[key[a]].body.replace(/^Depends on: [^\n]*\n\n/, "") + NOTE; s.issues[key[a]].body = stripped; });
    queue("addDependencies", { ref: `github:${key[a]}`, add: [key[d]] });
    assert.equal(retryProjectSyncs(root, gh, settings), 1);
    assert.equal(shim.state().issues[key[a]].body, `Depends on: #${key[d]}\n\n${stripped}`);
    assert.deepEqual(edges(key[a]), [key[d]]);
    // A second replay (or a replay after somebody already repaired it) changes nothing.
    const writes = editCalls(shim).length;
    queue("addDependencies", { ref: `github:${key[a]}`, add: [key[d]] });
    assert.equal(retryProjectSyncs(root, gh, settings), 1);
    assert.equal(editCalls(shim).length, writes, "nothing to add: no write");
    // A regular ticket update can intentionally replace the dependency list with an empty list.
    queue("updateTicket", { ref: `github:${key[a]}`, patch: { meta: { dependencies: [] } } });
    assert.equal(retryProjectSyncs(root, gh, settings), 1);
    assert.deepEqual(edges(key[a]), [], "the explicit removal is replayed");
  } finally { fx.cleanup(); }
});

test("migrate: a dependency write that may have happened stays queued and the next ticket command finishes it without touching a note written meanwhile", () => {
  const { shim, fx, a, d, key, edges } = movedToGithub();
  try {
    shim.setState((s) => { s.issues[key[a]].body = s.issues[key[a]].body.replace(/^Depends on: [^\n]*\n\n/, ""); });
    shim.setState((s) => { s.fail = [{ match: "issue edit", exit: 1, stderr: "HTTP 502 Bad Gateway", times: 1 }]; });
    const failed = cpRaw(fx, ["tracker", "migrate", "--to", "github", "--archive"]);
    assert.notEqual(failed.code, 0, "the tracker did not answer: the move stops, and nothing is archived");
    assert.ok(existsSync(join(fx.repo, "context/backlog/mvp/MVP-001.md")));
    assert.deepEqual(edges(key[a]), [], "the write never happened");
    shim.setState((s) => { s.issues[key[a]].body += NOTE; });
    const noted = shim.state().issues[key[a]].body;
    const list = cpRaw(fx, ["ticket", "list"]);
    assert.equal(list.code, 0, list.stdout + list.stderr);
    assert.equal(shim.state().issues[key[a]].body, `Depends on: #${key[d]}\n\n${noted}`, "the queued repair was redone against the body as it is now");
    const done = editCalls(shim).length;
    const again = cpRaw(fx, ["tracker", "migrate", "--to", "github", "--archive"]);
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.equal(again.out.complete, true);
    assert.equal(editCalls(shim).length, done, "the retry found everything in place");
  } finally { fx.cleanup(); }
});

test("migrate to Linear: a missing relation is added as a relation; the description, the other relations and the state are not rewritten, and a replay adds nothing", () => {
  const shim = shimEnv({ states: "team-states.json" });
  const fx = makeFixture();
  try {
    const a = draftTicket(fx, { title: "First" }), b = draftTicket(fx, { title: "Second", deps: [a] }), d = draftTicket(fx, { title: "Third" });
    setMeta(fx, a, { dependencies: [d] });
    withProfile(fx, LINEAR);
    const first = cpRaw(fx, ["tracker", "migrate", "--to", "linear"]);
    assert.equal(first.code, 0, first.stdout + first.stderr);
    const key = Object.fromEntries(first.out.tickets.map((t) => [t.from, t.key]));
    const updates = () => shim.calls().filter((c) => c.argv.includes("update")).length;
    const relations = () => shim.calls().filter((c) => c.argv.includes("relation")).length;
    // A lost its relation and was edited in Linear; B has one more relation than intended.
    let desc, title;
    shim.setState((s) => {
      s.issues[key[a]].blockedBy = [];
      s.issues[key[a]].description += NOTE; desc = s.issues[key[a]].description; title = s.issues[key[a]].title;
      (s.issues[key[b]].blockedBy ||= []).push(key[d]);
    });
    const before = updates();
    const again = cpRaw(fx, ["tracker", "migrate", "--to", "linear", "--archive"]);
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.equal(again.out.complete, true);
    const s = shim.state();
    assert.deepEqual(s.issues[key[a]].blockedBy, [key[d]], "the relation is back");
    assert.deepEqual(new Set(s.issues[key[b]].blockedBy), new Set([key[a], key[d]]), "the relation somebody added stays");
    assert.equal(s.issues[key[a]].description, desc, "the description, note included, was not rewritten");
    assert.equal(s.issues[key[a]].title, title);
    assert.equal(updates(), before, "no issue update at all");
    const rel = relations();
    assert.equal(cpRaw(fx, ["tracker", "migrate", "--to", "linear"]).code, 0);
    assert.equal(relations(), rel, "a replay adds no relation");
  } finally { fx.cleanup(); }
});

test("LinearTracker.addDependencies: adds only the missing relations, keeps the description and every relation, and a second call writes nothing", () => {
  const shim = shimEnv({ states: "team-states.json" });
  const t = new LinearTracker({ team: "RUN" });
  t.ensureRelease({ id: "mvp" });
  const mk = (title, meta = {}) => t.createTicket({ release: "mvp", epic: "E-1", title, sections: FULL, meta });
  const x = mk("X"), y = mk("Y"), z = mk("Z");
  const [kx, ky, kz] = [x, y, z].map((r) => r.split(":")[1]);
  shim.setState((s) => { s.issues[kz].description += NOTE; (s.issues[kz].blockedBy ||= []).push(kx); });
  const desc = shim.state().issues[kz].description;
  const writes = () => shim.calls().filter((c) => c.argv.includes("update") || c.argv.includes("relation")).length;
  const r = t.addDependencies(z, [kx, ky, "files:MVP-001"]);
  assert.deepEqual(r, { added: [ky], ambiguous: null }, "the existing relation is not added again, a key of another tracker is not a relation");
  assert.deepEqual(new Set(shim.state().issues[kz].blockedBy), new Set([kx, ky]));
  assert.equal(shim.state().issues[kz].description, desc);
  const n = writes();
  assert.deepEqual(t.addDependencies(z, [kx, ky]), { added: [], ambiguous: null });
  assert.equal(writes(), n, "the replay wrote nothing");
});

// ================================================================ 7 (second review): the order of a ticket's status writes holds across runs

const ABANDON = ["close", "run-s", "--abandon", "--reason", "stopped"];
const oldRun = (w) => new RunCtx(w.fx.repo, "run-s").load();
/** The replacement run: created by cp new, its started status written by the runner (the same call the intake gate makes). */
const replacement = (w, id = "run-t") => { ok(cp(w.fx, ["new", "--ticket", w.ref, "--id", id], w.env)); return syncStatus(new RunCtx(w.fx.repo, id).load(), "started"); };
const eventsFile = (w, id) => join(w.fx.repo, "context", "changes", id, "events.jsonl");
/** Rewrite an event log: `fn(event)` returns the event to keep (changed or not) or false to drop it. */
const rewriteEvents = (file, fn) => writeFileSync(file, readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).map(fn).filter(Boolean).map((e) => JSON.stringify(e)).join("\n") + "\n");

test("sync (across runs): an abandoned run's queued ready never resets the ticket a replacement run started, and its comment is still written", () => {
  const w = syncWorld();
  try {
    assert.equal(syncStatus(oldRun(w), "started").done, true);
    assert.equal(w.status(), "in-progress");
    w.down();
    ok(cp(w.fx, ABANDON, w.env));
    assert.deepEqual(pendingSyncs(oldRun(w)).map((p) => p.event), ["abandoned"], "the abandon's status write failed and is queued");
    w.up();
    assert.deepEqual(replacement(w), { done: true });
    assert.equal(w.status(), "in-progress", "the replacement run started and the tracker says so");
    const before = w.statusWrites().length;
    const r = retryPending(oldRun(w));
    assert.equal(r.retried, 1);
    assert.deepEqual(r.still, []);
    assert.equal(w.status(), "in-progress", "the old run did not move the ticket back to ready");
    assert.deepEqual(w.statusWrites(before), [], "no status write at all");
    assert.ok(w.comments().some((c) => c.includes("<!-- cp:run-s:abandoned -->")), "the abandon comment is still written");
    assert.equal(retryPending(oldRun(w)).retried, 0, "and nothing is queued any more");
  } finally { w.done(); }
});

test("sync (across runs): an abandon with no replacement still writes ready, also after the replacement itself was abandoned later", () => {
  const w = syncWorld();
  try {
    w.down();
    ok(cp(w.fx, ABANDON, w.env));
    w.up();
    assert.equal(retryPending(oldRun(w)).retried, 1);
    assert.equal(w.status(), "ready", "nothing newer exists: the abandon's ready is written");
    // A replacement that started and was abandoned itself afterwards is the newest word; the older queued ready is just older.
    const w2 = syncWorld();
    try {
      w2.down();
      ok(cp(w2.fx, ABANDON, w2.env));
      w2.up();
      replacement(w2);
      ok(cp(w2.fx, ["close", "run-t", "--abandon", "--reason", "again"], w2.env));
      assert.equal(w2.status(), "ready");
      const before = w2.statusWrites().length;
      assert.equal(retryPending(oldRun(w2)).retried, 1);
      assert.deepEqual(w2.statusWrites(before), [], "the replacement's own abandon is newer than the old one");
    } finally { w2.done(); }
  } finally { w.done(); }
});

test("sync (across runs): a replacement whose started is queued, or was interrupted before it completed, is still newer than the old abandon; old records without an ord are ordered by time", () => {
  for (const mode of ["queued", "interrupted", "legacy"]) {
    const w = syncWorld();
    try {
      w.down();
      ok(cp(w.fx, ABANDON, w.env));
      if (mode === "queued") assert.equal(replacement(w).pending, true); // setStatus still fails: started is queued too
      else {
        w.up();
        assert.deepEqual(replacement(w), { done: true });
        if (mode === "interrupted") rewriteEvents(eventsFile(w, "run-t"), (e) => (e.type === "TRACKER_WRITE_COMPLETED" && e.op === "sync" && e.event === "started" ? false : e));
        else for (const id of ["run-s", "run-t"]) rewriteEvents(eventsFile(w, id), (e) => { if (!("ord" in e)) return e; const { ord, ...rest } = e; return rest; });
      }
      w.up();
      const before = w.statusWrites().length;
      assert.equal(retryPending(oldRun(w)).retried, 1, mode);
      assert.deepEqual(w.statusWrites(before), [], `${mode}: the old ready is not written`);
      assert.equal(w.status(), mode === "queued" ? "draft" : "in-progress", mode);
      if (mode !== "legacy") {
        // The replacement's own retry (or redo of the interrupted write) then makes the ticket in-progress, once.
        const next = w.statusWrites().length;
        assert.equal(retryPending(new RunCtx(w.fx.repo, "run-t").load()).retried, 1, mode);
        assert.deepEqual(w.statusWrites(next), ["in-progress"], mode);
      }
    } finally { w.done(); }
  }
});

test("sync (across runs): a run of another namespace's ticket of the same key is not the same ticket; aliases are", () => {
  const w = syncWorld();
  try {
    w.down();
    ok(cp(w.fx, ABANDON, w.env));
    w.up();
    // Somebody's newer run on linear:<same key> (nothing to do with files:<key>) in a folder here.
    const key = w.ref.split(":")[1];
    const dir = join(w.fx.repo, "context", "changes", "other-tracker");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "run.json"), JSON.stringify({ changeId: "other-tracker", source: { ref: `linear:${key}` } }));
    writeFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ type: "TRACKER_WRITE_INTENDED", at: "2999-01-01T00:00:00.000Z", op: "sync", event: "started", ticket: `linear:${key}`, status: "in-progress", ord: 99 })}\n`);
    assert.deepEqual(ticketRunDirs(w.fx.repo, w.ref).map((r) => r.id).sort(), ["run-s"], "only runs of this ticket");
    assert.equal(retryPending(oldRun(w)).retried, 1);
    assert.equal(w.status(), "ready", "the other namespace's run did not suppress the abandon");
  } finally { w.done(); }
  const root = mkdtempSync(join(tmpdir(), "cp-alias-"));
  try {
    for (const [id, ref] of [["a", "github:#42"], ["b", "github:42"], ["c", "linear:ENG-42"], ["d", "files:ENG-42"], ["e", "github:420"]]) {
      mkdirSync(join(root, "context/changes", id), { recursive: true });
      writeFileSync(join(root, "context/changes", id, "run.json"), JSON.stringify({ changeId: id, source: { ref } }));
    }
    assert.deepEqual(ticketRunDirs(root, "github:42").map((r) => r.id).sort(), ["a", "b"]);
    assert.deepEqual(ticketRunDirs(root, "github:#42").map((r) => r.id).sort(), ["a", "b"]);
    assert.deepEqual(ticketRunDirs(root, "linear:ENG-42").map((r) => r.id), ["c"]);
    assert.deepEqual(ticketRunDirs(root, "files:ENG-42").map((r) => r.id), ["d"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("sync (project queue): a queued ready is not written over a status a run queued after it, and is written when nothing newer exists", () => {
  const w = syncWorld();
  try {
    const settings = loadProfileSettings(w.fx.repo);
    w.down();
    syncTicketStatus(w.fx.repo, w.tracker, "mvp", w.ref, "ready"); // queued, takes its place in the ticket's order
    assert.equal(syncStatus(w.ctx(), "started").pending, true);    // a later status of a run, queued too
    w.up();
    w.tracker.setStatus(w.ref, "draft");
    const before = w.statusWrites().length;
    assert.equal(retryProjectSyncs(w.fx.repo, w.tracker, settings), 1);
    assert.deepEqual(w.statusWrites(before), [], "the older queued ready was not written over the newer started");
    assert.equal(w.status(), "draft");
    assert.equal(retryPending(w.ctx()).retried, 1);
    assert.equal(w.status(), "in-progress");
    // Nothing newer: a queued ready of a ticket whose only run transition is older is written.
    const w2 = syncWorld();
    try {
      w2.down();
      syncTicketStatus(w2.fx.repo, w2.tracker, "mvp", w2.ref, "ready");
      w2.up();
      w2.tracker.setStatus(w2.ref, "draft");
      const b2 = w2.statusWrites().length;
      assert.equal(retryProjectSyncs(w2.fx.repo, w2.tracker, loadProfileSettings(w2.fx.repo)), 1);
      assert.deepEqual(w2.statusWrites(b2), ["ready"]);
    } finally { w2.done(); }
  } finally { w.done(); }
});

test("sync (across queues): a completed project status supersedes an older pending run status", () => {
  const w = syncWorld();
  try {
    w.down();
    assert.equal(syncStatus(w.ctx(), "started").pending, true);
    w.up();
    syncTicketStatus(w.fx.repo, w.tracker, "mvp", w.ref, "ready");
    assert.deepEqual(pendingProjectSyncs(w.fx.repo), []);
    assert.equal(retryPending(w.ctx()).retried, 1);
    assert.equal(w.status(), "ready");
    assert.ok(w.comments().some((c) => c.includes("<!-- cp:run-s:started -->")));
  } finally { w.done(); }
});

test("sync (across runs): a retry waits for the project lock, so no newer command can slip in between its check and its write", async () => {
  const w = syncWorld();
  try {
    w.down();
    ok(cp(w.fx, ABANDON, w.env));
    w.up();
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { withProjectLock } from ${JSON.stringify(new URL("../lib/tracker/sync.mjs", import.meta.url).href)};
      withProjectLock(${JSON.stringify(w.fx.repo)}, () => { process.stdout.write('held\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200); });
    `], { stdio: ["ignore", "pipe", "inherit"] });
    const said = await new Promise((resolve) => { child.stdout.once("data", (d) => resolve(String(d))); child.on("exit", () => resolve("")); });
    assert.equal(said, "held\n", "the other process holds the project lock");
    const t0 = Date.now();
    const r = retryPending(oldRun(w));
    assert.ok(Date.now() - t0 >= 800, `the retry waited for the lock (${Date.now() - t0} ms)`);
    assert.equal(r.retried, 1);
    assert.equal(w.status(), "ready");
    await new Promise((resolve) => child.on("exit", resolve));
  } finally { w.done(); }
  assert.equal(typeof withProjectLock, "function");
});
