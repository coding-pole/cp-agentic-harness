// Status sync (architecture §3.5, contracts-v2 §4.11): the runner moves a ticket's tracker status after its own transition is
// durable, leaves short stage comments once each, links the PR, and queues what failed.
//
// Order for every sync: the runner records its own state first (the caller), then TRACKER_WRITE_INTENDED, then the adapter
// call, then TRACKER_WRITE_COMPLETED. A failure records TRACKER_SYNC_PENDING (with everything needed to redo it) and never
// fails the caller. The pending queue is derived from the run's events.jsonl (V2-D8), not stored in run.json, and is retried
// at the start of every later runner command for that run. Every step is idempotent: a status that already equals the
// target is not written again and a comment with its marker is not written twice.
//
// Order. A ticket status is a transition: the runner moves it in the order the run's events happen, and a retry never reorders that.
// A queued status that an older failure left behind must not move the ticket back over a newer one, whether the newer one succeeded
// or is queued too (pending `started` and a later `pr-ready`, or `merged`). Such a status is skipped; what else the older sync carries
// (its stage comment, the PR link) is still written. The same holds for the project queue below. A transition that is newer because
// the run really went back (`abandoned` after `started`, `started` again after a revision) is a newer transition like any other.
//
// Across runs. The order is the ticket's, not the run's: another run of the same ticket (a replacement started after this one was
// abandoned) or an entry of the project queue may hold a newer status. Every original status transition takes an `ord`, one more than
// the highest of that ticket in every run folder (live and archived) and in the project queue, and records it with its first intent
// (a retry repeats it and is not a new transition). The ord is taken, and the intent written, under the project lock, and so is every
// retry's check-then-write: no newer local command can slip a status in between a retry's check and its write. Events from before the
// ord existed are ordered by their `at`. Tickets are compared by canonical reference, so an alias is the same ticket and the same key
// in another namespace is not.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CpError, appendLine, nowIso, sha256Hex } from "../util.mjs";
import { commonDir } from "../git.mjs";
import { sleepMs, trackerDown } from "./exec.mjs";
import { assertRelease } from "./files.mjs";
import { getTracker, loadProfileSettings } from "./index.mjs";
import { refId } from "../refs.mjs";
import { readEvents, ticketRunDirs } from "../runs.mjs";

const sameTicket = (a, b) => typeof a === "string" && typeof b === "string" && refId(a) === refId(b);

// ---------------------------------------------------------------- project lock (S03-F1)

const held = new Set();

function lockPath(root) {
  let base;
  try { base = join(commonDir(root), "cp", "locks"); } catch { base = join(tmpdir(), `cp-locks-${sha256Hex(Buffer.from(String(root))).slice(0, 12)}`); }
  mkdirSync(base, { recursive: true });
  return join(base, "project.lock");
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

/**
 * Serialize readiness and backlog writes of one repository across processes: a lock directory under the git common
 * directory (so it never shows in `git status`), with the owner's pid. A lock whose owner is gone, or older than two
 * minutes, is taken over. Re-entrant within a process.
 */
export function withProjectLock(root, fn, { timeoutMs = 15_000 } = {}) {
  if (held.has(root)) return fn();
  const p = lockPath(root);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { mkdirSync(p); writeFileSync(join(p, "owner"), `${process.pid}\n`); break; } catch (e) {
      if (e.code !== "EEXIST") throw e;
      if (takeOverIfStale(p)) continue;
      if (Date.now() > deadline) throw new CpError("wait", "project-locked", "another harness command is changing the backlog; try again in a moment", { owner: "external" });
      sleepMs(40);
    }
  }
  held.add(root);
  try { return fn(); } finally { held.delete(root); rmSync(p, { recursive: true, force: true }); }
}

const ownerOf = (p) => { try { return readFileSync(join(p, "owner"), "utf8").trim(); } catch { return null; } };

/**
 * Take a stale lock over atomically: rename it to a name only this process uses (rename of a directory succeeds for exactly one
 * caller), then check what was renamed. If it was not the stale lock that was judged (a live owner took over in between), it is
 * put back and the caller waits. The directory the caller then creates is its own; whoever's mkdir succeeds owns the lock.
 */
function takeOverIfStale(p) {
  const seen = ownerOf(p);
  let stale;
  try {
    const pid = Number(seen);
    stale = seen === null ? Date.now() - statSync(p).mtimeMs > 5_000 : !(pid > 0 && alive(pid)) || Date.now() - statSync(p).mtimeMs > 120_000;
  } catch { return true; } // it vanished: nothing to take over, just try to create it
  if (!stale) return false;
  const grave = `${p}.stale.${process.pid}.${sha256Hex(Buffer.from(String(Math.random()))).slice(0, 8)}`;
  try { renameSync(p, grave); } catch { return true; } // someone else took it over first; try to create it again
  if (ownerOf(grave) !== seen) { try { renameSync(grave, p); return false; } catch { /* a newer lock exists already */ } }
  rmSync(grave, { recursive: true, force: true });
  return true;
}

// ---------------------------------------------------------------- project-level write events

const planningEvents = (root, release) => join(root, "context", "planning", release, "events.jsonl");

/** An event in context/planning/<release>/events.jsonl (backlog and readiness writes outside a run). */
export function projectEvent(root, release, type, data = {}) {
  assertRelease(release);
  appendLine(planningEvents(root, release), JSON.stringify({ type, at: nowIso(), release, ...data }));
}

/** Run one tracker write with intent-first events. Files tracker writes are local and need no event. */
export function trackedWrite(root, tracker, release, op, data, fn, redo = null) {
  if (tracker.statusDerived) return fn();
  projectEvent(root, release, "TRACKER_WRITE_INTENDED", { op, ...data });
  // The same intent, with what is needed to redo the write, goes to the project queue: a crash before the completion leaves
  // it there, and the next ticket command redoes it (idempotently) like any pending sync.
  const k = redo ? { ticket: redoKey(op, data), event: `write-${op}` } : null;
  if (k) appendLine(queueFile(root), JSON.stringify({ type: "intent", at: nowIso(), ...k, op, redo, release }));
  let r;
  try { r = fn(); } catch (e) {
    // A write that was refused or never reached the tracker has nothing to redo; one that may have happened stays queued.
    if (k && !(isCp(e) && e.extra?.maybeWritten)) appendLine(queueFile(root), JSON.stringify({ type: "done", at: nowIso(), ...k }));
    throw e;
  }
  projectEvent(root, release, "TRACKER_WRITE_COMPLETED", { op, ...data });
  if (k) appendLine(queueFile(root), JSON.stringify({ type: "done", at: nowIso(), ...k }));
  return r;
}
const redoKey = (op, d) => String(d.id ?? d.epicId ?? d.clientId ?? d.ticket ?? op);

/** Redo a queued backlog write. Each is idempotent: ensure* find what exists, createTicket finds its client ID, updateTicket rewrites the same content. */
function replay(tracker, a) {
  const r = a.redo || {};
  if (a.op === "ensureRelease") return tracker.ensureRelease(r);
  if (a.op === "ensureEpic") return tracker.ensureEpic(r);
  if (a.op === "createTicket") { if (r.meta?.client_id) return tracker.createTicketResult ? tracker.createTicketResult(r) : tracker.createTicket(r); return null; }
  // The migration's dependency repair is additive and asks the tracker what is missing: a replay never applies an older body or list.
  if (a.op === "addDependencies") return r.ref && Array.isArray(r.add) && tracker.addDependencies ? tracker.addDependencies(r.ref, r.add) : null;
  if (a.op === "updateTicket") return r.ref ? tracker.updateTicket(r.ref, r.patch || {}) : null;
  return null;
}

// ---------------------------------------------------------------- the sync events

export const marker = (changeId, event) => `<!-- cp:${changeId}:${event} -->`;

/** What each runner event does to the ticket. `text(ctx, extra)` is the stage comment without its marker. */
export const SYNC_EVENTS = {
  started: { status: "in-progress", text: (ctx) => `Started: context/changes/${ctx.id}/plan.md (change ${ctx.id})` },
  published: { prUrl: true, text: (ctx, x) => `Draft pull request opened: ${x.prUrl}` },
  "pr-ready": { status: "in-review", text: (ctx, x) => `PR ready for review: ${x.prUrl || ctx.run.pr?.url || "(link on the pull request)"}` },
  merged: { status: "done", text: () => "Merged" },
  abandoned: { status: "ready", text: (ctx, x) => `Abandoned${x.reason ? `: ${String(x.reason).replace(/\s+/g, " ").slice(0, 300)}` : ""}. The ticket is ready again.` },
};

const isCp = (e) => e instanceof CpError;
const oneLine = (s) => String(s ?? "").split("\n")[0].slice(0, 300);

/** Perform one queued sync against the tracker. Throws what the adapter throws. */
function apply(tracker, settings, a) {
  if (a.status) tracker.setStatus(a.ticket, a.status);
  if (a.prUrl && settings.tracker.sync.pr_link) tracker.linkPr(a.ticket, a.prUrl);
  // GitHub's PR link already is a comment, so the stage comment would repeat it.
  if (a.comment && settings.tracker.sync.comments && !(a.prUrl && tracker.kind === "github")) tracker.comment(a.ticket, a.comment);
}

const target = (ctx) => {
  const settings = loadProfileSettings(ctx.root);
  const tracker = getTracker(settings, ctx.root);
  return { settings, tracker, derived: tracker.statusDerived === true };
};

/**
 * Sync the ticket of a run for a runner event. Never throws a tracker failure: it queues it. Returns
 * { skipped } (files tracker: status is derived), { done: true } or { pending: true, code }.
 */
export function syncStatus(ctx, event, extra = {}) {
  const def = SYNC_EVENTS[event];
  if (!def) throw new CpError("error", "runner-bug", `unknown sync event ${event}`);
  const a = { event, ticket: ctx.run.source.ref, status: def.status ?? null, comment: def.text ? `${def.text(ctx, extra)}\n${marker(ctx.id, event)}` : null, prUrl: def.prUrl ? extra.prUrl : null };
  let t;
  try { t = target(ctx); } catch (e) { if (!isCp(e)) throw e; return queue(ctx, a, e); }
  if (t.derived) return { skipped: true };
  if (!a.status) return syncNow(ctx, t, a);
  // A status transition takes its place in the ticket's order and writes under the project lock (see the header).
  try { return withProjectLock(ctx.root, () => syncNow(ctx, t, { ...a, ord: nextOrd(ctx.root, a.ticket) })); } catch (e) {
    if (isCp(e) && e.code === "project-locked") return queue(ctx, a, e);
    throw e;
  }
}

function syncNow(ctx, t, a) {
  // The intent carries the whole payload: a crash before the completion leaves an intent that pendingSyncs() redoes.
  ctx.event("TRACKER_WRITE_INTENDED", { op: "sync", ...payload(a) });
  try { apply(t.tracker, t.settings, a); } catch (e) { if (!isCp(e)) throw e; return queue(ctx, a, e); }
  ctx.event("TRACKER_WRITE_COMPLETED", { op: "sync", ...describe(a) });
  return { done: true };
}

const describe = (a) => ({ event: a.event, ticket: a.ticket, status: a.status });
const payload = (a) => ({ ...describe(a), comment: a.comment ?? null, prUrl: a.prUrl ?? null, ...(a.ord !== undefined && a.ord !== null ? { ord: a.ord } : {}) });

function queue(ctx, a, e) {
  ctx.event("TRACKER_SYNC_PENDING", { ...payload(a), code: e.code, why: oneLine(e.message), say: e.extra?.say ?? null });
  return { pending: true, code: e.code };
}

const isSyncIntent = (e) => e.type === "TRACKER_WRITE_INTENDED" && e.op === "sync" && e.event;

/**
 * Every sync transition of the run in the order it began: { event, seq, at, ord, ticket, status, done, pending }. `seq` is the position of the
 * event that began it, and it stays through retries: a retry's intent (`retry: true`) and the pending record of a failed retry
 * belong to the same transition, so a retry never moves a sync behind a newer one. A new intent (not a retry), or a failure after the
 * transition completed, begins a new transition. `pending` is the latest record of an unfinished one (an intent with no later
 * completion or pending record is a process that died between the two: it is redone like a failed sync).
 */
function syncTransitions(events) {
  const all = [], latest = new Map();
  events.forEach((e, i) => {
    const completed = e.type === "TRACKER_WRITE_COMPLETED" && e.op === "sync" && e.event;
    if (!completed && e.type !== "TRACKER_SYNC_PENDING" && !isSyncIntent(e)) return;
    if (!e.event) return;
    let t = latest.get(e.event);
    if (completed) { if (t) { t.done = true; t.pending = null; } return; }
    if (!t || t.done || (isSyncIntent(e) && e.retry !== true)) { t = { event: e.event, seq: i, at: e.at ?? null, ord: Number.isInteger(e.ord) ? e.ord : null, ticket: e.ticket, status: e.status ?? null, done: false, pending: null }; all.push(t); latest.set(e.event, t); }
    t.pending = e.type === "TRACKER_SYNC_PENDING" ? e : { ...e, code: "interrupted", why: "the write was interrupted before it completed" };
  });
  return all;
}

/** The syncs still pending for a run, in the order their transitions began: [{ event, ticket, status, comment, prUrl, code, why, say }]. */
export function pendingSyncs(ctx) {
  return pendingTransitions(ctx.events()).map(({ pending: { event, ticket, status, comment, prUrl, code, why, say } }) => ({ event, ticket, status: status ?? null, comment: comment ?? null, prUrl: prUrl ?? null, code, why, say: say ?? null }));
}
const pendingTransitions = (events) => {
  const all = syncTransitions(events);
  const last = new Map(all.map((t) => [t.event, t]));
  return all.filter((t) => !t.done && last.get(t.event) === t);
};

/**
 * Retry the pending syncs of a run, in order. Returns { retried, still: [...] }. Never throws a tracker failure.
 * A queued status is written only when no newer transition of the ticket exists: in this run, in another run of the same ticket
 * (live or archived) or in the project queue. That check and the write happen under the project lock.
 */
export function retryPending(ctx) {
  if (!pendingTransitions(ctx.events()).length) return { retried: 0, still: [] };
  let t;
  try { t = target(ctx); } catch (e) { if (!isCp(e)) throw e; return { retried: 0, still: pendingSyncs(ctx) }; }
  try { return withProjectLock(ctx.root, () => retryLocked(ctx, t)); } catch (e) {
    if (isCp(e) && e.code === "project-locked") return { retried: 0, still: pendingSyncs(ctx) };
    throw e;
  }
}

function retryLocked(ctx, t) {
  const queued = pendingTransitions(ctx.events());
  const all = syncTransitions(ctx.events());
  const foreign = new Map();
  const others = (ticket) => { const k = refId(ticket); if (!foreign.has(k)) foreign.set(k, foreignStatusTransitions(ctx.root, ticket, ctx.id)); return foreign.get(k); };
  let retried = 0;
  for (const tr of queued) {
    const a = { event: tr.event, ticket: tr.pending.ticket, status: tr.pending.status ?? null, comment: tr.pending.comment ?? null, prUrl: tr.pending.prUrl ?? null, ord: tr.ord, code: tr.pending.code, why: tr.pending.why, say: tr.pending.say ?? null };
    // A status is skipped when a newer transition (done or still queued) set one: the older failure must not move the ticket back.
    const stale = a.status !== null && (all.some((u) => u.seq > tr.seq && u.status && sameTicket(u.ticket, a.ticket)) || others(a.ticket).some((u) => isNewer(u, tr)));
    const todo = stale ? { ...a, status: null } : a;
    if (stale && !todo.comment && !todo.prUrl) { ctx.event("TRACKER_WRITE_COMPLETED", { op: "sync", retry: true, ...describe(a), superseded: true }); retried++; continue; }
    ctx.event("TRACKER_WRITE_INTENDED", { op: "sync", retry: true, ...payload(a) });
    try { apply(t.tracker, t.settings, todo); } catch (e) {
      if (!isCp(e)) throw e;
      queue(ctx, a, e);
      continue;
    }
    ctx.event("TRACKER_WRITE_COMPLETED", { op: "sync", retry: true, ...describe(a), ...(stale ? { superseded: true } : {}) });
    retried++;
  }
  return { retried, still: pendingSyncs(ctx) };
}

// ---------------------------------------------------------------- the order of a ticket's status transitions across runs

/** Is transition `u` newer than `tr`? By ord when both have one (assigned under the lock, so it is the true order), else by time. */
const isNewer = (u, tr) => (Number.isInteger(u.ord) && Number.isInteger(tr.ord) ? u.ord > tr.ord : typeof u.at === "string" && typeof tr.at === "string" && u.at > tr.at);

/**
 * The status transitions of `ticket` in every run folder (live, abandoned, archived) but run `exceptRun`, as { at, ord, status }.
 * A retry or a carried copy has the original `at` and `ord` of its transition, so it is never newer than the transition it repeats.
 */
function runStatusTransitions(root, ticket, exceptRun = null) {
  const out = [];
  for (const { id, dir } of ticketRunDirs(root, ticket)) {
    if (id === exceptRun) continue;
    for (const t of syncTransitions(readEvents(dir))) if (t.status && sameTicket(t.ticket, ticket)) out.push({ at: t.at, ord: t.ord, status: t.status });
  }
  return out;
}

/** The transitions of `ticket` another run or the project queue made (what a run's retry must not move the ticket back over). */
function foreignStatusTransitions(root, ticket, exceptRun = null) {
  const queued = existsSync(queuePath(root)) ? projectQueueTransitions(root).all.filter((t) => sameTicket(t.ticket, ticket)) : [];
  return [...runStatusTransitions(root, ticket, exceptRun), ...queued];
}

/** The next place in a ticket's order: one past the highest ord any run or the project queue has recorded for it. */
function nextOrd(root, ticket) {
  let max = 0;
  for (const { dir } of ticketRunDirs(root, ticket)) for (const t of syncTransitions(readEvents(dir))) if (sameTicket(t.ticket, ticket) && Number.isInteger(t.ord)) max = Math.max(max, t.ord);
  if (existsSync(queuePath(root))) for (const e of queueLines(root)) if (e.ticket && sameTicket(e.ticket, ticket) && Number.isInteger(e.ord)) max = Math.max(max, e.ord);
  return max + 1;
}

/** The text a conversation adds when something is pending. */
export const PENDING_SAY = "Tracker sync pending.";

// ---------------------------------------------------------------- project-level syncs (ticket ready, a run's merge)

/** context/tracker-cache/, created with its own `.gitignore` (`*`), so nothing in it is ever committed and no other file needs an ignore rule. */
export function cacheDir(root) {
  const d = join(root, "context", "tracker-cache");
  if (!existsSync(d)) mkdirSync(d, { recursive: true });
  const ig = join(d, ".gitignore");
  if (!existsSync(ig)) writeFileSync(ig, "*\n");
  return d;
}

const queuePath = (root) => join(root, "context", "tracker-cache", "sync-pending.jsonl");
const queueFile = (root) => (cacheDir(root), queuePath(root));
const qkey = (a) => `${a.ticket}|${a.event}`;

function queueLines(root) {
  const p = queuePath(root);
  const out = [];
  for (const line of readFileSync(p, "utf8").split("\n").filter(Boolean)) { try { out.push(JSON.parse(line)); } catch { /* a torn line is ignored */ } }
  return out;
}

/** Queue a sync that has no run folder to live in (outside a run, or after the run folder moved). */
function queueProject(root, a, e) {
  appendLine(queueFile(root), JSON.stringify({ type: "pending", at: nowIso(), ...a, code: e.code, why: oneLine(e.message), say: e.extra?.say ?? null }));
}

/** Pending project-level syncs, oldest first. */
export function pendingProjectSyncs(root) {
  if (!existsSync(queuePath(root))) return [];
  const m = new Map();
  // `intent` (an intent with no later done) is a write whose process died; it is retried like a failed one.
  for (const e of queueLines(root)) { if (e.type === "pending" || e.type === "intent") { m.delete(qkey(e)); m.set(qkey(e), e); } else if (e.type === "done") m.delete(qkey(e)); }
  return [...m.values()];
}

/** Carry a failed run sync (its pending event) over to the project queue, for a run whose folder is about to move. */
export function carryPending(root, ctx, event) {
  const a = pendingSyncs(ctx).find((p) => p.event === event);
  const tr = pendingTransitions(ctx.events()).find((p) => p.event === event);
  // The copy keeps the time and the ord of the transition it carries, so it keeps its place in the ticket's order.
  if (a) queueProject(root, { event: a.event, ticket: a.ticket, status: a.status, comment: a.comment, prUrl: a.prUrl, ...(tr?.at ? { at: tr.at } : {}), ...(Number.isInteger(tr?.ord) ? { ord: tr.ord } : {}) }, { code: a.code, message: a.why || "", extra: { say: a.say } });
  return Boolean(a);
}

/** Status written for a ticket outside a run (`cp ticket ready`). A failure is queued, never raised. */
export function syncTicketStatus(root, tracker, release, ref, status) {
  if (tracker.statusDerived) return tracker.setStatus(ref, status); // derived: nothing is written, the derived status comes back
  // The caller holds the project lock (cp ticket ready, the migration), so the ord and the intent are written in one step.
  const a = { event: `ticket-${status}`, ticket: ref, status, ord: nextOrd(root, ref) };
  projectEvent(root, release, "TRACKER_WRITE_INTENDED", { op: "sync", ...a });
  appendLine(queueFile(root), JSON.stringify({ type: "intent", at: nowIso(), ...a }));
  try { tracker.setStatus(ref, status); } catch (e) {
    if (!isCp(e)) throw e;
    projectEvent(root, release, "TRACKER_SYNC_PENDING", { ...a, code: e.code, why: oneLine(e.message) });
    queueProject(root, a, e);
    return status;
  }
  projectEvent(root, release, "TRACKER_WRITE_COMPLETED", { op: "sync", ...a });
  appendLine(queueFile(root), JSON.stringify({ type: "done", at: nowIso(), ticket: a.ticket, event: a.event }));
  return status;
}

/** Retry the project queue (before the next ticket command). Returns how many completed; failures stay queued. */
export function retryProjectSyncs(root, tracker, settings) {
  if (tracker.statusDerived || !pendingProjectSyncs(root).length) return 0;
  try { return withProjectLock(root, () => retryProjectLocked(root, tracker, settings)); } catch (e) { if (isCp(e) && e.code === "project-locked") return 0; throw e; }
}

/** Original project status transitions, including completed writes, and the transition still open for each queue key. */
function projectQueueTransitions(root) {
  const all = [], open = new Map();
  for (const [index, e] of queueLines(root).entries()) {
    const key = qkey(e);
    if (e.type === "done") { open.delete(key); continue; }
    if (!e.status || (e.type !== "pending" && e.type !== "intent")) continue;
    const previous = open.get(key);
    const ord = Number.isInteger(e.ord) ? e.ord : null;
    if (previous && e.type === "pending" && previous.ord === ord) continue;
    const transition = { at: e.at ?? null, ord, ticket: e.ticket, index };
    all.push(transition);
    open.set(key, transition);
  }
  return { all, open };
}

/** A carried event keeps its original order, even when appended after a newer transition. */
function newerProjectStatuses(root) {
  const { all, open } = projectQueueTransitions(root);
  const runs = new Map();
  const ofRuns = (ticket) => { const k = refId(ticket); if (!runs.has(k)) runs.set(k, runStatusTransitions(root, ticket, null)); return runs.get(k); };
  return (a) => {
    const mine = open.get(qkey(a));
    if (!a.status || !mine) return false;
    if (all.some((s) => sameTicket(s.ticket, a.ticket) && (isNewer(s, mine) || (s.ord === null && mine.ord === null && s.at === mine.at && s.index > mine.index)))) return true;
    return ofRuns(a.ticket).some((u) => isNewer(u, mine));
  };
}

function retryProjectLocked(root, tracker, settings) {
  let n = 0;
  const newer = newerProjectStatuses(root);
  for (const a of pendingProjectSyncs(root)) {
    try {
      // A ticket that moved on since (a run started on it, or a newer status was queued) is not pulled back to the older status;
      // the comment and the PR link of that sync are still written.
      const superseded = (a.event === "ticket-ready" && tracker.getTicket(a.ticket).status !== "draft") || newer(a);
      if (a.op) replay(tracker, a);
      else if (!superseded) apply(tracker, settings, a);
      else apply(tracker, settings, { ...a, status: null });
    } catch (e) {
      if (!isCp(e)) throw e;
      if (!(a.op && !trackerDown(e) && !e.extra?.maybeWritten)) continue; // a redone write the tracker refuses outright is dropped
    }
    appendLine(queueFile(root), JSON.stringify({ type: "done", at: nowIso(), ticket: a.ticket, event: a.event }));
    n++;
  }
  return n;
}

// ---------------------------------------------------------------- the tracker cache (S10 reads it)

/**
 * context/tracker-cache/<kind>.json: what the last tracker read saw (ticket summaries, releases, epics, fetchedAt), for the UI
 * and offline status. Gitignored by its own `.gitignore`. A failed write never fails the read. The file tracker is the
 * repository itself and needs no cache.
 */
export function writeTrackerCache(root, tracker, { tickets, releases } = {}) {
  if (tracker.statusDerived || !/^[a-z]+$/.test(tracker.kind)) return null;
  try {
    const list = tickets ?? tracker.listTickets();
    const epics = new Map();
    for (const t of list) if (t.release && t.epic) { const k = `${t.release}/${t.epic}`; epics.set(k, { release: t.release, id: t.epic, tickets: (epics.get(k)?.tickets ?? 0) + 1 }); }
    const doc = { schemaVersion: 1, kind: tracker.kind, fetchedAt: nowIso(), releases: releases ?? tracker.listReleases(), epics: [...epics.values()], tickets: list };
    const path = join(cacheDir(root), `${tracker.kind}.json`);
    writeFileSync(path, JSON.stringify(doc, null, 2) + "\n");
    return path;
  } catch { return null; }
}
