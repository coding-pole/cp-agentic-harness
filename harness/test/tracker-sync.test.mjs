// S07: status sync, the pending queue, comment dedupe, auth and outage handling, tracker cache, hash stability.
// Every test runs the real runner against the recorded-CLI shims (test/bin/gh, test/bin/linear) or the fake tracker.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { makeFixture, cp, cpRaw, run, events, fake, setFake, skillPlan, skillPlanReview, implementAll, skillImplReview, ciGreen, ok, ID, draftTicket, readyTicket, newRun } from "./helpers.mjs";
import { shimEnv } from "./tracker-contract.test.mjs";
import { RunCtx } from "../lib/state.mjs";
import { syncStatus, pendingSyncs, retryPending, withProjectLock, cacheDir } from "../lib/tracker/sync.mjs";
import { contentHash } from "../lib/ticket.mjs";
import { GithubTracker } from "../lib/tracker/github.mjs";
import { LinearTracker } from "../lib/tracker/linear.mjs";

const PROFILES = {
  linear: "\ntracker:\n  kind: linear\n  linear: { team: RUN }\n",
  github: "\ntracker:\n  kind: github\n  github: { repo: o/r }\n",
};

/** A fixture whose profile names the tracker, with the shim state at hand. */
function setup(kind, { states } = {}) {
  const shim = shimEnv({ states: kind === "linear" ? states : undefined });
  const fx = makeFixture();
  appendFileSync(join(fx.repo, ".cp/repository-profile.yaml"), PROFILES[kind]);
  execFileSync("git", ["add", "-A"], { cwd: fx.repo });
  execFileSync("git", ["commit", "-q", "-m", "profile: tracker"], { cwd: fx.repo });
  return { fx, shim };
}

/** What the shim holds for the ticket, as the harness status. */
function trackerStatus(kind, shim, key) {
  const s = shim.state();
  if (kind === "linear") return s.issues[key].state.name;
  const i = s.issues[key];
  return i.state === "CLOSED" ? `closed:${i.stateReason}` : i.labels.filter((l) => l.startsWith("cp:")).join(",");
}
const commentsOf = (kind, shim, key) => shim.state().issues[key].comments || [];
const KEY = { linear: "RUN-1", github: "2" }; // GitHub: the epic issue is #1
const WANT = {
  linear: { draft: "Backlog", ready: "Todo", started: "In Progress", review: "In Review", done: "Done" },
  github: { draft: "cp:draft", ready: "cp:ready", started: "cp:in-progress", review: "cp:in-review", done: "closed:COMPLETED" },
};

/** From a run that is past entry: plan, review, approve, implement, verify, publish. */
function driveToPr(fx) {
  ok(cp(fx, ["start", ID, "plan"]));
  skillPlan(fx, {});
  ok(cp(fx, ["gate", ID, "plan"]));
  ok(cp(fx, ["start", ID, "plan-review"]));
  skillPlanReview(fx);
  ok(cp(fx, ["gate", ID, "plan-review"]));
  ok(cp(fx, ["approve", ID, "plan"]));
  implementAll(fx);
  ok(cp(fx, ["verify", ID]));
  ok(cp(fx, ["publish", ID]));
}

/** From a published draft PR to the call that marks it ready; returns right before that last `cp ready`. */
function toFinalHead(fx) {
  const reviewed = run(fx).pr.headSha;
  assert.equal(cp(fx, ["ci", ID]).code, 10);
  ciGreen(fx, reviewed);
  ok(cp(fx, ["ci", ID]));
  ok(cp(fx, ["start", ID, "impl-review"]));
  skillImplReview(fx);
  ok(cp(fx, ["gate", ID, "impl-review"]));
  ok(cp(fx, ["qa", ID, "--manual", "--ac", "AC-2", "--result", "pass"]));
  assert.equal(cp(fx, ["ready", ID]).out.code, "ci-pending-final");
  ciGreen(fx, run(fx).pr.headSha);
}
const finishToReady = (fx) => { toFinalHead(fx); ok(cp(fx, ["ready", ID])); assert.equal(run(fx).stage, "ready-for-human-approval"); };

for (const kind of ["github", "linear"]) {
  test(`S07-AC-3 [${kind}]: a ticket moves draft → ready → in-progress → in-review → done; each comment is written once`, () => {
    const { fx, shim } = setup(kind, { states: "team-states-with-review.json" });
    try {
      const w = WANT[kind], key = KEY[kind];
      const ref = draftTicket(fx);
      assert.equal(ref, `${kind}:${key}`);
      assert.equal(trackerStatus(kind, shim, key), w.draft);
      const hash = cpRaw(fx, ["ticket", "show", ref]).out.contentHash;
      ok(cpRaw(fx, ["ticket", "ready", ref, "--hash", hash, "--relay", "conversation"]));
      assert.equal(trackerStatus(kind, shim, key), w.ready);

      ok(newRun(fx));
      ok(cp(fx, ["gate", ID, "intake"]));
      assert.equal(trackerStatus(kind, shim, key), w.started);
      const started = commentsOf(kind, shim, key).filter((c) => c.includes(`<!-- cp:${ID}:started -->`));
      assert.equal(started.length, 1);
      assert.match(started[0], /^Started: /);

      // Re-running the sync for the same event (a re-run command) writes nothing twice.
      const ctx = new RunCtx(fx.repo, ID).load();
      assert.deepEqual(syncStatus(ctx, "started"), { done: true });
      assert.equal(commentsOf(kind, shim, key).filter((c) => c.includes(`cp:${ID}:started`)).length, 1);

      ok(cp(fx, ["gate", ID, "entry"]));
      // continue the run to the PR
      fx.ticket = ref;
      driveToPr(fx);
      const prUrl = run(fx).pr.url;
      assert.ok(prUrl);
      if (kind === "linear") assert.ok(shim.state().issues[key].attachments.includes(prUrl), "the PR is linked to the Linear issue");
      else assert.ok(commentsOf(kind, shim, key).some((c) => c.includes(`PR: ${prUrl}`)), "the PR URL is commented on the GitHub issue");

      finishToReady(fx);
      assert.equal(trackerStatus(kind, shim, key), w.review);
      assert.ok(commentsOf(kind, shim, key).some((c) => c.includes(`<!-- cp:${ID}:pr-ready -->`) && c.includes("PR ready for review:")));

      setFake(fx, { prs: fake(fx).prs.map((p) => ({ ...p, state: "merged" })), fetchRef: `refs/heads/cp/${ID}` });
      ok(cp(fx, ["close", ID]));
      assert.equal(trackerStatus(kind, shim, key), w.done);
      assert.equal(commentsOf(kind, shim, key).filter((c) => c.includes(`<!-- cp:${ID}:merged -->`)).length, 1);
      for (const c of commentsOf(kind, shim, key)) assert.equal((c.match(/<!-- cp:/g) || []).length <= 1, true);
    } finally { fx.cleanup(); }
  });
}


const FAIL = {
  linear: { down: { match: "issue update", exit: 5, stderr: "✗ Linear could not be reached: request timed out" }, auth: { match: "*", exit: 4, stderr: "✗ You need to authenticate to access this operation." } },
  github: { down: { match: "issue edit", exit: 1, stderr: "error connecting to api.github.com" }, auth: { match: "*", exit: 1, stderr: "HTTP 401: Bad credentials (https://api.github.com/graphql)\nTry authenticating with:  gh auth login -h github.com" } },
};

for (const kind of ["github", "linear"]) {
  test(`S07-AC-4 [${kind}]: an outage at cp ready doesn't fail the transition; status and next say so; the next command completes the sync (AS-v2-9)`, () => {
    const { fx, shim } = setup(kind, { states: "team-states-with-review.json" });
    try {
      readyTicket(fx);
      ok(newRun(fx));
      ok(cp(fx, ["gate", ID, "intake"]));
      ok(cp(fx, ["gate", ID, "entry"]));
      driveToPr(fx);
      toFinalHead(fx);
      shim.setState((s) => { s.fail = [FAIL[kind].down]; });
      const r = cp(fx, ["ready", ID]);
      assert.equal(r.code, 0, `${r.stdout}${r.stderr}`);
      assert.equal(run(fx).stage, "ready-for-human-approval", "the delivery transition stands");
      const pend = events(fx).filter((e) => e.type === "TRACKER_SYNC_PENDING");
      assert.equal(pend.length, 1);
      assert.equal(pend[0].status, "in-review");
      assert.equal(pend[0].code, "tracker-unavailable");
      assert.notEqual(trackerStatus(kind, shim, KEY[kind]), WANT[kind].review);

      const status = cp(fx, ["status", ID]);
      assert.match(status.out.say, /Tracker sync pending\./);
      assert.equal(status.out.trackerSync.pending[0].event, "pr-ready");
      const next = cp(fx, ["next", ID]);
      assert.match(next.out.say, /Tracker sync pending\./);
      assert.equal(events(fx).filter((e) => e.type === "TRACKER_SYNC_PENDING").length, 1, "status and next are read-only");

      // Still down: advance retries, fails again, and says so without blocking.
      const still = cp(fx, ["advance", ID]);
      assert.equal(still.code, 0);
      assert.match(still.out.say, /Tracker sync pending\./);
      assert.notEqual(run(fx).status, "blocked");

      shim.setState((s) => { s.fail = []; });
      const done = cp(fx, ["advance", ID]);
      assert.equal(trackerStatus(kind, shim, KEY[kind]), WANT[kind].review);
      assert.doesNotMatch(done.out.say, /pending/i);
      assert.match(done.out.did.join(" "), /updating the ticket/);
      assert.equal(commentsOf(kind, shim, KEY[kind]).filter((c) => c.includes(`cp:${ID}:pr-ready`)).length, 1, "the comment is written once across retries");
      assert.doesNotMatch(cp(fx, ["status", ID]).out.say, /pending/i);
      assert.ok(events(fx).some((e) => e.type === "TRACKER_WRITE_COMPLETED" && e.retry === true));
    } finally { fx.cleanup(); }
  });

  test(`S07-AC-6 [${kind}]: an auth failure is an operator action with a plain say, and nothing asks for a key`, () => {
    const { fx, shim } = setup(kind, { states: "team-states-with-review.json" });
    try {
      readyTicket(fx);
      ok(newRun(fx));
      ok(cp(fx, ["gate", ID, "intake"]));
      ok(cp(fx, ["gate", ID, "entry"]));
      driveToPr(fx);
      toFinalHead(fx);
      shim.setState((s) => { s.fail = [FAIL[kind].auth]; });
      ok(cp(fx, ["ready", ID]));
      const pend = events(fx).filter((e) => e.type === "TRACKER_SYNC_PENDING");
      assert.equal(pend[0].code, "tracker-auth");
      const say = kind === "linear" ? "Log in to Linear in your terminal, then tell me to continue." : "Log in to GitHub in your terminal, then tell me to continue.";
      for (const out of [cp(fx, ["next", ID]).out, cp(fx, ["advance", ID]).out]) {
        assert.equal(out.kind, "operator");
        assert.equal(out.operator.code, "tracker-auth");
        assert.equal(out.say, say);
        assert.doesNotMatch(JSON.stringify(out), /api[ _-]?key|token|password|paste/i);
      }
      shim.setState((s) => { s.fail = []; });
      const after = cp(fx, ["advance", ID]).out;
      assert.equal(after.kind, "done");
      assert.equal(trackerStatus(kind, shim, KEY[kind]), WANT[kind].review);
    } finally { fx.cleanup(); }
  });

  test(`S07 [${kind}]: abandoning a run puts the ticket back to ready with a comment; an outage at intake is queued, not fatal`, () => {
    const { fx, shim } = setup(kind, { states: "team-states-with-review.json" });
    try {
      readyTicket(fx);
      ok(newRun(fx));
      shim.setState((s) => { s.fail = [FAIL[kind].down]; });
      ok(cp(fx, ["gate", ID, "intake"]));
      assert.equal(events(fx).filter((e) => e.type === "TRACKER_SYNC_PENDING" && e.status === "in-progress").length, 1);
      shim.setState((s) => { s.fail = []; });
      ok(cp(fx, ["advance", ID]));
      assert.equal(trackerStatus(kind, shim, KEY[kind]), WANT[kind].started);
      ok(cp(fx, ["close", ID, "--abandon", "--reason", "scope changed"]));
      assert.equal(trackerStatus(kind, shim, KEY[kind]), WANT[kind].ready);
      const c = commentsOf(kind, shim, KEY[kind]).find((x) => x.includes(`cp:${ID}:abandoned`));
      assert.match(c, /Abandoned: scope changed/);
    } finally { fx.cleanup(); }
  });
}

test("S07 [linear]: a team without an In Review state falls back to In Progress, and cp tracker test says so (V2-D20)", () => {
  const { fx, shim } = setup("linear");
  try {
    readyTicket(fx);
    const t = cpRaw(fx, ["tracker", "test"]);
    assert.equal(t.code, 0, t.stdout);
    assert.match(t.out.say, /no "In Review" state/);
    assert.equal(t.out.statuses["in-review"], "In Progress");
    const ctxTracker = new LinearTracker({ team: "RUN" });
    ctxTracker.setStatus(fx.ticket, "in-review");
    assert.equal(shim.state().issues["RUN-1"].state.name, "In Progress");
    // a status_map naming a state the team lacks and with no fallback type is refused
    shim.setState((s) => { s.states = s.states.filter((x) => x.type !== "completed"); });
    const bad = cpRaw(fx, ["tracker", "test"]);
    assert.equal(bad.out.result, "reject");
    assert.equal(bad.out.code, "status-map-invalid");
  } finally { fx.cleanup(); }
});

for (const kind of ["github", "linear"]) {
  test(`S07-AC-7 [${kind}]: a status, label or comment change by the adapter leaves the content hash alone`, () => {
    const { fx, shim } = setup(kind, { states: "team-states-with-review.json" });
    try {
      const ref = draftTicket(fx);
      const tracker = kind === "linear" ? new LinearTracker({ team: "RUN" }) : new GithubTracker({ repo: "o/r" });
      const model = (v) => ({ title: v.title, sections: v.sections, meta: v.meta });
      const h0 = contentHash(model(tracker.getTicket(ref)));
      for (const st of ["ready", "in-progress", "in-review", "done", "cancelled", "draft"]) {
        tracker.setStatus(ref, st);
        assert.equal(contentHash(model(tracker.getTicket(ref))), h0, st);
      }
      tracker.comment(ref, "Started\n<!-- cp:x:started -->");
      tracker.linkPr(ref, "https://github.com/o/r/pull/1");
      assert.equal(contentHash(model(tracker.getTicket(ref))), h0, "comments and the PR link");
      // a label added by a person (GitHub) is not part of the content
      if (kind === "github") shim.setState((s) => { s.issues["2"].labels.push("priority"); });
      else shim.setState((s) => { s.issues["RUN-1"].labels = [{ name: "priority" }]; });
      assert.equal(contentHash(model(tracker.getTicket(ref))), h0, "a foreign label");
      // a real edit does change it
      tracker.updateTicket(ref, { title: "Cancel an order, now" });
      assert.notEqual(contentHash(model(tracker.getTicket(ref))), h0);
    } finally { fx.cleanup(); }
  });

  test(`S07-AC-8 [${kind}]: tracker reads write context/tracker-cache/<kind>.json and it is gitignored`, () => {
    const { fx } = setup(kind);
    try {
      readyTicket(fx);
      const r = cpRaw(fx, ["tracker", "status"]);
      assert.equal(r.code, 0, r.stdout);
      const file = join(fx.repo, "context/tracker-cache", `${kind}.json`);
      assert.ok(existsSync(file));
      const doc = JSON.parse(readFileSync(file, "utf8"));
      assert.equal(doc.schemaVersion, 1);
      assert.equal(doc.kind, kind);
      assert.ok(doc.fetchedAt);
      assert.equal(doc.tickets.length, 1);
      assert.deepEqual(doc.releases.map((x) => x.id), ["mvp"]);
      assert.deepEqual(doc.epics.map((e) => [e.release, e.id, e.tickets]), [["mvp", "E-1", 1]]);
      cpRaw(fx, ["ticket", "list"]);
      const ignored = execFileSync("git", ["check-ignore", "-v", `context/tracker-cache/${kind}.json`], { cwd: fx.repo, encoding: "utf8" });
      assert.match(ignored, /tracker-cache/);
      const status = execFileSync("git", ["status", "--porcelain", "--", "context/tracker-cache"], { cwd: fx.repo, encoding: "utf8" });
      assert.equal(status.trim(), "", "nothing in the cache directory shows in git status");
    } finally { fx.cleanup(); }
  });

  test(`S07 [${kind}]: an outage at cp ticket ready keeps the readiness record and queues the status for the next ticket command`, () => {
    const { fx, shim } = setup(kind);
    try {
      const ref = draftTicket(fx);
      const hash = cpRaw(fx, ["ticket", "show", ref]).out.contentHash;
      shim.setState((s) => { s.fail = [FAIL[kind].down]; });
      const r = cpRaw(fx, ["ticket", "ready", ref, "--hash", hash, "--relay", "conversation"]);
      assert.equal(r.code, 0, r.stdout);
      assert.ok(existsSync(join(fx.repo, "context/readiness", `${KEY[kind]}.json`)), "the readiness record stands");
      assert.notEqual(trackerStatus(kind, shim, KEY[kind]), WANT[kind].ready);
      shim.setState((s) => { s.fail = []; });
      ok(cpRaw(fx, ["ticket", "show", ref]));
      assert.equal(trackerStatus(kind, shim, KEY[kind]), WANT[kind].ready, "the next ticket command retried it");
      const planning = readFileSync(join(fx.repo, "context/planning/mvp/events.jsonl"), "utf8");
      assert.match(planning, /TRACKER_WRITE_INTENDED/);
      assert.match(planning, /TRACKER_WRITE_COMPLETED/);
      assert.match(planning, /TRACKER_SYNC_PENDING/);
    } finally { fx.cleanup(); }
  });
}

test("S03-F1: readiness and backlog writes take the project lock and record intent first (fake tracker)", () => {
  const fx = makeFixture();
  try {
    const state = join(fx.base, "fake-tracker.json");
    process.env.CP_TRACKER = "fake"; process.env.CP_TRACKER_STATE = state;
    const ref = draftTicket(fx);
    const planning = readFileSync(join(fx.repo, "context/planning/mvp/events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const ops = planning.map((e) => `${e.type}:${e.op}`);
    assert.deepEqual(ops.slice(0, 6), ["TRACKER_WRITE_INTENDED:ensureRelease", "TRACKER_WRITE_COMPLETED:ensureRelease", "TRACKER_WRITE_INTENDED:ensureEpic", "TRACKER_WRITE_COMPLETED:ensureEpic", "TRACKER_WRITE_INTENDED:createTicket", "TRACKER_WRITE_COMPLETED:createTicket"]);
    void ref;
    // The lock is exclusive across processes and re-entrant inside one.
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { withProjectLock } from ${JSON.stringify(new URL("../lib/tracker/sync.mjs", import.meta.url).href)};
      const root = ${JSON.stringify(fx.repo)};
      const t0 = Date.now();
      withProjectLock(root, () => withProjectLock(root, () => process.stdout.write("nested ok\\n")));
      process.stdout.write("done " + (Date.now() - t0 < 2000) + "\\n");
    `], { encoding: "utf8" });
    assert.match(out, /nested ok[\s\S]*done true/);
  } finally { delete process.env.CP_TRACKER; delete process.env.CP_TRACKER_STATE; fx.cleanup(); }
});

for (const kind of ["github", "linear"]) {
  test(`S07-F1 [${kind}]: an intent whose completion was lost (crash after the write) is redone by the next cp advance; the comment is written once`, () => {
    const { fx, shim } = setup(kind, { states: "team-states-with-review.json" });
    try {
      readyTicket(fx);
      ok(newRun(fx));
      ok(cp(fx, ["gate", ID, "intake"]));
      ok(cp(fx, ["gate", ID, "entry"]));
      driveToPr(fx);
      toFinalHead(fx);
      ok(cp(fx, ["ready", ID]));
      assert.equal(trackerStatus(kind, shim, KEY[kind]), WANT[kind].review);
      // The crash: the tracker call happened, then the process died before TRACKER_WRITE_COMPLETED.
      const file = join(fx.dir, "events.jsonl");
      const lines = readFileSync(file, "utf8").trim().split("\n");
      const at = lines.map((l) => JSON.parse(l)).findLastIndex((e) => e.type === "TRACKER_WRITE_COMPLETED" && e.op === "sync" && e.event === "pr-ready");
      assert.ok(at >= 0);
      const intent = JSON.parse(lines[at - 1]);
      assert.equal(intent.type, "TRACKER_WRITE_INTENDED");
      assert.match(intent.comment, new RegExp(`cp:${ID}:pr-ready`), "the intent carries the whole payload");
      assert.equal(intent.status, "in-review");
      lines.splice(at, 1);
      writeFileSync(file, `${lines.join("\n")}\n`);
      if (kind === "linear") shim.setState((s) => { s.issues[KEY.linear].state = s.states.find((x) => x.name === "In Progress"); }); // and the status move had not landed
      assert.equal(pendingSyncsOf(fx).length, 1, "the orphaned intent is pending");
      assert.equal(pendingSyncsOf(fx)[0].event, "pr-ready");
      ok(cp(fx, ["advance", ID]));
      assert.equal(pendingSyncsOf(fx).length, 0);
      assert.equal(trackerStatus(kind, shim, KEY[kind]), WANT[kind].review);
      assert.equal(commentsOf(kind, shim, KEY[kind]).filter((c) => c.includes(`cp:${ID}:pr-ready`)).length, 1, "written exactly once");
      assert.ok(events(fx).some((e) => e.type === "TRACKER_WRITE_COMPLETED" && e.retry === true && e.event === "pr-ready"));
    } finally { fx.cleanup(); }
  });
}

const pendingSyncsOf = (fx) => pendingSyncs(new RunCtx(fx.repo, ID));

test("S07-F1: an orphaned project-level intent (ticket ready, backlog write) is redone by the next ticket command", async () => {
  const { fx } = setup("linear", { states: "team-states-with-review.json" });
  try {
    const { syncTicketStatus, pendingProjectSyncs, retryProjectSyncs } = await import("../lib/tracker/sync.mjs");
    const t = new LinearTracker({ team: "RUN" });
    t.ensureRelease({ id: "mvp", title: "MVP" });
    const { ref } = t.createTicketResult({ release: "mvp", epic: null, title: "A", sections: {}, meta: { client_id: "c-orphan" } });
    const queue = join(fx.repo, "context/tracker-cache/sync-pending.jsonl");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(fx.repo, "context/tracker-cache"), { recursive: true });
    appendFileSync(queue, `${JSON.stringify({ type: "intent", ticket: ref, event: "ticket-ready", status: "ready" })}\n`);
    assert.equal(pendingProjectSyncs(fx.repo).length, 1);
    const settings = { tracker: { sync: { pr_link: true, comments: true } } };
    assert.equal(retryProjectSyncs(fx.repo, t, settings), 1);
    assert.equal(t.getTicket(ref).status, "ready");
    assert.equal(pendingProjectSyncs(fx.repo).length, 0);
    void syncTicketStatus;
  } finally { fx.cleanup(); }
});

test("S07-F2: many processes taking over a stale project lock at once never hold it together", () => {
  const dir = mkdtempSync(join(tmpdir(), "cp-lock-"));
  try {
    const counter = join(dir, "counter");
    writeFileSync(counter, "0");
    // A stale lock: its owner pid is gone.
    const lockDir = join(tmpdir(), `cp-locks-${createHash("sha256").update(dir).digest("hex").slice(0, 12)}`, "project.lock");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, "owner"), "2999999\n");
    const worker = `
      import { withProjectLock } from ${JSON.stringify(new URL("../lib/tracker/sync.mjs", import.meta.url).href)};
      import { readFileSync, writeFileSync } from "node:fs";
      for (let i = 0; i < 5; i++) withProjectLock(${JSON.stringify(dir)}, () => { const n = Number(readFileSync(${JSON.stringify(counter)}, "utf8")); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); writeFileSync(${JSON.stringify(counter)}, String(n + 1)); }, { timeoutMs: 60000 });
    `;
    const kids = Array.from({ length: 6 }, () => spawn(process.execPath, ["--input-type=module", "-e", worker], { stdio: "inherit" }));
    return Promise.all(kids.map((k) => new Promise((res, rej) => k.on("exit", (c) => (c === 0 ? res() : rej(new Error(`worker exit ${c}`))))))).then(() => {
      assert.equal(Number(readFileSync(counter, "utf8")), 30, "no update was lost");
    });
  } finally { /* temp dirs are left to the OS */ }
});
