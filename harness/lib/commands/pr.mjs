// verifying → publishing → pr-checks → ready-for-human-approval → closed.
import { isClosedRun } from "./intake.mjs";
import { syncStatus, carryPending } from "../tracker/sync.mjs";
import { existsSync, readdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { CpError, reject, readText, readJson, fileHash, atomicWrite, nowIso, crashPoint, sha7, mkdirp, revisionHash } from "../util.mjs";
import { assertEnabled, changeDir } from "../state.mjs";
import { withProjectLock } from "../lock.mjs";
import { validateQaReport } from "../validators.mjs";
import { parseReview, parseTicket } from "../markdown.mjs";
import { getAdapter } from "../adapter.mjs";
import * as G from "../git.mjs";
import { retiredHeads } from "./retire.mjs";
import { startAmendment, askQuestions } from "./amend.mjs";
import { feedbackRecords, feedbackGaps, accountReport, updateItems, allItems, recordAmendmentFindings } from "../feedback.mjs";
import {
  result, loadProfile, worktreePath, codeTree, contextCommit, onlyContextSince, planSteps, routeRepair, resetStreak,
  uiQaAcs, acceptanceRows, implReviews, resolveWorktreeRoot, committedFiles, currentPlanHash,
} from "./common.mjs";

// ---------------------------------------------------------------- I6 verify

export function cmdVerify(ctx) {
  assertEnabled(ctx.root, ctx.id);
  const r = ctx.run;
  if (r.stage !== "verifying") throw reject("out-of-order", `cp verify runs in stage verifying, run is in ${r.stage}`);
  if (r.status !== "active") throw reject("not-active", `run is ${r.status}: ${r.blocker?.clearedBy}`);
  const open = ctx.openAttempt();
  if (open && open.kind === "context-commit") throw reject("attempt-open", `context commit unfinished; run cp resume ${ctx.id}`);
  if (open && open.kind !== "verify") throw reject("attempt-open", `attempt ${open.id} is unfinished`);
  if (open) { ctx.event("ATTEMPT_ABANDONED", { attempt: open.id, why: "verify is re-run from scratch" }); open.finishedAt = nowIso(); }
  const profile = loadProfile(ctx).profile;
  const unfinished = planSteps(ctx).filter((s) => !s.checkpoint).map((s) => s.id);
  if (unfinished.length || r.repair) throw reject("steps-unfinished", `steps without checkpoints: ${unfinished.join(", ") || r.repair.step}`);
  const wt = worktreePath(ctx);
  if (!G.isClean(wt)) throw reject("worktree-dirty", "the worktree has uncommitted changes; the candidate must be exactly a commit");
  const head = G.headSha(wt);
  const tree = codeTree(ctx, head);
  repinDocsAfterRebase(ctx, wt, head, profile);
  const fc = profile.capabilities.full_check;
  const n = ctx.events().filter((e) => e.type === "CHECK_STARTED").length + 1;
  ctx.beginAttempt({ id: `verify-${sha7(head)}-${n}`, kind: "verify", intent: "repository.full_check", details: { candidate: head, command: fc.command } }, "CHECK_STARTED");
  const startedAt = nowIso();
  const res = spawnSync("sh", ["-c", fc.command], { cwd: wt, encoding: "utf8", timeout: (fc.timeout_seconds || 1800) * 1000, maxBuffer: 256 * 1024 * 1024 });
  const finishedAt = nowIso();
  const timedOut = res.error?.code === "ETIMEDOUT" || res.signal === "SIGTERM";
  const logRel = `evidence/local-check-${sha7(head)}.log`;
  atomicWrite(ctx.abs(logRel), `$ ${fc.command}\n# exit ${res.status} ${timedOut ? "(timed out)" : ""}\n--- stdout\n${res.stdout || ""}\n--- stderr\n${res.stderr || ""}`);
  const passed = res.status === 0 && !timedOut;
  const rec = {
    schemaVersion: 1, runner: "cp", changeId: ctx.id, capability: "repository.full_check", commitSha: head, codeTreeHash: tree,
    profileHash: r.repository.profileHash, resolvedCommand: fc.command, exitCode: res.status, timedOut, startedAt, finishedAt,
    logArtifact: logRel, result: passed ? "passed" : "failed", category: passed ? null : timedOut ? "timeout" : "check_failure",
  };
  const evRel = `evidence/local-check-${sha7(head)}.json`;
  ctx.writeJson(evRel, rec, "evidence-local-check");
  ctx.event("CHECK_FINISHED", { candidate: head, exitCode: res.status, result: rec.result, evidence: evRel });
  ctx.finishAttempt(rec.result);
  if (!passed) return routeRepair(ctx, "check", `full_check failed at ${sha7(head)} (exit ${res.status}${timedOut ? ", timeout" : ""})`, [evRel, logRel]);
  r.worktree.verifiedSha = head;
  r.worktree.verifiedTree = tree;
  resetStreak(ctx, "checkRepairs", "verify");
  ctx.save();
  ctx.beginAttempt({ id: `context-verify-${sha7(head)}`, kind: "context-commit", intent: "context-only commit with the local check record", details: { parent: head, tree, reason: "local check record" } });
  const cc = contextCommit(ctx, profile, "local check record");
  crashPoint("after-context-commit");
  ctx.finishAttempt(cc.committed ? `committed ${sha7(cc.sha)}` : "nothing to commit");
  ctx.setState({ stage: "publishing", status: "active" }, "local check exit 0");
  return result("I6", "pass", { evidence: [{ path: evRel, sha256: fileHash(ctx.abs(evRel)) }], next: `cp publish ${ctx.id}` });
}

// ---------------------------------------------------------------- I7 publish

function marker(ctx, profile) {
  return profile.publication.pr_marker.replace("${change_id}", ctx.id);
}

export function prBody(ctx, profile) {
  const r = ctx.run;
  const hd = ctx.handoffDirName();
  const lines = [marker(ctx, profile), "", `## ${r.title}`, "",
    `Change \`${ctx.id}\` · requirements \`context/changes/${ctx.id}/${hd}/requirements.md\` (${(r.pins.requirements || "").slice(7, 19)}) · plan \`context/changes/${ctx.id}/plan.md\` (${(r.pins.plan || "").slice(7, 19)})`, ""];
  try {
    const acs = parseTicket(readText(join(ctx.dir, hd, "requirements.md"))).acs;
    const rows = acceptanceRows(ctx);
    lines.push("### Acceptance criteria", "");
    for (const ac of acs) {
      const m = rows.find((x) => x.ac === ac);
      lines.push(`- ${ac} — ${m ? `${m.type}${m.detail ? `: ${m.detail}` : ""}` : "unmapped"}`);
    }
    lines.push("");
  } catch {}
  for (const e of ctx.events().filter((x) => x.type === "WORKTREE_RETIRED")) {
    lines.push(`> Retired revision ${e.revision}: work at \`${(e.head || "").slice(0, 7)}\` was replaced by \`${(r.pr.headSha || "").slice(0, 7) || "the next head"}\` after a return to intake${e.retiredBranch ? `; the old commits are kept on the branch \`${e.retiredBranch}\`` : ""}.`, "");
  }
  lines.push("### Evidence", "");
  const evd = join(ctx.dir, "evidence");
  const files = existsSync(evd) ? readdirSync(evd) : [];
  const lc = files.filter((f) => /^local-check-.*\.json$/.test(f)).map((f) => readJson(join(evd, f))).filter((x) => x.codeTreeHash === r.worktree.verifiedTree);
  lines.push(`- Local check: ${lc.length ? `${lc[lc.length - 1].result} at ${sha7(lc[lc.length - 1].commitSha)}` : "pending"}`);
  // Only what the runner accepted counts, as at I9: the latest accepted record per report file.
  const latestPer = (evs) => [...new Map(evs.map((e) => [e.report, e])).values()]
    .filter((e) => existsSync(join(ctx.dir, e.report)) && (!e.sha256 || fileHash(join(ctx.dir, e.report)) === e.sha256));
  for (const e of latestPer(acceptedReviewEvents(ctx))) lines.push(`- Review ${e.report}: ${e.blocking?.length ? `blocking ${e.blocking.join(", ")}` : "no blocking finding"}`);
  for (const e of latestPer(acceptedQaEvents(ctx).filter((x) => !x.manual && x.report))) {
    let q;
    try { q = readJson(join(ctx.dir, e.report)); } catch { continue; }
    lines.push(`- QA ${e.report}: ${q.result} (${(q.criteria || []).map((c) => `${c.ac} ${c.result}`).join(", ")})`);
    for (const o of q.observations || []) lines.push(`  - observation ${o.id} on ${o.screen}: ${o.note}`);
    for (const sc of q.uncoveredScreens || []) lines.push(`  - touched screen with no criterion: ${sc}`);
  }
  const revs = feedbackRecords(ctx);
  if (revs.length) {
    lines.push("", "### Revisions", "");
    for (const { file, rec } of revs) {
      lines.push(`- Revision ${rec.revision} (${rec.initiatedBy === "agent" ? "agent" : "human"}, ${rec.source}): ${rec.reason} — \`${file}\``);
      for (const it of rec.items) lines.push(`  - ${it.id} ${it.title}: ${it.status}${it.status === "dropped" && it.droppedReason ? ` (${it.droppedReason})` : ""}`);
    }
    const open = allItems(ctx).filter((it) => ["open", "fixed", "persists"].includes(it.status));
    if (open.length) lines.push("", `> Revision ${revs[revs.length - 1].rec.revision} in progress: ${open.length} item(s) not yet verified; this PR stays a draft until they are.`);
  }
  lines.push("", "_Published by the cp gate runner. The harness never merges; a human approves and merges._");
  return lines.join("\n");
}

/** Once a worktree was retired, the recorded PR must be open before any push, whatever the remote branch holds
 *  (a closed PR whose branch was deleted, or a merged one whose branch was auto-deleted, would get a fresh branch pushed otherwise). */
function retiredPrGate(ctx, ad, branch) {
  const n = ctx.run.pr.number;
  if (!n || !ctx.events().some((e) => e.type === "WORKTREE_RETIRED")) return true;
  const p = ad.listPrs({ repo: ctx.run.repository.id, head: branch, base: ctx.run.repository.baseBranch }).find((x) => x.number === n);
  if (p && p.state === "open") return true;
  const state = p ? p.state : "missing";
  const how = state === "merged"
    ? `PR #${n} was merged: its work is on ${ctx.run.repository.baseBranch}, so this run cannot continue it; start a new change for the new requirements and close this run (cp close ${ctx.id} --abandon)`
    : state === "closed"
      ? `reopen PR #${n} on the host (or give up on this run: cp close ${ctx.id} --abandon), then cp resume ${ctx.id} --clear and cp publish ${ctx.id}`
      : `PR #${n} was not found for ${branch}; restore it on the host, or give up on this run (cp close ${ctx.id} --abandon)`;
  ctx.finishAttempt("pr-not-open");
  ctx.block("pr-not-open", `recorded PR #${n} is ${state}; nothing was pushed (a branch pushed for a PR that is not open cannot be reconciled)`, how, [{ number: n, state }]);
  return false;
}

/** Keep each retired head on the remote as the branch cp-retired/<id>-r<k>. Same sha already there: no-op.
 *  Another sha there: block (`retired-branch-conflict`) instead of a push the host rejects forever; the push never overwrites (`keep`). */
function keepRetiredHeads(ctx, ad, { wt, remote }) {
  for (const ret of ctx.events().filter((e) => e.type === "WORKTREE_RETIRED" && e.retiredBranch && e.head)) {
    const there = ad.remoteBranchHead({ cwd: wt, remote, branch: ret.retiredBranch });
    if (there === ret.head) continue;
    if (there) {
      ctx.finishAttempt("retired-branch-conflict");
      ctx.block("retired-branch-conflict", `the remote already has ${ret.retiredBranch} at ${sha7(there)}, not the retired head ${sha7(ret.head)}; nothing was pushed`, `delete or rename the remote branch ${ret.retiredBranch}, then cp resume ${ctx.id} --clear and cp publish ${ctx.id}`, [{ branch: ret.retiredBranch, remote: there, retired: ret.head }]);
      return false;
    }
    ad.push({ cwd: wt, remote, branch: ret.retiredBranch, sha: ret.head, keep: true });
    ctx.event("PUSH_COMPLETED", { branch: ret.retiredBranch, sha: ret.head, why: "retired head kept on the remote" });
  }
  return true;
}

function pushStep(ctx, ad, { remote, branch, candidate }) {
  const wt = worktreePath(ctx);
  if (!retiredPrGate(ctx, ad, branch)) return false;
  if (!keepRetiredHeads(ctx, ad, { wt, remote })) return false;
  const remoteHead = ad.remoteBranchHead({ cwd: wt, remote, branch });
  if (remoteHead === candidate) {
    ctx.event("RECONCILED", { what: "push", adopted: candidate });
  } else if (remoteHead && !G.isAncestor(wt, remoteHead, candidate) && retiredHeads(ctx.events()).has(remoteHead)) {
    // §8 rule 4: The remote branch still holds a head this run published before `cp retire`. The PR (open: checked above) keeps
    // its identity; its branch is replaced, guarded by a lease on exactly that head. Any other remote head stays ambiguous.
    ad.push({ cwd: wt, remote, branch, sha: candidate, replace: remoteHead });
    ctx.event("RECONCILED", { what: "push-replaced-retired-head", replaced: remoteHead, by: candidate });
    crashPoint("after-push");
  } else if (remoteHead && !G.isAncestor(wt, remoteHead, candidate)) {
    ctx.finishAttempt("ambiguous");
    ctx.block("reconcile-ambiguous", `remote ${branch} is at ${sha7(remoteHead)}, which is not an ancestor of ${sha7(candidate)}`, "inspect the remote branch, then cp resume --clear", [{ remoteHead, candidate }]);
    return false;
  } else {
    ad.push({ cwd: wt, remote, branch, sha: candidate });
    crashPoint("after-push");
  }
  ctx.event("PUSH_COMPLETED", { branch, sha: candidate });
  ctx.finishAttempt("pushed");
  return true;
}

/** §8.2 PR reconciliation: adopt the single marked open PR, create when none, block otherwise. */
function prStep(ctx, ad, profile, { repo, branch, base, head }) {
  const mk = marker(ctx, profile);
  const list = ad.listPrs({ repo, head: branch, base });
  const title = ctx.run.title;
  let number = ctx.run.pr.number, url = ctx.run.pr.url, adopted = false;
  if (number) {
    const p = list.find((x) => x.number === number);
    if (!p || p.state !== "open") {
      ctx.finishAttempt("ambiguous");
      ctx.block("reconcile-ambiguous", `recorded PR #${number} is ${p ? p.state : "missing"}`, "inspect the PR, then cp resume --clear", list.map((x) => ({ number: x.number, state: x.state })));
      return false;
    }
  } else {
    const marked = list.filter((p) => (p.body || "").includes(mk));
    const openMarked = marked.filter((p) => p.state === "open");
    if (list.length && (marked.length !== list.length || openMarked.length !== 1 || marked.length !== 1)) {
      ctx.finishAttempt("ambiguous");
      ctx.block("reconcile-ambiguous", `found ${list.length} PR(s) for ${branch} → ${base} (${openMarked.length} open with the run marker)`, "inspect the PRs, close duplicates, then cp resume --clear", list.map((x) => ({ number: x.number, state: x.state, marked: (x.body || "").includes(mk) })));
      return false;
    }
    if (openMarked.length === 1) {
      number = openMarked[0].number;
      url = openMarked[0].url || null;
      adopted = true;
      ctx.event("RECONCILED", { what: "pr", adopted: number });
    } else {
      const created = ad.createPr({ repo, head: branch, base, title, body: prBody(ctx, profile), draft: profile.publication.draft });
      crashPoint("after-pr-create");
      number = created.number;
      url = created.url || null;
      ctx.event("PR_CREATED", { number, url });
    }
  }
  Object.assign(ctx.run.pr, { number, url, headSha: head });
  ctx.save();
  ctx.event("PR_UPDATE_INTENDED", { number });
  ad.updatePr({ repo, number, title, body: prBody(ctx, profile) });
  ctx.event("PR_UPDATED", { number, headSha: head });
  return { number, url, adopted };
}

/** The first-push target the human authorizes: repository, base branch and run branch. Null when the profile cannot name it yet. */
export function publishTarget(ctx) {
  try {
    const repository = loadProfile(ctx, { requirePinned: false }).profile?.repository?.id;
    const base = ctx.run.repository.baseBranch, branch = ctx.run.worktree.branch;
    return repository && base && branch ? { repository, base, branch } : null;
  } catch {
    return null;
  }
}

/** True when an approved `publish` record names exactly this repository, base and branch (S01-AC-4). */
export function publishApproved(ctx, target = publishTarget(ctx)) {
  return Boolean(target) && ctx.approvals().some((a) => a.subject === "publish" && a.decision === "approved" && a.repository === target.repository && a.base === target.base && a.branch === target.branch);
}

export function cmdPublish(ctx) {
  assertEnabled(ctx.root, ctx.id);
  const r = ctx.run;
  if (r.stage !== "publishing") throw reject("out-of-order", `cp publish runs in stage publishing, run is in ${r.stage}`);
  const open = ctx.openAttempt();
  if (open && !["push", "pr"].includes(open.kind)) throw reject("attempt-open", `attempt ${open.id} is unfinished`);
  if (r.status === "blocked") throw reject("blocked", `${r.blocker.code}: ${r.blocker.clearedBy}`);
  const profile = loadProfile(ctx).profile;
  // The first push needs the human's recorded authorization for this repository, base and branch. Later pushes of the same PR need none.
  if (!open && !r.pr.number) {
    const target = { repository: profile.repository.id, base: r.repository.baseBranch, branch: r.worktree.branch };
    if (!publishApproved(ctx, target)) {
      throw reject("publish-authorization-required", `the first push of ${target.branch} to ${target.repository} (base ${target.base}) needs the user's recorded authorization`, {
        next: `ask the user, then record the answer: cp decision ${ctx.id}`,
        say: "The first push has not been authorized yet. The change stays local until the user says yes.",
        fix: "Ask the user to authorize publishing, naming the repository, the base branch and the branch, then record the answer.",
      });
    }
  }
  const wt = worktreePath(ctx);
  const head = G.headSha(wt);
  // Decision G4: the pushed head carries the verified code tree, with only CP-Context commits after it.
  if (!r.worktree.verifiedSha || codeTree(ctx, head) !== r.worktree.verifiedTree || !onlyContextSince(ctx, r.worktree.verifiedSha, head)) {
    throw reject("unverified-head", `head ${sha7(head)} is not the locally verified candidate ${sha7(r.worktree.verifiedSha)} plus context-only commits`);
  }
  const ad = getAdapter();
  const repo = profile.repository.id, remote = profile.repository.remote, base = r.repository.baseBranch, branch = r.worktree.branch;
  try {
    if (!open || open.kind === "push") {
      if (!open) ctx.beginAttempt({ id: `push-${sha7(head)}`, kind: "push", intent: `push ${branch} at ${sha7(head)}`, details: { candidate: head, branch, remote } }, "PUSH_INTENDED");
      if (!pushStep(ctx, ad, { remote, branch, candidate: head })) return result("I7", "block", { code: r.blocker.code, reasons: [r.blocker.detail] });
    }
    if (!open || open.kind !== "pr") ctx.beginAttempt({ id: `pr-${sha7(head)}`, kind: "pr", intent: r.pr.number ? `update PR #${r.pr.number}` : "create or adopt the run PR", details: { branch, base, head } }, r.pr.number ? "PR_UPDATE_INTENDED" : "PR_CREATE_INTENDED");
  } catch (e) {
    if (e.result === "wait") {
      ctx.wait("external-unavailable", e.message, `cp publish ${ctx.id} (or cp resume ${ctx.id})`, "external");
      return result("I7", "wait", { code: "external-unavailable", reasons: [e.message] });
    }
    throw e;
  }
  return finishPublish(ctx, ad, profile, { repo, branch, base, head });
}

export function finishPublish(ctx, ad, profile, { repo, branch, base, head }) {
  let pr;
  try {
    pr = prStep(ctx, ad, profile, { repo, branch, base, head });
  } catch (e) {
    if (e.result === "wait") {
      ctx.wait("external-unavailable", e.message, `cp resume ${ctx.id}`, "external");
      return result("I7", "wait", { code: "external-unavailable", reasons: [e.message] });
    }
    throw e;
  }
  if (!pr) return result("I7", "block", { code: "reconcile-ambiguous", reasons: [ctx.run.blocker.detail] });
  ctx.writeJson("evidence/publication.json", {
    schemaVersion: 1, changeId: ctx.id, repository: repo, remote: profile.repository.remote, branch, base, prNumber: pr.number, prUrl: pr.url,
    headSha: head, verifiedSha: ctx.run.worktree.verifiedSha, codeTreeHash: ctx.run.worktree.verifiedTree, adopted: pr.adopted, at: nowIso(),
  }, "evidence-publication");
  ctx.run.pr.finalSha = null;
  ctx.finishAttempt(pr.adopted ? `adopted PR #${pr.number}` : `PR #${pr.number}`);
  ctx.setState({ stage: "pr-checks" }, "head = verified candidate");
  ctx.wait("ci-pending", `CI pending on ${sha7(head)}`, `cp ci ${ctx.id}`, "ci");
  syncStatus(ctx, "published", { prUrl: pr.url }); // the run state is durable; a tracker failure is queued, never raised
  return result("I7", "pass", { evidence: [{ path: "evidence/publication.json" }], reasons: [`PR #${pr.number}${pr.adopted ? " (adopted)" : ""} at ${sha7(head)}`], next: `cp ci ${ctx.id}; cp start ${ctx.id} impl-review (fresh session); cp qa-env ${ctx.id} up + cp start ${ctx.id} qa when ui-qa ACs exist` });
}

// ---------------------------------------------------------------- I8 CI

const FAILED = ["failure", "timed_out", "action_required", "startup_failure"];

export function collectCi(ctx, profile, ad, head) {
  const required = profile.ci.provider === "none" ? [] : profile.ci.required_checks || [];
  ctx.beginAttempt({ id: `ci-${sha7(head)}-${Date.now()}`, kind: "ci", intent: `query CI for ${sha7(head)}`, details: { head } }, "CI_QUERY_INTENDED");
  let all;
  try {
    all = required.length ? ad.checks({ repo: profile.repository.id, sha: head }) : [];
  } catch (e) {
    ctx.finishAttempt("unavailable");
    throw e;
  }
  const onHead = all.filter((c) => c.headSha === head);
  const checks = [], missing = [];
  let state = "passed";
  const rank = { passed: 0, "not-passing": 1, pending: 2, failed: 3 };
  for (const name of required) {
    const c = onHead.filter((x) => x.name === name).sort((a, b) => Number(b.runId || 0) - Number(a.runId || 0))[0];
    let s;
    if (!c) { missing.push(name); s = "pending"; }
    else {
      checks.push(c);
      s = c.status !== "completed" ? "pending" : c.conclusion === "success" ? "passed" : FAILED.includes(c.conclusion) ? "failed" : "not-passing";
    }
    if (rank[s] > rank[state]) state = s;
  }
  const rec = { schemaVersion: 1, changeId: ctx.id, headSha: head, requiredChecks: required, checks, missing, ignoredForOtherHeads: all.length - onHead.length, result: state, at: nowIso() };
  const rel = `evidence/ci-${sha7(head)}.json`;
  ctx.writeJson(rel, rec, "evidence-ci");
  ctx.event("CI_RECORDED", { head, result: state, missing, ignoredForOtherHeads: rec.ignoredForOtherHeads });
  ctx.finishAttempt(state);
  return { state, rel, rec };
}

function routeCi(ctx, state, rel, head, gate, waitCode) {
  if (state === "passed") {
    resetStreak(ctx, "checkRepairs", "ci");
    if (ctx.run.status === "waiting" && ["ci-pending", "ci-not-passing"].includes(ctx.run.blocker?.code)) ctx.setState({ status: "active" }, "CI passed");
    return result(gate, "pass", { evidence: [{ path: rel }], next: `cp ready ${ctx.id} once review and QA are recorded` });
  }
  if (state === "pending") {
    ctx.wait(waitCode, `CI pending on ${sha7(head)} (results for older heads are not accepted)`, `cp ${gate === "I9" ? "ready" : "ci"} ${ctx.id} later`, "ci");
    return result(gate, "wait", { code: waitCode, evidence: [{ path: rel }] });
  }
  if (state === "not-passing") {
    ctx.wait("ci-not-passing", `a required check was skipped or cancelled on ${sha7(head)}`, `re-run CI, then cp ${gate === "I9" ? "ready" : "ci"} ${ctx.id}`, "operator");
    return result(gate, "wait", { code: "ci-not-passing", evidence: [{ path: rel }] });
  }
  return routeRepair(ctx, "check", `required CI failed on ${sha7(head)}`, [rel]);
}

export function cmdCi(ctx) {
  assertEnabled(ctx.root, ctx.id);
  if (ctx.run.stage !== "pr-checks") throw reject("out-of-order", `cp ci runs in stage pr-checks, run is in ${ctx.run.stage}`);
  if (ctx.openAttempt()) throw reject("attempt-open", `attempt ${ctx.run.attempt.id} is unfinished`);
  const profile = loadProfile(ctx).profile;
  const head = ctx.run.pr.headSha;
  try {
    const { state, rel } = collectCi(ctx, profile, getAdapter(), head);
    return routeCi(ctx, state, rel, head, "I8", "ci-pending");
  } catch (e) {
    if (e.result === "wait") { ctx.wait("external-unavailable", e.message, `cp ci ${ctx.id}`, "external"); return result("I8", "wait", { code: "external-unavailable" }); }
    throw e;
  }
}

// ---------------------------------------------------------------- I8 review and QA routing

export function routeImplReview(ctx, h) {
  if (h.status !== "completed") {
    ctx.finishAttempt(h.status);
    ctx.block(h.blockers[0]?.code || "review-blocked", h.blockers[0]?.detail || "review did not complete");
    return result("I8", "block", { code: ctx.run.blocker.code });
  }
  const out = h.outputs.find((o) => /^reviews\/impl-review-[0-9a-f]{7}\.md$/.test(o.path));
  if (!out) throw reject("no-report", "the handoff lists no reviews/impl-review-<head7>.md output");
  const rep = parseReview(readText(join(ctx.dir, out.path)), "impl");
  const head = ctx.run.pr.headSha;
  const redo = `cp resume ${ctx.id} --abandon, then cp start ${ctx.id} impl-review and re-run cp-impl-review for ${sha7(head)} (fresh session)`;
  if (rep.errors.length) throw reject("report-invalid", `review report does not parse: ${rep.errors.join("; ")}`, { next: redo });
  const tree = codeTree(ctx, head);
  const reasons = [];
  if (rep.header["code tree"] !== tree) reasons.push(`report code tree ${rep.header["code tree"] || "(missing)"} is not the current code tree ${tree}`);
  const rh = rep.header["head"];
  if (!rh || !G.revParse(worktreePath(ctx), rh) || codeTree(ctx, rh) !== tree) reasons.push(`report head ${rh || "(missing)"} does not carry the current code tree`);
  if (rep.header["snapshot"] !== ctx.run.pins.requirements) reasons.push("report snapshot hash does not match the frozen requirements");
  if (rep.header["base"] !== ctx.run.repository.baseSha) reasons.push("report base SHA does not match the run base");
  if (reasons.length) throw reject("stale-review", `review not accepted (AS-13): ${reasons.join("; ")}`, { next: redo });
  // §6.1 feedback items: the report accounts for every item that needs it at this code tree (I8).
  const fb = accountReport(ctx, readText(join(ctx.dir, out.path)), tree);
  if (fb.errors.length) throw reject("report-invalid", `review report does not account for the feedback items: ${fb.errors.join("; ")}`, { next: redo });
  ctx.finishAttempt("completed");
  const persists = fb.rows.filter((x) => x.status === "persists").map((x) => x.id);
  const blocks = rep.blocking.length > 0 || persists.length > 0;
  ctx.event("GUARD_RESULT", { gate: "I8-review", result: blocks ? "return" : "pass", report: out.path, sha256: fileHash(join(ctx.dir, out.path)), tree, plan: ctx.run.pins.plan, blocking: rep.blocking.map((f) => f.id) });
  const accounted = fb.rows.filter((x) => x.status === "verified" || x.status === "persists");
  if (accounted.length) {
    const applied = updateItems(ctx, accounted.map((x) => ({ id: x.id, patch: x.status === "verified" ? { status: "verified", verifiedTree: tree, report: out.path } : { status: "persists", report: out.path } })));
    ctx.event("FEEDBACK_ITEMS_UPDATED", { items: applied, report: out.path, tree });
  }
  // Fix route (D-10 phase 5): a blocking finding without one is `code` (reports from older skills). `amendment` means the plan is
  // wrong, so a code repair cannot clear it; it consumes no review budget and becomes a deferred feedback item.
  const amend = rep.blocking.filter((f) => f.fixRoute === "amendment");
  const codeBlocking = rep.blocking.filter((f) => f.fixRoute !== "amendment");
  if (amend.length) {
    const { file, rec } = recordAmendmentFindings(ctx, amend, out.path, tree);
    const ids = rec.items.map((x) => x.id).join(",");
    const names = amend.map((f, i) => `${f.id} (${rec.items[i].id})`).join(", ");
    if (!codeBlocking.length && !persists.length) {
      // D-10 phase 2: the amendment findings open a plan amendment (cp start <id> plan --amend). Nothing is invalidated: the approved
      // plan, its checkpoints and approvals stay until the amendment is approved.
      const am = startAmendment(ctx, { returnTo: "pr-checks", gate: "I8", why: `review findings ${names} need a plan amendment`, evidence: [{ path: out.path }, { path: file }] });
      if (am) return am;
      ctx.run.pins.plan = null;
      ctx.run.pins.planReview = null;
      ctx.run.repair = null;
      ctx.event("INVALIDATED", { what: ["plan-approval", "reviews", "qa", "ci"], why: `review findings ${names} need a plan amendment` });
      ctx.setState({ stage: "planning", status: "active" }, "review findings need a different plan");
      return result("I8", "return", { code: "needs-replan", reasons: [`blocking findings need a plan amendment: ${names}`], evidence: [{ path: out.path }, { path: file }], next: `cp start ${ctx.id} plan   (or cp revise ${ctx.id} --drop ${ids} --reason "…" to decline them)` });
    }
  }
  if (blocks) {
    const why = [codeBlocking.length ? `blocking review findings ${codeBlocking.map((f) => f.id).join(", ")}` : null, amend.length ? `amendment findings ${amend.map((f) => f.id).join(", ")} recorded as deferred feedback items (they stay readiness gaps: cp revise --drop, or amend the plan)` : null, persists.length ? `feedback items still present: ${persists.join(", ")}` : null].filter(Boolean).join("; ");
    // The product question is asked right away, while the code findings are repaired (2b); the amendment opens after that repair.
    if (amend.length) askQuestions(ctx, feedbackRecords(ctx).flatMap(({ rec }) => rec.items).filter((it) => it.status === "deferred"));
    return routeRepair(ctx, "review", why, [out.path, ...(persists.length ? [...new Set(feedbackRecords(ctx).filter(({ rec }) => rec.items.some((it) => persists.includes(it.id))).map((x) => x.file))] : [])]);
  }
  resetStreak(ctx, "reviewRepairs", "impl-review");
  return result("I8", "pass", { evidence: [{ path: out.path, sha256: fileHash(join(ctx.dir, out.path)) }], next: `cp ready ${ctx.id}` });
}

/** Freshness of a QA report (§7.3): head carries the current tree; env record matches it. */
function qaFreshness(ctx, report, tree) {
  const reasons = [];
  const wt = worktreePath(ctx);
  if (!G.revParse(wt, report.headSha) || codeTree(ctx, report.headSha) !== tree) reasons.push(`report head ${sha7(report.headSha)} does not carry the current code tree`);
  const envPath = join(ctx.dir, report.qaEnv.path);
  if (!existsSync(envPath) || fileHash(envPath) !== report.qaEnv.sha256) reasons.push(`QA environment record ${report.qaEnv.path} is missing or changed`);
  else {
    const env = readJson(envPath);
    if (env.codeTreeHash !== tree) reasons.push(`QA environment was started at another code tree (${sha7(env.headSha)})`);
    if (env.health !== "pass") reasons.push("QA environment health check did not pass");
    if (env.profileHash !== ctx.run.repository.profileHash) reasons.push("QA environment used another profile");
  }
  if (report.snapshot !== ctx.run.pins.requirements) reasons.push("report snapshot hash does not match the frozen requirements");
  return reasons;
}

// Blocker codes cp-qa may hand back. Environment codes are re-checked by the runner.
const QA_ENV_BLOCKERS = ["qa-env-missing", "qa-env-stopped", "qa-env-other-tree", "qa-env-unhealthy", "qa-env-other-profile", "qa-env-mismatch", "qa-env-unreachable", "no-qa-profile", "profile-drift"];
const QA_BLOCKERS = [...QA_ENV_BLOCKERS, "browser-unavailable"];
const QA_WAIT_CODES = ["qa-env-unavailable", "qa-env-busy", "qa-incomplete", "browser-unavailable"];

/** Is the QA environment usable for this code tree right now? Returns null when it is, else the reason. */
async function qaEnvProblem(ctx, tree) {
  const prof = loadProfile(ctx, { requirePinned: false });
  if (!prof.profile?.qa) return "the profile has no qa section";
  if (prof.hash !== ctx.run.repository.profileHash) return "the profile changed since entry";
  const ev = ctx.events().filter((e) => e.type === "QA_ENV_RECORDED").pop();
  if (!ev || ev.action !== "up") return "no QA environment is running";
  const rel = `evidence/qa-env-${sha7(ev.head)}.json`;
  let env;
  try { env = readJson(ctx.abs(rel)); } catch { return `${rel} is missing`; }
  if (env.codeTreeHash !== tree) return "the environment runs another code tree";
  if (env.health !== "pass") return "the environment health check failed";
  if (env.baseUrl !== withPort(prof.profile.qa.base_url, portRange(prof.profile) ? env.port ?? null : null)) return "the environment serves another base URL";
  const live = await probeUrl(env.readyUrl);
  return live.ok ? null : `${env.readyUrl} does not answer (${live.detail})`;
}

export async function routeQa(ctx, h) {
  const tree = codeTree(ctx, ctx.run.pr.headSha);
  const redo = `cp resume ${ctx.id} --abandon, then cp start ${ctx.id} qa and re-run cp-qa (fresh session)`;
  if (h.status === "blocked") {
    const codes = h.blockers.map((b) => b.code);
    const unknown = codes.filter((c) => !QA_BLOCKERS.includes(c));
    if (unknown.length) throw reject("qa-blocker-unknown", `cp-qa may block only with ${QA_BLOCKERS.join(", ")}; got ${unknown.join(", ")}. A criterion that fails on screen is a fail, not a blocker`, { next: redo });
    if (codes.every((c) => QA_ENV_BLOCKERS.includes(c))) {
      const problem = await qaEnvProblem(ctx, tree);
      if (!problem) throw reject("qa-blocker-refuted", `the handoff says the QA environment is unavailable (${codes.join(", ")}), but it is healthy at this code tree and answers now`, { next: redo });
      ctx.finishAttempt("blocked");
      ctx.wait("qa-env-unavailable", `${h.blockers.map((b) => b.detail).join("; ")} (runner: ${problem})`, `fix the environment: cp qa-env ${ctx.id} down, cp qa-env ${ctx.id} up, then cp start ${ctx.id} qa`, "operator");
      return result("I8", "wait", { code: "qa-env-unavailable", reasons: ["no budget used (AS-22)"] });
    }
    const tool = loadProfile(ctx, { requirePinned: false }).profile?.qa?.browser?.tool || "the profile's qa.browser.tool";
    ctx.finishAttempt("blocked");
    ctx.wait("browser-unavailable", h.blockers.map((b) => b.detail).join("; "), `make ${tool} available to the agent session, then cp start ${ctx.id} qa (fresh session)`, "operator");
    return result("I8", "wait", { code: "browser-unavailable", reasons: ["no budget used"] });
  }
  if (h.status !== "completed") throw reject("handoff-status", "cp-qa uses completed or blocked");
  const a = ctx.run.attempt;
  const out = h.outputs.find((o) => /^evidence\/qa\/[0-9a-f]{7}\/a\d+\/report\.json$/.test(o.path));
  if (!out) throw reject("no-report", "the handoff lists no evidence/qa/<sha7>/a<n>/report.json output", { next: redo });
  const [, dirSha, dirN] = out.path.match(/^evidence\/qa\/([0-9a-f]{7})\/a(\d+)\//);
  if (Number(dirN) !== a.number) throw reject("qa-report-invalid", `the report folder a${dirN} is not this attempt (a${a.number})`, { next: redo });
  let report;
  try { report = readJson(join(ctx.dir, out.path)); } catch (e) { throw reject("qa-report-invalid", `QA report does not parse: ${e.message}`, { next: redo }); }
  const acs = uiQaAcs(ctx);
  const errs = validateQaReport(report, { uiQaAcs: acs, reportDir: join(ctx.dir, out.path, "..") });
  if (errs.length) throw reject("qa-report-invalid", `QA report rejected: ${errs.join("; ")}`, { next: redo });
  if (report.changeId !== ctx.id) throw reject("qa-report-invalid", "QA report names another change", { next: redo });
  const stale = qaFreshness(ctx, report, tree);
  if (stale.length) throw reject("stale-qa", `QA report not accepted (AS-23): ${stale.join("; ")}`, { next: redo });
  if (dirSha !== sha7(report.headSha)) throw reject("qa-report-invalid", `the report folder ${dirSha} does not match the report head ${sha7(report.headSha)}`, { next: redo });
  ctx.finishAttempt(report.result);
  ctx.event("QA_RECORDED", { report: out.path, sha256: fileHash(join(ctx.dir, out.path)), headSha: report.headSha, result: report.result, tree, plan: ctx.run.pins.plan });
  if (report.result === "fail") {
    const failed = report.criteria.filter((c) => c.result === "fail").map((c) => c.ac);
    return routeRepair(ctx, "qa", `QA failed for ${failed.join(", ")}`, [out.path]);
  }
  if (report.result === "incomplete") {
    const missing = report.criteria.filter((c) => c.result !== "pass").map((c) => c.ac);
    ctx.wait("qa-incomplete", `${missing.join(", ") || "a ui-qa criterion"} not exercised (see ${out.path})`,
      `make each criterion exercisable (environment, test data, accounts, a reachable design reference), then cp start ${ctx.id} qa (fresh session). If a criterion can never be exercised in a browser (for example its design reference is on another host), a human decides: re-plan it as manual (a needs-replan repair, then cp-plan) and record it with cp qa --manual, or close the run`, "operator");
    return result("I8", "wait", { code: "qa-incomplete", reasons: ["no budget used"] });
  }
  if (ctx.run.status === "waiting" && QA_WAIT_CODES.includes(ctx.run.blocker?.code)) ctx.setState({ status: "active" }, "QA passed");
  resetStreak(ctx, "qaRepairs", "qa");
  return result("I8", "pass", { evidence: [{ path: out.path }], next: `cp ready ${ctx.id}` });
}

// ---------------------------------------------------------------- QA environment

export async function probeUrl(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
    return { ok: res.ok, detail: `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, detail: e.cause?.code || e.message };
  }
}

/**
 * Is the recorded process group still the one `cp qa-env up` started? Its leader must still run the recorded
 * start command and have started within a few seconds of the record (never signal a reused PID).
 */
function ownsGroup(env) {
  const r = spawnSync("ps", ["-o", "lstart=,command=", "-p", String(env.pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", LANG: "C" } });
  const line = (r.stdout || "").trim();
  if (r.status !== 0 || !line) return { ours: false, why: "no such process" };
  const m = line.match(/^(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/);
  if (!m) return { ours: false, why: `unreadable ps output: ${line.slice(0, 80)}` };
  const started = Date.parse(m[1]);
  if (!m[2].includes(env.command)) return { ours: false, why: `pid ${env.pid} now runs another command` };
  if (!Number.isFinite(started) || Math.abs(started - Date.parse(env.startedAt)) > 10000) return { ours: false, why: `pid ${env.pid} started at another time` };
  return { ours: true };
}

/**
 * Stop the environments this run started and has not stopped yet: the stop command, then each recorded process
 * group that a later `down` did not already stop and that is still ours. Returns { stopped, skipped }.
 */
export function stopEnvs(ctx, profile, qaWt) {
  if (profile.qa.stop?.command) {
    // With a port range the stop command may name ${port}: it gets the port of the latest environment this run started.
    const lastPort = [...ctx.events()].reverse().find((e) => e.type === "QA_ENV_RECORDED" && e.action === "up" && e.port != null)?.port ?? null;
    spawnSync("sh", ["-c", withPort(profile.qa.stop.command, portRange(profile) ? lastPort : null)], { cwd: existsSync(qaWt) ? qaWt : ctx.root, stdio: "ignore" });
  }
  const evs = ctx.events().filter((e) => e.type === "QA_ENV_RECORDED");
  const lastDown = evs.map((e, i) => (e.action === "down" ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
  const evd = join(ctx.dir, "evidence");
  const stopped = [], skipped = [];
  for (const f of existsSync(evd) ? readdirSync(evd).filter((x) => /^qa-env-[0-9a-f]{7}\.json$/.test(x)) : []) {
    let env;
    try { env = readJson(join(evd, f)); } catch { continue; }
    if (!env.pid) continue;
    const lastUp = evs.map((e, i) => (e.action === "up" && e.head === env.headSha ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    if (lastUp < lastDown) continue; // already stopped by a later cp qa-env down
    const own = ownsGroup(env);
    if (!own.ours) { skipped.push({ head: env.headSha, pid: env.pid, why: own.why }); continue; }
    try { process.kill(-env.pid, "SIGTERM"); stopped.push(env.headSha); } catch (e) { skipped.push({ head: env.headSha, pid: env.pid, why: e.code || e.message }); }
  }
  return { stopped, skipped };
}


async function waitHealthy(url, timeoutMs, failed = () => null) {
  const end = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < end) {
    const f = failed();
    if (f) return { ok: false, detail: f };
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return { ok: true, detail: `HTTP ${res.status}` };
      last = `HTTP ${res.status}`;
    } catch (e) {
      last = e.cause?.code || e.message;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return { ok: false, detail: `not healthy after ${Math.round(timeoutMs / 1000)}s: ${last}` };
}

// ---------------------------------------------------------------- QA ports (S08)

const PORT_TOKEN = "${port}";
const withPort = (text, port) => (port === null || port === undefined ? String(text) : String(text).split(PORT_TOKEN).join(String(port)));

/** `qa.port_range` as [lo, hi], or null when the profile has none (the v1 single environment). A malformed range is refused. */
export function portRange(profile) {
  const r = profile?.qa?.port_range;
  if (r === undefined || r === null) return null;
  const ok = Array.isArray(r) && r.length === 2 && r.every((n) => Number.isInteger(n) && n >= 1 && n <= 65535) && r[0] <= r[1];
  if (!ok) throw reject("qa-port-range-invalid", "qa.port_range must be two ports, [first, last], between 1 and 65535 with first <= last");
  return [r[0], r[1]];
}

const portsDir = (ctx) => join(G.commonDir(ctx.root), "cp", "qa-ports");
const portFile = (ctx, port) => join(portsDir(ctx), `${port}.json`);

/** Does the run that holds a port reservation still exist and not stand closed? A reservation of a vanished or closed run is stale. */
export function holderLive(ctx, id) {
  if (typeof id !== "string" || !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(id)) return false;
  try { const run = readJson(join(changeDir(ctx.root, id), "run.json")); return run.stage !== "closed" && !isClosedRun(ctx.root, id, run); } catch { return false; }
}

const portFree = (port) => new Promise((resolve) => {
  const srv = createServer();
  srv.once("error", () => resolve(false));
  srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
});

/**
 * The lowest port of the range that no other run holds and nothing listens on. The reservation (`<git-common>/cp/qa-ports/<port>.json`)
 * is created exclusively under the project lock `qa-ports`, so two runs starting at once never get the same port.
 */
async function allocatePort(ctx, [lo, hi]) {
  mkdirp(portsDir(ctx));
  return withProjectLock(ctx.root, "qa-ports", async () => {
    for (let p = lo; p <= hi; p++) {
      const f = portFile(ctx, p);
      if (existsSync(f)) {
        let h = null;
        try { h = readJson(f); } catch { /* unreadable: stale */ }
        if (h && holderLive(ctx, h.changeId) && h.changeId !== ctx.id) continue;
        rmSync(f, { force: true });
      }
      try { writeFileSync(f, JSON.stringify({ changeId: ctx.id, at: nowIso() }), { flag: "wx" }); } catch { continue; }
      if (await portFree(p)) return p;
      rmSync(f, { force: true });
    }
    return null;
  });
}

/** Free the ports this run reserved (qa-env down, restart). Returns them. */
function releasePorts(ctx) {
  const dir = portsDir(ctx);
  if (!existsSync(dir)) return [];
  const freed = [];
  for (const n of readdirSync(dir)) {
    const m = /^(\d{1,5})\.json$/.exec(n);
    if (!m) continue;
    let h = null;
    try { h = readJson(join(dir, n)); } catch { /* unreadable */ }
    if (h?.changeId === ctx.id) { rmSync(join(dir, n), { force: true }); freed.push(Number(m[1])); }
  }
  return freed;
}

export async function cmdQaEnv(ctx, action) {
  const r = ctx.run;
  if (!["up", "down"].includes(action)) throw new CpError("usage", "usage", "cp qa-env <change-id> up|down");
  if (action === "up" && r.stage !== "pr-checks") throw reject("out-of-order", `cp qa-env up runs in stage pr-checks, run is in ${r.stage}`);
  const profile = loadProfile(ctx).profile;
  if (!profile.qa) throw reject("no-qa-profile", "the repository profile has no qa section");
  const head = r.pr.headSha;
  const qaWt = join(resolveWorktreeRoot(ctx, profile), `${ctx.id}-qa`);
  const envRel = `evidence/qa-env-${sha7(head)}.json`;
  if (action === "down") {
    // Stopping is always safe, in any stage. Stop every environment this run started.
    const { stopped, skipped } = stopEnvs(ctx, profile, qaWt);
    const freed = releasePorts(ctx);
    ctx.event("QA_ENV_RECORDED", { action: "down", head, stopped, ...(skipped.length ? { skipped } : {}), ...(freed.length ? { freedPorts: freed } : {}) });
    return result("qa-env", "pass", { reasons: ["QA environment stopped"] });
  }
  assertEnabled(ctx.root, ctx.id);
  if (ctx.openAttempt()) throw reject("attempt-open", `attempt ${r.attempt.id} is unfinished`);
  // Never leave an earlier environment running. Its process would keep the port and answer
  // the health check for code at another head. Stop it first, then refuse if something still answers.
  const { stopped, skipped } = stopEnvs(ctx, profile, qaWt);
  if (stopped.length || skipped.length) ctx.event("QA_ENV_RECORDED", { action: "down", head, why: "restart: cp qa-env up stops earlier environments first", stopped, ...(skipped.length ? { skipped } : {}) });
  releasePorts(ctx);
  // With `qa.port_range` every run gets its own port (architecture §10); without it the one environment of v1 stays.
  const range = portRange(profile);
  let port = null;
  if (range) {
    port = await allocatePort(ctx, range);
    if (port === null) {
      ctx.wait("qa-env-busy", `no free port in qa.port_range ${range[0]}-${range[1]}: every port is taken by another run's environment or by another process`,
        `an environment of another change is stopped (cp qa-env <id> down) or the range is widened, then cp qa-env ${ctx.id} up`, "operator");
      return result("qa-env", "wait", { code: "qa-env-busy", reasons: ["no budget used", "no free port in the range"] });
    }
  }
  const st = { ...profile.qa.start, command: withPort(profile.qa.start.command, port), ready_url: withPort(profile.qa.start.ready_url, port) };
  const baseUrl = withPort(profile.qa.base_url, port);
  const busyUntil = Date.now() + 5000;
  let busy = await probeUrl(st.ready_url);
  while (busy.ok && Date.now() < busyUntil) { await new Promise((res) => setTimeout(res, 200)); busy = await probeUrl(st.ready_url); }
  if (busy.ok) {
    // A wait, not a reject: the restart above may already have stopped earlier environments.
    releasePorts(ctx);
    ctx.wait("qa-env-busy", `${st.ready_url} already answers before the app was started (${busy.detail})${skipped.length ? `; not stopped because not provably ours: ${skipped.map((x) => `pid ${x.pid} (${x.why})`).join(", ")}` : ""}`,
      `stop the process that answers ${st.ready_url}, then cp qa-env ${ctx.id} up`, "operator");
    return result("qa-env", "wait", { code: "qa-env-busy", reasons: ["no budget used"] });
  }
  if (existsSync(qaWt)) {
    if (!G.isClean(qaWt)) throw reject("qa-worktree-dirty", `${qaWt} has local changes`);
    G.git(qaWt, ["checkout", "-q", "--detach", head]);
  } else {
    mkdirp(join(qaWt, ".."));
    G.worktreeAddDetached(ctx.root, qaWt, head);
  }
  const tree = codeTree(ctx, head);
  ctx.beginAttempt({ id: `qa-env-${sha7(head)}-${Date.now()}`, kind: "qa-env", intent: `start the app at ${sha7(head)}`, details: { head, command: st.command } }, "QA_ENV_INTENDED");
  const logRel = `evidence/qa-env-${sha7(head)}.log`;
  mkdirp(join(ctx.dir, "evidence"));
  const fd = openSync(ctx.abs(logRel), "a");
  const child = spawn("sh", ["-c", st.command], { cwd: qaWt, detached: true, stdio: ["ignore", fd, fd] });
  // A start command may daemonize and exit 0 (docker compose up -d, pm2). Only a non-zero exit fails it;
  // the busy probe above already ruled out an earlier app answering the health check.
  let exit = null;
  child.on("exit", (code, signal) => { exit = { code, signal }; });
  child.unref();
  closeSync(fd);
  const startedAt = nowIso();
  const exitedBadly = () => (exit && (exit.code !== 0 || exit.signal) ? `the start command exited with ${exit.signal || `code ${exit.code}`}` : null);
  let health = await waitHealthy(st.ready_url, (st.timeout_seconds || 300) * 1000, exitedBadly);
  if (health.ok && exitedBadly()) health = { ok: false, detail: `${health.detail}, but ${exitedBadly()}` };
  const rec = {
    schemaVersion: 1, changeId: ctx.id, headSha: head, codeTreeHash: tree, profileHash: r.repository.profileHash, command: st.command,
    baseUrl, readyUrl: st.ready_url, health: health.ok ? "pass" : "fail", worktree: qaWt, pid: child.pid ?? null,
    logArtifact: logRel, startedAt, checkedAt: nowIso(), detail: health.detail, ...(port !== null ? { port } : {}),
  };
  ctx.writeJson(envRel, rec, "evidence-qa-env");
  ctx.event("QA_ENV_RECORDED", { action: "up", head, health: rec.health, ...(port !== null ? { port } : {}) });
  ctx.finishAttempt(rec.health);
  if (!health.ok) {
    ctx.wait("qa-env-unavailable", `app did not become healthy: ${health.detail}`, `fix the environment, then cp qa-env ${ctx.id} up`, "operator");
    return result("qa-env", "wait", { code: "qa-env-unavailable", reasons: ["no budget used (AS-22)"], evidence: [{ path: envRel }] });
  }
  if (r.status === "waiting" && ["qa-env-unavailable", "qa-env-busy"].includes(r.blocker?.code)) ctx.setState({ status: "active" }, "QA environment healthy");
  return result("qa-env", "pass", { evidence: [{ path: envRel, sha256: fileHash(ctx.abs(envRel)) }], next: `cp start ${ctx.id} qa (fresh session); base URL ${rec.baseUrl}` });
}

// ---------------------------------------------------------------- manual QA

export function cmdQaManual(ctx, opts) {
  if (ctx.run.stage !== "pr-checks") throw reject("out-of-order", `manual QA is recorded in stage pr-checks, run is in ${ctx.run.stage}`);
  const ac = opts.ac, res = opts.result;
  if (!ac || !["pass", "fail"].includes(res)) throw new CpError("usage", "usage", 'cp qa <change-id> --manual --ac AC-n --result pass|fail [--note …]');
  const row = acceptanceRows(ctx).find((x) => x.ac === ac);
  if (!row || row.type !== "manual") throw reject("not-manual", `${ac} is not mapped to manual verification in the plan`);
  const head = ctx.run.pr.headSha;
  const tree = codeTree(ctx, head);
  const rel = `evidence/qa-manual-${sha7(head)}.json`;
  const rec = existsSync(ctx.abs(rel)) ? readJson(ctx.abs(rel)) : { schemaVersion: 1, changeId: ctx.id, headSha: head, codeTreeHash: tree, entries: [] };
  const relay = opts._relay || null;
  rec.entries.push({ ac, result: res, note: opts.note ? String(opts.note) : null, at: nowIso(), ...(relay ? { relay } : {}) });
  ctx.writeJson(rel, rec, "evidence-qa-manual");
  ctx.event("QA_RECORDED", { manual: true, ac, result: res, tree, plan: ctx.run.pins.plan, ...(relay ? { relay } : {}) });
  if (res === "fail") return routeRepair(ctx, "qa", `manual QA failed for ${ac}`, [rel]);
  resetStreak(ctx, "qaRepairs", "qa-manual");
  return result("I8", "pass", { evidence: [{ path: rel }], next: `cp ready ${ctx.id}` });
}

// ---------------------------------------------------------------- I9 readiness

/** Events after the latest INVALIDATED event naming any of `kinds` (§6.1). */
function sinceInvalidation(ctx, kinds) {
  const evs = ctx.events();
  let start = 0;
  evs.forEach((e, i) => { if (e.type === "INVALIDATED" && (e.what || []).some((w) => kinds.includes(w))) start = i + 1; });
  return evs.slice(start);
}

/** Implementation reviews the runner accepted at I8 that still count: after the last invalidation, same plan revision. */
export function acceptedReviewEvents(ctx) {
  return sinceInvalidation(ctx, ["reviews", "evidence"])
    .filter((e) => e.type === "GUARD_RESULT" && e.gate === "I8-review" && e.report && (!e.plan || e.plan === ctx.run.pins.plan));
}

/** QA results the runner recorded (cp gate qa, cp qa --manual) that still count: after the last invalidation, same plan revision. */
export function acceptedQaEvents(ctx) {
  return sinceInvalidation(ctx, ["qa", "evidence"])
    .filter((e) => e.type === "QA_RECORDED" && (!e.plan || e.plan === ctx.run.pins.plan));
}

export function readinessGaps(ctx, profile, head, tree) {
  const gaps = [];
  const r = ctx.run;
  const evd = join(ctx.dir, "evidence");
  const files = existsSync(evd) ? readdirSync(evd) : [];
  const lc = files.filter((f) => /^local-check-[0-9a-f]{7}\.json$/.test(f)).map((f) => readJson(join(evd, f)))
    .filter((x) => x.codeTreeHash === tree && x.result === "passed" && x.profileHash === r.repository.profileHash);
  if (!lc.length) gaps.push("a passing local check for the current code tree");
  if (r.worktree.verifiedTree !== tree || !onlyContextSince(ctx, r.worktree.verifiedSha, head)) gaps.push("commits after the verified code must touch only the change folder");
  // Only reports the runner accepted at I8 count, and only the latest one for this code tree.
  // Events before the latest invalidation of reviews (needs-replan, a new requirements revision)
  // and events for another plan revision no longer count.
  const accepted = acceptedReviewEvents(ctx).filter((e) => e.tree === tree);
  const latest = accepted[accepted.length - 1];
  if (!latest) gaps.push("an implementation review of the current code tree accepted at I8 (cp gate impl-review)");
  else if (!existsSync(join(ctx.dir, latest.report)) || (latest.sha256 && fileHash(join(ctx.dir, latest.report)) !== latest.sha256)) gaps.push(`${latest.report} changed or is missing since cp gate accepted it`);
  else if (latest.result !== "pass") gaps.push("the latest accepted review of the current code tree has blocking findings");
  // An unapproved plan.md (a cancelled or interrupted amendment draft, a hand edit) never ships: the approved pin must match the file.
  let planNow = null;
  try { planNow = currentPlanHash(ctx); } catch { /* reported below */ }
  if (!r.pins.plan || planNow !== r.pins.plan) gaps.push("plan.md equals the approved plan revision (an unapproved edit or an open amendment draft is in plan.md)");
  const rows = acceptanceRows(ctx);
  const acs = parseTicket(readText(join(ctx.dir, ctx.handoffDirName(), "requirements.md"))).acs;
  // QA evidence counts only as the runner recorded it: the latest cp-qa report
  // accepted at I8 for this code tree and plan revision, recorded after the latest invalidation of QA, with
  // unchanged bytes, a still-matching environment record, and a pass for each ui-qa AC; and manual results
  // recorded by cp qa --manual (a QA_RECORDED event), not entries written into the file.
  const qaEvents = acceptedQaEvents(ctx).filter((e) => e.tree === tree);
  const latestQa = qaEvents.filter((e) => !e.manual && e.report).pop();
  let qaGap = null, qaReport = null;
  if (latestQa) {
    const p = join(ctx.dir, latestQa.report);
    if (!existsSync(p) || (latestQa.sha256 && fileHash(p) !== latestQa.sha256)) qaGap = `${latestQa.report} changed or is missing since cp gate accepted it`;
    else if (latestQa.result !== "pass") qaGap = `the latest cp-qa report accepted for the current code tree is ${latestQa.result}`;
    else {
      try { qaReport = readJson(p); } catch { qaReport = null; }
      if (!qaReport || !Array.isArray(qaReport.criteria) || !qaReport.qaEnv) qaGap = `${latestQa.report} cannot be read`;
      else {
        const stale = qaFreshness(ctx, qaReport, tree);
        if (stale.length) qaGap = `${latestQa.report} is no longer fresh: ${stale.join("; ")}`;
      }
    }
  }
  const manualFile = [];
  for (const f of files.filter((x) => /^qa-manual-[0-9a-f]{7}\.json$/.test(x))) {
    try { const m = readJson(join(evd, f)); if (m.codeTreeHash === tree && Array.isArray(m.entries)) manualFile.push(...m.entries); } catch { /* unreadable: counts as missing */ }
  }
  for (const ac of acs) {
    const row = rows.find((x) => x.ac === ac);
    if (!row) { gaps.push(`${ac}: not mapped`); continue; }
    if (row.type === "automated" && !lc.length) gaps.push(`${ac}: automated evidence (local check) for the current code tree`);
    if (row.type === "ui-qa") {
      if (!latestQa) gaps.push(`${ac}: a passing cp-qa report for the current code tree accepted at I8 (cp gate qa)`);
      else if (qaGap) gaps.push(`${ac}: ${qaGap}`);
      else if (!qaReport.criteria.some((c) => c.ac === ac && c.result === "pass")) gaps.push(`${ac}: the accepted cp-qa report ${latestQa.report} has no pass for ${ac}`);
    }
    if (row.type === "manual") {
      const last = qaEvents.filter((e) => e.manual && e.ac === ac).pop();
      const inFile = last && manualFile.some((e) => e.ac === ac && e.result === last.result);
      if (!last || !inFile || last.result !== "pass") gaps.push(`${ac}: manual QA recorded for the current code tree (cp qa --manual)`);
    }
  }
  for (const [k, b] of Object.entries(r.budgets)) if (b.used > b.max) gaps.push(`${k} exceeded`);
  gaps.push(...feedbackGaps(ctx, tree));
  return gaps;
}

// ---------------------------------------------------------------- docs-drifted (S08)

/** The base branch as it is now: the fetched ref, else the remote-tracking ref, else the local branch; the one the others lead to. */
function baseTip(ctx, profile, wt) {
  const base = ctx.run.repository.baseBranch, remote = profile.repository.remote;
  const refs = [];
  try { const f = getAdapter().fetch({ cwd: ctx.root, remote, branch: base }); if (f) refs.push(f); } catch { /* offline: compare with what is local */ }
  refs.push(`refs/remotes/${remote}/${base}`, `refs/heads/${base}`);
  const shas = [...new Set(refs.map((x) => G.revParse(wt, x)).filter(Boolean))];
  return shas.find((c) => shas.every((o) => o === c || G.isAncestor(wt, o, c))) ?? shas[0] ?? null;
}

/**
 * The pinned documents against the base branch (architecture §10). `advanced`: the base changed the document after the run's fork
 * point and the branch does not hold that change. `stale`: the branch holds the base's current version (it was rebased) but the pin
 * is still the old one. A document the run changed itself (a doc change moves its pin) is compared against the run's own pin only.
 */
export function docsDrift(ctx, profile, head) {
  const pins = ctx.run.pins.docs || {};
  const out = { advanced: [], stale: [], base: null };
  const wt = worktreePath(ctx);
  const tip = baseTip(ctx, profile, wt);
  if (!tip || !Object.keys(pins).length) return out;
  const mb = G.git(wt, ["merge-base", head, tip], { allowFail: true });
  const blob = (rev, p) => { const c = rev ? G.git(wt, ["show", `${rev}:${p}`], { allowFail: true, raw: true }) : null; return c === null ? null : revisionHash(c); };
  out.base = tip;
  for (const [p, pin] of Object.entries(pins)) {
    const B = blob(tip, p), M = blob(mb, p), H = blob(head, p);
    if (B === null && M === null) continue; // not on the base branch: nothing to compare
    if (B !== M) out.advanced.push(p);
    else if (H !== null && H === B && pin !== B) out.stale.push(p);
  }
  return out;
}

/** Merge the base into the run's branch (a clean tree is required). Returns { head } or, on a conflict (merge aborted), { conflicts }. */
function mergeBase(ctx, wt, tip) {
  if (!G.isClean(wt)) throw reject("worktree-dirty", "the worktree has uncommitted changes; the base cannot be merged into it");
  const merged = G.git(wt, ["merge", "--no-edit", "-m", `Merge ${ctx.run.repository.baseBranch} into ${ctx.run.worktree.branch}`, tip], { allowFail: true });
  if (merged === null) {
    const conflicts = (G.git(wt, ["diff", "--name-only", "--diff-filter=U"], { allowFail: true }) || "").split("\n").filter(Boolean);
    G.git(wt, ["merge", "--abort"], { allowFail: true });
    return { conflicts: conflicts.length ? conflicts : ["(unknown)"] };
  }
  const head = G.headSha(wt);
  // The merge is the new checkpoint: the base's own changes are not the repair's to approve or to scope-check (§1 keeps skills from committing).
  ctx.run.worktree.lastCheckpoint = head;
  ctx.run.worktree.verifiedSha = null;
  ctx.run.worktree.verifiedTree = null;
  ctx.save();
  return { head };
}

const lastIdx = (evs, type) => evs.map((e, i) => (e.type === type ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
/** A docs-drifted finding the pins have not been re-taken for yet. */
const driftOpen = (ctx) => { const evs = ctx.events(); return lastIdx(evs, "DOCS_DRIFTED") > lastIdx(evs, "DOCS_REPINNED"); };

/**
 * Re-take pins.docs from the branch's own documents and drop the reviews: re-taking the pins alone never clears the drift, a fresh
 * implementation review of the new head does (S00-F2). Returns the re-pinned paths.
 */
function repin(ctx, wt, head, paths, why) {
  const pins = { ...(ctx.run.pins.docs || {}) };
  const moved = [];
  for (const p of paths) {
    const c = G.git(wt, ["show", `${head}:${p}`], { allowFail: true, raw: true });
    if (c !== null && revisionHash(c) !== pins[p]) { pins[p] = revisionHash(c); moved.push(p); }
  }
  ctx.run.pins.docs = pins;
  ctx.event("DOCS_REPINNED", { paths: moved, head, why });
  ctx.event("INVALIDATED", { what: ["reviews"], why: `pinned documents re-taken after a rebase: ${moved.join(", ") || "none changed"}` });
  ctx.save();
  return moved;
}

/** After a repair that rebased: the branch holds the base's documents, so the pins follow it (cp verify), before the review. */
function repinDocsAfterRebase(ctx, wt, head, profile) {
  if (!driftOpen(ctx)) return;
  const d = docsDrift(ctx, profile, head);
  if (d.advanced.length) return; // not rebased yet; cp ready sends it back to a repair
  repin(ctx, wt, head, Object.keys(ctx.run.pins.docs || {}), "re-taken after the rebase repair");
}

export function cmdReady(ctx) {
  assertEnabled(ctx.root, ctx.id);
  const r = ctx.run;
  if (r.stage !== "pr-checks") throw reject("out-of-order", `cp ready runs in stage pr-checks, run is in ${r.stage}`);
  if (r.status === "blocked") throw reject("blocked", `${r.blocker.code}: ${r.blocker.clearedBy}`);
  const open = ctx.openAttempt();
  if (open) throw reject("attempt-open", `attempt ${open.id} is unfinished; finish it or cp resume ${ctx.id}`);
  const profile = loadProfile(ctx).profile;
  const head = r.pr.headSha;
  // A merged PR may have changed a document this run pinned (R-20): a repair rebases, then the pins are re-taken and the review repeats.
  const drift = docsDrift(ctx, profile, head);
  if (drift.advanced.length) {
    const wt = worktreePath(ctx);
    // A skill never commits (§1), so the runner brings the base into the branch itself: a merge keeps every pushed commit, which the
    // plain push of the publish step needs. A conflict is left for the repair step: nothing is merged, and the agent resolves it.
    const sync = mergeBase(ctx, wt, drift.base);
    ctx.event("DOCS_DRIFTED", { paths: drift.advanced, base: drift.base, head, ...(sync.conflicts ? { conflicts: sync.conflicts } : { mergedHead: sync.head }) });
    return routeRepair(ctx, "check", sync.conflicts
      ? `docs-drifted: ${drift.advanced.join(", ")} changed on ${r.repository.baseBranch} after this change pinned it, and merging ${r.repository.baseBranch} conflicts in ${sync.conflicts.join(", ")}; resolve the conflict and keep the documents as the base has them`
      : `docs-drifted: ${drift.advanced.join(", ")} changed on ${r.repository.baseBranch} after this change pinned it; ${r.repository.baseBranch} is merged into the branch (${sha7(sync.head)}), the pins are re-taken and the review repeats`, []);
  }
  if (drift.stale.length || driftOpen(ctx)) {
    if (drift.stale.length && !driftOpen(ctx)) ctx.event("DOCS_DRIFTED", { paths: drift.stale, base: drift.base, head });
    repin(ctx, worktreePath(ctx), head, drift.stale.length ? drift.stale : Object.keys(r.pins.docs || {}), "re-taken at readiness");
  }
  const tree = codeTree(ctx, head);
  const gaps = readinessGaps(ctx, profile, head, tree);
  if (gaps.length) {
    ctx.wait("evidence-missing", `missing: ${gaps.join("; ")}`, `record the missing evidence, then cp ready ${ctx.id}`, "operator", gaps.map((g) => ({ missing: g })));
    return result("I9", "wait", { code: "evidence-missing", reasons: gaps });
  }
  const ad = getAdapter();
  const repo = profile.repository.id, remote = profile.repository.remote, branch = r.worktree.branch, base = r.repository.baseBranch;
  try {
    if (r.pr.finalSha && r.pr.finalSha === head) {
      const { state, rel } = collectCi(ctx, profile, ad, head);
      if (state !== "passed") return routeCi(ctx, state, rel, head, "I9", "ci-pending-final");
      ctx.beginAttempt({ id: `pr-ready-${sha7(head)}`, kind: "pr", intent: `mark PR #${r.pr.number} ready for review`, details: { head } }, "PR_READY_INTENDED");
      ad.updatePr({ repo, number: r.pr.number, title: r.title, body: prBody(ctx, profile) });
      ad.markReady({ repo, number: r.pr.number });
      ctx.event("PR_MARKED_READY", { number: r.pr.number, head });
      ctx.finishAttempt("ready");
      ctx.setState({ stage: "ready-for-human-approval", status: "done" }, "all evidence on the head, no blocking finding");
      syncStatus(ctx, "pr-ready", { prUrl: r.pr.url });
      return result("I9", "pass", { reasons: [`PR #${r.pr.number} is ready for human approval; the harness never merges`], next: `a human approves and merges; then cp close ${ctx.id}` });
    }
    // Final context-only commit with the readiness record (§3.1), push, then CI on the new head.
    ctx.writeJson("evidence/readiness.json", { schemaVersion: 1, changeId: ctx.id, reviewedHead: head, codeTreeHash: tree, budgets: r.budgets, at: nowIso() });
    ctx.beginAttempt({ id: `context-ready-${sha7(head)}`, kind: "context-commit", intent: "final context-only commit", details: { parent: head, tree, reason: "readiness records" } });
    const cc = contextCommit(ctx, profile, "readiness records");
    crashPoint("after-context-commit");
    ctx.finishAttempt(`committed ${sha7(cc.sha)}`);
    ctx.beginAttempt({ id: `push-${sha7(cc.sha)}`, kind: "push", intent: `push ${branch} at ${sha7(cc.sha)}`, details: { candidate: cc.sha, branch, remote, final: true } }, "PUSH_INTENDED");
    if (!pushStep(ctx, ad, { remote, branch, candidate: cc.sha })) return result("I9", "block", { code: r.blocker.code });
    r.pr.headSha = cc.sha;
    r.pr.finalSha = cc.sha;
    ctx.save();
    ad.updatePr({ repo, number: r.pr.number, title: r.title, body: prBody(ctx, profile) });
    ctx.event("PR_UPDATED", { number: r.pr.number, headSha: cc.sha });
    ctx.wait("ci-pending-final", `final head ${sha7(cc.sha)} pushed; CI must pass on it before the PR is marked ready`, `cp ready ${ctx.id}`, "ci");
    return result("I9", "wait", { code: "ci-pending-final", reasons: ["review and QA evidence stay valid: the code tree is unchanged (AS-24)"], next: `cp ready ${ctx.id}` });
  } catch (e) {
    if (e.result === "wait") { ctx.wait("external-unavailable", e.message, `cp resume ${ctx.id}`, "external"); return result("I9", "wait", { code: "external-unavailable" }); }
    throw e;
  }
}

// ---------------------------------------------------------------- close

const POST_FINAL = [/^run\.json$/, /^events\.jsonl$/, /^change\.md$/, /^evidence\/ci-[0-9a-f]{7}\.json$/];

export function cmdClose(ctx, opts) {
  const r = ctx.run;
  if (r.stage === "closed") throw reject("closed", "the run is already closed");
  if (ctx.openAttempt()) throw reject("attempt-open", `attempt ${r.attempt.id} is unfinished`);
  if (opts.abandon) {
    if (!opts.reason || opts.reason === true) throw new CpError("usage", "usage", 'cp close <change-id> --abandon --reason "…"');
    // Keep cp new from starting a replacement between the close and the abandoned status intent.
    return withProjectLock(ctx.root, "runs", () => {
      G.deleteRunRefs(ctx.root, ctx.id);
      ctx.event("CLOSED", { outcome: "abandoned", reason: String(opts.reason) });
      ctx.setState({ stage: "closed", status: "closed", currentStep: null }, "abandoned by the operator");
      syncStatus(ctx, "abandoned", { reason: opts.reason });
      return result("close", "pass", { reasons: ["run closed; state and worktree kept"] });
    });
  }
  if (r.stage !== "ready-for-human-approval") throw reject("out-of-order", `cp close (merge outcome) needs stage ready-for-human-approval; use --abandon to end the run from ${r.stage}`);
  const profile = loadProfile(ctx).profile;
  const ad = getAdapter();
  const pr = ad.viewPr({ repo: profile.repository.id, number: r.pr.number });
  if (!pr) throw reject("pr-missing", `PR #${r.pr.number} not found`);
  if (pr.state === "open") throw reject("pr-open", `PR #${r.pr.number} is still open`);
  if (pr.state !== "merged") {
    G.deleteRunRefs(ctx.root, ctx.id);
    ctx.event("CLOSED", { outcome: "pr-closed", pr: r.pr.number });
    ctx.setState({ stage: "closed", status: "closed" }, "PR closed without merge");
    return result("close", "pass", { reasons: ["PR closed without merge; state kept"] });
  }
  const ref = ad.fetch({ cwd: ctx.root, remote: profile.repository.remote, branch: r.repository.baseBranch });
  if (!ref) throw new CpError("block", "close-unverified", "could not fetch the base branch to compare the merged change folder");
  const diffs = [];
  for (const f of committedFiles(ctx, profile)) {
    const merged = G.git(ctx.root, ["show", `${ref}:context/changes/${ctx.id}/${f}`], { allowFail: true, raw: true });
    if (merged === null) { if (!POST_FINAL.some((re) => re.test(f))) diffs.push(`${f} missing on ${r.repository.baseBranch}`); continue; }
    if (revisionHash(merged) !== fileHash(join(ctx.dir, f)) && !POST_FINAL.some((re) => re.test(f))) diffs.push(`${f} differs`);
  }
  if (diffs.length) {
    ctx.block("close-mismatch", `merged change folder differs from the canonical copy: ${diffs.join(", ")}`, "inspect, then cp close again");
    return result("close", "block", { code: "close-mismatch", reasons: diffs });
  }
  return withProjectLock(ctx.root, "runs", () => {
    G.deleteRunRefs(ctx.root, ctx.id);
    ctx.event("CLOSED", { outcome: "merged", pr: r.pr.number });
    ctx.setState({ stage: "closed", status: "closed" }, "merged");
    // The ticket moves to done. A failed sync is carried to the project queue, because the run folder moves away below.
    const sync = syncStatus(ctx, "merged");
    const synced = sync.pending ? (carryPending(ctx.root, ctx, "merged"), ["the ticket status is still pending in the tracker; it is retried by the next command"]) : [];
    // Move (not delete) the uncommitted canonical copy so pulling the base branch does not conflict (§3.1).
    const archive = join(G.commonDir(ctx.root), "cp", "closed", `${ctx.id}-${Date.now()}`);
    mkdirp(join(archive, ".."));
    renameSync(ctx.dir, archive);
    return result("close", "pass", { reasons: [`merged; canonical copy (with logs and screenshots) moved to ${archive}`, ...synced], next: `git pull; git worktree remove ${r.worktree.path}` });
  });
}
