// Presentation of what a revision costs (revise-and-amend plan, phase 3). Pure reads: no evidence binding is relaxed.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readJson, sha7 } from "./util.mjs";
import { feedbackRecords, allItems } from "./feedback.mjs";
import { uiQaAcs } from "./commands/common.mjs";

const STATUSES = ["open", "fixed", "verified", "persists", "deferred", "out-of-scope", "dropped", "amended"];

/** Open-item counts by status. */
export function itemCounts(items) {
  const by = {};
  for (const s of STATUSES) by[s] = items.filter((i) => i.status === s).length;
  return by;
}

/**
 * The "Revision r" block: items by status, what stays valid, what goes stale and re-runs.
 * `pending` (dry run) describes a revision that would be recorded: { items: [{id,title}], withdraws, drafts }.
 * Returns null when there is neither a feedback record nor a pending revision.
 */
export function revisionSummary(ctx, pending = null) {
  const recs = feedbackRecords(ctx);
  if (!recs.length && !pending) return null;
  const r = ctx.run;
  const last = recs.length ? recs[recs.length - 1].rec : null;
  const revision = pending ? pending.revision ?? (last ? last.revision : 0) + 1 : last.revision;
  const all = allItems(ctx);
  const items = pending ? [...all, ...pending.items.map((i) => ({ ...i, revision, status: "open" }))] : all;
  const counts = itemCounts(items.filter((i) => pending || i.revision === revision));
  const evs = ctx.events();
  const approvals = [...new Set(evs.filter((e) => e.type === "APPROVAL_RECORDED" && e.decision === "approved").map((e) => e.subject))];
  const cpDir = join(ctx.dir, "evidence", "checkpoints");
  const carried = [], checkpoints = [];
  if (existsSync(cpDir)) {
    for (const f of readdirSync(cpDir).filter((x) => x.endsWith(".json")).sort()) {
      let c; try { c = readJson(join(cpDir, f)); } catch { continue; }
      const id = f.replace(/\.json$/, "");
      checkpoints.push(id);
      if ((c.carried || []).some((x) => x.planHash === r.pins.plan)) carried.push(id);
    }
  }
  const kept = {
    approvals,
    planRevision: r.pins.plan ? sha7(r.pins.plan) : null,
    checkpoints,
    carriedCheckpoints: carried,
    pr: r.pr?.number ?? null,
  };
  const stale = [
    { what: "local check", why: "re-runs when the code tree changes (any fix to code)" },
    { what: "CI", why: "re-queried when the PR head moves (the fix is pushed)" },
    { what: "implementation review", why: "re-runs when the code tree changes; it must also account for each feedback item" },
  ];
  const qa = uiQaAcs(ctx);
  if (qa.length) stale.push({ what: "UI QA", why: `advisory: bound to the code tree, so ${qa.join(", ")} need a fresh cp-qa pass if the fix changes the tree; readiness requires it`, advisory: true });
  const manual = [];
  const evd = join(ctx.dir, "evidence");
  if (existsSync(evd)) {
    for (const f of readdirSync(evd).filter((x) => /^qa-manual-[0-9a-f]{7}\.json$/.test(x))) {
      try { for (const e of readJson(join(evd, f)).entries || []) if (e.ac && !manual.includes(e.ac)) manual.push(e.ac); } catch { /* unreadable */ }
    }
  }
  if (manual.length) stale.push({ what: "manual QA", why: `entries for ${manual.join(", ")} are bound to the code tree and are recorded again if it changes (cp qa --manual)` });
  const A = r.amendment;
  return {
    revision, pending: !!pending,
    items: counts,
    ...(pending ? { wouldRecord: pending.items.map((i) => i.id), withdrawsReadiness: pending.withdraws, marksDraft: pending.drafts } : {}),
    kept, stale,
    amendment: A ? { n: A.n, status: A.status, items: A.items } : null,
  };
}

/** Human text for the block. */
export function revisionLines(s) {
  const L = [`Revision ${s.revision}${s.pending ? " (dry run: nothing recorded)" : ""}`];
  L.push(`  items: ${Object.entries(s.items).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(", ") || "none"}`);
  if (s.pending) {
    L.push(`  would record: ${s.wouldRecord.join(", ")}`);
    L.push(`  readiness: ${s.withdrawsReadiness ? "withdrawn (the PR is turned back into a draft)" : "not withdrawn (the PR is not ready)"}`);
  }
  L.push(`  kept: approvals ${s.kept.approvals.join(", ") || "none"}; plan ${s.kept.planRevision || "none"}; checkpoints ${s.kept.checkpoints.join(", ") || "none"}${s.kept.carriedCheckpoints.length ? ` (carried: ${s.kept.carriedCheckpoints.join(", ")})` : ""}; PR ${s.kept.pr ? `#${s.kept.pr}` : "none"}`);
  L.push("  stale, will re-run:");
  for (const x of s.stale) L.push(`    - ${x.what}${x.advisory ? " [advisory]" : ""}: ${x.why}`);
  if (s.amendment) L.push(`  amendment A${s.amendment.n}: ${s.amendment.status} (${s.amendment.items.join(", ")})`);
  return L;
}
