// Stages new → baseline → shaping → requirements → requirements-approval → entry.
import { existsSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { CpError, reject, readText, fileHash, copyFile, atomicWrite, nowIso, today, mkdirp, crashPoint, revisionHash } from "../util.mjs";
import { RunCtx, newRunObject, assertEnabled, assertId } from "../state.mjs";
import { parseFrontmatter } from "../markdown.mjs";
import { parseRoadmap, resolveSlice, sliceDependencies, roadmapChangedBeyondStatus, movedStatuses, statusRank } from "../roadmap.mjs";
import { validateTicket, validateLedger, validateProfileText, validatePrdText, validatePrdChangeText } from "../validators.mjs";
import { validate } from "../schema.mjs";
import * as G from "../git.mjs";
import { entryOnboardingBlock, greenfieldState, lastBaseline } from "./onboard.mjs";
import { onLightRoute, fallBackToFull, lightTicketFallback, prepareLightRequirements } from "./light.mjs";
import { result, loadProfile, PROFILE_PATH, resolveWorktreeRoot, revisionOf } from "./common.mjs";

/** Route revision marker: cp-shape and cp-ticket refuse a vendored runner older than this. */
export const SHAPE_ROUTE_REV = 5;
/** Route revision marker: cp-prd refuses a vendored runner older than this. */
export const PRD_ROUTE_REV = 5;
/** Route revision marker: cp-roadmap and cp-ticket refuse a vendored runner older than this. */
export const ROADMAP_ROUTE_REV = 7;
/** The latest D2 (shape gate) pass event, or null. */
export function latestD2(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type === "GUARD_RESULT" && e.gate === "D2" && e.result === "pass" && e.notes) return e;
  }
  return null;
}
/** The one rule both skills use. `prd_revision: null` is valid only for idea notes whose latest D2 pass ran at
 *  the baseline, before the D1 pin. A re-shape after D1 produces a later D2 without that stage, so it must carry the pin. */
export function nullPinAllowed(events, entry, prdRevision) {
  return entry === "idea" && prdRevision === null && latestD2(events)?.stage === "baseline";
}

export const PRD_PATH = "context/foundation/prd.md";

// ---------------------------------------------------------------- PRD events and approval state

/** Every PRD hash this run has known as its PRD: D1 passes and cp-prd revisions (including the revision's predecessor).
 *  Shape notes written against any of them were written against this run's PRD lineage. */
export function knownPrdHashes(events) {
  const out = new Set();
  for (const e of events) {
    if (e.type === "GUARD_RESULT" && e.gate === "D1" && e.prd?.sha256) out.add(e.prd.sha256);
    if (e.type === "PRD_WRITTEN") { if (e.prd?.sha256) out.add(e.prd.sha256); if (e.from) out.add(e.from); }
  }
  return out;
}
/** The PRD revision cp-prd made in response to these exact shape notes (change mode), or null. */
export function prdChangeFor(events, notesSha) {
  let superseded = false;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    // A pair rejection after the revision rolled the PRD pin back to the revision's predecessor, so it no longer answers to the notes.
    if (e.type === "GUARD_RESULT" && e.gate === "D4" && e.pairRejected) superseded = true;
    if (e.type === "PRD_WRITTEN" && e.mode === "change" && e.notes?.sha256 === notesSha) return superseded ? null : e;
  }
  return null;
}
/** cp-ticket stopped with prd-change-required and no PRD revision was accepted since.
 *  The pending state also ends when a human legitimately decides no PRD change is needed: cp-prd handed off `no-prd-change`,
 *  a later shape gate (D2) accepted re-shaped notes (cp-ticket then reads their verdict afresh and stops again if it is still a change),
 *  or the pair was rejected and the pre-change PRD bytes were restored. */
export function prdChangePending(ctx) {
  if (ctx.run.stage !== "requirements") return false;
  const evs = ctx.events();
  let iBlock = -1, iWrite = -1, iEnd = -1, pairRej = false;
  evs.forEach((e, i) => {
    if (e.type === "GUARD_RESULT" && e.gate === "D4" && e.code === "prd-change-required") { iBlock = i; pairRej = Boolean(e.pairRejected); }
    if (e.type === "PRD_WRITTEN" && e.mode === "change") iWrite = i;
    if (e.type === "GUARD_RESULT" && ((e.gate === "D4-prd" && e.code === "no-prd-change") || (e.gate === "D2" && e.result === "pass"))) iEnd = i;
  });
  if (iBlock <= iWrite || iBlock < iEnd) return false;
  const pp = join(ctx.root, PRD_PATH);
  if (pairRej && existsSync(pp) && fileHash(pp) === ctx.run.pins.prd) return false;
  return true;
}
/** The shape notes were edited since the shape gate accepted them (so cp-ticket will route the run back to cp-shape). */
export function notesEditedSinceD2(ctx) {
  const d2 = latestD2(ctx.events());
  const p = join(ctx.dir, "discovery", "shape-notes.md");
  return Boolean(d2 && existsSync(p) && fileHash(p) !== d2.notes.sha256);
}
/** Has any cp-prd attempt finished in this run? */
function prdAttemptSeen(ctx) {
  return ctx.events().some((e) => e.type === "ATTEMPT_FINISHED" && String(e.attempt).startsWith("prd-"));
}

/** D1 approval state of the PRD on disk (contract decision on baseline approval).
 *  - `record`: a `cp approve <id> prd` approval cites the exact PRD hash.
 *  - `status`: a PRD lineage the harness has never written with frontmatter status reviewed|locked (docs/contracts.md §4.3).
 *  - `awaiting`: a PRD cp-prd wrote (its hash is a recorded PRD_WRITTEN) and no approval record cites it yet.
 *  - `unapproved`: anything else (no approval, status draft or missing). */
export function prdApprovalState(ctx) {
  const p = join(ctx.root, PRD_PATH);
  if (!existsSync(p)) return { state: "missing", approved: false };
  const hash = fileHash(p);
  const fm = parseFrontmatter(readText(p));
  const status = fm.data?.status ?? null;
  // An approval record that cites exactly these bytes counts, wherever the repository keeps it: this change, any other
  // change's approvals, or a frozen handoff*/prd.md with that hash together with the approval it was frozen under.
  const rec = approvalFor(ctx, hash);
  if (rec) return { state: "record", approved: true, hash, status, record: rec };
  const evs = ctx.events();
  const accepted = evs.some((e) => e.type === "PRD_WRITTEN" && e.prd?.sha256 === hash);
  const touched = accepted || evs.some((e) => e.type === "GUARD_RESULT" && e.gate === "prd-write" && e.result === "seen" && e.prd?.sha256 === hash);
  // Decision G1 (status reviewed|locked) is for a lineage the harness never wrote. Once this run or any change in the repository
  // holds a cp-prd write of the PRD, a status edit never approves (it was a one-byte bypass); only a record does.
  if (!harnessWroteLineage(ctx) && ["reviewed", "locked"].includes(status)) return { state: "status", approved: true, hash, status };
  return { state: accepted ? "awaiting" : touched ? "unaccepted-write" : "unapproved", approved: false, hash, status };
}

function changeDirs(ctx) {
  const d = join(ctx.root, "context", "changes");
  return existsSync(d) ? readdirSync(d).map((n) => join(d, n)).filter((x) => existsSync(join(x, "run.json"))) : [];
}
const readJsonSafe = (f) => { try { return JSON.parse(readText(f)); } catch { return null; } };
/** An approval (subject prd or requirements, approved) citing the PRD hash, in any change's approvals/ or behind a frozen handoff*\/prd.md. */
function approvalFor(ctx, hash) {
  const cites = (a) => a && ["prd", "requirements"].includes(a.subject) && a.decision === "approved" && Array.isArray(a.refs) && a.refs.some((r) => r.path === PRD_PATH && r.sha256 === hash);
  for (const dir of changeDirs(ctx)) {
    const name = dir.split("/").pop();
    // A record counts only inside a genuine change folder: a schema-valid run.json for that very change, and an
    // APPROVAL_RECORDED event (written by `cp approve`) naming the file. A hand-made JSON file does not approve anything.
    const run = readJsonSafe(join(dir, "run.json"));
    if (!run || run.changeId !== name || validate("run", run).length) continue;
    const ad = join(dir, "approvals");
    const ev = join(dir, "events.jsonl");
    if (!existsSync(ad) || !existsSync(ev)) continue;
    const recorded = new Set(readText(ev).split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e && e.type === "APPROVAL_RECORDED").map((e) => e.file));
    for (const f of readdirSync(ad).filter((x) => x.endsWith(".json")).sort()) {
      if (recorded.has(`approvals/${f}`) && cites(readJsonSafe(join(ad, f)))) return `${name}/approvals/${f}`;
    }
  }
  return null;
}
/** Has this run, or any change in the repository, a cp-prd write of the PRD? */
export function harnessWroteLineage(ctx) {
  for (const dir of changeDirs(ctx)) {
    const ev = join(dir, "events.jsonl");
    if (existsSync(ev) && /"type":"PRD_WRITTEN"|"gate":"prd-write","result":"seen"/.test(readText(ev))) return true;
  }
  return false;
}

/** The run title is one line of at most 120 characters with no Markdown control characters.
 *  Sanitized here, in the one place a title enters run.json and change.md. Skills still treat it as untrusted. */
/** Control characters: C0, DEL, NEL, line and paragraph separators, and Unicode format characters. Shared by the title sanitizer and `cp answer --by`. */
export const CONTROL_CHARS = /[\u0000-\u001f\u007f\u0085\u2028\u2029\p{Cf}]/u;
export function sanitizeTitle(raw, fallback) {
  const t = String(raw ?? "").replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, " ").replace(/[\p{Cf}`*_~#>|\[\]<>\\]/gu, "").replace(/\s+/g, " ").trim().slice(0, 120).trim();
  return t || fallback;
}
export const ROADMAP_PATH = "context/foundation/roadmap.md";

// ---------------------------------------------------------------- The slice the run selected (D3)

/** The slice cp-roadmap selected and the roadmap revision it selected it in, or null. A later return to sequencing (cp-ticket
 *  `needs-sequencing`, a planning `roadmap-change`, a cp-roadmap `slice-undefined`) cancels it until cp-roadmap selects again. */
export function latestSelection(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type === "SLICE_SELECTED") return { milestone: e.milestone, slice: e.slice, roadmap: e.roadmap, version: e.version ?? null };
    if (e.type === "GUARD_RESULT" && e.gate === "D3" && e.result === "return" && e.code !== "roadmap-invalid") return null; // a returned draft does not cancel the selection
  }
  return null;
}

// ---------------------------------------------------------------- cp new

export function cmdNew(root, id, opts) {
  assertId(id);
  assertEnabled(root, id);
  const src = opts.source;
  if (!src || !/^(ticket|spec|idea):.+/.test(src)) throw new CpError("usage", "usage", "cp new <change-id> --source <ticket|spec|idea>:<ref> [--title T] [--repo owner/repo]");
  const [kind, ...rest] = src.split(":");
  const ref = rest.join(":");
  let repoId = opts.repo || null;
  if (!repoId && existsSync(join(root, PROFILE_PATH))) {
    repoId = validateProfileText(readText(join(root, PROFILE_PATH))).profile?.repository?.id || null;
  }
  if (!repoId) throw new CpError("usage", "usage", "no repository id: pass --repo owner/repo or add .cp/repository-profile.yaml");
  let revision = null;
  if (kind === "spec" && existsSync(join(root, ref))) revision = fileHash(join(root, ref));
  if (opts["source-revision"]) revision = opts["source-revision"];

  const ctx = new RunCtx(root, id);
  if (ctx.exists()) {
    ctx.load();
    const r = ctx.run;
    // Resume resolves the same ID instead of failing on a collision (§2 cp-new).
    if (r.repository.id !== repoId || r.source.kind !== kind || r.source.ref !== ref) {
      throw reject("id-collision", `change "${id}" already exists for ${r.source.kind}:${r.source.ref} in ${r.repository.id}`);
    }
    ctx.event("RUN_RESOLVED", { source: r.source });
    return result("new", "pass", { code: "resolved", reasons: [`resolved existing run at stage ${r.stage}`], next: `cp status ${id}` });
  }
  const title = sanitizeTitle(opts.title || ref, id);
  mkdirp(ctx.dir);
  const cm = join(ctx.dir, "change.md");
  if (existsSync(cm)) {
    const fm = parseFrontmatter(readText(cm));
    if (fm.data && fm.data.change_id && fm.data.change_id !== id) throw reject("change-md-mismatch", `change.md names change_id ${fm.data.change_id}`);
  } else {
    atomicWrite(cm, `---\nchange_id: ${id}\ntitle: ${JSON.stringify(title)}\nstatus: new\ncreated: ${today()}\nupdated: ${today()}\narchived_at: null\n---\n\n## Notes\n\nSource: ${kind} ${sanitizeTitle(ref, "(see run.json)")}\n`);
  }
  ctx.saveLedger({ schemaVersion: 1, changeId: id, questions: [] });
  ctx.run = newRunObject({ id, title, source: { kind, ref, revision }, repoId });
  ctx.save();
  ctx.event("RUN_CREATED", { source: ctx.run.source, repository: repoId, workflowVersion: "cp-workflow@1", runner: ctx.run.runner });
  ctx.setState({ stage: "baseline" }, "change created");
  return result("new", "pass", { reasons: [`created context/changes/${id}/`], next: `cp gate ${id} baseline` });
}

// ---------------------------------------------------------------- D1 baseline

/** D1. A PRD written by cp-prd is approved by a recorded `cp approve <id> prd` that cites its exact hash. A PRD
 *  the harness did not write follows the imported baseline rule in docs/contracts.md §4.3. */
export function gateBaseline(ctx, { afterShape = false } = {}) {
  if (ctx.run.stage !== "baseline") throw reject("out-of-order", `baseline gate runs in stage baseline, run is in ${ctx.run.stage}`);
  const open = ctx.openAttempt("skill");
  if (open && open.skill === "cp-prd") throw reject("attempt-open", `cp-prd attempt ${open.id} is unfinished; the PRD it writes is gated by cp gate ${ctx.id} prd, not by the baseline gate`, { next: `cp gate ${ctx.id} prd` });
  const p = join(ctx.root, PRD_PATH);
  const st = prdApprovalState(ctx);
  if (st.state === "missing") {
    // An idea is shaped first and then written up; a ticket or spec goes straight to cp-prd (brownfield).
    // Once the harness wrote the PRD's lineage a status edit never approves; a hand-written PRD is approved by a record.
    const manual = harnessWroteLineage(ctx)
      ? `write ${PRD_PATH} by hand with status: draft, then cp gate ${ctx.id} baseline and cp approve ${ctx.id} prd`
      : `write ${PRD_PATH} by hand with status reviewed or locked, then cp gate ${ctx.id} baseline`;
    const shaped = latestD2(ctx.events())?.stage === "baseline";
    const clearedBy = ctx.run.source.kind === "idea"
      ? (afterShape || shaped ? `cp start ${ctx.id} prd (cp-prd writes ${PRD_PATH} from discovery/shape-notes.md), or ${manual}` : `cp start ${ctx.id} shape (then cp start ${ctx.id} prd), or ${manual}`)
      : `cp start ${ctx.id} prd (cp-prd builds ${PRD_PATH} from repository docs, an optional PM export under context/pm-export/ and a gap questionnaire), or ${manual}`;
    ctx.wait("prd-missing", `${PRD_PATH} does not exist`, clearedBy, "operator");
    return result("baseline", "wait", { code: "prd-missing", next: ctx.run.blocker.clearedBy });
  }
  const fm = parseFrontmatter(readText(p));
  if (!st.approved) {
    if (st.state === "unaccepted-write") {
      ctx.wait("prd-not-approved", `the PRD on disk was left by a cp-prd attempt that the prd gate did not accept (status "${st.status ?? "missing"}"); its own status line never approves it`, `cp approve ${ctx.id} prd (the approver accepts exactly the bytes on disk, which must pass the PRD schema check), or cp start ${ctx.id} prd to have cp-prd write it again`, "approver");
    } else if (st.state === "awaiting") {
      ctx.wait("prd-not-approved", `the PRD that cp-prd wrote (version ${fm.data?.version ?? "?"}, ${st.hash.slice(7, 19)}) awaits a human approver`, `cp approve ${ctx.id} prd --approver "<name>" (or --reject --note "…" and cp start ${ctx.id} prd to revise it)`, "approver");
    } else {
      const lineage = harnessWroteLineage(ctx);
      ctx.wait("prd-not-approved", `PRD status is "${st.status ?? "missing"}" and no approval record cites these exact bytes${lineage ? "; the harness has written this PRD's lineage, so a status edit never approves it" : ""}`, lineage ? `cp approve ${ctx.id} prd (the approver accepts exactly the bytes on disk; an edit after the gate is recorded as edited), or cp start ${ctx.id} prd to have cp-prd revise it` : `a human sets status: reviewed|locked in ${PRD_PATH}, then cp gate ${ctx.id} baseline; or cp start ${ctx.id} prd to have cp-prd write it and cp approve ${ctx.id} prd`, "approver");
    }
    return result("baseline", "wait", { code: "prd-not-approved", next: ctx.run.blocker.clearedBy });
  }
  ctx.run.pins.prd = st.hash;
  ctx.event("GUARD_RESULT", { gate: "D1", result: "pass", approval: st.state, ...(st.record ? { record: st.record } : {}), prd: { path: PRD_PATH, sha256: ctx.run.pins.prd, version: fm.data?.version ?? null, status: st.status, contextType: fm.data?.context_type ?? null, historyVersions: historyVersionsOf(fm.data) } });
  ctx.setState({ stage: "shaping", status: "active" }, "approved PRD revision exists");
  // A blocking question still open when D1 passes means shaping waits for its answerer.
  const openQs = openBlockingQuestions(ctx);
  if (openQs.length) {
    const then = `cp start ${ctx.id} ${shapingStep(ctx)}`;
    ctx.wait("question-open", `blocking question(s) open: ${openQs.map((q) => q.id).join(", ")}`, `cp answer ${ctx.id} ${openQs[0].id} --answer "…" --by "<name>", then ${then}`, "approver");
    return result("baseline", "wait", { code: "question-open", evidence: [{ path: PRD_PATH, sha256: ctx.run.pins.prd }], next: ctx.run.blocker.clearedBy });
  }
  return result("baseline", "pass", { evidence: [{ path: PRD_PATH, sha256: ctx.run.pins.prd }], next: `cp start ${ctx.id} ${shapingStep(ctx)}` });
}

/** Is there an approved PRD on disk (a `cp approve prd` record on its hash, or decision G1 for a hand-written one)? */
export function prdApproved(ctx) {
  return prdApprovalState(ctx).approved;
}

// ---------------------------------------------------------------- D2/D4 ticket gate routing

export function openBlockingQuestions(ctx) {
  return ctx.ledger().questions.filter((q) => q.status === "open" && q.blocking);
}

/** Every runner status sync recorded anywhere in the repository: this run, other changes, and archived (closed) runs. */
export function recordedSyncs(ctx) {
  const out = [];
  const read = (f) => { try { for (const l of readText(f).split("\n")) if (l.includes("ROADMAP_STATUS_SYNCED")) { const e = JSON.parse(l); if (e.type === "ROADMAP_STATUS_SYNCED") out.push({ ...e, change: e.changeId }); } } catch { /* unreadable log: no sync is credited */ } };
  // A sync counts only from a genuine change folder (a schema-valid run.json for that very change) or from the archive of closed runs.
  const genuine = (d) => { const run = readJsonSafe(join(d, "run.json")); return Boolean(run && run.changeId === d.split("/").pop() && validate("run", run).length === 0); };
  const dirs = [];
  const cd = join(ctx.root, "context", "changes");
  if (existsSync(cd)) for (const n of readdirSync(cd)) if (genuine(join(cd, n))) dirs.push(join(cd, n));
  try { const ar = join(G.commonDir(ctx.root), "cp", "closed"); if (existsSync(ar)) for (const n of readdirSync(ar)) dirs.push(join(ar, n)); } catch { /* no archive */ }
  for (const d of dirs) read(join(d, "events.jsonl"));
  return out;
}
/** Status moves between two roadmap texts that no recorded runner sync explains (a backward move, or a forward one nobody synced). */
export function unexplainedMoves(ctx, fromText, toText) {
  // The syncs must chain: each credited event's `before` hash is the text being compared from, or an earlier credited event's `after`, and the chain reaches `toText`.
  const moves = movedStatuses(fromText, toText);
  if (!moves.length) return [];
  const syncs = recordedSyncs(ctx).filter((e) => typeof e.before === "string" && typeof e.after === "string");
  const reach = new Set([revisionHash(fromText)]);
  const credited = [];
  for (let grew = true; grew;) {
    grew = false;
    for (const e of syncs) if (!credited.includes(e) && reach.has(e.before)) { credited.push(e); reach.add(e.after); grew = true; }
  }
  const reaches = reach.has(revisionHash(toText));
  return moves.filter((m) => statusRank(m.to) < statusRank(m.from) || !reaches || !credited.some((e) => e.slice === m.id && e.to === m.to));
}
/** Does `toText` differ from `fromText` in more than runner-recorded forward status moves? */
export function roadmapEdited(ctx, fromText, toText) {
  return roadmapChangedBeyondStatus(fromText, toText) || unexplainedMoves(ctx, fromText, toText).length > 0;
}

/** The roadmap a ticket is checked against, as { path, text, hash } or null. It is the foundation file, except after the freeze when the
 *  foundation file differs from the approved copy only by forward status moves (another change closed): the approved copy stands, so a re-approval
 *  (AS-06) still cites the pinned hash and re-freezes the approved bytes. */
export function roadmapForTicket(ctx) {
  const rm = join(ctx.root, ROADMAP_PATH);
  if (!existsSync(rm)) return null;
  const text = readText(rm), hash = fileHash(rm);
  const pin = ctx.run.pins.roadmap;
  if (pin && ctx.run.pins.requirements && hash !== pin) {
    const fz = join(ctx.dir, ctx.handoffDirName(), "roadmap.md");
    if (existsSync(fz) && fileHash(fz) === pin) {
      const ft = readText(fz);
      if (!roadmapEdited(ctx, ft, text)) return { path: fz, text: ft, hash: pin };
    }
  }
  return { path: rm, text, hash };
}

export function ticketCtx(ctx) {
  const r = roadmapForTicket(ctx);
  return {
    changeId: ctx.id,
    light: onLightRoute(ctx),
    prdHash: ctx.run.pins.prd,
    roadmapHash: r ? r.hash : null,
    exists: (p) => existsSync(join(ctx.root, p)) || existsSync(join(ctx.dir, p)),
    // What D4 needs to resolve the milestone and slice and to carry the blocking dependencies (shared with cp-ticket's check).
    roadmap: { parsed: r ? parseRoadmap(r.text) : null, pin: ctx.run.pins.roadmap, selection: latestSelection(ctx.events()) },
  };
}

export function routeTicket(ctx, handoff) {
  const lerr = validateLedger(ctx.ledger());
  if (lerr.length) {
    ctx.block("ledger-invalid", `discovery/questions.json invalid: ${lerr.join("; ")}`);
    return result("ticket", "block", { code: "ledger-invalid", reasons: lerr });
  }
  if (onLightRoute(ctx)) {
    const tp = join(ctx.dir, "requirements", "ticket.md");
    const text = existsSync(tp) ? readText(tp) : "";
    const v = validateTicket(text, ticketCtx(ctx));
    if (handoff.status === "completed" && v.errors.length) {
      return result("D4", "return", { code: "ticket-invalid", reasons: v.errors, next: `cp start ${ctx.id} ticket` });
    }
    const fallback = lightTicketFallback(ctx, v.frontmatter || {}, handoff);
    if (fallback) return fallBackToFull(ctx, fallback);
    if (!handoff.outputs.some((o) => o.path === "requirements/ticket.md" && o.sha256 === fileHash(tp))) {
      return result("D4", "return", { code: "ticket-invalid", reasons: ["a completed ticket handoff must cite requirements/ticket.md"], next: `cp start ${ctx.id} ticket` });
    }
    return prepareLightRequirements(ctx, text, fileHash(tp), v.frontmatter.dependencies);
  }
  // A gap cp-ticket cannot close goes back to cp-shape. The gap is an open blocking ledger
  // question (the gate checked that the handoff lists one), and the run is active so cp-shape can ask it.
  // Shape notes that cp-ticket cannot trust go back to cp-shape. The run returns to shaping, active, with cp-shape next.
  const sr = handoff.blockers.find((b) => b.code === "shaping-required");
  if (sr && handoff.status === "blocked") {
    ctx.event("GUARD_RESULT", { gate: "D2", result: "return", code: "shaping-required", reasons: handoff.blockers.map((b) => b.detail) });
    ctx.setState({ stage: "shaping", status: "active", currentStep: null }, "shape notes need cp-shape again");
    return result("ticket", "return", { code: "shaping-required", reasons: handoff.blockers.map((b) => b.detail), next: `cp start ${ctx.id} shape   (re-shape: cp-shape repairs or completes the notes, the shape gate accepts them again, then cp-ticket)` });
  }
  // The work is several deliverables that need delivery sequencing. The run moves to `sequencing` (active) and cp-roadmap runs next.
  const ns = handoff.blockers.find((b) => b.code === "needs-sequencing");
  if (ns && handoff.status === "blocked") {
    const why = handoff.blockers.map((b) => b.detail);
    ctx.event("GUARD_RESULT", { gate: "D3", result: "return", code: "needs-sequencing", reasons: why, from: ctx.run.stage });
    ctx.setState({ stage: "sequencing", status: "active", currentStep: null }, "delivery sequencing needed");
    return result("ticket", "return", { code: "needs-sequencing", reasons: why, next: `cp start ${ctx.id} roadmap   (cp-roadmap writes or revises ${ROADMAP_PATH} and selects one slice; the ticket follows)` });
  }
  const gaps = handoff.blockers.filter((b) => b.code === "product-gap");
  if (gaps.length) {
    const details = gaps.map((g) => g.detail);
    // Every gap question was answered before this gate ran. There is nothing left for cp-shape, so the
    // run stays where it is and cp-ticket starts again with the recorded answers.
    const openIds = new Set(openBlockingQuestions(ctx).map((q) => q.id));
    const otherOpen = [...openIds].filter((q) => !handoff.questions.includes(q));
    if (!handoff.questions.some((q) => openIds.has(q))) {
      ctx.event("GUARD_RESULT", { gate: "D2", result: "return", code: "product-gap-answered", reasons: details, questions: handoff.questions });
      ctx.setState({ status: "active", currentStep: null }, "product gap answered before the gate");
      return result("ticket", "return", { code: "product-gap-answered", reasons: details, next: `cp start ${ctx.id} ticket   (${handoff.questions.join(", ")} already answered; no shaping needed)` });
    }
    ctx.event("GUARD_RESULT", { gate: "D2", result: "return", code: "product-gap", reasons: details, questions: handoff.questions, ...(otherOpen.length ? { otherOpenBlocking: otherOpen } : {}) });
    ctx.setState({ stage: "shaping", status: "active", currentStep: null }, "product gap");
    return result("ticket", "return", { code: "product-gap", reasons: details, next: `cp start ${ctx.id} shape   (cp-shape asks ${handoff.questions.join(", ")}, the recorded gap)` });
  }
  if (handoff.status === "blocked") {
    const b = handoff.blockers[0];
    // cp-prd revises the PRD in place and writes the delta; the next cp-ticket attempt revises the ticket against it.
    if (b.code === "prd-change-required") {
      ctx.event("GUARD_RESULT", { gate: "D4", result: "block", code: "prd-change-required", reasons: handoff.blockers.map((x) => x.detail) });
      ctx.block(b.code, b.detail, `cp start ${ctx.id} prd (cp-prd revises ${PRD_PATH} in place and writes discovery/prd-change.md; then cp start ${ctx.id} ticket revises the ticket against it), or cp close ${ctx.id} --abandon`);
    } else ctx.block(b.code, b.detail);
    return result("ticket", "block", { code: b.code, reasons: handoff.blockers.map((x) => x.detail) });
  }
  const open = openBlockingQuestions(ctx);
  if (handoff.status === "needs-input" || open.length) {
    ctx.wait("question-open", `blocking question(s) open: ${open.map((q) => q.id).join(", ") || handoff.questions.join(", ")}`, `cp answer ${ctx.id} <Q-id> --answer "…", then cp start ${ctx.id} ticket`, "approver");
    return result("ticket", "wait", { code: "question-open", next: ctx.run.blocker.clearedBy });
  }
  if (ctx.run.stage === "shaping") {
    ctx.setState({ stage: "requirements" }, "no open blocking question, standalone change");
  }
  const tp = join(ctx.dir, "requirements", "ticket.md");
  if (!existsSync(tp)) return result("ticket", "return", { code: "no-ticket", reasons: ["requirements/ticket.md not written yet"], next: `cp start ${ctx.id} ticket` });
  const v = validateTicket(readText(tp), ticketCtx(ctx));
  if (v.errors.length) {
    ctx.setState({ stage: "requirements", status: "active" }, "D4 failed");
    return result("D4", "return", { code: "ticket-invalid", reasons: v.errors, next: `fix via cp start ${ctx.id} ticket` });
  }
  ctx.setState({ stage: "requirements-approval" }, "artifact passes D4");
  ctx.wait("approval-pending", "requirements and PRD revisions await a human approver", `cp approve ${ctx.id} requirements --approver "<name>"`, "approver");
  return result("D4", "pass", { evidence: [{ path: "requirements/ticket.md", sha256: fileHash(tp) }], next: ctx.run.blocker.clearedBy });
}

// ---------------------------------------------------------------- cp-shape routing (D1/D2)

/** The skill that owns the next discovery attempt in baseline or shaping.
 *  Once cp-shape has completed and the PRD is approved, the next actor is cp-ticket.
 *  cp-shape runs again only for an unfinished shape (needs-input, blocked) or a gap that was routed back. */
export function shapingStep(ctx) {
  const evs = ctx.events();
  const last = (pred) => { for (let i = evs.length - 1; i >= 0; i--) if (pred(evs[i])) return i; return -1; };
  const iBack = last((e) => e.type === "STATE_CHANGED" && e.to?.stage === "shaping" && ["requirements", "planning", "sequencing"].includes(e.from?.stage));
  const iGap = last((e) => e.type === "GUARD_RESULT" && ["product-gap", "shaping-required", "slice-undefined"].includes(e.code));
  const iShape = last((e) => e.type === "ATTEMPT_FINISHED" && String(e.attempt).startsWith("shape-"));
  if (Math.max(iBack, iGap) > iShape) return "shape"; // a gap was routed back and cp-shape has not finished since
  if (iShape >= 0) return evs[iShape].outcome === "completed" ? "ticket" : "shape";
  return ctx.run.source.kind === "idea" ? "shape" : "ticket";
}

function lastSkillStep(ctx) {
  const a = ctx.run.attempt;
  return a && a.kind === "skill" && a.finishedAt ? a.skill.replace(/^cp-/, "") : null;
}

const firstOpen = (qs, blockingOnly) => qs.find((q) => q.status === "open" && (!blockingOnly || q.blocking));

/** What to do after `cp answer`: the same skill, in the stage the run is in (fixes D-1 and D-5). */
function afterAnswerHint(ctx) {
  const r = ctx.run, id = ctx.id, last = lastSkillStep(ctx);
  // While an attempt is open, the skill's session carries on. Nothing starts until its handoff is gated.
  const open = ctx.openAttempt();
  if (open) return `the open attempt ${open.id} carries on in its session; when its handoff is written, cp gate ${id} ${String(open.skill || open.kind).replace(/^cp-/, "")}`;
  if (r.stage === "baseline") return last === "shape" ? `cp start ${id} shape` : last === "prd" ? `cp start ${id} prd` : `cp gate ${id} baseline`;
  if (r.stage === "shaping") return `cp start ${id} ${shapingStep(ctx)}`;
  if (r.stage === "requirements") return prdChangePending(ctx) ? `cp start ${id} prd` : `cp start ${id} ticket`;
  if (r.stage === "sequencing") return `cp start ${id} roadmap`;
  if (r.stage === "planning") return `cp start ${id} plan${r.amendment ? " --amend" : ""}`;
  if (r.stage === "research") return `cp start ${id} research`;
  return `cp status ${id}`;
}

/** Record a gap as a blocking ledger question unless one is already open (planning → shaping, §6). */
export function recordGapQuestion(ctx, detail, kind = "product") {
  const l = ctx.ledger();
  if (validateLedger(l).length) return null;
  const open = firstOpen(l.questions, true);
  if (open) return open.id;
  const n = Math.max(0, ...l.questions.map((q) => Number(q.id.slice(2)))) + 1;
  const q = { id: `Q-${n}`, text: kind === "roadmap" ? `Roadmap change needed (raised by planning): ${detail}` : `Product decision needed (raised by planning): ${detail}`, recommendedAnswer: null, blocking: true, status: "open", owner: "approver", askedAt: nowIso(), answer: null, answeredBy: null, resolvedAt: null };
  l.questions.push(q);
  ctx.saveLedger(l);
  ctx.event("LEDGER_QUESTION_RECORDED", { question: q.id, by: "runner", why: kind === "roadmap" ? "roadmap change returned to sequencing" : "gap returned to shaping" });
  return q.id;
}

const SHAPE_OUTPUT = /^(discovery\/shape-notes\.md|discovery\/questions\.json|discovery\/adr\/ADR-\d+-[a-z0-9-]+\.md)$/;
/** What cp-prd may list as outputs (Shared Contracts §2, §3). */
export const PRD_OUTPUT = /^(context\/foundation\/prd\.md|discovery\/prd-change\.md|discovery\/questions\.json|discovery\/adr\/ADR-\d+-[a-z0-9-]+\.md)$/;
export const PRD_BLOCKERS = ["shaping-required", "docs-missing", "prd-revision-mismatch", "no-prd-change"];
/** What cp-roadmap may list as outputs and as blockers (Shared Contracts §2, §3). */
export const ROADMAP_OUTPUT = /^(context\/foundation\/roadmap\.md|discovery\/questions\.json)$/;
export const ROADMAP_BLOCKERS = ["prd-revision-mismatch", "roadmap-invalid", "slice-undefined"];

/** Handoff rules for discovery skills beyond validateHandoff. Returned errors use the normal handoff repair flow. */
export function discoveryHandoffErrors(ctx, step, h) {
  const errs = [];
  const open = ctx.ledger().questions.filter((q) => q.status === "open" && q.blocking).map((q) => q.id);
  // While a PRD change is pending, or the shape notes changed since the shape gate (D2), only a blocked handoff can be right:
  // cp-ticket cannot write a ticket against the old PRD or against notes the gate has not accepted.
  if (step === "ticket" && h.status !== "blocked" && (prdChangePending(ctx) || notesEditedSinceD2(ctx))) {
    errs.push(notesEditedSinceD2(ctx)
      ? "the shape notes changed after the shape gate (D2) accepted them: the ticket gate accepts only a blocked handoff (shaping-required) until cp-shape has re-shaped them"
      : "a PRD change is pending (cp-ticket stopped with prd-change-required and no PRD revision was accepted since): the ticket gate accepts only a blocked handoff until cp-prd has revised the PRD");
  }
  // needs-sequencing is the only blocker, and from cp-shape it means complete notes (no open blocking question) in shaping.
  if (["ticket", "shape"].includes(step) && h.blockers.some((b) => b.code === "needs-sequencing")) {
    if (h.status !== "blocked") errs.push("a needs-sequencing blocker needs status blocked");
    const other = h.blockers.filter((b) => b.code !== "needs-sequencing").map((b) => b.code);
    if (other.length) errs.push(`needs-sequencing must be the only blocker; remove ${other.join(", ")} or write a separate attempt for it`);
    if (step === "shape") {
      if (ctx.run.stage !== "shaping") errs.push(`needs-sequencing from cp-shape applies in shaping (the run is in ${ctx.run.stage}); at the baseline the PRD comes first`);
      if (open.length) errs.push(`needs-sequencing means the shape is complete: blocking question(s) ${open.join(", ")} are still open`);
      if (!existsSync(join(ctx.dir, "discovery", "shape-notes.md"))) errs.push("needs-sequencing needs discovery/shape-notes.md");
    }
  }
  if (step === "roadmap") {
    if (h.status === "needs-input" && !h.questions.some((q) => open.includes(q))) errs.push("needs-input must list an open blocking ledger question");
    if (h.status === "completed") {
      if (!h.outputs.some((o) => o.path === ROADMAP_PATH)) errs.push(`a completed roadmap handoff must list ${ROADMAP_PATH} as an output`);
      if (!h.selection) errs.push("a completed roadmap handoff must carry selection {milestone, slice}: the one slice this change delivers");
    } else if (h.selection) errs.push("only a completed roadmap handoff carries a selection");
    for (const o of h.outputs) if (!ROADMAP_OUTPUT.test(o.path)) errs.push(`output ${o.path} is not a cp-roadmap artifact (${ROADMAP_PATH}, discovery/questions.json)`);
    for (const b of h.blockers) if (!ROADMAP_BLOCKERS.includes(b.code)) errs.push(`blocker code "${b.code}" is not one cp-roadmap writes (${ROADMAP_BLOCKERS.join(", ")})`);
    if (h.blockers.some((b) => b.code === "slice-undefined")) {
      const other = h.blockers.filter((b) => b.code !== "slice-undefined").map((b) => b.code);
      if (other.length) errs.push(`slice-undefined must be the only blocker; remove ${other.join(", ")}`);
      if (!h.questions.some((q) => open.includes(q))) errs.push("a slice-undefined handoff must list the open blocking ledger question that records what is undefined");
    }
  }
  if (step === "ticket" && h.blockers.some((b) => b.code === "product-gap")) {
    if (h.status !== "blocked") errs.push("a product-gap blocker needs status blocked");
    // The route would drop any other blocker, so product-gap is the only blocker code.
    const other = h.blockers.filter((b) => b.code !== "product-gap").map((b) => b.code);
    if (other.length) errs.push(`product-gap must be the only blocker; remove ${other.join(", ")} or write a separate attempt for it`);
    const known = new Set(ctx.ledger().questions.map((q) => q.id));
    // A listed question that was answered since the handoff was written is fine (the gate then routes back to cp-ticket).
    if (!h.questions.length || !h.questions.every((q) => known.has(q))) errs.push("a product-gap handoff must list the ledger question(s) that record the gap");
    else if (!h.questions.some((q) => open.includes(q)) && ctx.ledger().questions.some((q) => h.questions.includes(q.id) && q.status !== "resolved")) errs.push("a product-gap handoff must list the open blocking ledger question that records the gap");
  }
  if (step === "prd") {
    if (h.status === "needs-input" && !h.questions.some((q) => open.includes(q))) errs.push("needs-input must list an open blocking ledger question");
    if (h.status === "completed" && !h.outputs.some((o) => o.path === PRD_PATH)) errs.push(`a completed prd handoff must list ${PRD_PATH} as an output`);
    for (const o of h.outputs) if (!PRD_OUTPUT.test(o.path)) errs.push(`output ${o.path} is not a cp-prd artifact (${PRD_PATH}, discovery/prd-change.md, discovery/adr/ADR-<n>-<slug>.md, discovery/questions.json)`);
    for (const b of h.blockers) if (!PRD_BLOCKERS.includes(b.code)) errs.push(`blocker code "${b.code}" is not one cp-prd writes (${PRD_BLOCKERS.join(", ")})`);
  }
  if (step === "shape") {
    if (h.status === "needs-input" && !h.questions.some((q) => open.includes(q))) errs.push("needs-input must list an open blocking ledger question");
    if (h.status === "completed" && !h.outputs.some((o) => o.path === "discovery/shape-notes.md")) errs.push("a completed shape handoff must list discovery/shape-notes.md as an output");
    for (const o of h.outputs) if (!SHAPE_OUTPUT.test(o.path)) errs.push(`output ${o.path} is not a cp-shape artifact (discovery/shape-notes.md, discovery/questions.json, discovery/adr/ADR-<n>-<slug>.md)`);
  }
  return errs;
}

export function routeShape(ctx, h) {
  const lerr = validateLedger(ctx.ledger());
  if (lerr.length) {
    ctx.block("ledger-invalid", `discovery/questions.json invalid: ${lerr.join("; ")}`);
    return result("shape", "block", { code: "ledger-invalid", reasons: lerr });
  }
  if (h.status === "blocked") {
    const b = h.blockers[0];
    // §6 shaping → sequencing: Complete notes that name several deliverables hand the run to cp-roadmap. The shape gate (D2)
    // accepts exactly these notes first, so cp-ticket can trust them after sequencing.
    if (b.code === "needs-sequencing" && ctx.run.stage === "shaping") {
      const notes = { path: "discovery/shape-notes.md", sha256: fileHash(join(ctx.dir, "discovery", "shape-notes.md")) };
      const why = h.blockers.map((x) => x.detail);
      ctx.event("GUARD_RESULT", { gate: "D2", result: "pass", notes, sequencing: true });
      ctx.event("GUARD_RESULT", { gate: "D3", result: "return", code: "needs-sequencing", reasons: why, from: "shaping" });
      ctx.setState({ stage: "sequencing", status: "active", currentStep: null }, "delivery sequencing needed");
      return result("shape", "return", { code: "needs-sequencing", reasons: why, evidence: [notes], next: `cp start ${ctx.id} roadmap   (cp-roadmap writes or revises ${ROADMAP_PATH} and selects one slice)` });
    }
    ctx.block(b.code, b.detail);
    return result("shape", "block", { code: b.code, reasons: h.blockers.map((x) => x.detail) });
  }
  const open = openBlockingQuestions(ctx);
  if (h.status === "needs-input" || open.length) {
    const first = open[0] || { id: h.questions[0] };
    ctx.wait("question-open", `blocking question(s) open: ${open.map((q) => q.id).join(", ") || h.questions.join(", ")}`,
      `cp answer ${ctx.id} ${first.id} --answer "…" --by "<name>", then cp start ${ctx.id} shape`, "approver");
    return result("shape", "wait", { code: "question-open", next: ctx.run.blocker.clearedBy });
  }
  const notes = { path: "discovery/shape-notes.md", sha256: fileHash(join(ctx.dir, "discovery", "shape-notes.md")) };
  if (ctx.run.stage === "baseline") {
    ctx.event("GUARD_RESULT", { gate: "D2", result: "pass", stage: "baseline", notes });
    const g = gateBaseline(ctx, { afterShape: true });
    return { ...g, gate: "shape", evidence: [notes, ...g.evidence] };
  }
  ctx.event("GUARD_RESULT", { gate: "D2", result: "pass", notes });
  ctx.setState({ stage: "requirements", status: "active" }, "no open blocking question, standalone change");
  return result("shape", "pass", { evidence: [notes], next: `cp start ${ctx.id} ticket` });
}

// ---------------------------------------------------------------- cp-prd: start rules and the prd gate

/** What `cp start prd` may do now, and in which mode. Returns { mode } or throws a reject. */
export function prdStartMode(ctx) {
  const r = ctx.run;
  if (r.stage === "baseline") {
    const st = prdApprovalState(ctx);
    if (st.approved) throw reject("out-of-order", `an approved PRD exists at ${PRD_PATH}; run cp gate ${ctx.id} baseline first`, { next: `cp gate ${ctx.id} baseline` });
    const shaped = latestD2(ctx.events())?.stage === "baseline" && existsSync(join(ctx.dir, "discovery", "shape-notes.md"));
    if (r.source.kind === "idea" && !shaped) throw reject("out-of-order", `an idea needs completed shape notes before cp-prd: cp-shape has not passed the shape gate at the baseline. cp start ${ctx.id} shape`, { next: `cp start ${ctx.id} shape` });
    const blocker = r.blocker?.code;
    const okState = (r.status === "waiting" && ["prd-missing", "prd-not-approved"].includes(blocker)) || (r.status === "active" && prdAttemptSeen(ctx));
    if (!okState) {
      if (r.status === "active") throw reject("out-of-order", `the baseline gate has not run: cp gate ${ctx.id} baseline first (it records that the PRD is missing)`, { next: `cp gate ${ctx.id} baseline` });
      throw reject("not-active", `run is ${r.status}${r.blocker ? ` (${r.blocker.code}: ${r.blocker.detail})` : ""}; clear it with: ${r.blocker?.clearedBy || "cp resume"}`);
    }
    return { mode: "baseline" };
  }
  if (r.stage === "requirements" && prdChangePending(ctx)) {
    const blocker = r.blocker?.code;
    if (!(r.status === "active" || (r.status === "blocked" && blocker === "prd-change-required") || (r.status === "waiting" && blocker === "question-open"))) {
      throw reject("not-active", `run is ${r.status}${r.blocker ? ` (${r.blocker.code}: ${r.blocker.detail})` : ""}; clear it with: ${r.blocker?.clearedBy || "cp resume"}`);
    }
    return { mode: "change" };
  }
  throw reject("out-of-order", `cp-prd starts at the baseline when no PRD is approved, or in requirements after cp-ticket stopped with prd-change-required (run is in ${r.stage}, ${r.status})`, { next: r.status === "waiting" || r.status === "blocked" ? r.blocker?.clearedBy : undefined });
}

const historyVersionsOf = (f) => (Array.isArray(f?.history) ? f.history.map((e) => e?.version).filter(Number.isInteger) : []);

/** The PRD the attempt starts from: the runner keeps it so the gate can check the version bump and the history.
 *  In change mode it is the PRD at the run's pin. When an earlier attempt left a changed file on disk, the pinned
 *  revision's version and history come from the events that pinned it, so a failed attempt cannot shift the bump. */
export function prdSnapshot(ctx, mode) {
  const p = join(ctx.root, PRD_PATH);
  const cur = existsSync(p) ? (() => {
    const f = parseFrontmatter(readText(p)).data || {};
    return { sha256: fileHash(p), version: Number.isInteger(f.version) ? f.version : null, status: f.status ?? null, contextType: f.context_type ?? null, historyVersions: historyVersionsOf(f) };
  })() : null;
  const pin = ctx.run.pins.prd;
  if (mode === "baseline" && cur) {
    // A baseline write over an existing PRD that this run's cp-prd did not write (a hand draft, or one approved in another change)
    // is a revision of it: the version goes up by one. A draft this run's cp-prd wrote keeps its version.
    const evs = ctx.events();
    const mine = evs.some((e) => (e.type === "PRD_WRITTEN" || (e.type === "GUARD_RESULT" && e.gate === "prd-write" && e.result === "seen")) && e.prd?.sha256 === cur.sha256);
    cur.bump = !mine;
  }
  if (mode === "change" && pin && cur?.sha256 !== pin) {
    const evs = ctx.events();
    for (let i = evs.length - 1; i >= 0; i--) {
      const e = evs[i];
      if (((e.type === "GUARD_RESULT" && e.gate === "D1") || e.type === "PRD_WRITTEN") && e.prd?.sha256 === pin) {
        return { sha256: pin, version: Number.isInteger(e.prd.version) ? e.prd.version : null, status: e.prd.status ?? null, contextType: e.prd.contextType ?? null, historyVersions: e.prd.historyVersions ?? [], fromEvents: true };
      }
    }
    return { sha256: pin, version: null, status: null, contextType: null, historyVersions: [], fromEvents: true, unknown: true };
  }
  return cur;
}

/** The shape notes' D2 record: the notes a change revision answers to. */
function d2Notes(ctx) {
  const d2 = latestD2(ctx.events());
  const p = join(ctx.dir, "discovery", "shape-notes.md");
  return d2 && existsSync(p) ? { d2, current: fileHash(p) } : null;
}

/** The hint for prd-revision-mismatch names the revision to restore and the commands that follow, and says what a deliberate hand edit does instead:
 *  it is never read as cp-prd's write, so it goes into the shape notes and cp-prd makes it (the delta then names it). */
export function prdMismatchHint(ctx, mode) {
  const pin = ctx.run.pins.prd;
  const where = mode === "change" ? "the PRD the pair was built on" : "the PRD the baseline gate pinned";
  return `restore ${PRD_PATH} to ${where}${pin ? ` (pinned ${pin.slice(7, 19)}, for example git checkout <commit> -- ${PRD_PATH})` : ""}, then cp resume ${ctx.id} --clear and cp start ${ctx.id} prd. A hand edit that must stay is not accepted as cp-prd's write: put it in discovery/shape-notes.md so that cp-prd makes the change and the delta names it`;
}

export function routePrd(ctx, h) {
  const a = ctx.run.attempt;
  const mode = a.details?.mode || "baseline";
  const before = a.details?.prdBefore || null;
  const lerr = validateLedger(ctx.ledger());
  if (lerr.length) {
    ctx.block("ledger-invalid", `discovery/questions.json invalid: ${lerr.join("; ")}`);
    return result("prd", "block", { code: "ledger-invalid", reasons: lerr });
  }
  {
    // Whatever the attempt left at context/foundation/prd.md is a cp-prd write, accepted or not (see prdApprovalState).
    const pa = join(ctx.root, PRD_PATH);
    const nowHash = existsSync(pa) ? fileHash(pa) : null;
    // The file counts as this attempt's write only when its hash is the one the attempt's own handoff lists as its output. A hand edit made
    // after a failed attempt is a different hash: it is never blessed as a cp-prd write, and the gate says so.
    const claimed = (h.outputs || []).find((o) => o.path === PRD_PATH)?.sha256 ?? null;
    if (nowHash && nowHash !== before?.sha256) {
      if (claimed === nowHash) ctx.event("GUARD_RESULT", { gate: "prd-write", result: "seen", attempt: a.id, prd: { path: PRD_PATH, sha256: nowHash } });
      else ctx.event("GUARD_RESULT", { gate: "prd-write", result: "foreign", attempt: a.id, prd: { path: PRD_PATH, sha256: nowHash }, claimed });
    }
  }
  const back = (code, detail) => {
    // The attempt wrote no usable PRD; the run stays where it was, with the step named again.
    if (mode === "change") ctx.block("prd-change-required", detail, `cp start ${ctx.id} prd (cp-prd revises ${PRD_PATH} in place and writes discovery/prd-change.md)`);
    else ctx.wait("prd-missing", detail, `cp start ${ctx.id} prd`, "operator");
    return result("prd", "return", { code, reasons: [detail], next: `cp start ${ctx.id} prd` });
  };
  if (h.status === "blocked") {
    const b = h.blockers[0];
    ctx.event("GUARD_RESULT", { gate: mode === "change" ? "D4-prd" : "D1-prd", result: "block", code: b.code, reasons: h.blockers.map((x) => x.detail) });
    if (b.code === "shaping-required") {
      if (mode === "change") {
        ctx.event("GUARD_RESULT", { gate: "D2", result: "return", code: "shaping-required", reasons: h.blockers.map((x) => x.detail) });
        ctx.setState({ stage: "shaping", status: "active", currentStep: null }, "shape notes need cp-shape again");
        return result("prd", "return", { code: "shaping-required", reasons: h.blockers.map((x) => x.detail), next: `cp start ${ctx.id} shape` });
      }
      ctx.wait("prd-missing", b.detail, `cp start ${ctx.id} shape (cp-shape completes the notes at the baseline), then cp start ${ctx.id} prd`, "operator");
      return result("prd", "wait", { code: "shaping-required", reasons: h.blockers.map((x) => x.detail), next: ctx.run.blocker.clearedBy });
    }
    const clearedBy = {
      "docs-missing": `put the project documentation (README, docs/) or a PM export under context/pm-export/ in the repository, then cp resume ${ctx.id} --clear and cp start ${ctx.id} prd`,
      "prd-revision-mismatch": prdMismatchHint(ctx, mode),
      "no-prd-change": `the shape notes do not say requirement-change: cp resume ${ctx.id} --clear, then cp start ${ctx.id} ticket (the ticket carries the change), or edit the notes and cp start ${ctx.id} ticket to route back to cp-shape`,
    }[b.code];
    ctx.block(b.code, b.detail, clearedBy);
    return result("prd", "block", { code: b.code, reasons: h.blockers.map((x) => x.detail), next: clearedBy });
  }
  const open = openBlockingQuestions(ctx);
  if (h.status === "needs-input" || open.length) {
    const first = open[0] || { id: h.questions[0] };
    ctx.wait("question-open", `blocking question(s) open: ${open.map((q) => q.id).join(", ") || h.questions.join(", ")}`, `cp answer ${ctx.id} ${first.id} --answer "…" --by "<name>", then cp start ${ctx.id} prd`, "approver");
    return result("prd", "wait", { code: "question-open", next: ctx.run.blocker.clearedBy });
  }
  // completed: the PRD on disk must pass the locked-schema gate.
  const prdAbs = join(ctx.root, PRD_PATH);
  if (!existsSync(prdAbs)) return back("prd-invalid", `${PRD_PATH} does not exist`);
  const prdHash = fileHash(prdAbs);
  const text = readText(prdAbs);
  const foundation = existsSync(join(ctx.root, "context", "foundation")) ? readdirSync(join(ctx.root, "context", "foundation")) : [];
  const v = validatePrdText(text, { mode, before, exists: (rel) => existsSync(join(ctx.root, rel)), foundationFiles: foundation });
  const errors = [...v.errors];
  if (mode === "change" && before && prdHash === before.sha256) errors.push("the PRD is unchanged: a change revision has to change it");
  let notes = null, change = null;
  if (mode === "change") {
    notes = d2Notes(ctx);
    if (!notes) errors.push("no shape gate (D2) record for the shape notes: a PRD change answers to completed shape notes");
    else if (notes.d2.notes.sha256 !== notes.current) errors.push("discovery/shape-notes.md changed after the shape gate (D2); the PRD change would answer to unaccepted notes");
    const pcAbs = join(ctx.dir, "discovery", "prd-change.md");
    if (!existsSync(pcAbs)) errors.push("discovery/prd-change.md does not exist: a change revision writes the delta");
    else {
      const histAdrs = (v.frontmatter?.history || []).find((e) => e?.version === v.frontmatter?.version)?.adrs || [];
      const rel = (x) => x.replace(`context/changes/${ctx.id}/`, "");
      const pc = validatePrdChangeText(readText(pcAbs), {
        changeId: ctx.id, fromSha: before?.sha256, toVersion: v.frontmatter?.version, historyAdrs: histAdrs.map(rel),
        existsInChange: (x) => existsSync(join(ctx.dir, x)),
      });
      errors.push(...pc.errors.map((e) => `prd-change.md: ${e}`));
      change = { path: "discovery/prd-change.md", sha256: fileHash(pcAbs), adrs: pc.frontmatter?.adrs || [] };
      // A delta that the approver rejected stays rejected: copying its bytes back is refused.
      const dd = join(ctx.dir, "discovery");
      for (const n of readdirSync(dd).filter((x) => /^prd-change\.rejected-/.test(x))) if (fileHash(join(dd, n)) === change.sha256) errors.push(`discovery/prd-change.md is byte-identical to ${n}, a delta the approver rejected; write a new delta`);
    }
    for (const x of v.frontmatter?.history || []) for (const adr of x?.adrs || []) if (!adr.startsWith(`context/changes/${ctx.id}/discovery/adr/`) && x.version === v.frontmatter.version) errors.push(`history entry ${x.version}: ADR ${adr} must live under context/changes/${ctx.id}/discovery/adr/`);
  }
  if (errors.length) {
    ctx.event("GUARD_RESULT", { gate: mode === "change" ? "D4-prd" : "D1-prd", result: "return", code: "prd-invalid", reasons: errors });
    return back("prd-invalid", `the PRD did not pass the gate: ${errors.join("; ")}`);
  }
  const fmData = v.frontmatter;
  const written = { path: PRD_PATH, sha256: prdHash, version: fmData.version, status: fmData.status, contextType: fmData.context_type, historyVersions: historyVersionsOf(fmData) };
  if (mode === "baseline") {
    const d2 = latestD2(ctx.events());
    ctx.event("PRD_WRITTEN", { mode, prd: written, from: before?.sha256 ?? null, ...(d2 ? { notes: d2.notes } : {}) });
    ctx.wait("prd-not-approved", `the PRD that cp-prd wrote (version ${written.version}, ${prdHash.slice(7, 19)}) awaits a human approver`, `cp approve ${ctx.id} prd --approver "<name>" (or --reject --note "…" and cp start ${ctx.id} prd to revise it)`, "approver");
    return result("D1", "wait", { code: "prd-not-approved", evidence: [{ path: PRD_PATH, sha256: prdHash }], next: ctx.run.blocker.clearedBy });
  }
  ctx.event("PRD_WRITTEN", { mode, prd: written, from: before.sha256, notes: notes.d2.notes, prdChange: change, adrs: change.adrs });
  ctx.run.pins.prd = prdHash;
  ctx.setState({ stage: "requirements", status: "active" }, "PRD revision written; the ticket is revised against it");
  return result("D4-prd", "pass", { evidence: [{ path: PRD_PATH, sha256: prdHash }, { path: change.path, sha256: change.sha256 }], reasons: [`PRD version ${written.version} (was ${before.version}); the run's PRD pin moved to the new revision`], next: `cp start ${ctx.id} ticket   (cp-ticket revises the ticket against the new PRD; one approval then covers both)` });
}

// ---------------------------------------------------------------- cp answer

export function cmdAnswer(ctx, qid, opts) {
  if (!qid || !opts.answer || !opts.by) throw new CpError("usage", "usage", 'cp answer <change-id> <Q-n> --answer "…" --by "<name>"');
  if (CONTROL_CHARS.test(String(opts.by))) throw reject("bad-answerer", "--by must be one plain line without control or format characters (line breaks, NEL, VT, FF, zero-width): it names who answered and is stored in the ledger");
  const open = ctx.openAttempt("skill");
  if (open?.skill === "cp-research") throw reject("research-attempt-open", `${open.id} is open: the ledger may only grow during a research attempt; finish or abandon the research attempt first (cp gate ${ctx.id} research, or cp resume ${ctx.id} --abandon), then cp answer`);
  const l = ctx.ledger();
  const q = l.questions.find((x) => x.id === qid);
  if (!q) throw reject("no-question", `${qid} is not in the ledger`);
  if (q.status !== "open") throw reject("not-open", `${qid} is ${q.status}`);
  const relay = opts._relay || null;
  Object.assign(q, { answer: opts.answer, answeredBy: opts.by, resolvedAt: nowIso(), status: "resolved", ...(relay ? { relay } : {}) });
  const errs = validateLedger(l);
  if (errs.length) throw reject("ledger-invalid", errs.join("; "));
  ctx.saveLedger(l);
  ctx.event("ANSWER_RECORDED", { question: qid, answeredBy: opts.by, ...(relay ? { relay } : {}) });
  const waiting = ctx.run.status === "waiting" && ctx.run.blocker?.code === "question-open";
  const blocking = firstOpen(l.questions, true);
  if (waiting && !blocking) ctx.setState({ status: "active" }, "blocking questions answered");
  // D-1, D-5: Name the first open blocking question, or the same skill in this stage.
  const then = afterAnswerHint(ctx);
  const nonBlocking = l.questions.filter((x) => x.status === "open" && !x.blocking).map((x) => x.id);
  const tail = nonBlocking.length ? `   (non-blocking still open: ${nonBlocking.join(", ")})` : "";
  const next = blocking ? `cp answer ${ctx.id} ${blocking.id} --answer "…" --by "<name>", then ${then}` : `${then}${tail}`;
  if (waiting && blocking) {
    ctx.run.blocker.clearedBy = next;
    ctx.save();
  }
  return result("answer", "pass", { reasons: [`${qid} resolved`], next });
}

// ---------------------------------------------------------------- §7.1 handoff gate and freeze

/** The requirements approval record that cites exactly `refs` and that no freeze has consumed yet (an interrupted freeze), or null. */
export function unfrozenApproval(ctx, refs) {
  const key = (rs) => rs.map((x) => `${x.path}@${x.sha256}`).sort().join("|");
  const last = ctx.approvals().filter((a) => a.subject === "requirements" && a.decision === "approved").pop();
  if (!last || key(last.refs) !== key(refs)) return null;
  const evs = ctx.events();
  let iRec = -1;
  evs.forEach((e, i) => { if (e.type === "APPROVAL_RECORDED" && e.file === last.file) iRec = i; });
  if (iRec < 0 || evs.some((e, i) => i > iRec && e.type === "FROZEN")) return null;
  return last;
}

/** A cp-prd change revision (the current PRD bytes) was accepted after the last freeze, so the pair carries a PRD delta. */
export function prdChangeInPair(ctx) {
  const pp = join(ctx.root, PRD_PATH);
  if (!existsSync(pp)) return false;
  const hash = fileHash(pp);
  const evs = ctx.events();
  let iFrozen = -1, iWrite = -1;
  evs.forEach((e, i) => {
    if (e.type === "FROZEN") iFrozen = i;
    if (e.type === "PRD_WRITTEN" && e.mode === "change" && e.prd?.sha256 === hash) iWrite = i;
  });
  return iWrite > iFrozen && existsSync(join(ctx.dir, "discovery", "prd-change.md"));
}

/** The delta frozen with the current requirements revision ({path, sha256}), or null. */
export function frozenPrdChange(ctx) {
  if (ctx.run.handoffRevision < 1) return null;
  const hj = readJsonSafe(join(ctx.dir, ctx.handoffDirName(), "handoff.json"));
  return hj?.prdChange || null;
}
/** The cp-prd change revision that the pair under approval contains (written after the last freeze), or null. */
export function pairRevision(ctx) {
  const evs = ctx.events();
  let iFrozen = -1, iRej = -1, w = null, iw = -1;
  evs.forEach((e, i) => {
    if (e.type === "FROZEN") iFrozen = i;
    if (e.type === "GUARD_RESULT" && e.gate === "D4" && e.pairRejected) iRej = i;
    if (e.type === "PRD_WRITTEN" && e.mode === "change") { w = e; iw = i; }
  });
  // A revision that a later pair rejection rolled back is not part of the pair any more, so a ticket-only rejection after it goes back to cp-ticket.
  return w && iw > iFrozen && iw > iRej && w.from ? w : null;
}

/** §6.1: implementation started (a checkpoint or a publication) and the run is back in discovery or at the entry gate
 *  with a newer requirements freeze to come, so the old worktree and branch must be retired first. */
export function needsRetire(ctx) {
  const r = ctx.run;
  if (r.handoffRevision < 1 || !r.worktree.path) return false;
  if (!["shaping", "sequencing", "requirements", "requirements-approval", "entry"].includes(r.stage)) return false;
  return Boolean(r.worktree.lastCheckpoint || r.pr.number || r.pr.headSha);
}

/** Called by cp approve requirements after it writes (or adopts) the approval record. */
export function handoffGateAndFreeze(ctx, approval, approvalFile) {
  // The approval file must be the record `cp approve` wrote: its hash and its overrides are in the APPROVAL_RECORDED event.
  const recEv = [...ctx.events()].reverse().find((e) => e.type === "APPROVAL_RECORDED" && e.file === approvalFile);
  if (recEv && recEv.sha256 && (fileHash(join(ctx.dir, approvalFile)) !== recEv.sha256 || JSON.stringify(approval.overrides ?? []) !== JSON.stringify(recEv.overrides ?? []))) {
    throw new CpError("block", "approval-tampered", `${approvalFile} is not the record cp approve wrote (its hash or its overrides differ from the APPROVAL_RECORDED event); record a new approval with cp approve`);
  }
  const tp = join(ctx.dir, "requirements", "ticket.md");
  const prdHash = fileHash(join(ctx.root, PRD_PATH));
  // At the first approval of a pair the ticket was checked against the run's PRD pin (D4), so a PRD edited since is a stale check.
  // A re-approval after the freeze (AS-06) approves the pair as it is on disk: the ticket must cite the PRD that is there now.
  const firstApproval = ctx.run.stage === "requirements-approval";
  const v = validateTicket(readText(tp), { ...ticketCtx(ctx), ...(firstApproval ? {} : { prdHash }) });
  const reasons = [...v.errors];
  const ticketHash = fileHash(tp);
  const refOf = (p) => approval.refs.find((r) => r.path === p)?.sha256;
  if (refOf("requirements/ticket.md") !== ticketHash) reasons.push("approval does not cite the current ticket hash");
  if (refOf(PRD_PATH) !== prdHash) reasons.push("approval does not cite the current PRD hash");
  // §7.1, AS-02: One approval covers the pair, and the pair is the pair the ticket was checked against.
  if (firstApproval && prdHash !== ctx.run.pins.prd) reasons.push("the PRD changed after the ticket was checked (D4); the ticket must be checked against it again");
  const prdChangeRef = refOf("discovery/prd-change.md");
  if (prdChangeRef !== undefined && (!existsSync(join(ctx.dir, "discovery", "prd-change.md")) || fileHash(join(ctx.dir, "discovery", "prd-change.md")) !== prdChangeRef)) reasons.push("approval does not cite the current discovery/prd-change.md hash");
  if ((prdChangeInPair(ctx) || frozenPrdChange(ctx)) && prdChangeRef === undefined) reasons.push("the PRD was revised by cp-prd, so the approval must cite discovery/prd-change.md");
  const fm = v.frontmatter || {};
  if (fm.roadmap_revision && refOf(ROADMAP_PATH) !== fm.roadmap_revision) reasons.push("approval does not cite the pinned roadmap hash");
  if (openBlockingQuestions(ctx).length) reasons.push("a blocking ledger question is open");
  if (needsRetire(ctx) && ctx.run.stage === "requirements-approval") reasons.push("the old worktree and branch are not retired (cp retire)");
  if (reasons.length) {
    ctx.event("GUARD_RESULT", { gate: "handoff", result: "return", reasons });
    if (ctx.run.stage === "requirements-approval") ctx.setState({ stage: "requirements", status: "active" }, "handoff gate failed");
    return result("handoff", "return", { code: "handoff-invalid", reasons, next: `fix the ticket, then cp gate ${ctx.id} ticket` });
  }
  // A blocking dependency that resolves in the pinned roadmap is met only when the roadmap gives it `done`. The ticket's own
  // satisfied/evidence is ignored for it. The one override is a human act recorded in the approval: cp approve --override-dependency <ref> --note.
  // A dependency outside the roadmap keeps satisfied: true with evidence.
  const rmSrc = fm.roadmap_revision ? roadmapForTicket(ctx) : null;
  const rmText = rmSrc ? rmSrc.text : null;
  const rmDeps = rmText && fm.slice ? sliceDependencies(parseRoadmap(rmText), fm.slice) : [];
  const rmStatus = (ref) => rmDeps.find((d) => d.kind === "blocks" && d.ref === ref)?.status ?? null;
  const overridden = new Set((approval.overrides || []).map((o) => o.ref));
  const unmet = (fm.dependencies || []).filter((d) => d.kind === "blocks" && !overridden.has(d.ref) && (rmStatus(d.ref) !== null ? rmStatus(d.ref) !== "done" : !(d.satisfied && d.evidence)));
  if (unmet.length) {
    ctx.wait("dependency-unmet", `blocking dependencies unmet: ${unmet.map((d) => (rmStatus(d.ref) ? `${d.ref} (roadmap: ${rmStatus(d.ref)})` : d.ref)).join(", ")}`, "the dependency must be done: finish it (its roadmap status moves to done when its change merges); a dependency outside the roadmap needs satisfied: true and evidence in the ticket; a human may override a roadmap dependency with cp approve <id> requirements --override-dependency <ref> --note \"<why>\"", "operator");
    return result("handoff", "wait", { code: "dependency-unmet", reasons: unmet.map((d) => d.ref), next: ctx.run.blocker.clearedBy });
  }
  // Freeze (§7.1): byte copies plus handoff.json; a later freeze goes to handoff-r<k>/ (§6.1).
  // §8 rule 2, publication reconcile: Each destination is compared with the hash the approval recorded. A half that is
  // already applied is adopted; a missing one is completed; a destination that holds other bytes is ambiguous.
  const k = ctx.run.handoffRevision + 1;
  const dirName = k === 1 ? "handoff" : `handoff-r${k}`;
  const hd = join(ctx.dir, dirName);
  const adopted = [];
  const place = (src, name, want) => {
    const dst = join(hd, name);
    if (existsSync(dst)) {
      if (fileHash(dst) !== want) throw new CpError("block", "reconcile-ambiguous", `${dirName}/${name} exists with other bytes than the approved ${want.slice(7, 19)}`);
      adopted.push(`${dirName}/${name}`);
    } else copyFile(src, dst);
  };
  if (existsSync(hd) && !existsSync(join(hd, "requirements.md")) && !existsSync(join(hd, "prd.md")) && !existsSync(join(hd, "handoff.json")) && readdirSync(hd).length) {
    throw new CpError("block", "reconcile-ambiguous", `${dirName}/ already exists but run.json does not record it`);
  }
  place(tp, "requirements.md", ticketHash);
  crashPoint("freeze-after-requirements");
  place(join(ctx.root, PRD_PATH), "prd.md", prdHash);
  crashPoint("freeze-after-prd");
  let prdChange = null;
  if (prdChangeRef !== undefined) {
    place(join(ctx.dir, "discovery", "prd-change.md"), "prd-change.md", prdChangeRef);
    prdChange = { path: `${dirName}/prd-change.md`, sha256: prdChangeRef };
  }
  let roadmap = null;
  if (fm.roadmap_revision) {
    place(roadmapForTicket(ctx).path, "roadmap.md", fm.roadmap_revision);
    roadmap = { path: `${dirName}/roadmap.md`, sha256: fileHash(join(hd, "roadmap.md")) };
  }
  const hj = {
    schemaVersion: 1, changeId: ctx.id, revision: k, dir: dirName,
    requirements: { path: `${dirName}/requirements.md`, sha256: ticketHash },
    prd: { path: `${dirName}/prd.md`, sha256: prdHash },
    roadmap, ...(prdChange ? { prdChange } : {}), approval: { path: approvalFile, sha256: fileHash(join(ctx.dir, approvalFile)) },
    milestone: fm.milestone ?? null, slice: fm.slice ?? null,
    dependencies: fm.dependencies || [], adrs: fm.adrs || [], frozenAt: nowIso(),
  };
  ctx.writeJson(`${dirName}/handoff.json`, hj, "requirements-handoff");
  if (adopted.length) ctx.event("RECONCILED", { what: "freeze", adopted });
  ctx.run.handoffRevision = k;
  ctx.run.pins.requirements = ticketHash;
  ctx.run.pins.prd = prdHash;
  ctx.run.pins.roadmap = roadmap ? roadmap.sha256 : null;
  ctx.event("FROZEN", { ...(approval.overrides?.length ? { overrides: approval.overrides } : {}), dir: dirName, requirements: ticketHash, prd: prdHash, roadmap: ctx.run.pins.roadmap, ...(prdChangeRef ? { prdChange: prdChangeRef } : {}) });
  if (ctx.run.stage === "requirements-approval") {
    ctx.setState({ stage: "entry", status: "active" }, "approved, dependencies satisfied; snapshot frozen");
    return result("handoff", "pass", { evidence: [hj.requirements, hj.prd], next: `cp gate ${ctx.id} entry` });
  }
  // A re-approval after the freeze (AS-06): invalidate plan and later evidence (§6.1).
  ctx.run.pins.plan = null;
  ctx.run.pins.planReview = null;
  ctx.event("INVALIDATED", { what: ["plan", "plan-approval", "reviews", "evidence"], why: `new requirements revision ${dirName}` });
  ctx.setState({ stage: ctx.run.worktree.path ? "planning" : "entry", status: "active" }, "new requirements revision");
  return result("handoff", "pass", { reasons: [`re-frozen as ${dirName}/; the plan must be redone against it`], next: `cp start ${ctx.id} plan` });
}

/** `cp resume` (§8.2): a requirements approval that was recorded but never frozen is completed against the recorded hashes. */
export function reconcileFreeze(ctx) {
  if (ctx.run.stage !== "requirements-approval") return null;
  const last = ctx.approvals().filter((a) => a.subject === "requirements" && a.decision === "approved").pop();
  if (!last) return null;
  const evs = ctx.events();
  let iRec = -1;
  evs.forEach((e, i) => { if (e.type === "APPROVAL_RECORDED" && e.file === last.file) iRec = i; });
  if (iRec < 0 || evs.some((e, i) => i > iRec && e.type === "FROZEN")) return null;
  ctx.event("RECONCILED", { what: "approval", adopted: last.file });
  return handoffGateAndFreeze(ctx, last, last.file);
}

// ---------------------------------------------------------------- I1 entry

export function gateEntry(ctx) {
  if (ctx.run.stage !== "entry") throw reject("out-of-order", `entry gate runs in stage entry, run is in ${ctx.run.stage}`);
  // The worktree of a retired-or-not run that holds checkpoints is no longer ambiguous: retiring it is a recorded operator action.
  if (needsRetire(ctx)) {
    ctx.block("retire-required", `the run came back through discovery after implementation started (worktree ${ctx.run.worktree.path}${ctx.run.pr.number ? `, PR #${ctx.run.pr.number}` : ""}); the old worktree and branch must be retired before a new one is created`, `cp retire ${ctx.id} --reason "<why>", then cp gate ${ctx.id} entry`);
    return result("entry", "block", { code: "retire-required", next: ctx.run.blocker.clearedBy });
  }
  if (onLightRoute(ctx) && greenfieldState(ctx).active) return fallBackToFull(ctx, "greenfield onboarding requires a PRD and the full route");
  const v = loadProfile(ctx, { requirePinned: false });
  // onboarding-required has a route: cp-onboard (existing repository), the greenfield route, or re-onboarding after profile drift.
  const ob = entryOnboardingBlock(ctx, v);
  if (ob) {
    ctx.block("onboarding-required", ob.detail, ob.clearedBy);
    return result("entry", "block", { code: "onboarding-required", reasons: ob.reasons, next: ob.clearedBy });
  }
  const p = v.profile;
  // Handoff still intact?
  const hd = ctx.handoffDirName();
  const hjPath = join(ctx.dir, hd, "handoff.json");
  const hErr = [];
  if (!existsSync(hjPath)) hErr.push(`${hd}/handoff.json missing`);
  else {
    const hj = JSON.parse(readText(hjPath));
    hErr.push(...validate("requirements-handoff", hj));
    for (const ref of [hj.requirements, hj.prd, hj.roadmap, hj.prdChange].filter(Boolean)) {
      if (!existsSync(join(ctx.dir, ref.path)) || fileHash(join(ctx.dir, ref.path)) !== ref.sha256) hErr.push(`${ref.path} does not match its frozen hash`);
    }
    if (hj.requirements.sha256 !== ctx.run.pins.requirements) hErr.push("frozen requirements do not match the run pin");
    if (onLightRoute(ctx) ? hj.approval !== null || hj.prd !== null : !hj.approval || !hj.prd) hErr.push("the requirements handoff does not match the entry route");
  }
  if (hErr.length) {
    if (onLightRoute(ctx)) return fallBackToFull(ctx, hErr.join("; "));
    ctx.setState({ stage: "requirements-approval" }, "handoff invalid");
    ctx.wait("handoff-invalid", hErr.join("; "), `cp approve ${ctx.id} requirements --approver "<name>"`, "approver");
    return result("entry", "return", { code: "handoff-invalid", reasons: hErr });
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
  const wtRoot = resolveWorktreeRoot(ctx, p);
  const wt = join(wtRoot, ctx.id);
  const branch = `${p.publication.branch_prefix}${ctx.id}`;
  if (existsSync(wt)) {
    const head = G.headSha(wt);
    const br = G.git(wt, ["rev-parse", "--abbrev-ref", "HEAD"]);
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
  return result("entry", "pass", { evidence: [{ path: PROFILE_PATH, sha256: v.hash }], next: `cp start ${ctx.id} plan` });
}

export { revisionOf };
