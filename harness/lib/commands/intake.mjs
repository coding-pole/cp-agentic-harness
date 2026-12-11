// Delivery intake (cp-workflow@2, contracts-v2 §5 row IN, §7.1): `cp new --ticket`, the intake gate, the snapshot freeze, the
// requirements (readiness) decision, the entry gate and the return to intake.
//
//   cp new --ticket <ref> [--id <change-id>]   a run starts from a ticket; stage `intake`
//   gateIntake                                  ready + unchanged: freeze the snapshot and move to `entry`; otherwise wait
//   approveRequirements                         the human's answer to the `requirements` decision (readiness, or ready-changed with a diff)
//   gateEntry                                   profile, baseline and worktree (v1 I1), now on top of a snapshot frozen at intake
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { CpError, reject, readText, fileHash, copyFile, atomicWrite, nowIso, today, mkdirp, crashPoint, revisionHash } from "../util.mjs";
import { RunCtx, newRunObject, assertEnabled, assertId } from "../state.mjs";
import { parseFrontmatter } from "../markdown.mjs";
import { validateProfileText, validateLedger } from "../validators.mjs";
import { validate } from "../schema.mjs";
import * as G from "../git.mjs";
import { canonical, checkReady, contentHash, diffCanonical } from "../ticket.mjs";
import { readRecord, readinessPaths, refKey, previousFrom } from "../readiness.mjs";
import { DOC_PATHS, resolveDocRef } from "../docs.mjs";
import { getTracker, loadProfileSettings } from "../tracker/index.mjs";
import { trackerDown } from "../tracker/exec.mjs";
import { syncStatus } from "../tracker/sync.mjs";
import { entryOnboardingBlock, greenfieldState, lastBaseline } from "./onboard.mjs";
import { onLightRoute, fallBackToFull } from "./light.mjs";
import { result, loadProfile, PROFILE_PATH, resolveWorktreeRoot, openBlockingQuestions } from "./common.mjs";
import { model, readyOne } from "./ticket.mjs";

export const PRD_PATH = DOC_PATHS.prd;
/** A ticket reference as the run records it (run.schema.json ticketRef). */
export const TICKET_REF = /^(files|github|linear):(#?[1-9][0-9]*|[A-Z][A-Z0-9]*-[0-9]+)$/;
const LIGHT_KINDS = ["tweak", "rename", "ui", "test"];

/** Control characters: C0, DEL, NEL, line and paragraph separators, and Unicode format characters. */
export const CONTROL_CHARS = /[\u0000-\u001f\u007f\u0085\u2028\u2029\p{Cf}]/u;
/** The run title is one line of at most 120 characters with no Markdown control characters. Tracker text is untrusted. */
export function sanitizeTitle(raw, fallback) {
  const t = String(raw ?? "").replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, " ").replace(/[\p{Cf}`*_~#>|\[\]<>\\]/gu, "").replace(/\s+/g, " ").trim().slice(0, 120).trim();
  return t || fallback;
}

const readJsonSafe = (f) => { try { return JSON.parse(readText(f)); } catch { return null; } };
const sha = (p) => fileHash(p);

// ---------------------------------------------------------------- tracker access

const openTracker = (root) => {
  const settings = loadProfileSettings(root);
  return { settings, tracker: getTracker(settings, root) };
};

/** The ticket as the tracker holds it now. A tracker that cannot be reached is a wait, never a crash. */
function readTicket(ctx, tracker, ref) {
  try { return model(tracker.getTicket(ref)); } catch (e) {
    if (trackerDown(e)) return { unavailable: e.message, auth: e.code === "tracker-auth", say: e.extra?.say ?? null };
    throw e;
  }
}

/** Every change folder that has a run.json: { id, run }. */
function allRuns(root) {
  const d = join(root, "context", "changes");
  if (!existsSync(d)) return [];
  const out = [];
  for (const n of readdirSync(d)) {
    const run = readJsonSafe(join(d, n, "run.json"));
    if (run && run.changeId === n) out.push({ id: n, run });
  }
  return out;
}

/** The change ID a ticket gets when the caller gives none: the ticket key and a slug of its title (always kebab-case). */
export function defaultChangeId(view) {
  const key = String(view.key ?? refKey(view.ref)).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const slug = String(view.title ?? "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  let id = [key, slug].filter(Boolean).join("-").replace(/-+/g, "-").slice(0, 60).replace(/-+$/g, "");
  if (!/^[a-z]/.test(id)) id = `ticket-${id}`.replace(/-+$/g, "");
  return id;
}

// ---------------------------------------------------------------- parallel eligibility (S08)

/** Stages in which a run is active for the parallel limit: from `intake` up to and including `pr-checks`. */
const ACTIVE_STAGES = new Set(["intake", "requirements-approval", "entry", "planning", "research", "plan-review", "plan-approval", "implementing", "verifying", "publishing", "pr-checks"]);
export const isActiveRun = (run) => ACTIVE_STAGES.has(run?.stage);

/**
 * Has this run already ended although its mirror says otherwise? A merged PR leaves `context/changes/<id>/run.json` on the base
 * branch at stage `pr-checks` for good, and `cp close` only moves the canonical copy away. Two signals, no file format changes:
 *  1. the closed record `<git-common-dir>/cp/closed/<id>-<ms>/` (the archive `cp close` writes) for the same ticket and PR;
 *  2. the folder is tracked in the primary checkout while it is on the run's base branch and the run's worktree and local branch are both gone. A live run's canonical copy is never
 *     committed there (only its branch carries the mirror), so a tracked folder is a merged mirror. This is the fresh-clone
 *     outcome: with no local record, a mirror that arrived through the base branch counts as merged and never blocks.
 */
export function isClosedRun(root, id, run, { requireMergedV2Archive = false } = {}) {
  try {
    const archive = join(G.commonDir(root), "cp", "closed");
    if (existsSync(archive)) {
      for (const n of readdirSync(archive)) {
        if (!n.startsWith(`${id}-`) || !/^\d+$/.test(n.slice(id.length + 1))) continue;
        const a = readJsonSafe(join(archive, n, "run.json"));
        if (requireMergedV2Archive) {
          const prNumber = run?.pr?.number;
          const isV2PrRun = run?.schemaVersion === 2 && run?.workflowVersion === "cp-workflow@2" && run?.changeId === id
            && run?.source?.kind === "ticket" && TICKET_REF.test(run?.source?.ref ?? "") && Number.isInteger(prNumber) && prNumber > 0;
          if (!isV2PrRun || a?.schemaVersion !== 2 || a?.workflowVersion !== "cp-workflow@2" || a?.changeId !== id || a?.stage !== "closed" || a?.status !== "closed"
            || a?.source?.kind !== "ticket" || a?.source?.ref !== run.source.ref || a?.pr?.number !== prNumber) continue;
          let events;
          try { events = readText(join(archive, n, "events.jsonl")).split(/\r?\n/); } catch { continue; }
          if (events.some((line) => {
            try { const event = JSON.parse(line); return event.type === "CLOSED" && event.outcome === "merged" && event.pr === prNumber; } catch { return false; }
          })) return true;
        } else if (a?.source?.ref === run?.source?.ref && (a?.pr?.number ?? null) === (run?.pr?.number ?? null)) return true;
      }
    }
    if (requireMergedV2Archive) return false;
    const base = run?.repository?.baseBranch;
    if (base && run?.stage === "pr-checks" && typeof run.worktree?.path === "string" && !existsSync(run.worktree.path) && !G.revParse(root, `refs/heads/${run.worktree.branch}`) && G.git(root, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFail: true }) === base
      && G.git(root, ["ls-files", "--", `context/changes/${id}/run.json`], { allowFail: true })) return true;
  } catch { /* an unreadable record leaves the run as it is */ }
  return false;
}

/**
 * A run may start when no blocking dependency of its ticket is in a run that has not closed (`dependency-active`) and fewer
 * than `parallel.max_active_runs` runs are active (`parallel-limit`). A dependency that is neither done nor in a run is not a
 * refusal here: the intake gate waits for it (`dependency-unmet`).
 */
export function assertEligible(root, runs, ref, view, settings) {
  const deps = new Set((view.meta?.dependencies || []).map(String));
  runs = runs.filter((x) => !isClosedRun(root, x.id, x.run));
  for (const { id, run } of runs) {
    const dep = run.source?.ref;
    if (dep && deps.has(dep) && run.stage !== "closed") {
      throw reject("dependency-active", `ticket ${ref} depends on ${dep}, which is in the active change ${id} (stage ${run.stage})`, {
        say: `${ref} depends on ${dep}, and ${dep} is still being worked on in the change ${id}. Tickets that depend on each other do not run in parallel; start ${ref} after ${dep} is merged.`,
        fix: `Finish and merge the change ${id} first, or start another ticket.`,
      });
    }
  }
  const max = settings?.parallel?.max_active_runs ?? 1;
  const active = runs.filter((x) => isActiveRun(x.run));
  if (active.length >= max) {
    throw reject("parallel-limit", `${active.length} change(s) are active and parallel.max_active_runs is ${max}: ${active.map((x) => x.id).join(", ")}`, {
      say: `${active.length === 1 ? "The change" : "The changes"} ${active.map((x) => x.id).join(", ")} ${active.length === 1 ? "is" : "are"} still being worked on, and this project runs at most ${max} at a time.`,
      fix: `Wait until one of ${active.map((x) => x.id).join(", ")} is ready for review, or raise parallel.max_active_runs in the repository profile.`,
    });
  }
}

// ---------------------------------------------------------------- cp new --ticket

export function cmdNew(root, opts) {
  const ref = opts.ticket;
  if (!ref || ref === true) throw new CpError("usage", "usage", "cp new --ticket <ref> [--id <change-id>] [--light <tweak|rename|ui|test> --reason \"…\"]");
  if (!TICKET_REF.test(String(ref))) throw new CpError("usage", "usage", `"${String(ref).slice(0, 60)}" is not a ticket reference (files:MVP-001, github:42, linear:ENG-12)`);
  const { tracker, settings } = openTracker(root);
  let view;
  try { view = model(tracker.getTicket(ref)); } catch (e) {
    if (e instanceof CpError && e.result === "reject") throw reject(e.code, e.message, { say: `The ticket ${ref} could not be found. Check the ticket with the user.` });
    throw e;
  }
  const id = opts.id && opts.id !== true ? String(opts.id) : defaultChangeId(view);
  assertId(id);
  assertEnabled(root, id);
  let repoId = opts.repo && opts.repo !== true ? String(opts.repo) : null;
  if (!repoId && existsSync(join(root, PROFILE_PATH))) repoId = validateProfileText(readText(join(root, PROFILE_PATH))).profile?.repository?.id || null;
  if (!repoId) throw new CpError("usage", "usage", "no repository id: pass --repo owner/repo or add .cp/repository-profile.yaml");

  const ctx = new RunCtx(root, id);
  if (ctx.exists()) {
    ctx.load();
    const r = ctx.run;
    // Resume resolves the same ID instead of failing on a collision.
    if (r.repository.id !== repoId || r.source.ref !== ref) throw reject("id-collision", `change "${id}" already exists for ${r.source.ref} in ${r.repository.id}`, { say: "A change with that name already exists for another ticket." });
    ctx.event("RUN_RESOLVED", { source: r.source });
    return { ...result("new", "pass", { code: "resolved", reasons: [`resolved existing run at stage ${r.stage}`], next: "advance" }), changeId: id };
  }
  // One open run per ticket, and the parallel rules (architecture §10, R-20).
  const runs = allRuns(root);
  const other = runs.find((x) => x.run.source?.ref === ref && x.run.stage !== "closed" && !isClosedRun(root, x.id, x.run));
  if (other) throw reject("ticket-active", `ticket ${ref} is already being worked on in change ${other.id} (stage ${other.run.stage})`, { say: `That ticket is already being worked on in the change ${other.id}. Continue that one instead.`, fix: "Continue the open change for this ticket, or close it first." });
  assertEligible(root, runs, ref, view, settings);

  let light = null;
  if (opts.light !== undefined) {
    if (!LIGHT_KINDS.includes(opts.light) || typeof opts.reason !== "string" || !opts.reason.trim()) throw new CpError("usage", "usage", `--light <${LIGHT_KINDS.join("|")}> needs --reason "<why the scope and verification are clear>"`);
    light = { status: "candidate", kind: opts.light, reason: opts.reason.trim() };
  }
  const title = sanitizeTitle(opts.title && opts.title !== true ? opts.title : view.title, id);
  mkdirp(ctx.dir);
  const cm = join(ctx.dir, "change.md");
  if (existsSync(cm)) {
    const fm = parseFrontmatter(readText(cm));
    if (fm.data && fm.data.change_id && fm.data.change_id !== id) throw reject("change-md-mismatch", `change.md names change_id ${fm.data.change_id}`);
  } else {
    atomicWrite(cm, `---\nchange_id: ${id}\ntitle: ${JSON.stringify(title)}\nstatus: intake\ncreated: ${today()}\nupdated: ${today()}\narchived_at: null\n---\n\n## Notes\n\nTicket: ${sanitizeTitle(ref, "(see run.json)")}\n`);
  }
  ctx.saveLedger({ schemaVersion: 1, changeId: id, questions: [] });
  ctx.run = newRunObject({ id, title, source: { kind: "ticket", ref: String(ref), revision: contentHash(view) }, repoId });
  if (light) ctx.run.lightRoute = light;
  ctx.save();
  ctx.event("RUN_CREATED", { source: ctx.run.source, repository: repoId, workflowVersion: ctx.run.workflowVersion, runner: ctx.run.runner });
  if (light) ctx.event("LIGHT_ROUTE", { ...light });
  return { ...result("new", "pass", { reasons: [`created context/changes/${id}/ for ${ref}`], next: "advance" }), changeId: id };
}

// ---------------------------------------------------------------- intake state

const lastIndex = (evs, pred) => { for (let i = evs.length - 1; i >= 0; i--) if (pred(evs[i])) return i; return -1; };

/** A groom attempt finished after the last return to intake or rejection: the ticket was (re)groomed for this round. */
export function groomedSince(ctx) {
  const evs = ctx.events();
  const grooms = lastIndex(evs, (e) => e.type === "ATTEMPT_FINISHED" && String(e.attempt).startsWith("groom-") && e.outcome === "completed");
  const reset = lastIndex(evs, (e) => e.type === "RETURNED_TO_INTAKE" || e.type === "INTAKE_REJECTED");
  return grooms > reset;
}
/** Intake came back (a product gap, a rejected readiness decision): the ticket must be groomed again before it can pass. */
export function regroomPending(ctx) {
  const evs = ctx.events();
  const reset = lastIndex(evs, (e) => e.type === "RETURNED_TO_INTAKE" || e.type === "INTAKE_REJECTED");
  if (reset < 0) return false;
  return lastIndex(evs, (e) => e.type === "ATTEMPT_FINISHED" && String(e.attempt).startsWith("groom-") && e.outcome === "completed") < reset;
}

/** Record a gap as a blocking ledger question unless one is already open (planning to intake, §6.1). */
export function recordGapQuestion(ctx, detail) {
  const l = ctx.ledger();
  if (validateLedger(l).length) return null;
  const open = l.questions.find((q) => q.status === "open" && q.blocking);
  if (open) return open.id;
  const n = Math.max(0, ...l.questions.map((q) => Number(q.id.slice(2)))) + 1;
  const q = { id: `Q-${n}`, text: `Product decision needed (raised by planning): ${detail}`, recommendedAnswer: null, blocking: true, status: "open", owner: "approver", askedAt: nowIso(), answer: null, answeredBy: null, resolvedAt: null };
  l.questions.push(q);
  ctx.saveLedger(l);
  ctx.event("LEDGER_QUESTION_RECORDED", { question: q.id, by: "runner", why: "gap returned to intake" });
  return q.id;
}

/** The documents a run pins: the PRD, the release document of the ticket (not for the unplanned release) and every doc_ref target. */
function pinnedDocPaths(root, t, unplanned) {
  const paths = new Set();
  const missing = [];
  if (existsSync(join(root, PRD_PATH))) paths.add(PRD_PATH); else missing.push(PRD_PATH);
  if (t.release && t.release !== unplanned) {
    const rp = DOC_PATHS.release(t.release);
    if (existsSync(join(root, rp))) paths.add(rp); else missing.push(rp);
  }
  for (const ref of t.meta?.doc_refs || []) {
    const r = resolveDocRef(ref, root);
    if (r.ok) paths.add(r.path); else missing.push(ref);
  }
  return { paths: [...paths].sort(), missing };
}

// ---------------------------------------------------------------- the intake gate

/** The run waits for the tracker: a login is the operator's, an outage is external. Returns the blocker code. */
function trackerWait(ctx, message, { auth = false, say = null } = {}) {
  if (auth) {
    ctx.wait("tracker-auth", `the tracker needs a login: ${message}`, "the user logs in to the tracker in their own terminal; the next advance retries", "operator", { say });
    return "tracker-auth";
  }
  ctx.wait("tracker-unavailable", `the tracker cannot be reached: ${message}`, "the tracker is reachable again; the next advance retries", "external");
  return "tracker-unavailable";
}

/**
 * The ticket references whose run closed with a merged PR: archived runs under `<git-common-dir>/cp/closed/` and folders that
 * remain in `context/changes/`. The files tracker derives a ticket's status from runs in `context/changes/` only, and `cp close`
 * archives the folder, so a merged ticket is `done` there only through this record (S08 work breakdown 2).
 */
export function mergedTickets(root) {
  const out = new Set();
  const dirs = [];
  const archive = join(G.commonDir(root), "cp", "closed");
  for (const base of [archive, join(root, "context", "changes")]) if (existsSync(base)) for (const n of readdirSync(base)) dirs.push(join(base, n));
  for (const d of dirs) {
    const run = readJsonSafe(join(d, "run.json"));
    if (!run || typeof run.source?.ref !== "string") continue;
    const evs = existsSync(join(d, "events.jsonl")) ? readText(join(d, "events.jsonl")).split("\n") : [];
    if (evs.some((l) => { try { const e = JSON.parse(l); return e.type === "CLOSED" && e.outcome === "merged"; } catch { return false; } })) out.add(run.source.ref);
  }
  return out;
}

function dependencyStatus(tracker, dep, merged = null) {
  let status;
  try { status = tracker.getTicket(dep).status; } catch (e) {
    if (trackerDown(e)) throw e;
    return null;
  }
  return status !== "done" && merged?.has(dep) ? "done" : status;
}

/** Is the ticket in the tracker ready? Returns { st, c, rec, t } where st is ready | not-ready | changed | no-record. */
function evaluate(ctx, tracker, t) {
  const root = ctx.root;
  const rec = readRecord(root, t.ref);
  const c = checkReady(t, { root, ticketExists: (d) => tracker.hasTicket(d), previous: previousFrom(rec) });
  const now = contentHash(t);
  if (!c.ok) return { st: "not-ready", c, rec, now };
  if (!rec) return { st: "no-record", c, rec, now };
  if (rec.record.contentHash !== now) return { st: "changed", c, rec, now, diff: diffCanonical(rec.snapshot ?? "", canonical(t)) };
  return { st: "ready", c, rec, now };
}

/**
 * The intake guard (contracts-v2 §7.1). Passes only when the readiness record matches the ticket as read now, every blocking
 * dependency is done and the pinned documents exist. On pass it freezes the snapshot and moves to `entry`.
 * `opts.approvalFile` is the approval record of a `requirements` decision that just wrote the readiness record.
 */
export function gateIntake(ctx, opts = {}) {
  const r = ctx.run;
  if (r.stage !== "intake") throw reject("out-of-order", `the intake gate runs in stage intake, run is in ${r.stage}`);
  const { settings, tracker } = openTracker(ctx.root);
  const ref = r.source.ref;
  const t = readTicket(ctx, tracker, ref);
  if (t.unavailable) {
    const code = trackerWait(ctx, t.unavailable, t);
    return result("intake", "wait", { code, reasons: [t.unavailable] });
  }
  if (openBlockingQuestions(ctx).length) {
    const q = openBlockingQuestions(ctx)[0];
    ctx.wait("question-open", `blocking question(s) open: ${openBlockingQuestions(ctx).map((x) => x.id).join(", ")}`, `the user answers ${q.id}`, "approver");
    return result("intake", "wait", { code: "question-open" });
  }
  const ev = evaluate(ctx, tracker, t);
  const groom = (why) => {
    ctx.event("GUARD_RESULT", { gate: "IN", result: "wait", code: "grooming-required", reasons: why });
    ctx.wait("grooming-required", why.join("; "), "cp-groom grooms the ticket in this run, then the user confirms it is ready", "approver");
    return result("intake", "wait", { code: "grooming-required", reasons: why });
  };
  if (regroomPending(ctx)) return groom(["the run came back to intake: the ticket must be groomed again"]);
  if (ev.st === "not-ready") return groom(ev.c.errors.map((e) => e.say));
  if (ev.st === "no-record" && !groomedSince(ctx)) return groom(["the ticket has no readiness record yet"]);
  if (ev.st === "no-record" || ev.st === "changed") {
    // The user decides: a requirements decision (readiness, or changed since ready with the diff).
    const code = ev.st === "changed" ? "ready-changed" : "approval-pending";
    ctx.event("GUARD_RESULT", { gate: "IN", result: "wait", code, ticket: ref, contentHash: ev.now });
    ctx.setState({ stage: "requirements-approval" }, ev.st === "changed" ? "the ticket changed since it was marked ready" : "the groomed ticket awaits the readiness decision");
    ctx.wait(code, ev.st === "changed" ? "the ticket changed after it was marked ready; the user decides on the new content" : "the groomed ticket awaits the user's readiness decision", "the user answers the requirements decision", "approver");
    return result("intake", "wait", { code, reasons: [ev.st === "changed" ? "ready-changed" : "readiness decision pending"] });
  }
  // Ready and unchanged. Dependencies, then the documents.
  const unmet = [];
  const merged = mergedTickets(ctx.root);
  for (const dep of t.meta?.dependencies || []) {
    let status;
    try { status = dependencyStatus(tracker, dep, merged); } catch (e) {
      const code = trackerWait(ctx, e.message, { auth: e.code === "tracker-auth", say: e.extra?.say });
      return result("intake", "wait", { code, reasons: [e.message] });
    }
    if (status !== "done") unmet.push(`${dep} (${status ?? "unknown"})`);
  }
  if (unmet.length) {
    ctx.wait("dependency-unmet", `blocking dependencies are not done: ${unmet.join(", ")}`, "every blocking dependency reaches done in the tracker", "operator");
    return result("intake", "wait", { code: "dependency-unmet", reasons: unmet });
  }
  const docs = pinnedDocPaths(ctx.root, t, settings.backlog.unplanned_release);
  if (docs.missing.length) {
    ctx.block("docs-missing", `the product documents the ticket needs are missing: ${docs.missing.join(", ")}`, "the documents exist again (plan them, or restore them), then continue");
    return result("intake", "block", { code: "docs-missing", reasons: docs.missing });
  }
  if (needsRetire(ctx)) {
    ctx.block("retire-required", `the run came back to intake after implementation started (worktree ${r.worktree.path}${r.pr.number ? `, PR #${r.pr.number}` : ""}); the old worktree and branch must be retired before the next snapshot`, "retire the old work area, then continue");
    return result("intake", "block", { code: "retire-required" });
  }
  return freezeSnapshot(ctx, t, ev, docs.paths, opts.approvalFile ?? null, tracker);
}

/** Freeze the snapshot (§7.1): byte copies, handoff.json, pins; then the ticket moves to in-progress and the run to `entry`. */
function freezeSnapshot(ctx, t, ev, docPaths, approvalFile, tracker) {
  const r = ctx.run;
  const snapshot = canonical(t);
  if (ev.rec.snapshot !== null && ev.rec.snapshot !== snapshot) {
    ctx.block("snapshot-tampered", `${readinessPaths(ctx.root, t.ref).relMd} does not match the ticket's canonical rendering`, "re-confirm the ticket as ready, then continue");
    return result("intake", "block", { code: "snapshot-tampered" });
  }
  const k = r.handoffRevision + 1;
  const dirName = k === 1 ? "handoff" : `handoff-r${k}`;
  const hd = join(ctx.dir, dirName);
  const reqHash = revisionHash(snapshot);
  const adopted = [];
  // §8 rule 2: a half that is already applied is adopted; a destination that holds other bytes is ambiguous.
  const place = (dstRel, writeFn, want) => {
    const dst = join(hd, dstRel);
    if (existsSync(dst)) {
      if (fileHash(dst) !== want) throw new CpError("block", "reconcile-ambiguous", `${dirName}/${dstRel} exists with other bytes than the frozen ${want.slice(7, 19)}`);
      adopted.push(`${dirName}/${dstRel}`);
    } else writeFn(dst);
  };
  if (existsSync(hd) && !existsSync(join(hd, "requirements.md")) && !existsSync(join(hd, "handoff.json")) && readdirSync(hd).some((n) => n !== "docs")) {
    throw new CpError("block", "reconcile-ambiguous", `${dirName}/ already exists but run.json does not record it`);
  }
  place("requirements.md", (dst) => atomicWrite(dst, snapshot), reqHash);
  crashPoint("freeze-after-requirements");
  const docs = {};
  for (const p of docPaths) {
    const src = join(ctx.root, p);
    const want = sha(src);
    place(`docs/${p.replace(/^context\//, "")}`, (dst) => copyFile(src, dst), want);
    docs[p] = want;
  }
  crashPoint("freeze-after-docs");
  const recPaths = readinessPaths(ctx.root, t.ref);
  const hj = {
    schemaVersion: 2, changeId: ctx.id, revision: k, dir: dirName,
    requirements: { path: `${dirName}/requirements.md`, sha256: fileHash(join(hd, "requirements.md")) },
    ticket: t.ref, contentHash: ev.now,
    readinessRecord: { path: recPaths.relJson, sha256: sha(recPaths.json) },
    docs, approval: approvalFile ? { path: approvalFile, sha256: fileHash(join(ctx.dir, approvalFile)) } : null,
    dependencies: [...(t.meta?.dependencies || [])], adrs: [], frozenAt: nowIso(),
  };
  ctx.writeJson(`${dirName}/handoff.json`, hj, "requirements-handoff");
  if (adopted.length) ctx.event("RECONCILED", { what: "freeze", adopted });
  r.handoffRevision = k;
  r.pins.requirements = hj.requirements.sha256;
  r.pins.docs = docs;
  r.source.revision = ev.now;
  ctx.event("FROZEN", { dir: dirName, ticket: t.ref, contentHash: ev.now, requirements: hj.requirements.sha256, docs, ...(approvalFile ? { approval: approvalFile } : {}) });
  if (!r.lightRoute && t.meta?.light_candidate === true) {
    r.lightRoute = { status: "candidate", kind: "tweak", reason: "The ticket is marked as a light candidate." };
    ctx.event("LIGHT_ROUTE", { ...r.lightRoute });
  }
  if (k > 1) {
    r.pins.plan = null;
    r.pins.planReview = null;
    ctx.event("INVALIDATED", { what: ["plan", "plan-approval", "reviews", "evidence"], why: `new snapshot ${dirName}` });
  }
  ctx.setState({ stage: "entry", status: "active", currentStep: null }, k === 1 ? "ready ticket; snapshot frozen" : "re-groomed ticket; snapshot frozen again");
  // The ticket is claimed. The run state is durable now, so the status sync runs and never blocks the run (S07).
  syncStatus(ctx, "started");
  return result("intake", "pass", { evidence: [hj.requirements], reasons: [`snapshot frozen as ${dirName}/`], next: "advance" });
}

// ---------------------------------------------------------------- the requirements decision

/** The facts the `requirements` decision shows: the revision (content hash), the diff against the snapshot, the canonical text. */
export function requirementsFacts(ctx) {
  const r = ctx.run;
  let t;
  try { t = readTicket(ctx, openTracker(ctx.root).tracker, r.source.ref); } catch { return null; }
  if (!t || t.unavailable) return null;
  const now = contentHash(t);
  const rec = readRecord(ctx.root, t.ref);
  const changed = Boolean(rec && rec.record.contentHash !== now);
  const key = refKey(t.ref);
  const c = checkReady(t, { root: ctx.root, ticketExists: () => true, previous: previousFrom(rec) });
  return {
    ref: t.ref, key, contentHash: now, canonical: canonical(t), reapproval: changed,
    diff: changed ? diffCanonical(rec.snapshot ?? "", canonical(t)) : null,
    refs: [{ path: `readiness/${key}.md`, sha256: now }],
    stale: c.ok ? null : `the ticket no longer passes the readiness check (${c.errors.map((e) => e.say).join(" ")})`,
  };
}

/** Record an approval file and its event. */
export function recordApproval(ctx, { subject, decision, refs, note = null, extra = {}, relay = null }) {
  const seq = ctx.approvals().length + 1;
  const file = `approvals/${String(seq).padStart(3, "0")}-${subject}${extra._suffix ? `-${extra._suffix}` : ""}.json`;
  const { _suffix, ...fields } = extra;
  const rec = { schemaVersion: 1, changeId: ctx.id, seq, subject, decision, refs, note: note ? String(note) : null, at: nowIso(), source: relay ? "cp decide" : "cp approve", stage: ctx.run.stage, ...fields, ...(relay ? { relay } : {}) };
  ctx.writeJson(file, rec, "approval");
  ctx.event("APPROVAL_RECORDED", { file, subject, decision, refs, sha256: fileHash(join(ctx.dir, file)), ...(relay ? { relay } : {}) });
  return { file, rec };
}

/** The user's answer to the `requirements` decision (cp approve requirements / cp decide). */
export function approveRequirements(ctx, opts) {
  const r = ctx.run;
  if (r.stage !== "requirements-approval") throw reject("out-of-order", `a requirements decision is accepted in stage requirements-approval; the run is in ${r.stage}`);
  const decision = opts.reject ? "rejected" : "approved";
  const f = requirementsFacts(ctx);
  if (!f) throw reject("tracker-unavailable", "the ticket cannot be read from the tracker right now");
  if (decision === "approved" && f.stale) throw reject("not-ready", f.stale, { say: "The ticket does not pass the readiness check any more. It has to be groomed again." });
  const relay = opts._relay || null;
  const { file } = recordApproval(ctx, { subject: "requirements", decision, refs: f.refs, note: opts.note, relay });
  crashPoint("intake-after-approval-record");
  if (decision === "rejected") return rejectRequirements(ctx, file, opts.note);
  return completeApproval(ctx, file, f.contentHash);
}

/** Write the readiness record (the same code path as `cp ticket ready`), freeze, and continue to entry. */
function completeApproval(ctx, file, hash) {
  const { tracker } = openTracker(ctx.root);
  readyOne(ctx.root, tracker, ctx.run.source.ref, hash, [], { source: "cp decide", relay: "conversation" });
  crashPoint("intake-after-readiness");
  ctx.setState({ stage: "intake", status: "active" }, "the user confirmed the ticket as ready");
  return gateIntake(ctx, { approvalFile: file });
}

function rejectRequirements(ctx, file, note) {
  ctx.event("INTAKE_REJECTED", { approval: file, note: note ? String(note) : null });
  ctx.setState({ stage: "intake", status: "active" }, "requirements rejected");
  ctx.wait("grooming-required", `the user rejected the ticket${note ? `: ${String(note).slice(0, 200)}` : ""}`, "cp-groom grooms the ticket again in this run, then the user confirms it is ready", "approver");
  return result("requirements", "return", { code: "rejected", reasons: ["the ticket goes back to grooming"], next: "advance" });
}

/** `cp resume`: a requirements approval that was recorded but never frozen is completed against the ticket as it is now. */
export function reconcileIntake(ctx) {
  const r = ctx.run;
  if (!["requirements-approval", "intake"].includes(r.stage)) return null;
  const last = ctx.approvals().filter((a) => a.subject === "requirements").pop();
  if (!last) return null;
  const evs = ctx.events();
  const iRec = lastIndex(evs, (e) => e.type === "APPROVAL_RECORDED" && e.file === last.file);
  if (iRec < 0 || evs.some((e, i) => i > iRec && ["FROZEN", "INTAKE_REJECTED"].includes(e.type))) return null;
  if (last.decision === "rejected") { ctx.event("RECONCILED", { what: "approval", adopted: last.file }); return rejectRequirements(ctx, last.file, last.note); }
  const hash = last.refs[0]?.sha256;
  const { tracker } = openTracker(ctx.root);
  const t = readTicket(ctx, tracker, r.source.ref);
  if (!t || t.unavailable || contentHash(t) !== hash) {
    // The ticket changed after the user decided: the decision is not carried over.
    ctx.event("RECONCILED", { what: "approval", dropped: last.file, why: "the ticket changed after the decision" });
    return null;
  }
  ctx.event("RECONCILED", { what: "approval", adopted: last.file });
  return completeApproval(ctx, last.file, hash);
}

/** The frozen handoff.json of the current snapshot, or null. */
export function frozenHandoff(ctx) {
  if (ctx.run.handoffRevision < 1) return null;
  const p = join(ctx.dir, ctx.handoffDirName(), "handoff.json");
  return existsSync(p) ? readJsonSafe(p) : null;
}

/** Has the ticket in the tracker changed since the snapshot was frozen? A tracker that cannot be reached counts as unchanged. */
export function ticketChangedSinceFreeze(ctx) {
  const r = ctx.run;
  if (!r.source.revision) return false;
  try {
    const t = readTicket(ctx, openTracker(ctx.root).tracker, r.source.ref);
    return Boolean(t && !t.unavailable && contentHash(t) !== r.source.revision);
  } catch { return false; }
}

/**
 * The ticket changed after the snapshot was frozen (and before implementation started): the run goes back to the intake gate, which
 * shows the user a `requirements` decision with the diff. The plan and its approval no longer match the snapshot, so they are cleared.
 */
export function reopenIntake(ctx, why) {
  const r = ctx.run;
  r.pins.plan = null;
  r.pins.planReview = null;
  r.repair = null;
  ctx.event("INVALIDATED", { what: ["plan", "plan-approval", "reviews"], why, keptAsHistory: ctx.handoffDirName(), nextFreeze: `handoff-r${r.handoffRevision + 1}` });
  ctx.event("TICKET_CHANGED", { ticket: r.source.ref, why });
  ctx.setState({ stage: "intake", status: "active", currentStep: null }, why);
  return result("intake", "return", { code: "ticket-changed", reasons: [why], next: "advance" });
}

// ---------------------------------------------------------------- return to intake (§6.1)

/** The ticket must be groomed again (a product gap from planning, or a doc change that cannot be done within the documents). */
export function returnToIntake(ctx, why) {
  if (onLightRoute(ctx)) return fallBackToFull(ctx, why);
  let lerr;
  try { lerr = validateLedger(ctx.ledger()); } catch (e) { lerr = [e.message]; }
  if (lerr.length) {
    ctx.block("ledger-invalid", `questions.json is invalid, so the product gap could not be recorded as a question: ${lerr.join("; ")}`, "repair questions.json by hand, then continue");
    return result("I2", "block", { code: "ledger-invalid", reasons: lerr });
  }
  ctx.run.pins.plan = null;
  ctx.run.pins.planReview = null;
  ctx.run.repair = null;
  const gapQuestion = recordGapQuestion(ctx, why);
  // §6.1: the frozen snapshot, plan, approvals, reviews and evidence stay on disk as history and stop satisfying gates.
  ctx.event("INVALIDATED", { what: ["requirements-approval", "snapshot", "plan", "plan-approval", "reviews", "evidence"], why, keptAsHistory: ctx.handoffDirName(), nextFreeze: `handoff-r${ctx.run.handoffRevision + 1}`, ...(gapQuestion ? { question: gapQuestion } : {}) });
  ctx.event("RETURNED_TO_INTAKE", { why, ...(gapQuestion ? { question: gapQuestion } : {}) });
  ctx.setState({ stage: "intake", status: "active", currentStep: null }, why);
  return result("I2", "return", { code: "return-to-intake", reasons: [why], next: "advance" });
}

/** §6.1: implementation started (a checkpoint or a publication) and the run is back at intake or at the entry gate with a newer snapshot to come. */
export function needsRetire(ctx) {
  const r = ctx.run;
  if (r.handoffRevision < 1 || !r.worktree.path) return false;
  if (!["intake", "requirements-approval", "entry"].includes(r.stage)) return false;
  return Boolean(r.worktree.lastCheckpoint || r.pr.number || r.pr.headSha);
}

// ---------------------------------------------------------------- I1 entry

export function gateEntry(ctx) {
  if (ctx.run.stage !== "entry") throw reject("out-of-order", `entry gate runs in stage entry, run is in ${ctx.run.stage}`);
  // The worktree of a retired-or-not run that holds checkpoints is no longer ambiguous: retiring it is a recorded operator action.
  if (needsRetire(ctx)) {
    ctx.block("retire-required", `the run came back through intake after implementation started (worktree ${ctx.run.worktree.path}${ctx.run.pr.number ? `, PR #${ctx.run.pr.number}` : ""}); the old worktree and branch must be retired before a new one is created`, `cp retire ${ctx.id} --reason "<why>", then cp gate ${ctx.id} entry`);
    return result("entry", "block", { code: "retire-required", next: ctx.run.blocker.clearedBy });
  }
  if (onLightRoute(ctx) && greenfieldState(ctx).active) return fallBackToFull(ctx, "greenfield onboarding requires the full route");
  const v = loadProfile(ctx, { requirePinned: false });
  // onboarding-required has a route: cp-onboard (existing repository), the greenfield route, or re-onboarding after profile drift.
  const ob = entryOnboardingBlock(ctx, v);
  if (ob) {
    ctx.block("onboarding-required", ob.detail, ob.clearedBy);
    return result("entry", "block", { code: "onboarding-required", reasons: ob.reasons, next: ob.clearedBy });
  }
  const p = v.profile;
  // Handoff still intact? An invalid snapshot returns the run to intake (contracts-v2 §5 row I1).
  const hd = ctx.handoffDirName();
  const hjPath = join(ctx.dir, hd, "handoff.json");
  const hErr = [];
  if (!existsSync(hjPath)) hErr.push(`${hd}/handoff.json missing`);
  else {
    const hj = JSON.parse(readText(hjPath));
    hErr.push(...validate("requirements-handoff", hj));
    if (!hErr.length) {
      if (!existsSync(join(ctx.dir, hj.requirements.path)) || fileHash(join(ctx.dir, hj.requirements.path)) !== hj.requirements.sha256) hErr.push(`${hj.requirements.path} does not match its frozen hash`);
      if (hj.requirements.sha256 !== ctx.run.pins.requirements) hErr.push("frozen requirements do not match the run pin");
      for (const [path, hash] of Object.entries(hj.docs)) {
        const copy = join(ctx.dir, hd, "docs", path.replace(/^context\//, ""));
        if (!existsSync(copy) || fileHash(copy) !== hash) hErr.push(`${hd}/docs/${path.replace(/^context\//, "")} does not match its frozen hash`);
      }
    }
  }
  if (hErr.length) {
    ctx.event("GUARD_RESULT", { gate: "I1", result: "return", code: "handoff-invalid", reasons: hErr });
    ctx.event("RETURNED_TO_INTAKE", { why: "the snapshot is invalid" });
    ctx.setState({ stage: "intake", status: "active" }, "snapshot invalid");
    return result("entry", "return", { code: "handoff-invalid", reasons: hErr, next: "advance" });
  }
  const cmd = p.capabilities.full_check.command;
  const tool = cmd.trim().split(/\s+/)[0];
  try {
    execFileSync("sh", ["-c", `command -v ${JSON.stringify(tool).slice(1, -1)}`], { cwd: ctx.root, stdio: "ignore" });
  } catch {
    ctx.block("onboarding-required", `full_check tool "${tool}" is not available`, `install it or fix capabilities.full_check, then cp resume ${ctx.id} --clear`);
    return result("entry", "block", { code: "onboarding-required" });
  }
  const base = p.repository.base_branch;
  const baseSha = G.revParse(ctx.root, `refs/heads/${base}`) || G.revParse(ctx.root, `refs/remotes/${p.repository.remote}/${base}`);
  if (!baseSha) {
    ctx.block("onboarding-required", `base branch ${base} does not resolve`, `create or fetch ${base}, then cp resume ${ctx.id} --clear`);
    return result("entry", "block", { code: "onboarding-required" });
  }
  // A verified baseline binds the worktree to its commit, not to whatever the base branch holds now.
  const bl = lastBaseline(ctx);
  if (bl && baseSha !== bl.sha) {
    ctx.block("reconcile-ambiguous", `${base} is at ${baseSha.slice(0, 7)}, but the verified baseline is ${bl.sha.slice(0, 7)}: commits landed after the baseline was verified`, `restore ${base} to ${bl.sha.slice(0, 7)}, or re-verify the new tip: cp resume ${ctx.id} --clear, then cp start ${ctx.id} onboard (cp-onboard), cp gate ${ctx.id} onboard (the runner's full_check passing records a new baseline at HEAD when HEAD descends from the old one), then cp gate ${ctx.id} entry`);
    return result("entry", "block", { code: "reconcile-ambiguous" });
  }
  // The pinned documents must be the ones the worktree will hold: committed on the base branch, byte for byte.
  const drifted = Object.entries(ctx.run.pins.docs || {}).filter(([path, hash]) => {
    const committed = G.git(ctx.root, ["show", `${baseSha}:${path}`], { allowFail: true, raw: true });
    return committed === null || revisionHash(committed) !== hash;
  }).map(([path]) => path);
  if (drifted.length) {
    ctx.block("docs-uncommitted", `the pinned documents differ on the base branch from the copies frozen at intake: ${drifted.join(", ")}`, "commit the documents on the base branch (or restore them), then continue");
    return result("entry", "block", { code: "docs-uncommitted", reasons: drifted });
  }
  const wtRoot = resolveWorktreeRoot(ctx, p);
  const wt = join(wtRoot, ctx.id);
  const branch = `${p.publication.branch_prefix}${ctx.id}`;
  if (existsSync(wt)) {
    let head = G.headSha(wt);
    const br = G.git(wt, ["rev-parse", "--abbrev-ref", "HEAD"]);
    // The run came back through intake before any implementation: the work area holds nothing of the run, so it follows the base
    // branch (the ready commit of the re-groomed ticket moved it). Anything else is ambiguous and stays for the operator.
    if (br === branch && head !== baseSha && G.isClean(wt) && !ctx.run.worktree.lastCheckpoint && !ctx.run.pr.number && G.isAncestor(ctx.root, head, baseSha)) {
      G.git(wt, ["reset", "--hard", baseSha]);
      ctx.event("RECONCILED", { what: "work area", moved: { from: head, to: baseSha } });
      head = baseSha;
    }
    if (br !== branch || head !== baseSha || !G.isClean(wt)) {
      ctx.block("reconcile-ambiguous", `worktree ${wt} exists on ${br} at ${head.slice(0, 7)}`, "inspect and remove the stale worktree, then cp resume --clear", [{ worktree: wt, branch: br, head }]);
      return result("entry", "block", { code: "reconcile-ambiguous" });
    }
  } else {
    if (G.revParse(ctx.root, `refs/heads/${branch}`)) {
      ctx.block("reconcile-ambiguous", `branch ${branch} already exists without a recorded worktree`, "inspect and delete the branch, then cp resume --clear");
      return result("entry", "block", { code: "reconcile-ambiguous" });
    }
    mkdirp(wtRoot);
    G.worktreeAdd(ctx.root, wt, branch, baseSha);
  }
  Object.assign(ctx.run.repository, { profileHash: v.hash, baseBranch: base, baseSha });
  ctx.run.repository.id = p.repository.id;
  Object.assign(ctx.run.worktree, { path: wt, branch, lastCheckpoint: null });
  ctx.event("GUARD_RESULT", { gate: "I1", result: "pass", profileHash: v.hash, baseSha, worktree: wt });
  ctx.setState({ stage: "planning", status: "active" }, "profile and baseline valid");
  return result("entry", "pass", { evidence: [{ path: PROFILE_PATH, sha256: v.hash }], next: "advance" });
}

// ---------------------------------------------------------------- cp answer

/** Record the user's answer to a ledger question (the agent relays it through `cp decide`). */
export function cmdAnswer(ctx, qid, opts) {
  if (!qid || !opts.answer) throw new CpError("usage", "usage", 'cp answer <change-id> <Q-n> --answer "…"');
  const open = ctx.openAttempt("skill");
  if (open?.skill === "cp-research") throw reject("research-attempt-open", `${open.id} is open: the ledger may only grow during a research attempt; finish or abandon the research attempt first`);
  const l = ctx.ledger();
  const q = l.questions.find((x) => x.id === qid);
  if (!q) throw reject("no-question", `${qid} is not in the ledger`);
  if (q.status !== "open") throw reject("not-open", `${qid} is ${q.status}`);
  const relay = opts._relay || null;
  Object.assign(q, { answer: opts.answer, resolvedAt: nowIso(), status: "resolved", ...(relay ? { relay } : {}) });
  const errs = validateLedger(l);
  if (errs.length) throw reject("ledger-invalid", errs.join("; "));
  ctx.saveLedger(l);
  ctx.event("ANSWER_RECORDED", { question: qid, ...(relay ? { relay } : {}) });
  const waiting = ctx.run.status === "waiting" && ctx.run.blocker?.code === "question-open";
  const blocking = l.questions.find((x) => x.status === "open" && x.blocking);
  if (waiting && !blocking) ctx.setState({ status: "active" }, "blocking questions answered");
  return result("answer", "pass", { reasons: [`${qid} resolved`], next: "advance" });
}
