// Helpers shared by the runner commands.
import { existsSync, readdirSync } from "node:fs";
import { join, basename, resolve } from "node:path";
import { CpError, reject, readText, fileHash, matchesAny, listFiles, copyFile, removePath, nowIso, readJson } from "../util.mjs";
import { validateProfileText } from "../validators.mjs";
import { parseProgress, parseAcceptanceMapping, parseScopeBlock, planRevisionHash, parseReview } from "../markdown.mjs";
import * as G from "../git.mjs";

export const PROFILE_PATH = ".cp/repository-profile.yaml";
export const DEFAULT_EXCLUDE = ["**/*.log", "**/*.png"];

/** Guard result shape from §5. */
export function result(gate, res, { reasons = [], next = null, evidence = [], code = null, qaStates = null } = {}) {
  return { gate, result: res, code, reasons, next, evidence, ...(qaStates ? { qaStates } : {}) };
}

export function loadProfile(ctx, { requirePinned = true } = {}) {
  const p = join(ctx.root, PROFILE_PATH);
  if (!existsSync(p)) return { profile: null, hash: null, errors: [`${PROFILE_PATH} not found`] };
  const v = validateProfileText(readText(p));
  if (requirePinned && ctx.run.repository.profileHash && v.hash !== ctx.run.repository.profileHash) {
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

export function approvedScopeExtensions(ctx, planHash) {
  return ctx.approvals()
    .filter((a) => a.subject === "scope-extension" && a.decision === "approved" && a.refs.some((r) => r.path === "plan.md" && r.sha256 === planHash))
    .flatMap((a) => a.scope || []);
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
    return { ...p, checkpoint: cp && cp.planHash === planHash ? cp : null };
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
 * kind: "check" (local check, CI) or "review" (blocking finding, QA fail).
 */
export function routeRepair(ctx, kind, reason, evidence = []) {
  const counter = kind === "check" ? "checkRepairs" : "reviewRepairs";
  const b = ctx.run.budgets[counter];
  if (b.used >= b.max) {
    ctx.block("budget-exhausted", `${counter} exhausted (${b.used}/${b.max}): ${reason}`,
      `cp approve ${ctx.id} budget-override --counter ${counter} --increment 1, or cp close ${ctx.id} --abandon`,
      [{ repairKind: kind, counter, reason, evidence }]);
    return result("repair", "block", { code: "budget-exhausted", reasons: [reason], next: ctx.run.blocker.clearedBy, evidence });
  }
  b.used += 1;
  ctx.event("BUDGET_CONSUMED", { counter, used: b.used, max: b.max, reason });
  const n = ctx.run.budgets.checkRepairs.used + ctx.run.budgets.reviewRepairs.used;
  ctx.run.repair = { kind, n, step: `R${n}`, mode: kind === "check" ? "fix-check" : "fix-review", reason, evidence };
  ctx.setState({ stage: "implementing", status: "active", currentStep: `R${n}` }, `${kind} repair ${n}`);
  return result("repair", "return", {
    code: `${kind}-repair`, reasons: [reason], evidence,
    next: `cp start ${ctx.id} implement   (repair step R${n}, mode ${ctx.run.repair.mode})`,
  });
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

/** Approvals and answers never come from an agent session (§1, decision 16). A speed bump, not a security boundary. */
export function assertNotAgent(cmd) {
  if (process.env.CP_AGENT_SESSION === "1") throw reject("agent-session", `${cmd} must be run by a human, not from an agent session (§1)`);
}

/** Approvals come from a human terminal (§1): not an agent session, and an interactive TTY. */
export function assertHuman(cmd) {
  assertNotAgent(cmd);
  if (!process.stdin.isTTY && process.env.CP_APPROVAL_NONINTERACTIVE !== "1") {
    throw reject("not-interactive", `${cmd} records a human decision and needs an interactive terminal (set CP_APPROVAL_NONINTERACTIVE=1 only for scripted human use)`);
  }
}

export function resolveWorktreeRoot(ctx, profile) {
  const repo = basename(ctx.root);
  const tmpl = profile?.worktree?.root || "../${repo}-cp-worktrees";
  return resolve(ctx.root, tmpl.replace("${repo}", repo));
}

export { nowIso };
