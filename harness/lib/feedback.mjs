// Feedback records on an open PR (contracts §4, §6.1, D-10): feedback/rev-<r>.json, item lifecycle, accounting.
// Pure reads plus the one writer; shared by the runner commands and the cp-implement / cp-impl-review helpers.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readJson } from "./util.mjs";
import { sections } from "./markdown.mjs";

export const FEEDBACK_DIR = "feedback";
export const feedbackRel = (r) => `${FEEDBACK_DIR}/rev-${r}.json`;
/** Item states that still hold readiness back until a review verified them or a human dropped them. */
export const UNRESOLVED = ["open", "fixed", "persists", "deferred", "out-of-scope"];
/** Reported by cp-implement as not fixed: they wait for a human amendment, a replan, or `cp revise --drop`. */
export const NOT_FIXED = ["deferred", "out-of-scope"];

/** Every feedback record on disk, oldest revision first: [{ file, rec }]. */
export function feedbackRecords(ctx) {
  const d = join(ctx.dir, FEEDBACK_DIR);
  if (!existsSync(d)) return [];
  return readdirSync(d).filter((f) => /^rev-\d+\.json$/.test(f))
    .map((f) => ({ file: `${FEEDBACK_DIR}/${f}`, rec: readJson(join(d, f)) }))
    .sort((a, b) => a.rec.revision - b.rec.revision);
}

export function allItems(ctx) {
  return feedbackRecords(ctx).flatMap(({ file, rec }) => rec.items.map((it) => ({ ...it, revision: rec.revision, file })));
}

export function saveRecord(ctx, file, rec) {
  ctx.writeJson(file, rec, "feedback");
}

/** An item the next review must account for at `tree`: fixed or persisting, or verified under another code tree (§7.3). */
export function needsAccounting(it, tree) {
  return it.status === "fixed" || it.status === "persists" || (it.status === "verified" && it.verifiedTree !== tree);
}

/** Readiness gaps for feedback items at the current code tree (I9). */
export function feedbackGaps(ctx, tree) {
  const gaps = [];
  for (const it of allItems(ctx)) {
    if (UNRESOLVED.includes(it.status)) gaps.push(`feedback item ${it.id} (${it.title}) is ${it.status}${NOT_FIXED.includes(it.status) ? ": amend or replan, or a human drops it (cp revise --drop)" : ""}`);
    else if (it.status === "verified" && it.verifiedTree !== tree) gaps.push(`feedback item ${it.id} was verified at another code tree; the review of the current tree must verify it again`);
  }
  return gaps;
}

/** Apply status updates ([{ id, patch }]) and persist the touched records. Returns the applied updates. */
export function updateItems(ctx, updates) {
  const applied = [];
  for (const { file, rec } of feedbackRecords(ctx)) {
    let touched = false;
    for (const it of rec.items) {
      const u = updates.find((x) => x.id === it.id);
      if (!u) continue;
      Object.assign(it, u.patch);
      touched = true;
      applied.push({ id: it.id, status: it.status });
    }
    if (touched) saveRecord(ctx, file, rec);
  }
  return applied;
}

/** The `## Feedback Items` table of an implementation review report: [{ id, status, evidence }]. */
export function parseFeedbackItems(text) {
  const sec = sections(text.replace(/\r\n?/g, "\n")).find((s) => s.title === "Feedback Items");
  if (!sec) return null;
  const rows = sec.text.split("\n").filter((l) => /^\s*\|/.test(l)).slice(2)
    .map((l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
  return rows.map((r) => ({ id: (r[0] || "").replace(/[*`]/g, ""), status: (r[1] || "").toLowerCase().split(/[\s(]/)[0], evidence: r[2] || "" }))
    .filter((r) => /^FB\d+\.\d+$/.test(r.id));
}

const REPORT_STATUSES = ["verified", "persists", "withdrawn"];

/**
 * Check a report's accounting against the records: every item that needs accounting appears exactly once as verified or
 * persists (verified needs evidence); a dropped item may appear only as withdrawn. Returns { errors, rows }.
 */
export function accountReport(ctx, text, tree) {
  const items = allItems(ctx);
  const rows = parseFeedbackItems(text) || [];
  const errors = [];
  const seen = new Set();
  for (const r of rows) {
    const it = items.find((x) => x.id === r.id);
    if (seen.has(r.id)) errors.push(`## Feedback Items lists ${r.id} twice`);
    seen.add(r.id);
    if (!it) { errors.push(`## Feedback Items ${r.id} is not a recorded feedback item`); continue; }
    if (!REPORT_STATUSES.includes(r.status)) { errors.push(`## Feedback Items ${r.id}: status must be verified, persists or withdrawn`); continue; }
    if (r.status === "withdrawn" && it.status !== "dropped") errors.push(`## Feedback Items ${r.id}: withdrawn is only for an item a human dropped (cp revise --drop)`);
    if (r.status !== "withdrawn" && !needsAccounting(it, tree)) errors.push(`## Feedback Items ${r.id}: nothing to account for (the item is ${it.status})`);
    if (r.status === "verified" && !r.evidence.trim()) errors.push(`## Feedback Items ${r.id}: verified needs evidence (path:line at the reviewed head)`);
  }
  for (const it of items) if (needsAccounting(it, tree) && !seen.has(it.id)) errors.push(`## Feedback Items must account for ${it.id} (${it.status}) as verified or persists`);
  return { errors, rows };
}

// ---------------------------------------------------------------- cp-implement fix-feedback handoffs

/** The open feedback repair the attempt belongs to, or null. */
export function feedbackRepairOf(ctx, attempt) {
  const rp = ctx.run.repair;
  return rp && rp.kind === "feedback" && attempt && attempt.step === rp.step ? rp : null;
}

const openItems = (ctx, revision) => allItems(ctx).filter((it) => it.revision === revision && it.status === "open");

/** Handoff rules for a fix-feedback attempt (§6.1): one outcome per open item; deferred cites; the diff matches the outcomes. */
export function feedbackHandoffErrors(ctx, h, rp, actualDiff) {
  const errors = [];
  const open = openItems(ctx, rp.revision);
  const outs = h.feedbackOutcomes || [];
  const seen = new Set();
  for (const o of outs) {
    if (seen.has(o.item)) errors.push(`feedbackOutcomes lists ${o.item} twice`);
    seen.add(o.item);
    if (!open.some((it) => it.id === o.item)) errors.push(`feedbackOutcomes ${o.item} is not an open item of revision ${rp.revision}`);
    if (o.outcome === "deferred" && !o.cites) errors.push(`feedbackOutcomes ${o.item}: deferred must cite the approved plan line or AC it contradicts (cites)`);
  }
  for (const it of open) if (!seen.has(it.id)) errors.push(`feedbackOutcomes must report ${it.id} as fixed, deferred or out-of-scope`);
  const fixed = outs.some((o) => o.outcome === "fixed");
  if (actualDiff) {
    if (!fixed && actualDiff.length) errors.push("every item is deferred or out-of-scope, so the diff must be empty; revert it or fix at least one item");
    if (fixed && !actualDiff.length) errors.push("an item is reported fixed but the diff is empty");
  }
  return errors;
}

/** Set the item statuses from the accepted handoff (open items only, so a re-run or an adopted checkpoint is idempotent). */
export function applyOutcomes(ctx, h, rp, { step, commit = null }) {
  const open = new Set(openItems(ctx, rp.revision).map((it) => it.id));
  const updates = (h.feedbackOutcomes || []).filter((o) => open.has(o.item)).map((o) => ({
    id: o.item,
    patch: { status: o.outcome, step, ...(commit ? { commit } : {}), ...(o.cites ? { cites: o.cites } : {}), outcomeDetail: o.detail },
  }));
  if (!updates.length) return [];
  const applied = updateItems(ctx, updates);
  ctx.event("FEEDBACK_ITEMS_UPDATED", { revision: rp.revision, step, commit, items: applied });
  return applied;
}

// ---------------------------------------------------------------- amendment findings from cp-impl-review (D-10, phase 5)

/**
 * Record blocking `Fix route: amendment` findings of an accepted review as deferred items of a new, agent-opened revision
 * (source impl-review). No repair is opened for it: the items stay readiness gaps until a human drops them (cp revise --drop)
 * or, with plan amendments (phase 2), approves an amendment. Returns { file, rec }.
 */
export function recordAmendmentFindings(ctx, findings, report, tree) {
  const recs = feedbackRecords(ctx);
  const revision = (recs.length ? Math.max(...recs.map((x) => x.rec.revision)) : 0) + 1;
  const file = feedbackRel(revision);
  const r = ctx.run;
  const rec = {
    schemaVersion: 1, changeId: ctx.id, revision, by: "cp-impl-review", initiatedBy: "agent", source: "impl-review",
    reason: `review findings ${findings.map((f) => f.id).join(", ")} need a plan amendment (Fix route: amendment)`,
    items: findings.map((f, i) => ({
      id: `FB${revision}.${i + 1}`, title: f.title || `${f.id} (${report})`, detail: `${report} ${f.id}: the code follows the plan and the plan is wrong`,
      location: report, status: "deferred", cites: `${report} ${f.id}`,
    })),
    prNumber: r.pr?.number ?? null, prHead: r.pr?.headSha ?? null, codeTree: tree, planHash: r.pins.plan, withdrewReadiness: false, at: new Date().toISOString(),
  };
  saveRecord(ctx, file, rec);
  ctx.event("FEEDBACK_RECORDED", { revision, file, by: rec.by, initiatedBy: "agent", source: "impl-review", items: rec.items.map((x) => x.id), review: report });
  return { file, rec };
}
