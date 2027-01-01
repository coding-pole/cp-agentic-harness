// Base sync: the runner merges the base branch into a run's branch. A skill never commits (§1), so this is the only supported way to
// bring merged work into an open pull request and to resolve a conflict with it. `cp sync <id>` asks for it directly; `cp ready` uses
// the same merge when a pinned document changed on the base (docs-drifted).
//
// The merge commit is always made, with conflict markers in the files that conflict. It is a checkpoint of its own, so the base's
// changes are never scope-checked against the plan. With conflicts a `check` repair follows; its checkpoint, and cp verify, refuse
// while a marker of that merge is left. Nothing is pushed before cp verify passes.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { CpError, reject, nowIso, sha7, matchesAny, crashPoint } from "../util.mjs";
import { assertEnabled } from "../state.mjs";
import { getAdapter } from "../adapter.mjs";
import * as G from "../git.mjs";
import { result, loadProfile, worktreePath, routeRepair } from "./common.mjs";
import { docsDrift, prBody } from "./pr.mjs";

const TRAILER = "CP-Sync";
export const syncEvidenceRel = (head) => `evidence/base-sync-${sha7(head)}.json`;

/** The base branch as it is now: the fetched ref, else the remote-tracking ref, else the local branch; the one the others lead to. */
export function baseTip(ctx, profile, wt, info = {}) {
  const base = ctx.run.repository.baseBranch, remote = profile.repository.remote;
  const refs = [];
  info.fetched = false;
  try { const f = getAdapter().fetch({ cwd: ctx.root, remote, branch: base }); if (f) { refs.push(f); info.fetched = true; } } catch { /* offline: compare with what is local */ }
  refs.push(`refs/remotes/${remote}/${base}`, `refs/heads/${base}`);
  const shas = [...new Set(refs.map((x) => G.revParse(wt, x)).filter(Boolean))];
  return shas.find((c) => shas.every((o) => o === c || G.isAncestor(wt, o, c))) ?? shas[0] ?? null;
}

/** What merging `tip` into `ours` gives, without touching the work area: { ours, tip, tree, conflicts, messages }. */
function previewMerge(wt, ours, tip) {
  const p = spawnSync("git", ["-c", "core.quotePath=false", "merge-tree", "--write-tree", "--name-only", ours, tip], { cwd: wt, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (p.status !== 0 && p.status !== 1) throw new CpError("error", "git", `git merge-tree failed (Git 2.38 or newer is needed): ${String(p.stderr || p.error?.message || "").trim()}`);
  const lines = p.stdout.split("\n");
  const gap = lines.indexOf("", 1);
  const conflicts = p.status === 0 ? [] : lines.slice(1, gap < 0 ? undefined : gap).filter(Boolean);
  return { ours, tip, tree: lines[0], conflicts, messages: p.status === 0 || gap < 0 ? [] : lines.slice(gap + 1).filter((l) => /^CONFLICT/.test(l)) };
}

/** A sync commit this run made on the published head and did not get to record (the process died): { ours, tip }, or null. */
function unrecordedSync(ctx, wt, head) {
  if (G.trailers(wt, head)[TRAILER] !== ctx.id) return null;
  const [ours, tip] = (G.git(wt, ["log", "-1", "--format=%P", head]) || "").split(" ");
  return tip && ours === ctx.run.pr.headSha ? { ours, tip } : null;
}

/**
 * Plan the merge of `tip` into the run's branch. Throws when the work area is not exactly the published head.
 * `protectedConflicts` lists conflicts in files the harness never lets a step edit: those cannot be resolved by a repair.
 */
export function planSync(ctx, profile, wt, tip) {
  if (!G.isClean(wt)) throw reject("worktree-dirty", "the worktree has uncommitted changes; the base cannot be merged into it");
  const head = G.headSha(wt);
  const adopted = unrecordedSync(ctx, wt, head);
  if (!adopted && head !== ctx.run.pr.headSha) throw reject("worktree-moved", `worktree HEAD ${sha7(head)} is not the published head ${sha7(ctx.run.pr.headSha)}`);
  const m = previewMerge(wt, adopted ? adopted.ours : head, adopted ? adopted.tip : tip);
  const prot = profile.protected_paths || [];
  return { ...m, mergedHead: adopted ? head : null, protectedConflicts: m.conflicts.filter((p) => p.startsWith("context/changes/") || matchesAny(p, prot)) };
}

/** Make the planned merge commit (or adopt it) and record it. Returns { head, conflicts, evidence }. */
export function applySync(ctx, wt, plan) {
  const r = ctx.run;
  let head = plan.mergedHead;
  if (!head) {
    head = G.git(wt, ["commit-tree", plan.tree, "-p", plan.ours, "-p", plan.tip, "-F", "-"], { input: `Merge ${r.repository.baseBranch} into ${r.worktree.branch}\n\n${TRAILER}: ${ctx.id}\n` });
    G.git(wt, ["-c", "core.hooksPath=/dev/null", "merge", "-q", "--ff-only", head]);
    crashPoint("sync-after-merge");
  }
  const rel = syncEvidenceRel(head);
  ctx.writeJson(rel, { schemaVersion: 1, changeId: ctx.id, baseBranch: r.repository.baseBranch, previousHead: plan.ours, baseHead: plan.tip, mergedHead: head, conflicts: plan.conflicts, messages: plan.messages, at: nowIso() });
  // The merge is the new checkpoint: the base's own changes are not a repair's to approve or to scope-check (§1 keeps skills from committing).
  r.worktree.lastCheckpoint = head;
  r.worktree.verifiedSha = null;
  r.worktree.verifiedTree = null;
  r.repository.syncedBaseSha = plan.tip;
  r.pr.finalSha = null;
  ctx.save();
  if (!ctx.events().some((e) => e.type === "BASE_SYNCED" && e.head === head)) ctx.event("BASE_SYNCED", { base: plan.tip, previousHead: plan.ours, head, conflicts: plan.conflicts, evidence: rel });
  return { head, conflicts: plan.conflicts, messages: plan.messages, evidence: rel };
}

/** Files that still hold a conflict marker of a recorded base sync. Only that merge's own marker lines count, never look-alikes. */
export function leftoverMarkers(ctx, wt) {
  const out = new Set();
  for (const e of ctx.events()) {
    if (e.type !== "BASE_SYNCED") continue;
    const marks = [`<<<<<<< ${e.previousHead}`, `>>>>>>> ${e.base}`];
    for (const p of e.conflicts || []) {
      const abs = join(wt, p);
      if (!existsSync(abs) || !statSync(abs).isFile()) continue;
      if (readFileSync(abs, "utf8").split("\n").some((l) => marks.some((m) => l.startsWith(m)))) out.add(p);
    }
  }
  return [...out];
}

export const conflictReason = (ctx, s) => `merging ${ctx.run.repository.baseBranch} (${sha7(ctx.run.repository.syncedBaseSha)}) conflicts in ${s.conflicts.join(", ")}; the merge is committed with conflict markers (${sha7(s.head)}): resolve every one of them, keeping both sides' intent${s.messages.length ? ` (${s.messages.join(" ")})` : ""}`;

/** cp sync <id> [--dry-run]: bring the base branch into an open pull request (stages pr-checks and ready-for-human-approval). */
export function cmdSync(ctx, opts = {}) {
  assertEnabled(ctx.root, ctx.id);
  const r = ctx.run;
  if (!["pr-checks", "ready-for-human-approval"].includes(r.stage)) throw reject("out-of-order", `cp sync needs a published pull request (stage pr-checks or ready-for-human-approval); the run is in ${r.stage}`);
  if (r.status === "blocked") throw reject("blocked", `${r.blocker.code}: ${r.blocker.clearedBy}`);
  const open = ctx.openAttempt();
  if (open && !open.details?.sync) throw reject("attempt-open", `attempt ${open.id} is unfinished; finish it or cp resume ${ctx.id}`);
  const profile = loadProfile(ctx).profile;
  const wt = worktreePath(ctx);
  const base = r.repository.baseBranch;
  const info = {};
  const tip = baseTip(ctx, profile, wt, info);
  if (!tip) throw reject("no-base", `${base} does not resolve`);
  const offline = info.fetched ? [] : [`${base} could not be fetched: the newest version known locally was used`];
  const plan = planSync(ctx, profile, wt, tip);
  if (!plan.mergedHead && !open && G.isAncestor(wt, tip, plan.ours)) return result("sync", "pass", { code: "up-to-date", reasons: [`the branch already contains ${base} (${sha7(tip)})`, ...offline] });
  if (plan.protectedConflicts.length) throw reject("base-conflict-protected", `merging ${base} conflicts in files no step may change: ${plan.protectedConflicts.join(", ")}`, { next: "a person resolves these files outside the run" });
  if (open && r.stage === "pr-checks") ctx.finishAttempt("draft"); // the process died right after the draft was recorded
  const withdraws = r.stage === "ready-for-human-approval";
  if (opts["dry-run"]) {
    return result("sync", "pass", { code: "dry-run", reasons: [
      "dry run: nothing was changed",
      plan.conflicts.length ? `merging ${base} (${sha7(plan.tip)}) conflicts in ${plan.conflicts.join(", ")}: a repair step would resolve it` : `${base} (${sha7(plan.tip)}) merges cleanly`,
      `the full check, CI, the implementation review and every QA result would be repeated${withdraws ? ", and the pull request would go back to a draft" : ""}`, ...offline,
    ] });
  }
  if (withdraws) {
    const stop = withdrawReadiness(ctx, profile);
    if (stop) return stop;
  }
  // A document the run pinned may come in with the merge: cp verify then re-takes the pins (docs-drifted, architecture §10).
  const drift = docsDrift(ctx, profile, plan.ours, plan.tip);
  if (drift.advanced.length) ctx.event("DOCS_DRIFTED", { paths: drift.advanced, base: plan.tip, head: plan.ours });
  const s = applySync(ctx, wt, plan);
  if (s.conflicts.length) return routeRepair(ctx, "check", `base-sync: ${conflictReason(ctx, s)}`, [s.evidence]);
  ctx.setState({ stage: "verifying", status: "active", currentStep: null }, `${base} merged into the branch`);
  return result("sync", "pass", { code: "base-synced", reasons: [`merged ${base} (${sha7(plan.tip)}) into ${r.worktree.branch} (${sha7(s.head)}) without conflicts`, ...offline], evidence: [{ path: s.evidence }], next: `cp verify ${ctx.id}` });
}

/** A ready pull request goes back to a draft first (attempt and intent before the host call, §8). Returns a stop result or null. */
function withdrawReadiness(ctx, profile) {
  const r = ctx.run, ad = getAdapter(), repo = profile.repository.id, number = r.pr.number;
  try {
    const pr = ad.viewPr({ repo, number });
    if (!pr) throw reject("pr-missing", `PR #${number} not found on the host`);
    if (pr.state === "merged") throw reject("pr-merged", `PR #${number} was merged: nothing is left to bring up to date`, { next: `cp close ${ctx.id}` });
    if (pr.state !== "open") throw reject("pr-closed", `PR #${number} is closed`, { next: `reopen PR #${number} on the host first` });
    if (!ctx.openAttempt()) ctx.beginAttempt({ id: `pr-draft-sync-${sha7(r.pr.headSha)}`, kind: "pr", intent: `withdraw readiness of PR #${number}`, details: { sync: true, number } }, "PR_DRAFT_INTENDED");
    if (pr.isDraft) ctx.event("RECONCILED", { what: "draft", adopted: number });
    else ad.markDraft({ repo, number });
    ad.updatePr({ repo, number, title: r.title, body: prBody(ctx, profile) });
  } catch (e) {
    if (e.result !== "wait") throw e;
    return result("sync", "wait", { code: "external-unavailable", reasons: [e.message], next: ctx.openAttempt() ? `cp resume ${ctx.id}` : `cp sync ${ctx.id}` });
  }
  ctx.event("PR_MARKED_DRAFT", { number, sync: true, head: sha7(r.pr.headSha) });
  ctx.event("INVALIDATED", { what: ["readiness"], why: "the base branch is merged into the pull request" });
  r.pr.finalSha = null;
  ctx.setState({ stage: "pr-checks", status: "active" }, "base sync");
  ctx.finishAttempt("draft");
  return null;
}
