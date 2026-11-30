// Shared Contracts §6.1: Retiring work after implementation started.
//
// A return to discovery that comes after a checkpoint commit or a publication supersedes the worktree and branch. The
// operator retires them with `cp retire`, a recorded action: the runner stops the QA environment, removes the run and QA
// worktrees (clean ones only), renames the local branch so the old commits stay reachable, moves the old checkpoint,
// publication, CI, review, QA and implementation-handoff records to evidence/history-r<k>/, clears the worktree and head
// pins, keeps the PR number (the PR is updated, never re-created, §8 rule 4) and emits WORKTREE_RETIRED citing the old head.
// The next requirements freeze is refused until this has happened (cp approve requirements → retire-required).
import { existsSync, readdirSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { reject, mkdirp, crashPoint } from "../util.mjs";
import { assertEnabled } from "../state.mjs";
import { getAdapter } from "../adapter.mjs";
import * as G from "../git.mjs";
import { result, loadProfile, resolveWorktreeRoot } from "./common.mjs";
import { nextHint } from "./steps.mjs";
import { stopEnvs } from "./pr.mjs";

const STAGES = ["shaping", "sequencing", "requirements", "requirements-approval", "entry"];

/** The heads this run published (and the head at retirement): a later push may replace the remote branch only when it still holds one of them. */
export function retiredHeads(events) {
  const out = new Set();
  for (const e of events) if (e.type === "WORKTREE_RETIRED") for (const h of [e.head, ...(e.publishedHeads || [])]) if (h) out.add(h);
  return out;
}

function uniqueBranch(root, base) {
  let name = base, n = 1;
  while (G.revParse(root, `refs/heads/${name}`)) name = `${base}-${++n}`;
  return name;
}

export function cmdRetire(ctx, opts = {}) {
  assertEnabled(ctx.root, ctx.id);
  const r = ctx.run;
  let a = ctx.openAttempt();
  if (a && a.kind !== "retire") throw reject("attempt-open", `attempt ${a.id} is unfinished`);
  if (!a) {
    if (!STAGES.includes(r.stage)) throw reject("out-of-order", `cp retire follows a return to discovery (stage ${STAGES.join(", ")}); the run is in ${r.stage}`);
    if (r.handoffRevision < 1) throw reject("nothing-to-retire", "no requirements freeze exists yet, so implementation cannot have started");
    if (!r.worktree.path) throw reject("nothing-to-retire", "the run records no worktree: it was already retired, or never created");
    const wtp = r.worktree.path;
    const exists = existsSync(wtp);
    if (exists) {
      const br = G.git(wtp, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFail: true });
      if (br !== r.worktree.branch) throw reject("worktree-mismatch", `${wtp} is on ${br}, not the run branch ${r.worktree.branch}; inspect it by hand`);
      if (!G.isClean(wtp)) throw reject("worktree-dirty", `${wtp} has uncommitted changes; commit or discard them by hand first (the runner does not delete uncommitted work)`);
    }
    const branchHead = G.revParse(ctx.root, `refs/heads/${r.worktree.branch}`);
    const head = exists ? G.headSha(wtp) : branchHead || r.worktree.lastCheckpoint || null;
    const k = r.handoffRevision;
    const profile = loadProfile(ctx, { requirePinned: false }).profile;
    const details = {
      revision: k, worktree: wtp, branch: r.worktree.branch, head, lastCheckpoint: r.worktree.lastCheckpoint,
      retiredBranch: branchHead ? uniqueBranch(ctx.root, `cp-retired/${ctx.id}-r${k}`) : null,
      prNumber: r.pr.number, publishedHeads: [r.pr.headSha, r.pr.finalSha].filter(Boolean),
      qaWorktree: join(resolveWorktreeRoot(ctx, profile), `${ctx.id}-qa`), reason: opts.reason && opts.reason !== true ? String(opts.reason) : null, by: opts.by && opts.by !== true ? String(opts.by) : null,
    };
    ctx.beginAttempt({ id: `retire-r${k}`, kind: "retire", intent: `retire worktree ${wtp} and branch ${r.worktree.branch} at ${head ? head.slice(0, 7) : "(no head)"}`, details }, "WORKTREE_RETIRE_INTENDED");
    a = ctx.run.attempt;
  }
  const d = a.details;
  const profile = loadProfile(ctx, { requirePinned: false }).profile;
  // 1. The QA environment belongs to the old head.
  if (profile?.qa) {
    const { stopped, skipped } = stopEnvs(ctx, profile, d.qaWorktree);
    if (stopped.length || skipped.length) ctx.event("QA_ENV_RECORDED", { action: "down", head: d.head, why: "worktree retired", stopped, ...(skipped.length ? { skipped } : {}) });
  }
  // 2. Worktrees (idempotent: a missing path was already removed).
  for (const p of [d.qaWorktree, d.worktree]) if (p && existsSync(p)) G.worktreeRemove(ctx.root, p, p === d.qaWorktree);
  G.git(ctx.root, ["worktree", "prune"], { allowFail: true });
  crashPoint("retire-after-worktree");
  G.deleteRunRefs(ctx.root, ctx.id); // cp-tdd's red-tree refs belong to the retired work
  // 3. The branch name is retired; the commits stay reachable.
  if (d.retiredBranch && G.revParse(ctx.root, `refs/heads/${d.branch}`)) G.renameBranch(ctx.root, d.branch, d.retiredBranch);
  // 4. Records of the old work move to history before the next freeze.
  const hist = join(ctx.dir, "evidence", `history-r${d.revision}`);
  const moved = [];
  const mv = (src, dstRel) => {
    const from = join(ctx.dir, src);
    if (!existsSync(from)) return;
    const to = join(hist, dstRel);
    if (existsSync(to)) throw reject("history-exists", `${to} already exists; the history for revision ${d.revision} is not overwritten`);
    mkdirp(dirname(to));
    renameSync(from, to);
    moved.push(src);
  };
  const evd = join(ctx.dir, "evidence");
  if (existsSync(evd)) for (const n of readdirSync(evd)) if (!/^history-r\d+$/.test(n) && !n.includes(".tmp-")) mv(`evidence/${n}`, n);
  const rv = join(ctx.dir, "reviews");
  if (existsSync(rv)) for (const n of readdirSync(rv)) if (/^(plan-review-r\d+|impl-review-[0-9a-f]{7})\.md$/.test(n)) mv(`reviews/${n}`, `reviews/${n}`);
  for (const n of ["plan.md", "plan-brief.md"]) mv(n, n);
  const hf = join(ctx.dir, "handoffs");
  if (existsSync(hf)) for (const n of readdirSync(hf)) if (/^(P|R)\d+-a\d+(\.errors)?\.json$/.test(n)) mv(`handoffs/${n}`, `handoffs/${n}`);
  // 5. State: no worktree, no head pins; the PR number stays so the next publish updates the same PR.
  r.worktree = { path: null, branch: r.worktree.branch, lastCheckpoint: null, verifiedSha: null, verifiedTree: null };
  r.pr = { ...r.pr, headSha: null, finalSha: null };
  r.repair = null;
  r.pins.plan = null;
  r.pins.planReview = null;
  r.currentStep = null;
  ctx.event("WORKTREE_RETIRED", {
    revision: d.revision, head: d.head, branch: d.branch, retiredBranch: d.retiredBranch, worktree: d.worktree, lastCheckpoint: d.lastCheckpoint,
    prNumber: d.prNumber, publishedHeads: d.publishedHeads, history: `evidence/history-r${d.revision}`, archived: moved, reason: d.reason, by: d.by,
  });
  ctx.finishAttempt("retired");
  if (ctx.run.status === "blocked" && ctx.run.blocker?.code === "retire-required") ctx.setState({ status: "active" }, "worktree retired");
  // Warn when the recorded PR is not open. A closed PR's branch cannot be replaced, and cp publish will refuse (pr-not-open).
  const warnings = [];
  if (d.prNumber && profile) {
    try {
      const p = getAdapter().listPrs({ repo: profile.repository.id, head: d.branch, base: ctx.run.repository.baseBranch || profile.repository.base_branch }).find((x) => x.number === d.prNumber);
      if (!p || p.state !== "open") warnings.push(`WARNING: PR #${d.prNumber} is ${p ? p.state : "missing"}, not open: cp publish will refuse to replace its branch (pr-not-open) until it is reopened`);
    } catch (e) { warnings.push(`WARNING: could not check PR #${d.prNumber} (${String(e.message).slice(0, 80)}); cp publish checks again before it pushes`); }
  }
  const out = result("retire", "pass", {
    reasons: [...warnings, `worktree ${d.worktree} retired at ${d.head ? d.head.slice(0, 7) : "(no head)"}${d.retiredBranch ? `; old commits kept on ${d.retiredBranch}` : ""}`, `${moved.length} record(s) moved to evidence/history-r${d.revision}/`, d.prNumber ? `PR #${d.prNumber} is kept: the next publish updates it` : "no PR yet: the next publish creates it"],
    next: nextHint(ctx),
  });
  return out;
}
