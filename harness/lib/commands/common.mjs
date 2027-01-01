// Helpers shared by the runner commands.
import { existsSync, readdirSync } from "node:fs";
import { join, basename, resolve } from "node:path";
import { CpError, reject, readText, fileHash, matchesAny, listFiles, copyFile, removePath, nowIso, readJson } from "../util.mjs";
import { validateProfileText } from "../validators.mjs";
import { profileMatchesPin } from "../profile-pin.mjs";
import { parseProgress, parseAcceptanceMapping, parseScopeBlock, planRevisionHash, parseReview } from "../markdown.mjs";
import * as G from "../git.mjs";

export const PROFILE_PATH = ".cp/repository-profile.yaml";
/** The skills directory of each supported agent (kept in step with setup.mjs AGENTS). */
export const SKILL_DIRS = { claude: ".claude/skills", codex: ".agents/skills", cursor: ".cursor/skills", gemini: ".gemini/skills", opencode: ".opencode/skills", copilot: ".github/skills" };
export const DEFAULT_EXCLUDE = ["**/*.log", "**/*.png"];

/** Guard result shape from §5. */
export function result(gate, res, { reasons = [], next = null, evidence = [], code = null, qaStates = null } = {}) {
  return { gate, result: res, code, reasons, next, evidence, ...(qaStates ? { qaStates } : {}) };
}

export function loadProfile(ctx, { requirePinned = true } = {}) {
  const p = join(ctx.root, PROFILE_PATH);
  if (!existsSync(p)) return { profile: null, hash: null, errors: [`${PROFILE_PATH} not found`] };
  const v = validateProfileText(readText(p));
  if (requirePinned && ctx.run.repository.profileHash && !profileMatchesPin(ctx.root, ctx.run, v)) {
    throw reject("profile-drift", `${PROFILE_PATH} changed since entry (pinned ${ctx.run.repository.profileHash.slice(7, 19)}); evidence bound to the old profile is stale. Restore it or close and restart the run.`);
  }
  if (requirePinned && v.errors.length) throw new CpError("block", "profile-invalid", `profile invalid: ${v.errors.join("; ")}`);
  return v;
}

/** Revision hash of a run artifact; plan.md uses the normalized plan hash (decision G2). */
export function revisionOf(ctx, rel) {
  const abs = ctx.abs(rel);
  if (!existsSync(abs)) return null;
  if (rel === "plan.md") return planRevisionHash(readText(abs));
  return fileHash(abs);
}

export function planText(ctx) {
  const p = join(ctx.dir, "plan.md");
  if (!existsSync(p)) throw reject("no-plan", "plan.md does not exist");
  return readText(p);
}

export function currentPlanHash(ctx) {
  return planRevisionHash(planText(ctx));
}

export function worktreePath(ctx) {
  const p = ctx.run.worktree.path;
  if (!p || !existsSync(p)) throw new CpError("block", "worktree-missing", `the run worktree ${p || "(none)"} is missing; recreate it or close the run`);
  return p;
}

export function codeTree(ctx, rev) {
  return G.codeTreeHash(worktreePath(ctx), rev, ctx.id);
}

export function excludeGlobs(profile) {
  return profile?.context_commit?.exclude || DEFAULT_EXCLUDE;
}

/** Files of the canonical change folder that get committed (§3.1): everything except excludes. */
export function committedFiles(ctx, profile) {
  const ex = excludeGlobs(profile);
  return listFiles(ctx.dir).filter((f) => !matchesAny(f, ex) && !f.includes(".tmp-"));
}

/** One-way mirror of the canonical folder into the worktree (§3.1). */
export function mirror(ctx, profile) {
  const wt = worktreePath(ctx);
  const target = join(wt, "context", "changes", ctx.id);
  removePath(target);
  for (const f of committedFiles(ctx, profile)) copyFile(join(ctx.dir, f), join(target, f));
}

/** A context-only commit (§3.1): mirror, then commit only the change folder with CP-Context. */
export function contextCommit(ctx, profile, reason) {
  const wt = worktreePath(ctx);
  const head = G.headSha(wt);
  mirror(ctx, profile);
  const staged = G.stagedChanges(wt, head);
  const prefix = `context/changes/${ctx.id}/`;
  const foreign = staged.filter((c) => !c.path.startsWith(prefix));
  if (foreign.length) {
    G.unstageAll(wt);
    throw new CpError("block", "worktree-dirty", `refusing a context-only commit: non-context changes present (${foreign.map((c) => c.path).join(", ")})`);
  }
  if (staged.length === 0) return { sha: head, committed: false };
  ctx.event("COMMIT_INTENDED", { kind: "context", parent: head, reason });
  const sha = G.commit(wt, `cp(${ctx.id}): context — ${reason}\n\nCP-Context: ${ctx.id}\n`);
  ctx.event("COMMIT_COMPLETED", { kind: "context", sha, parent: head });
  return { sha, committed: true };
}

const BOOKKEEPING = /^(run\.json|events\.jsonl|change\.md)$/;

/** §8.2: does the committed mirror differ from the canonical folder (ignoring runner bookkeeping)? */
export function mirrorDiffers(ctx, profile) {
  const wt = worktreePath(ctx);
  for (const f of committedFiles(ctx, profile)) {
    if (BOOKKEEPING.test(f)) continue;
    const committed = G.git(wt, ["show", `HEAD:context/changes/${ctx.id}/${f}`], { allowFail: true, raw: true });
    if (committed === null || committed !== readText(join(ctx.dir, f))) return true;
  }
  return false;
}

/** Is `head` the verified commit plus only CP-Context commits (decision G4)? */
export function onlyContextSince(ctx, base, head) {
  const wt = worktreePath(ctx);
  if (base === head) return true;
  if (!G.isAncestor(wt, base, head)) return false;
  const prefix = `context/changes/${ctx.id}/`;
  return G.commitsBetween(wt, base, head).every((c) => G.trailers(wt, c)["CP-Context"] === ctx.id && G.filesChangedIn(wt, c).every((f) => f.startsWith(prefix)));
}

// ---------------------------------------------------------------- scope gate (§7.2)

/** The plan hash and every plan it amended (approved amendments cite the old and the new plan hash), newest first. */
function planLineage(ctx, planHash) {
  const chain = [planHash];
  const amendments = ctx.approvals().filter((a) => a.subject === "amendment" && a.decision === "approved");
  for (let i = 0; i < chain.length && chain.length < 50; i++) {
    for (const a of amendments) {
      if (!a.refs.some((r) => r.path === "plan.md" && r.sha256 === chain[i])) continue;
      const base = a.refs.find((r) => /^amendments\/A\d+\.base-plan\.md$/.test(r.path))?.sha256;
      if (base && !chain.includes(base)) chain.push(base);
    }
  }
  return chain;
}

export function approvedScopeExtensions(ctx, planHash) {
  const plans = planLineage(ctx, planHash); // a scope extension survives a plan amendment that kept the run going
  const approved = ctx.approvals().filter((a) => a.decision === "approved");
  return [
    ...approved
      .filter((a) => a.subject === "scope-extension" && a.refs.some((r) => r.path === "plan.md" && plans.includes(r.sha256)))
      .flatMap((a) => a.scope || []),
    // An approved doc change extends the scope for exactly its target document, for this change only (contracts-v2 §4.9, §7.2).
    // It is bound to the change, not to a plan hash, because the document is edited before and after the plan exists.
    ...approved.filter((a) => a.subject === "doc-change" && a.docChange?.target).map((a) => a.docChange.target),
  ];
}

/** Blocking questions of the run's ledger that are still open. */
export function openBlockingQuestions(ctx) {
  return ctx.ledger().questions.filter((q) => q.status === "open" && q.blocking);
}

/** Classify changed paths: allowed | prohibited | requires-approval | unclassified. */
export function classifyScope(ctx, profile, changes, planTextValue) {
  const { scope } = parseScopeBlock(planTextValue);
  const planHash = planRevisionHash(planTextValue);
  const extra = approvedScopeExtensions(ctx, planHash);
  const prot = profile.protected_paths || [];
  const out = [];
  for (const c of changes) {
    const p = c.path;
    let cls;
    if (p.startsWith("context/changes/")) cls = { cls: "prohibited", why: "change folders are runner-owned (§3.1)" };
    else if (matchesAny(p, prot)) cls = { cls: "prohibited", why: "protected path in the repository profile" };
    else if (matchesAny(p, scope?.prohibited || [])) cls = { cls: "prohibited", why: "prohibited by the plan scope" };
    else if (matchesAny(p, scope?.allowed || [])) cls = { cls: "allowed", why: "plan scope" };
    else if (matchesAny(p, extra)) cls = { cls: "allowed", why: "approved scope extension" };
    else if (matchesAny(p, scope?.requires_approval || [])) cls = { cls: "requires-approval", why: "plan scope requires approval" };
    else cls = { cls: "unclassified", why: "outside every scope glob" };
    out.push({ path: p, status: c.status, ...cls });
  }
  const has = (k) => out.some((o) => o.cls === k);
  const res = has("prohibited") ? "block" : has("requires-approval") || has("unclassified") ? "wait" : "pass";
  return { result: res, classified: out };
}

// ---------------------------------------------------------------- plan steps

export function checkpointRecord(ctx, step) {
  const p = join(ctx.dir, "evidence", "checkpoints", `${step}.json`);
  return existsSync(p) ? readJson(p) : null;
}

/** Plan phases with checkpoint status bound to the current plan hash (§7.3). */
export function planSteps(ctx) {
  const text = planText(ctx);
  const prog = parseProgress(text);
  const planHash = planRevisionHash(text);
  return prog.phases.map((p) => {
    const cp = checkpointRecord(ctx, p.id);
    // §6.1: a checkpoint also counts when a later plan approval carried it forward (CHECKPOINT_CARRIED).
    return { ...p, checkpoint: cp && (cp.planHash === planHash || (cp.carried || []).some((c) => c.planHash === planHash)) ? cp : null };
  });
}

export function nextPlanStep(ctx) {
  return planSteps(ctx).find((s) => !s.checkpoint) || null;
}

export function uiQaAcs(ctx) {
  return parseAcceptanceMapping(planText(ctx)).rows.filter((r) => r.type === "ui-qa").map((r) => r.ac);
}

export function acceptanceRows(ctx) {
  return parseAcceptanceMapping(planText(ctx)).rows;
}

// ---------------------------------------------------------------- repairs and budgets (§6.1)

/**
 * Route a failure to a repair, consuming the matching budget, or block on exhaustion.
 * kind: "check" (local check or CI), "review" (blocking finding), or "qa" (automated or manual QA failure).
 */
export function routeRepair(ctx, kind, reason, evidence = []) {
  const counter = `${kind}Repairs`;
  const budgets = ctx.run.budgets;
  budgets.repairTotal ||= { used: 0, max: 8 }; // run.json files from before streak budgets: treat as fresh
  const b = budgets[counter];
  const exhausted = b.used >= b.max ? counter : budgets.repairTotal.used >= budgets.repairTotal.max ? "repairTotal" : null;
  if (exhausted) {
    const x = budgets[exhausted];
    ctx.block("budget-exhausted", `${exhausted} exhausted (${x.used}/${x.max}): ${reason}`,
      `cp approve ${ctx.id} budget-override --counter ${exhausted} --increment 1, or cp close ${ctx.id} --abandon`,
      [{ repairKind: kind, counter: exhausted, reason, evidence }]);
    return result("repair", "block", { code: "budget-exhausted", reasons: [reason], next: ctx.run.blocker.clearedBy, evidence });
  }
  b.used += 1;
  budgets.repairTotal.used += 1;
  const n = ++ctx.run.repairCount;
  ctx.event("BUDGET_CONSUMED", { counter, used: b.used, max: b.max, total: budgets.repairTotal.used, reason, step: `R${n}` });
  ctx.run.repair = { kind, n, step: `R${n}`, mode: kind === "check" ? "fix-check" : "fix-review", reason, evidence };
  ctx.setState({ stage: "implementing", status: "active", currentStep: `R${n}` }, `${kind} repair ${n}`);
  return result("repair", "return", {
    code: `${kind}-repair`, reasons: [reason], evidence,
    next: `cp start ${ctx.id} implement   (repair step R${n}, mode ${ctx.run.repair.mode})`,
  });
}

/** A passing gate ends the streak it charges (§6.1): reset `counter` to 0 and record it when it was above 0. */
export function resetStreak(ctx, counter, gate) {
  const b = ctx.run.budgets?.[counter];
  if (!b || b.used <= 0) return;
  const was = b.used;
  b.used = 0;
  ctx.event("BUDGET_STREAK_RESET", { counter, gate, was });
  ctx.save();
}

// ---------------------------------------------------------------- reviews on disk

export function implReviews(ctx) {
  const d = join(ctx.dir, "reviews");
  if (!existsSync(d)) return [];
  return readdirSync(d).filter((f) => /^impl-review-[0-9a-f]{7}\.md$/.test(f)).map((f) => {
    const text = readText(join(d, f));
    return { file: `reviews/${f}`, ...parseReview(text, "impl") };
  });
}

export function resolveWorktreeRoot(ctx, profile) {
  const repo = basename(ctx.root);
  const tmpl = profile?.worktree?.root || "../${repo}-cp-worktrees";
  return resolve(ctx.root, tmpl.replace("${repo}", repo));
}

export { nowIso };
