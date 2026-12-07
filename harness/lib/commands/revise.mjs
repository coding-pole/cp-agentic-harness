// cp revise: feedback on an open PR goes into the same run (contracts §6.1, D-10).
//
// A revision records the feedback items, withdraws readiness when the PR was ready (intent first, §8: PR_DRAFT_INTENDED,
// markDraft, PR_MARKED_DRAFT, reconciled by cp resume), and opens a `feedback` repair (mode fix-feedback) that consumes no
// budget. From there the ordinary route takes over: checkpoint → verify → publish (same PR) → CI → review → ready.
// `cp revise --drop` is a human decision not to act on an item; it moves no state.
import { resolve } from "node:path";
import { CpError, reject, nowIso, readJson, sha7, crashPoint } from "../util.mjs";
import { assertEnabled } from "../state.mjs";
import { getAdapter } from "../adapter.mjs";
import { result, loadProfile, codeTree } from "./common.mjs";
import { prBody } from "./pr.mjs";
import { feedbackRecords, feedbackRel, saveRecord, updateItems, allItems, UNRESOLVED } from "../feedback.mjs";
import { revisionSummary } from "../revision-summary.mjs";
import { afterDrop } from "./amend.mjs";

const SOURCES = ["human", "code-review", "ci", "qa", "other"];

const text = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

function readItems(path, reason) {
  if (!path) return [{ title: reason, detail: "" }];
  let raw;
  try { raw = readJson(resolve(process.cwd(), String(path))); } catch (e) { throw new CpError("usage", "usage", `--items ${path} is not readable JSON: ${e.message}`); }
  if (!Array.isArray(raw) || !raw.length) throw new CpError("usage", "usage", "--items must be a non-empty JSON array of { title, detail, location? }");
  return raw.map((x, i) => {
    const title = text(x?.title);
    if (!title) throw new CpError("usage", "usage", `--items[${i}] needs a title`);
    return { title, detail: typeof x.detail === "string" ? x.detail : "", ...(text(x.location) ? { location: text(x.location) } : {}) };
  });
}

/** Revision numbers whose record exists but whose repair was never opened (an interrupted cp revise). */
function unopened(ctx) {
  const r = ctx.run;
  return feedbackRecords(ctx).filter(({ rec }) => rec.source !== "impl-review" && rec.source !== "amendment" && !rec.repairStep && !(r.repair?.kind === "feedback" && r.repair.revision === rec.revision)).pop() || null;
}

// ---------------------------------------------------------------- cp revise --drop

function dropItems(ctx, opts, agent) {
  if (agent) throw reject("human-only", "--drop records a human decision; --agent cannot drop an item (D-3)");
  const reason = text(opts.reason);
  if (!reason) throw new CpError("usage", "usage", 'cp revise <change-id> --drop <FB-id>[,…] --reason "<why>"');
  if (ctx.run.stage === "closed") throw reject("closed", "the run is closed");
  if (ctx.openAttempt()) throw reject("attempt-open", `attempt ${ctx.run.attempt.id} is unfinished; finish it or cp resume ${ctx.id}`);
  const ids = String(opts.drop).split(",").map((s) => s.trim()).filter(Boolean);
  if (!ids.length) throw new CpError("usage", "usage", "--drop needs one or more feedback item IDs (FB<r>.<k>)");
  const items = allItems(ctx);
  const rp = ctx.run.repair;
  const updates = [];
  for (const id of ids) {
    const it = items.find((x) => x.id === id);
    if (!it) throw reject("no-such-item", `${id} is not a recorded feedback item`);
    if (!UNRESOLVED.includes(it.status) || it.status === "fixed") throw reject("not-droppable", `${id} is ${it.status}; only an open, deferred, out-of-scope or persisting item is dropped`);
    const un = unopened(ctx);
    if (un && un.rec.revision === it.revision) throw reject("revision-unfinished", `${id} belongs to revision ${it.revision}, which was recorded but never opened its repair; cp resume ${ctx.id} completes it first`, { next: `cp resume ${ctx.id}` });
    if (it.status === "open" && rp?.kind === "feedback" && rp.revision === it.revision) throw reject("item-in-repair", `${id} is part of the pending repair ${rp.step}; cp-implement reports it deferred first`);
    if (it.status === "open" && ctx.run.amendment?.status === "repair-pending" && ctx.run.amendment.successorRevision === it.revision) throw reject("item-in-repair", `${id} is the fix of the approved amendment A${ctx.run.amendment.n}; its R step opens after the new phases`);
    updates.push({ id, patch: { status: "dropped", droppedReason: reason } });
  }
  if (opts["dry-run"]) {
    const out = result("revise", "pass", { reasons: [`dry run: would drop ${ids.join(", ")} (${reason}); nothing was written`], next: `cp revise ${ctx.id} --drop ${ids.join(",")} --reason "…"` });
    out.dryRun = true;
    out.revision = revisionSummary(ctx);
    return out;
  }
  const applied = updateItems(ctx, updates);
  ctx.event("FEEDBACK_ITEMS_UPDATED", { items: applied, reason, dropped: true });
  const amended = afterDrop(ctx, ids);
  if (amended) return amended;
  return result("revise", "pass", { reasons: [`dropped ${ids.join(", ")} (${reason})`], next: `cp ready ${ctx.id}` });
}

// ---------------------------------------------------------------- cp revise

export function cmdRevise(ctx, opts) {
  assertEnabled(ctx.root, ctx.id);
  // --agent marks an agent-initiated revision; the legacy `--by agent` still means the same, any other --by is ignored.
  const agent = (opts.agent !== undefined && opts.agent !== false && opts.agent !== "false") || /^agent$/i.test(text(opts.by));
  if (opts.reason === undefined && opts.drop === undefined) throw new CpError("usage", "usage", 'cp revise <change-id> [--agent] --reason "<summary>" [--source human|code-review|ci|qa|other] [--items file.json]  |  --drop <FB-id>[,…] --reason "<why>"');
  if (opts.drop !== undefined) return dropItems(ctx, opts, agent);
  const reason = text(opts.reason);
  if (!reason) throw new CpError("usage", "usage", '--reason "<one-line summary>" is required');
  const source = agent ? "code-review" : text(opts.source) || "human";
  if (!SOURCES.includes(source)) throw new CpError("usage", "usage", `--source is one of ${SOURCES.join(", ")}`);
  const items = readItems(opts.items, reason);
  const r = ctx.run;
  if (r.stage === "closed") throw reject("closed", "the run is closed");
  const open = ctx.openAttempt();
  if (open) throw reject("attempt-open", `attempt ${open.id} is unfinished; finish it or cp resume ${ctx.id}`);
  const stale = unopened(ctx);
  if (stale) throw reject("revision-unfinished", `revision ${stale.rec.revision} was recorded but its repair never opened; cp resume ${ctx.id} completes it`, { next: `cp resume ${ctx.id}` });

  let mode;
  if (r.stage === "ready-for-human-approval") mode = "withdraw";
  else if (r.stage === "pr-checks") {
    if (r.status === "blocked" && r.blocker?.code !== "budget-exhausted") throw reject("blocked", `${r.blocker.code}: ${r.blocker.clearedBy}`);
    // D-3: an exhausted budget is cleared by fresh human direction only; an agent's revision never overrides it.
    if (agent && r.status === "blocked") throw reject("human-only", `budget-exhausted is cleared by a human (cp revise or cp approve budget-override); --agent cannot override it (D-3)`);
    mode = "pr-checks";
  } else if (r.stage === "implementing" && r.status === "active" && r.repair?.kind === "feedback") mode = "append";
  else throw reject("out-of-order", `cp revise needs a PR under review (stage pr-checks or ready-for-human-approval); the run is in ${r.stage}`);

  let profile = null, ad = null;
  if (mode === "withdraw") {
    profile = loadProfile(ctx).profile;
    ad = getAdapter();
    const pr = ad.viewPr({ repo: profile.repository.id, number: r.pr.number });
    if (!pr) throw reject("pr-missing", `PR #${r.pr.number} not found on the host`);
    if (pr.state === "merged") throw reject("pr-merged", `PR #${r.pr.number} was merged: its work is on ${r.repository.baseBranch}`, { next: `start a follow-up change for this feedback (cp new <id> --source idea:"…"), then cp close ${ctx.id}` });
    if (pr.state !== "open") throw reject("pr-closed", `PR #${r.pr.number} is closed`, { next: `reopen PR #${r.pr.number} on the host first, then cp revise ${ctx.id} again` });
  }

  const relay = opts._relay || null;
  const recs = feedbackRecords(ctx);
  if (opts["dry-run"]) {
    const rev = mode === "append" ? r.repair.revision : (recs.length ? Math.max(...recs.map((x) => x.rec.revision)) : 0) + 1;
    const k0 = mode === "append" ? recs.find((x) => x.rec.revision === rev).rec.items.length : 0;
    const pend = items.map((it, i) => ({ id: `FB${rev}.${k0 + i + 1}`, title: it.title }));
    const summary = revisionSummary(ctx, { revision: rev, items: pend, withdraws: mode === "withdraw", drafts: mode === "withdraw" });
    const out = result("revise", "pass", {
      code: "dry-run",
      reasons: [
        `dry run: nothing was written (run.json, events, feedback records and the host are untouched)`,
        `would ${mode === "append" ? "add" : "record"} ${pend.map((x) => x.id).join(", ")} ${mode === "append" ? `to revision ${rev}` : `as revision ${rev}`} (${source}, no budget used)`,
        mode === "withdraw" ? `would withdraw readiness: PR #${r.pr.number} goes back to a draft and its body is updated` : mode === "append" ? "no readiness change (the repair has not started)" : "the PR is not ready, so readiness is not withdrawn",
        `${mode === "append" ? `repair step ${r.repair.step} (mode fix-feedback) is already open` : `would open repair step R${r.repairCount + 1} (mode fix-feedback)`}`,
      ],
      next: `cp revise ${ctx.id} --reason "…"   (without --dry-run to record it)`,
    });
    out.dryRun = true;
    out.revision = summary;
    return out;
  }
  let rec, file;
  if (mode === "append") {
    ({ rec, file } = recs.find((x) => x.rec.revision === r.repair.revision));
    const k0 = rec.items.length;
    const added = items.map((it, i) => ({ id: `FB${rec.revision}.${k0 + i + 1}`, ...it, status: "open" }));
    rec.items.push(...added);
    (rec.appends ||= []).push({ reason, source, at: nowIso(), items: added.map((x) => x.id) });
    saveRecord(ctx, file, rec);
    ctx.event("FEEDBACK_RECORDED", { revision: rec.revision, file, appended: true, source, items: added.map((x) => x.id) });
    return result("revise", "pass", { reasons: [`added ${added.map((x) => x.id).join(", ")} to revision ${rec.revision} (repair ${r.repair.step} has not started)`], evidence: [{ path: file }], next: `cp start ${ctx.id} implement   (repair step ${r.repair.step}, mode fix-feedback)` });
  }
  // D-3: an agent's revision is an autonomous repair: it is charged to repairTotal and stops when that backstop is spent.
  if (agent) {
    r.budgets.repairTotal ||= { used: 0, max: 8 };
    const t = r.budgets.repairTotal;
    if (t.used >= t.max) {
      ctx.block("budget-exhausted", `repairTotal exhausted (${t.used}/${t.max}): an agent-initiated revision needs a human`,
        `cp approve ${ctx.id} budget-override --counter repairTotal --increment 1, or cp revise ${ctx.id} --reason "…", or cp close ${ctx.id} --abandon`,
        [{ repairKind: "feedback", counter: "repairTotal", reason, evidence: [] }]);
      return result("revise", "block", { code: "budget-exhausted", reasons: [`repairTotal exhausted (${t.used}/${t.max})`], next: r.blocker.clearedBy });
    }
  }
  const revision = (recs.length ? Math.max(...recs.map((x) => x.rec.revision)) : 0) + 1;
  file = feedbackRel(revision);
  const tree = r.pr.headSha ? codeTree(ctx, r.pr.headSha) : null;
  rec = {
    schemaVersion: 1, changeId: ctx.id, revision, initiatedBy: agent ? "agent" : "human", source, reason,
    items: items.map((it, i) => ({ id: `FB${revision}.${i + 1}`, ...it, status: "open" })),
    prNumber: r.pr.number, prHead: r.pr.headSha, codeTree: tree, planHash: r.pins.plan, withdrewReadiness: mode === "withdraw", at: nowIso(),
    ...(relay ? { relay } : {}),
  };
  saveRecord(ctx, file, rec);
  ctx.event("FEEDBACK_RECORDED", { revision, file, initiatedBy: rec.initiatedBy, source, items: rec.items.map((x) => x.id), withdrewReadiness: rec.withdrewReadiness });
  crashPoint("revise-after-record");
  return proceed(ctx, rec, file, profile, ad);
}

/** Withdraw readiness when needed, then open the repair. Idempotent: cp resume re-enters here. */
function proceed(ctx, rec, file, profile, ad) {
  const r = ctx.run;
  if (rec.withdrewReadiness && !ctx.events().some((e) => e.type === "PR_MARKED_DRAFT" && e.revision === rec.revision)) {
    profile ||= loadProfile(ctx).profile;
    ad ||= getAdapter();
    try {
      withdraw(ctx, ad, profile, rec);
    } catch (e) {
      if (e.result === "wait") {
        ctx.wait("external-unavailable", e.message, `cp resume ${ctx.id}`, "external");
        return result("revise", "wait", { code: "external-unavailable", reasons: [e.message], next: `cp resume ${ctx.id}` });
      }
      throw e;
    }
  }
  // A draft attempt left open by a crash between PR_MARKED_DRAFT and finishAttempt.
  const open = ctx.openAttempt();
  if (open?.details?.revise && open.details.revision === rec.revision) ctx.finishAttempt("draft");
  // Streak reset (human revisions only) and the agent's repairTotal charge are saved together with the repair opening below,
  // so a crash before that save leaves nothing half-applied and cp resume redoes both.
  if (rec.initiatedBy === "agent") {
    r.budgets.repairTotal ||= { used: 0, max: 8 };
    r.budgets.repairTotal.used += 1;
    ctx.event("BUDGET_CONSUMED", { counter: "repairTotal", used: r.budgets.repairTotal.used, max: r.budgets.repairTotal.max, total: r.budgets.repairTotal.used, reason: `agent revision ${rec.revision}`, step: `R${r.repairCount + 1}` });
  } else {
    const streaks = {};
    for (const k of ["checkRepairs", "reviewRepairs", "qaRepairs"]) if (r.budgets[k]) { streaks[k] = r.budgets[k].used; r.budgets[k].used = 0; }
    ctx.event("BUDGET_RESET", { reason: "revision", revision: rec.revision, previous: streaks });
  }
  if (rec.initiatedBy !== "agent" && r.status === "blocked" && r.blocker?.code === "budget-exhausted") ctx.event("BLOCKER_CLEARED", { code: "budget-exhausted", why: `revision ${rec.revision}: fresh human direction overrides the exhausted budget (D-3)` });
  const n = ++r.repairCount;
  const step = `R${n}`;
  r.pr.finalSha = null;
  r.repair = { kind: "feedback", n, step, mode: "fix-feedback", reason: rec.reason, evidence: [file], revision: rec.revision };
  ctx.setState({ stage: "implementing", status: "active", currentStep: step }, `feedback revision ${rec.revision}`);
  rec.repairStep = step;
  saveRecord(ctx, file, rec);
  return result("revise", "pass", {
    code: "feedback-repair", reasons: [`revision ${rec.revision}: ${rec.items.map((x) => x.id).join(", ")} (no budget used)`], evidence: [{ path: file }],
    next: `cp start ${ctx.id} implement   (repair step ${step}, mode fix-feedback)`,
  });
}

/** §8: attempt and intent before the host call; an already-draft PR is adopted, never toggled twice. */
function withdraw(ctx, ad, profile, rec) {
  const r = ctx.run;
  const repo = profile.repository.id, number = r.pr.number;
  if (!ctx.openAttempt()) {
    ctx.beginAttempt({ id: `pr-draft-rev${rec.revision}`, kind: "pr", intent: `withdraw readiness of PR #${number}`, details: { revise: true, revision: rec.revision, number } }, "PR_DRAFT_INTENDED");
  }
  const pr = ad.viewPr({ repo, number });
  if (pr?.isDraft) ctx.event("RECONCILED", { what: "draft", adopted: number });
  else {
    ad.markDraft({ repo, number });
  }
  ad.updatePr({ repo, number, title: r.title, body: prBody(ctx, profile) });
  ctx.event("PR_MARKED_DRAFT", { number, revision: rec.revision, head: sha7(r.pr.headSha) });
  ctx.event("INVALIDATED", { what: ["readiness"], why: `feedback revision ${rec.revision}` });
  crashPoint("revise-after-draft");
  ctx.finishAttempt("draft");
}

/** cp resume: finish an interrupted withdraw (open attempt) or a recorded revision whose repair never opened. */
export function reconcileRevision(ctx, attempt) {
  const r = ctx.run;
  const u = unopened(ctx);
  if (attempt) {
    if (!u) return null;
    ctx.event("RECONCILED", { what: "revision", adopted: u.file });
    return proceed(ctx, u.rec, u.file);
  }
  if (!u) return null;
  ctx.event("RECONCILED", { what: "revision", adopted: u.file });
  if (r.repair?.kind === "feedback" && r.repair.revision === u.rec.revision) { u.rec.repairStep = r.repair.step; saveRecord(ctx, u.file, u.rec); return result("resume", "pass", { reasons: [`revision ${u.rec.revision} already had its repair ${r.repair.step}`], next: `cp start ${ctx.id} implement` }); }
  return proceed(ctx, u.rec, u.file);
}
