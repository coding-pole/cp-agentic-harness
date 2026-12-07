// cp resume: reconciliation of unfinished attempts (§8.2), plus status, block, hash, kill switch.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CpError, reject, nowIso, sha7, fileHash } from "../util.mjs";
import { assertEnabled, setKillSwitch, killSwitch } from "../state.mjs";
import { getAdapter } from "../adapter.mjs";
import * as G from "../git.mjs";
import { result, loadProfile, worktreePath, codeTree, contextCommit, revisionOf, mirrorDiffers } from "./common.mjs";
import { cmdGateSkill, finalizeCheckpoint, nextHint, reconcileLightApproval, STEPS } from "./steps.mjs";
import { cmdPublish, cmdReady } from "./pr.mjs";
import { cmdRetire } from "./retire.mjs";
import { reconcileFreeze, openBlockingQuestions } from "./discovery.mjs";
import { reconcileRevision } from "./revise.mjs";
import { revisionSummary } from "../revision-summary.mjs";
import { reconcileAmendment, reconcileLegacyCarry, amendmentSummary } from "./amend.mjs";

function abandon(ctx, a, why) {
  a.finishedAt = nowIso();
  ctx.save();
  ctx.event("ATTEMPT_ABANDONED", { attempt: a.id, why });
}

export function cmdResume(ctx, opts = {}) {
  assertEnabled(ctx.root, ctx.id);
  const a = ctx.openAttempt();
  if (opts.abandon) {
    if (!a || a.kind !== "skill") throw reject("no-attempt", "--abandon applies to an open skill attempt");
    // An abandoned cp-prd attempt has no handoff, so a changed PRD is recorded as foreign (never as the attempt's write).
    if (a.skill === "cp-prd") {
      const pa = join(ctx.root, "context/foundation/prd.md");
      const nowHash = existsSync(pa) ? fileHash(pa) : null;
      if (nowHash && nowHash !== a.details?.prdBefore?.sha256) ctx.event("GUARD_RESULT", { gate: "prd-write", result: "foreign", attempt: a.id, claimed: null, prd: { path: "context/foundation/prd.md", sha256: nowHash } }); // No handoff, so nothing claims the file
    }
    abandon(ctx, a, "operator abandoned the attempt");
    return result("resume", "pass", { reasons: [`attempt ${a.id} abandoned`], next: nextHint(ctx) });
  }
  if (!a) {
    if (opts.clear) {
      const b = ctx.run.blocker;
      // A question answered before the gate leaves a wait with nothing to wait for; clear it and name the step to start again.
      if (ctx.run.status === "waiting" && b?.code === "question-open") {
        if (openBlockingQuestions(ctx).length) throw reject("not-blocked", `a blocking question is still open: answer it (${b.clearedBy})`);
        const again = /cp start \S+ \S+( \S+)?/.exec(b.clearedBy || "")?.[0];
        ctx.event("BLOCKER_CLEARED", { code: b.code, by: "operator" });
        ctx.setState({ status: "active" }, "operator cleared a question-open wait with no open blocking question");
        return result("resume", "pass", { reasons: ["cleared question-open: every blocking question is answered"], next: again || nextHint(ctx) });
      }
      if (ctx.run.status !== "blocked") throw reject("not-blocked", "nothing to clear: the run is not blocked");
      if (b.code === "budget-exhausted") throw reject("needs-override", `an exhausted budget needs ${b.clearedBy} (D-3)`);
      ctx.event("BLOCKER_CLEARED", { code: b.code, by: "operator" });
      ctx.setState({ status: "active" }, `operator cleared ${b.code}`);
      return result("resume", "pass", { reasons: [`cleared ${b.code}`], next: nextHint(ctx) });
    }
    // §8 rule 2: A requirements approval that was recorded but never frozen is completed against its recorded hashes.
    const frozen = reconcileLightApproval(ctx) || reconcileFreeze(ctx) || reconcileAmendment(ctx) || reconcileLegacyCarry(ctx) || reconcileRevision(ctx, null);
    if (frozen) return frozen;
    return result("resume", "pass", { reasons: ["no unfinished attempt; state is consistent"], next: nextHint(ctx) });
  }
  ctx.event("RECONCILED", { attempt: a.id, kind: a.kind, phase: "start" });
  switch (a.kind) {
    case "skill": {
      const file = `handoffs/${a.step}-a${a.number}.json`;
      if (existsSync(join(ctx.dir, file))) return cmdGateSkill(ctx, a.skill.replace(/^cp-/, ""));
      const resumeHint = ["cp-implement", "cp-tdd"].includes(a.skill) ? " in resume mode (uncommitted worktree changes are kept; Progress shows the flipped rows)" : "";
      return result("resume", "pass", { reasons: [`${a.id} has no handoff yet; the step stays unfinished`], next: `re-invoke ${a.skill} for ${a.step}${resumeHint}; it writes ${file}` });
    }
    case "checkpoint": {
      const wt = worktreePath(ctx);
      const head = G.headSha(wt);
      const tr = G.trailers(wt, head);
      if (tr["CP-Step"] === `${ctx.id}/${a.step}` && G.parentOf(wt, head) === a.details.parent) {
        // AS-04: adopt the checkpoint commit through its trailer and parent check.
        return finalizeCheckpoint(ctx, { step: a.step, parent: a.details.parent, sha: head, adopted: true });
      }
      if (head === a.details.parent) {
        abandon(ctx, a, "no checkpoint commit found; the gate re-runs");
        const prev = a.details.skillAttempt;
        ctx.run.attempt = { ...prev, finishedAt: null };
        ctx.save();
        return cmdGateSkill(ctx, prev.skill.replace(/^cp-/, ""));
      }
      ctx.block("reconcile-ambiguous", `worktree HEAD ${sha7(head)} is neither the recorded parent nor a CP-Step commit on it`, "inspect the worktree, then cp resume --clear", [{ head, parent: a.details.parent, trailers: tr }]);
      return result("resume", "block", { code: "reconcile-ambiguous" });
    }
    case "context-commit": {
      const wt = worktreePath(ctx);
      const head = G.headSha(wt);
      const tr = G.trailers(wt, head);
      const profile = loadProfile(ctx).profile;
      if (tr["CP-Context"] === ctx.id && codeTree(ctx, head) === a.details.tree) {
        abandon(ctx, a, `adopted context commit ${sha7(head)}`);
        if (mirrorDiffers(ctx, profile)) contextCommit(ctx, profile, "re-mirror after resume");
      } else if (head === a.details.parent) {
        abandon(ctx, a, "context commit missing; recommitting");
        contextCommit(ctx, profile, a.details.reason);
      } else {
        ctx.block("reconcile-ambiguous", `worktree HEAD ${sha7(head)} is not the expected context commit`, "inspect, then cp resume --clear");
        return result("resume", "block", { code: "reconcile-ambiguous" });
      }
      if (ctx.run.stage === "verifying") {
        ctx.setState({ stage: "publishing", status: "active" }, "local check passed; context commit reconciled");
        return result("resume", "pass", { next: `cp publish ${ctx.id}` });
      }
      return result("resume", "pass", { next: `cp ready ${ctx.id}` });
    }
    case "push":
    case "pr": {
      if (a.details?.revise) { const rv = reconcileRevision(ctx, a); if (rv) return rv; }
      if (ctx.run.stage === "publishing") return cmdPublish(ctx);
      // Ready flow: re-run idempotently.
      abandon(ctx, a, "ready flow re-runs");
      if (a.details?.final) {
        const wt = worktreePath(ctx);
        const ad = getAdapter();
        const profile = loadProfile(ctx).profile;
        const remoteHead = ad.remoteBranchHead({ cwd: wt, remote: profile.repository.remote, branch: ctx.run.worktree.branch });
        if (remoteHead === a.details.candidate) {
          ctx.run.pr.headSha = a.details.candidate;
          ctx.run.pr.finalSha = a.details.candidate;
          ctx.save();
        }
      }
      if (ctx.run.status === "waiting") ctx.setState({ status: "active" }, "resume");
      return cmdReady(ctx);
    }
    case "retire":
      return cmdRetire(ctx, {});
    case "verify":
    case "ci":
    case "qa-env":
    case "close":
      abandon(ctx, a, `${a.kind} is safe to re-run`);
      return result("resume", "pass", { reasons: [`${a.kind} attempt abandoned; nothing external to reconcile`], next: nextHint(ctx) });
  }
  throw new CpError("error", "runner-bug", `unknown attempt kind ${a.kind}`);
}

export function cmdStatus(ctx) {
  const r = ctx.run;
  const ks = killSwitch(ctx.root);
  return {
    gate: "status", result: "pass", code: null, reasons: [], evidence: [],
    next: nextHint(ctx),
    revision: revisionSummary(ctx),
    run: {
      changeId: r.changeId, title: r.title, stage: r.stage, status: r.status, currentStep: r.currentStep,
      blocker: r.blocker, attempt: r.attempt, budgets: r.budgets, pins: r.pins, pr: r.pr, repair: r.repair, amendment: amendmentSummary(ctx),
      worktree: r.worktree.path, killSwitch: ks.global || ks.changes[r.changeId] || null,
    },
  };
}

export function cmdBlock(ctx, opts) {
  if (!opts.code || !opts.detail) throw new CpError("usage", "usage", 'cp block <change-id> --code <code> --detail "…"');
  ctx.block(String(opts.code), String(opts.detail), `cp resume ${ctx.id} --clear`);
  return result("block", "block", { code: String(opts.code), next: ctx.run.blocker.clearedBy });
}

export function cmdHash(ctx, rel) {
  if (!rel) throw new CpError("usage", "usage", "cp hash <change-id> <path relative to the change folder, or context/...>");
  const h = revisionOf(ctx, rel);
  if (!h) throw reject("no-file", `${rel} not found`);
  return { gate: "hash", result: "pass", code: null, reasons: [h], evidence: [{ path: rel, sha256: h }], next: null, hash: h };
}

export function cmdKill(root, id, on, opts, RunCtxCls) {
  if (id) {
    const ctx = new RunCtxCls(root, id).load();
    ctx.event("KILL_SWITCH", { on, reason: opts.reason || null });
  }
  setKillSwitch(root, id || null, on, opts.reason, opts.by);
  return result(on ? "disable" : "enable", "pass", { reasons: [`harness ${on ? "disabled" : "enabled"} ${id ? `for ${id}` : "globally"}; state and worktrees are untouched`] });
}
