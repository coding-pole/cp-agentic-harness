// Status sync (architecture §3.5, contracts-v2 §4.11): the runner moves a ticket's tracker status after its own transition is
// durable, leaves short stage comments once each, links the PR, and queues what failed.
//
// Order for every sync: the runner records its own state first (the caller), then TRACKER_WRITE_INTENDED, then the adapter
// call, then TRACKER_WRITE_COMPLETED. A failure records TRACKER_SYNC_PENDING (with everything needed to redo it) and never
// fails the caller. The pending queue is derived from the run's events.jsonl (V2-D8), not stored in run.json, and is retried
// at the start of every later runner command for that run. Every step is idempotent: a status that already equals the
// target is not written again and a comment with its marker is not written twice.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CpError, appendLine, nowIso, sha256Hex } from "../util.mjs";
import { commonDir } from "../git.mjs";
import { sleepMs, trackerDown } from "./exec.mjs";
import { assertRelease } from "./files.mjs";
import { getTracker, loadProfileSettings } from "./index.mjs";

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
  // The intent carries the whole payload: a crash before the completion leaves an intent that pendingSyncs() redoes.
  ctx.event("TRACKER_WRITE_INTENDED", { op: "sync", ...payload(a) });
  try { apply(t.tracker, t.settings, a); } catch (e) { if (!isCp(e)) throw e; return queue(ctx, a, e); }
  ctx.event("TRACKER_WRITE_COMPLETED", { op: "sync", ...describe(a) });
  return { done: true };
}

const describe = (a) => ({ event: a.event, ticket: a.ticket, status: a.status });
const payload = (a) => ({ ...describe(a), comment: a.comment ?? null, prUrl: a.prUrl ?? null });

function queue(ctx, a, e) {
  ctx.event("TRACKER_SYNC_PENDING", { ...describe(a), comment: a.comment ?? null, prUrl: a.prUrl ?? null, code: e.code, why: oneLine(e.message), say: e.extra?.say ?? null });
  return { pending: true, code: e.code };
}

/** The syncs still pending for a run, oldest first: [{ event, ticket, status, comment, prUrl, code, why, say }]. */
export function pendingSyncs(ctx) {
  const m = new Map();
  for (const e of ctx.events()) {
    if (e.type === "TRACKER_SYNC_PENDING") { m.delete(e.event); m.set(e.event, e); }
    // An intent with no later completion or pending record: the process died between the two. It is redone like a failed sync.
    else if (e.type === "TRACKER_WRITE_INTENDED" && e.op === "sync" && e.event) { m.delete(e.event); m.set(e.event, { ...e, code: "interrupted", why: "the write was interrupted before it completed" }); }
    else if (e.type === "TRACKER_WRITE_COMPLETED" && e.op === "sync") m.delete(e.event);
  }
  return [...m.values()].map(({ event, ticket, status, comment, prUrl, code, why, say }) => ({ event, ticket, status: status ?? null, comment: comment ?? null, prUrl: prUrl ?? null, code, why, say: say ?? null }));
}

/** Retry the pending syncs of a run, in order. Returns { retried, still: [...] }. Never throws a tracker failure. */
export function retryPending(ctx) {
  const queued = pendingSyncs(ctx);
  if (!queued.length) return { retried: 0, still: [] };
  let t;
  try { t = target(ctx); } catch (e) { if (!isCp(e)) throw e; return { retried: 0, still: queued }; }
  let retried = 0;
  for (const a of queued) {
    ctx.event("TRACKER_WRITE_INTENDED", { op: "sync", retry: true, ...payload(a) });
    try { apply(t.tracker, t.settings, a); } catch (e) {
      if (!isCp(e)) throw e;
      queue(ctx, a, e);
      continue;
    }
    ctx.event("TRACKER_WRITE_COMPLETED", { op: "sync", retry: true, ...describe(a) });
    retried++;
  }
  return { retried, still: pendingSyncs(ctx) };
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
  if (a) queueProject(root, { event: a.event, ticket: a.ticket, status: a.status, comment: a.comment, prUrl: a.prUrl }, { code: a.code, message: a.why || "", extra: { say: a.say } });
  return Boolean(a);
}

/** Status written for a ticket outside a run (`cp ticket ready`). A failure is queued, never raised. */
export function syncTicketStatus(root, tracker, release, ref, status) {
  if (tracker.statusDerived) return tracker.setStatus(ref, status); // derived: nothing is written, the derived status comes back
  const a = { event: `ticket-${status}`, ticket: ref, status };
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

function retryProjectLocked(root, tracker, settings) {
  let n = 0;
  for (const a of pendingProjectSyncs(root)) {
    try {
      // A ticket that moved on since (a run started on it) is not pulled back to the older status.
      const superseded = a.event === "ticket-ready" && tracker.getTicket(a.ticket).status !== "draft";
      if (a.op) replay(tracker, a);
      else if (!superseded) apply(tracker, settings, a);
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
