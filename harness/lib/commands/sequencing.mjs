// The sequencing stage. cp-roadmap writes or revises context/foundation/roadmap.md and selects one slice;
// the runner gates it (D3), pins the roadmap hash and the slice, and moves the slice's status forward (never backward).
//
// Slice status sync points (the only writers of a slice status; a skill writes `planned` for a new slice and never changes one):
//   D3  `cp gate <id> roadmap` accepts the selection: the selected slice moves planned → in-progress (it is claimed by this change).
//                   The runner does it before it pins the roadmap, so the pinned, approved and frozen bytes already say in-progress.
//   close  `cp close <id>` of a merged PR: the slice moves to done (from planned or in-progress).
// A target at or below the slice's current status changes nothing (event ROADMAP_STATUS_SKIPPED). A sync never blocks a transition.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readText, readJson, fileHash, atomicWrite, revisionHash } from "../util.mjs";
import { validateLedger } from "../validators.mjs";
import { parseRoadmap, validateRoadmapText, roadmapSnapshot, LEGACY_MESSAGE, isLegacyRoadmap, resolveSlice, setSliceStatus, sliceDependencies, roadmapChangedBeyondStatus } from "../roadmap.mjs";
import { result } from "./common.mjs";
import { ROADMAP_PATH, PRD_PATH, openBlockingQuestions, latestSelection, roadmapEdited, unexplainedMoves } from "./discovery.mjs";

/** The roadmap exactly as the last D3 pin took it (runner-written). A resync compares against it, never against whatever is on disk. */
export const BASELINE = "discovery/roadmap-baseline.md";

/** What `cp start <id> roadmap` records in the attempt: the roadmap the gate compares versions, IDs and statuses against.
 *  Once pins.roadmap is set the baseline is a copy that hashes to the pin (the D3 baseline file, or the frozen
 *  handoff*\/roadmap.md); the disk is never the baseline then. No such copy: `{ blocked }`. A drift from it is accepted only when it is status-only and
 *  every moved status is explained by a chained, recorded runner sync; otherwise the baseline stays the copy and the gate refuses unless the skill
 *  writes a proper revision. Without a pin the baseline is the disk, except that a failed attempt's baseline is carried forward. */
export function roadmapStartDetails(ctx) {
  const p = join(ctx.root, ROADMAP_PATH);
  const prd = ctx.run.pins.prd;
  const pin = ctx.run.pins.roadmap;
  const text = existsSync(p) ? readText(p) : null;
  if (pin) {
    const cands = [join(ctx.dir, BASELINE), ...(ctx.run.handoffRevision >= 1 ? [join(ctx.dir, ctx.handoffDirName(), "roadmap.md")] : [])];
    const bp = cands.find((f) => existsSync(f) && fileHash(f) === pin);
    if (!bp) return { blocked: { code: "roadmap-baseline-missing", detail: `the roadmap pinned at D3 (${pin.slice(7, 19)}) has no copy that hashes to the pin (${BASELINE}${ctx.run.handoffRevision >= 1 ? `, ${ctx.handoffDirName()}/roadmap.md` : ""}), so the roadmap on disk cannot serve as the baseline`, clearedBy: `restore ${BASELINE} from a copy that hashes to the pin (cp hash ${ctx.id} ${BASELINE}), or close the change` } };
    const bt = readText(bp);
    if (text === null) return { roadmapBefore: roadmapSnapshot(bt), prd, unexplainedDrift: [] };
    if (revisionHash(bt) === revisionHash(text) || !roadmapEdited(ctx, bt, text)) return { roadmapBefore: roadmapSnapshot(text), prd };
    return { roadmapBefore: roadmapSnapshot(bt), prd, unexplainedDrift: unexplainedMoves(ctx, bt, text) };
  }
  if (text === null) return { roadmapBefore: null, prd };
  const evs = ctx.events();
  const diskSha = revisionHash(text);
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i];
    if (e.type === "SLICE_SELECTED" || e.type === "ROADMAP_WRITTEN") break;
    if (e.type === "GUARD_RESULT" && e.gate === "D3" && e.code === "roadmap-invalid" && "baseline" in e) {
      if (!e.baseline?.malformed) return { roadmapBefore: e.baseline, prd };
      // A legacy or malformed baseline is carried forward until a human changes the file. A disk file that is exactly what a refused attempt wrote
      // (a model's "conversion") is never accepted: the baseline stays the original, so the gate refuses it again.
      if (e.written?.sha256 === diskSha) return { roadmapBefore: e.baseline, prd, refusedBytes: true };
      break;
    }
  }
  return { roadmapBefore: roadmapSnapshot(text), prd };
}

/** After the freeze, the foundation roadmap differs from the approved copy in more than forward status moves. Any other byte voids the
 *  approval (§7.1, §7.3). Runner status syncs, including another change's `done`, are tolerated: they are bookkeeping, forward only. */
export function roadmapEditedSinceApproval(ctx) {
  if (!ctx.run.pins.requirements || !ctx.run.pins.roadmap) return false;
  const frozen = join(ctx.dir, ctx.handoffDirName(), "roadmap.md");
  if (!existsSync(frozen)) return false; // the frozen copy's absence or tampering is the snapshot check's concern
  const p = join(ctx.root, ROADMAP_PATH);
  return !existsSync(p) || roadmapEdited(ctx, readText(frozen), readText(p));
}

/** Before the freeze, the foundation roadmap is no longer the revision the run pinned at D3 (for example another change closed and moved a status). */
export function roadmapDrift(ctx) {
  const pin = ctx.run.pins.roadmap;
  const p = join(ctx.root, ROADMAP_PATH);
  return Boolean(pin && existsSync(p) && fileHash(p) !== pin);
}

/** The frozen handoff of the current revision, or null. */
export function frozenHandoff(ctx) {
  if (ctx.run.handoffRevision < 1) return null;
  const p = join(ctx.dir, ctx.handoffDirName(), "handoff.json");
  try { return existsSync(p) ? readJson(p) : null; } catch { return null; }
}

const legacyClearedBy = (ctx, refused = false) => (refused ? "the file is exactly what a refused attempt wrote; edit it by hand (any change) and commit. " : "") + `a human converts ${ROADMAP_PATH} to cp-roadmap format by hand (M-<n> milestones, M-<n>/S-<m> slices; done work as Status: done) and commits it; cp-roadmap never rewrites a roadmap in another format. Then cp resume ${ctx.id} --clear and cp start ${ctx.id} roadmap`;
const short = (h) => (h ? String(h).replace("sha256:", "").slice(0, 12) : String(h));

export function routeRoadmap(ctx, h) {
  const a = ctx.run.attempt;
  const before = a.details?.roadmapBefore || null;
  const lerr = validateLedger(ctx.ledger());
  if (lerr.length) {
    ctx.block("ledger-invalid", `discovery/questions.json invalid: ${lerr.join("; ")}`);
    return result("roadmap", "block", { code: "ledger-invalid", reasons: lerr });
  }
  if (h.status === "blocked") {
    const b = h.blockers[0];
    const why = h.blockers.map((x) => x.detail);
    ctx.event("GUARD_RESULT", { gate: "D3", result: "block", code: b.code, reasons: why });
    // §5 D3: `return` to D2 if the slice is undefined: the open question goes back to cp-shape.
    if (b.code === "slice-undefined") {
      ctx.event("GUARD_RESULT", { gate: "D3", result: "return", code: "slice-undefined", reasons: why, questions: h.questions });
      ctx.setState({ stage: "shaping", status: "active", currentStep: null }, "the slice is undefined; the decision goes back to shaping");
      return result("roadmap", "return", { code: "slice-undefined", reasons: why, next: `cp start ${ctx.id} shape   (cp-shape asks ${h.questions.join(", ")}; then cp-ticket, which can raise needs-sequencing again)` });
    }
    const clearedBy = {
      "prd-revision-mismatch": `restore the pinned PRD revision, then cp resume ${ctx.id} --clear and cp start ${ctx.id} roadmap`,
      "roadmap-invalid": before?.legacy ? legacyClearedBy(ctx, a.details?.refusedBytes) : `repair ${ROADMAP_PATH} by hand (the format is in cp-roadmap references/roadmap-format.md), then cp resume ${ctx.id} --clear and cp start ${ctx.id} roadmap`,
    }[b.code];
    ctx.block(b.code, b.detail, clearedBy);
    return result("roadmap", "block", { code: b.code, reasons: why, next: clearedBy });
  }
  const open = openBlockingQuestions(ctx);
  if (h.status === "needs-input" || open.length) {
    const first = open[0] || { id: h.questions[0] };
    ctx.wait("question-open", `blocking question(s) open: ${open.map((q) => q.id).join(", ") || h.questions.join(", ")}`,
      `cp answer ${ctx.id} ${first.id} --answer "…" --by "<name>", then cp start ${ctx.id} roadmap`, "approver");
    return result("roadmap", "wait", { code: "question-open", next: ctx.run.blocker.clearedBy });
  }
  // A completed handoff against a baseline that is not cp format is refused outright: the gate never pins or selects in a legacy roadmap.
  if (before?.legacy) {
    const wp = join(ctx.root, ROADMAP_PATH);
    ctx.event("GUARD_RESULT", { gate: "D3", result: "block", code: "roadmap-invalid", legacy: true, reasons: [LEGACY_MESSAGE], ...(existsSync(wp) ? { written: { path: ROADMAP_PATH, sha256: fileHash(wp) }, baseline: before } : {}) });
    ctx.block("roadmap-invalid", LEGACY_MESSAGE, legacyClearedBy(ctx, a.details?.refusedBytes));
    return result("roadmap", "block", { code: "roadmap-invalid", reasons: [LEGACY_MESSAGE], next: legacyClearedBy(ctx, a.details?.refusedBytes) });
  }
  // completed: the roadmap on disk passes the roadmap gate, and the selection resolves in it.
  const rp = join(ctx.root, ROADMAP_PATH);
  const back = (errors, written = null) => {
    // The event remembers what the attempt left on disk and the baseline it was written against (see roadmapStartDetails).
    ctx.event("GUARD_RESULT", { gate: "D3", result: "return", code: "roadmap-invalid", reasons: errors, ...(written ? { written: { path: ROADMAP_PATH, sha256: written }, baseline: before } : {}) });
    return result("roadmap", "return", { code: "roadmap-invalid", reasons: errors, next: `cp start ${ctx.id} roadmap` });
  };
  if (!existsSync(rp)) return back([`${ROADMAP_PATH} does not exist`]);
  const text = readText(rp);
  const hash = fileHash(rp);
  const pin = ctx.run.pins.prd;
  const errors = [];
  // D3 never pins a roadmap the runner's own classifier flags as legacy: the next change would start from a baseline it refuses.
  if (isLegacyRoadmap(text)) errors.push(`roadmap-invalid: ${LEGACY_MESSAGE}`);
  const pp = join(ctx.root, PRD_PATH);
  if (!existsSync(pp) || fileHash(pp) !== pin) errors.push(`${PRD_PATH} is not the PRD revision the run pinned (${short(pin)}); a roadmap is built from the pinned PRD`);
  const foundation = existsSync(join(ctx.root, "context", "foundation")) ? readdirSync(join(ctx.root, "context", "foundation")) : [];
  const v = validateRoadmapText(text, { prdHash: pin, before, currentSha: hash, foundationFiles: foundation });
  errors.push(...v.errors);
  const sel = h.selection;
  const slice = sel ? resolveSlice(v.parsed, sel.milestone, sel.slice) : null;
  if (sel && !slice) errors.push(`the selected milestone ${sel.milestone} and slice ${sel.slice} do not resolve in the roadmap on disk`);
  if (slice && slice.status === "done") errors.push(`slice ${slice.id} is done: there is nothing left to select`);
  if (errors.length) return back(errors, hash);

  const version = v.frontmatter.version;
  const revision = !before || before.sha256 !== hash;
  ctx.event("ROADMAP_WRITTEN", { roadmap: { path: ROADMAP_PATH, sha256: hash, version, status: v.frontmatter.status }, from: before?.sha256 ?? null, revision, prd: pin });
  // Forward-only sync (D3): the selected slice is claimed by this change. The runner edits before it pins, so the pin is the final bytes.
  let finalHash = hash;
  // A slice already in-progress was claimed by an earlier selection (maybe another change). Never blocks; the warning is in the event and the result.
  const warnings = [];
  const ownBefore = ctx.events().some((e) => e.type === "SLICE_SELECTED" && e.slice === slice.id); // this run's own earlier selection is no other claim
  if (slice.status === "in-progress" && !ownBefore) {
    const other = otherClaim(ctx, slice.id);
    warnings.push(`slice ${slice.id} is already in-progress${other ? ` (selected by change ${other})` : " (claimed by an earlier selection)"}; two changes may deliver it`);
  }
  const sync = setSliceStatus(text, slice.id, "in-progress");
  if (sync.changed) {
    atomicWrite(rp, sync.text);
    finalHash = fileHash(rp);
    ctx.event("ROADMAP_STATUS_SYNCED", { slice: slice.id, from: sync.from, to: sync.to, before: hash, after: finalHash, why: "D3: slice selected" });
  } else ctx.event("ROADMAP_STATUS_SKIPPED", { slice: slice.id, status: sync.from, target: "in-progress", why: "D3: already at or past in-progress" });
  const deps = sliceDependencies(parseRoadmap(readText(rp)), slice.id);
  ctx.event("SLICE_SELECTED", { milestone: sel.milestone, slice: slice.id, roadmap: finalHash, version, prd: pin, dependencies: deps, ...(warnings.length ? { warnings } : {}) });
  atomicWrite(join(ctx.dir, BASELINE), readText(rp)); // the baseline for a later resync
  ctx.run.pins.roadmap = finalHash;
  ctx.setState({ stage: "requirements", status: "active", currentStep: null }, "slice selected");
  const blocking = deps.filter((d) => d.kind === "blocks");
  return result("D3", "pass", {
    evidence: [{ path: ROADMAP_PATH, sha256: finalHash }],
    reasons: [...warnings.map((w) => `WARNING: ${w}`), `slice ${slice.id} selected in roadmap version ${version}${revision ? "" : " (no new revision)"}; it is now ${sync.to}`, blocking.length ? `blocking dependencies the ticket must carry: ${blocking.map((d) => `${d.ref} (${d.status})`).join(", ")}` : "no blocking dependencies"],
    next: `cp start ${ctx.id} ticket   (cp-ticket pins the roadmap revision, milestone, slice and the blocking dependencies; one approval then covers the ticket, the PRD and the roadmap)`,
  });
}

/** The other change (if any) whose events show it selected this slice. */
function otherClaim(ctx, sliceId) {
  const cd = join(ctx.root, "context", "changes");
  if (!existsSync(cd)) return null;
  for (const n of readdirSync(cd)) {
    if (n === ctx.id) continue;
    try { if (readText(join(cd, n, "events.jsonl")).split("\n").some((l) => l.includes("SLICE_SELECTED") && l.includes(`"slice":"${sliceId}"`))) return n; } catch { /* no log */ }
  }
  return null;
}

/** `cp close` of a merged PR: the run's slice moves to done (forward only). Never throws and never blocks the close. */
export function syncRoadmapDone(ctx) {
  try {
    const hj = frozenHandoff(ctx);
    if (!hj?.roadmap || !hj.slice) return [];
    const rp = join(ctx.root, ROADMAP_PATH);
    if (!existsSync(rp)) { ctx.event("ROADMAP_STATUS_SKIPPED", { slice: hj.slice, target: "done", why: `${ROADMAP_PATH} does not exist` }); return []; }
    const text = readText(rp);
    const r = setSliceStatus(text, hj.slice, "done");
    if (r.from === null) { ctx.event("ROADMAP_STATUS_SKIPPED", { slice: hj.slice, target: "done", why: "the slice is not in the current roadmap" }); return []; }
    if (!r.changed) { ctx.event("ROADMAP_STATUS_SKIPPED", { slice: hj.slice, status: r.from, target: "done", why: "already done (forward only)" }); return []; }
    const before = fileHash(rp);
    atomicWrite(rp, r.text);
    ctx.event("ROADMAP_STATUS_SYNCED", { slice: hj.slice, from: r.from, to: "done", before, after: fileHash(rp), why: "the change merged (cp close)" });
    return [`roadmap slice ${hj.slice}: ${r.from} → done (${ROADMAP_PATH}; commit it)`];
  } catch (e) {
    ctx.event("ROADMAP_STATUS_SKIPPED", { target: "done", why: `sync failed: ${String(e.message).slice(0, 120)}` });
    return [];
  }
}

export { latestSelection };
