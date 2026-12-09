// cp decision / cp decide: one mechanism for every human decision of a run (conversational workflow).
//
// `cp decision <id>` (read-only) names the one decision the run waits on: a blocking question, an approval
// (prd, requirements, plan, research, scope-extension, budget-override) or a manual QA result. It cites the
// revisions the decision binds to and a `key` derived from them.
//
// `cp decide <id> --key K --response R` records the human's reply, usually relayed by the agent from
// the conversation. It re-derives the pending decision first: a key that no longer matches is refused with
// `decision-stale` and the current decision (an artifact changed while the question was open), and a key that was
// already recorded returns the recorded outcome without writing again (a repeat after an interruption). The
// recording itself goes through the existing cp answer / cp approve / cp qa --manual logic, so validation and
// persistence stay in one place; the records carry `relay: { via: "agent", key, kind }`.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CpError, reject, readText, fileHash, sha256Hex, sha7, nowIso } from "../util.mjs";
import { assertEnabled } from "../state.mjs";
import { parseReview } from "../markdown.mjs";
import { result, revisionOf, currentPlanHash, codeTree, acceptanceRows, openBlockingQuestions } from "./common.mjs";
import { cmdAnswer, needsRetire, requirementsFacts } from "./intake.mjs";
import { docChangeFacts, approveDocChange } from "./run-doc-change.mjs";
import { cmdApprove, nextHint, latestPlanReview, returnStaleLightPlan } from "./steps.mjs";
import { cmdQaManual, acceptedQaEvents, publishTarget, publishApproved } from "./pr.mjs";
import { researchQuestions, researchStale } from "./research.mjs";

import { onLightRoute, lightApprovalFacts } from "./light.mjs";
import { amendmentFacts, amendmentPrompt } from "./amend.mjs";

const RECORDING_EVENTS = new Set(["APPROVAL_RECORDED", "ANSWER_RECORDED", "QA_RECORDED"]);
const APPROVAL_KINDS = ["requirements", "plan", "light-plan", "research", "scope-extension", "budget-override", "amendment", "doc-change"];

/** Decisions recorded so far. Part of every key, so a decision that recurs with identical bytes (a plan rejected,
 *  then rewritten to the same text and reviewed again) gets a new key, while an unrecorded one keeps its key. */
function epoch(ctx) {
  return ctx.events().filter((e) => RECORDING_EVENTS.has(e.type) && (e.type !== "QA_RECORDED" || e.manual)).length;
}

function keyOf(ctx, d) {
  const basis = { kind: d.kind, subject: d.subject ?? null, refs: d.refs || [], question: d.question ? { id: d.question.id, text: d.question.text } : null, ac: d.ac ?? null, head: d.prHead ?? null, tree: d.codeTree ?? null, counter: d.counter ?? null, scope: d.scope ?? null, ...(d.publish ? { publish: d.publish } : {}), epoch: epoch(ctx) };
  return sha256Hex(JSON.stringify(basis)).slice(0, 16);
}

const short = (sha) => (sha ? String(sha).replace(/^sha256:/, "").slice(0, 12) : "—");
const refLine = (refs) => refs.map((r) => `${r.path} @ ${short(r.sha256)}`).join(", ");

/** Manual ACs that still lack a recorded pass for the current code tree (§5 I8). */
function manualQaGaps(ctx) {
  const head = ctx.run.pr.headSha;
  if (!head) return null;
  let rows, tree;
  try { rows = acceptanceRows(ctx); tree = codeTree(ctx, head); } catch { return null; }
  const events = acceptedQaEvents(ctx).filter((e) => e.manual && e.tree === tree);
  const missing = rows.filter((r) => r.type === "manual").filter((r) => {
    const last = events.filter((e) => e.ac === r.ac).pop();
    return !last || last.result !== "pass";
  });
  return { head, tree, missing };
}

/** The one decision the run waits on, or null. Read-only. */
export function pendingDecision(ctx) {
  const r = ctx.run;
  const b = r.blocker;
  const a = ctx.openAttempt();
  const d = derive(ctx, r, b, a);
  if (!d) return null;
  d.changeId = ctx.id;
  d.stage = r.stage;
  d.key = keyOf(ctx, d);
  return d;
}

function derive(ctx, r, b, a) {
  if (!a && r.stage === "plan-approval" && r.amendment?.status === "proposed") {
    const f = amendmentFacts(ctx);
    if (f) {
      return {
        kind: "approval", subject: "amendment", refs: f.refs, show: f.show, amendment: { n: f.n, items: f.items, summary: f.summary ?? null, rules: f.rules, acs: f.acs, affectedPhases: f.affectedPhases || [], newPhases: f.newPhases || [], scopeAdded: f.scopeAdded || [], changedSections: f.changedSections, diff: f.diff, review: f.review },
        ...(f.stale ? { stale: f.stale } : {}),
        prompt: f.stale ? `The amendment cannot be approved: ${f.stale}. It goes back to drafting.` : amendmentPrompt(f) + (f.review?.blocking.length ? `\nBlocking findings remain, so only a rejection with what to change is possible.` : ""),
        responses: f.stale ? [] : f.review?.blocking.length ? ["reject"] : ["approve", "reject"],
      };
    }
  }
  if (!a && onLightRoute(ctx) && r.stage === "plan-approval") {
    const { refs, stale } = lightApprovalFacts(ctx);
    const reason = r.lightRoute.reason;
    return {
      kind: "approval", subject: "light-plan", refs, show: refs.map((r) => r.path),
      ...(stale ? { stale } : {}),
      prompt: stale ? `The light plan cannot be approved: ${stale}.` :
        `Suggested light route: ${reason} Approve the requirements, planned scope, and verification together, or decline and use the full route?`,
      responses: stale ? ["reject"] : ["approve", "reject"],
    };
  }
  // A blocking question is answered first, also while the skill that asked it is still open (cp answer allows it),
  // except during research: the ledger may only grow then.
  if (!(a && a.skill === "cp-research")) {
    let q = null;
    try { q = openBlockingQuestions(ctx)[0] || null; } catch { q = null; }
    if (q) {
      return {
        kind: "answer", subject: "question",
        question: { id: q.id, text: q.text, recommendedAnswer: q.recommendedAnswer ?? null, owner: q.owner ?? null },
        refs: [],
        prompt: `${q.id}: ${q.text}${q.recommendedAnswer ? `\nRecommended answer: ${q.recommendedAnswer}` : ""}`,
        responses: ["answer"],
      };
    }
  }
  if (a && !(b?.code === "scope-extension-required" && a.kind === "skill")) return null;

  // The first push is a decision of its own: the human authorizes this repository, base and branch (S01).
  if (r.stage === "publishing" && r.status !== "blocked" && !r.pr.number) {
    const t = publishTarget(ctx);
    if (t && !publishApproved(ctx, t)) {
      return {
        kind: "approval", subject: "publish", publish: t, refs: [],
        prompt: `Push the branch ${t.branch} to ${t.repository} and open a draft pull request against ${t.base}? Nothing has been pushed yet.`,
        responses: ["approve", "reject"],
      };
    }
  }
  if (b?.code === "budget-exhausted") {
    const f = b.facts?.[0] || {};
    return {
      kind: "approval", subject: "budget-override", counter: f.counter, refs: [], since: b.since,
      prompt: `The ${f.counter} repair budget is used up (${b.detail}). Allow one more repair attempt?`,
      responses: ["approve", "reject"],
    };
  }
  if (b?.code === "scope-extension-required") {
    const scope = (b.facts || []).map((f) => f.path);
    return {
      kind: "approval", subject: "scope-extension", scope, refs: [{ path: "plan.md", sha256: r.pins.plan }],
      prompt: `The step changed paths outside the approved plan scope: ${scope.join(", ")}. Extend the scope to cover them?`,
      responses: ["approve", "reject"],
    };
  }
  // The readiness decision of the ticket (first time, or changed after it was ready), shown with the canonical text and the diff.
  if (r.stage === "requirements-approval" && r.status === "waiting" && ["approval-pending", "ready-changed"].includes(b?.code)) {
    const f = requirementsFacts(ctx);
    if (f) {
      return {
        kind: "approval", subject: "requirements", refs: f.refs, ticket: f.ref, contentHash: f.contentHash, reapproval: f.reapproval,
        ...(f.reapproval ? { diff: f.diff } : {}), canonical: f.canonical, show: [`readiness/${f.key}.md`],
        ...(f.stale ? { stale: f.stale } : {}),
        prompt: f.stale ? `The ticket cannot be confirmed: ${f.stale}`
          : `${f.reapproval ? "The ticket changed after it was marked ready. " : ""}Confirm this ticket as ready (revision ${short(f.contentHash)}) so planning can ${f.reapproval ? "restart from it" : "start"}?`,
        responses: f.stale ? ["reject"] : ["approve", "reject"],
      };
    }
  }
  if (b?.code === "doc-change-pending") {
    const f = docChangeFacts(ctx);
    if (f) {
      return {
        kind: "approval", subject: "doc-change", refs: f.refs, show: f.show, docChange: { id: f.id, target: f.target, section: f.section, level: f.level, reason: f.reason, levelJustification: f.levelJustification, oldText: f.oldText, newText: f.newText },
        ...(f.stale ? { stale: f.stale } : {}),
        prompt: f.stale ? `The document change ${f.id} cannot be approved: ${f.stale}`
          : `Change section "${f.section}" of ${f.target} (${f.level} level)? Reason: ${f.reason}`,
        responses: f.stale ? ["reject"] : ["approve", "reject"],
      };
    }
  }
  if (r.stage === "planning" && b?.code === "research-proposed") {
    const qs = researchQuestions(ctx);
    const refs = [];
    if (existsSync(join(ctx.dir, "plan.md"))) refs.push({ path: "plan.md", sha256: revisionOf(ctx, "plan.md") });
    return {
      kind: "approval", subject: "research", refs, questions: qs,
      prompt: `Planning proposes research before the plan is finished:\n${qs.map((q) => `- ${q.id}: ${q.text}`).join("\n")}\nRun the research (approve), or let planning continue without it (reject)?`,
      responses: ["approve", "reject"],
    };
  }
  if (r.stage === "plan-approval") {
    const reviewFile = latestPlanReview(ctx);
    let cur = null;
    try { cur = currentPlanHash(ctx); } catch { cur = null; }
    const rep = reviewFile ? parseReview(readText(join(ctx.dir, reviewFile)), "plan") : null;
    const refs = [{ path: "plan.md", sha256: cur }, ...(reviewFile ? [{ path: reviewFile, sha256: fileHash(join(ctx.dir, reviewFile)) }] : [])];
    const staleResearch = researchStale(ctx);
    const stale = staleResearch || (cur !== r.pins.plan || !rep || rep.header["plan sha256"] !== cur || refs[1]?.sha256 !== r.pins.planReview ? "the plan or its review changed after the review was accepted" : null);
    const blocking = rep ? rep.blocking.map((f) => f.id) : [];
    return {
      kind: "approval", subject: "plan", refs, show: ["plan.md", reviewFile].filter(Boolean), blockingFindings: blocking,
      ...(stale ? { stale } : {}),
      prompt: stale
        ? `The plan cannot be approved: ${stale}. It goes back to planning and review.`
        : `Approve plan revision ${short(cur)}, reviewed in ${reviewFile} (verdict ${rep.header.verdict || "?"})?${blocking.length ? ` Blocking findings ${blocking.join(", ")} remain, so only a rejection with what to change is possible.` : ""}`,
      responses: stale ? [] : blocking.length ? ["reject"] : ["approve", "reject"],
    };
  }
  if (r.stage === "pr-checks" && r.status !== "blocked") {
    const g = manualQaGaps(ctx);
    if (g && g.missing.length) {
      const row = g.missing[0];
      return {
        kind: "manual-qa", subject: "manual-qa", ac: row.ac, prHead: g.head, codeTree: g.tree, refs: [],
        check: row.detail || null, expected: row.evidence || null,
        prompt: `Manual check ${row.ac} on PR head ${sha7(g.head)}${row.detail ? ` (${row.detail})` : ""}: did it pass?${row.evidence ? ` Expected: ${row.evidence}` : ""}`,
        responses: ["pass", "fail"],
      };
    }
  }
  return null;
}

export function cmdDecision(ctx) {
  const d = pendingDecision(ctx);
  return {
    gate: "decision", result: "pass", code: d ? null : "no-decision", evidence: [],
    reasons: d ? [d.prompt] : ["no human decision is pending"],
    next: d ? `cp decide ${ctx.id} --key ${d.key} --response ${d.responses.join("|") || "—"}${d.kind === "answer" ? ' --text "<answer>"' : ""}` : nextHint(ctx),
    decision: d,
  };
}

function recordedWithKey(ctx, key) {
  return ctx.events().filter((e) => RECORDING_EVENTS.has(e.type) && e.relay?.key === key);
}

export async function cmdDecide(ctx, opts) {
  assertEnabled(ctx.root, ctx.id);
  const key = opts.key, response = opts.response;
  if (!key || key === true || !response || response === true) {
    throw new CpError("usage", "usage", 'cp decide <change-id> --key <key from cp decision> --response approve|reject|answer|pass|fail [--text "…"]');
  }
  // A repeat of a recorded decision (the session ended before the reply was confirmed) returns the recorded outcome.
  const done = recordedWithKey(ctx, String(key));
  if (done.length) {
    ctx.event("DECISION_REPEATED", { key: String(key), recorded: done.map((e) => e.type) });
    return result("decide", "pass", { code: "already-recorded", reasons: [`decision ${key} was already recorded (${done.map((e) => e.file || e.question || e.ac).join(", ")}); nothing was written again`], next: nextHint(ctx) });
  }
  const d = pendingDecision(ctx);
  if (!d || d.key !== String(key)) {
    // The question or the revisions behind it changed while it was open: show the current decision and ask again.
    let routed = null;
    if (d?.stale && d.subject === "plan") routed = cmdApprove(ctx, "plan", { reject: true }); // returns the run to planning (AS-07)
    if (d?.stale && d.subject === "light-plan") routed = returnStaleLightPlan(ctx, d.stale);
    if (d?.stale && d.subject === "amendment") routed = cmdApprove(ctx, "amendment", { reject: true }); // back to drafting
    if (d?.stale && d.subject === "doc-change") routed = approveDocChange(ctx, { reject: true }); // the proposal is dropped; the step runs again
    const cur = routed ? pendingDecision(ctx) : d;
    return {
      gate: "decide", result: "reject", code: "decision-stale", evidence: [],
      reasons: [d ? `the pending decision changed since it was shown (key ${key} → ${d.key})${d.stale ? `: ${d.stale}` : ""}` : `no decision is pending any more (key ${key})`, ...(routed?.reasons || [])],
      next: routed?.next || (cur ? `show the current decision and ask again (cp decision ${ctx.id})` : nextHint(ctx)),
      decision: cur,
    };
  }
  if (!d.responses.includes(response)) throw reject("bad-response", `response "${response}" is not valid for this decision; one of: ${d.responses.join(", ") || "(none)"}`);
  const relay = { via: "agent", key: d.key, kind: d.subject };
  const text = opts.text && opts.text !== true ? String(opts.text) : null;
  let out;
  if (d.kind === "answer") {
    if (!text || !text.trim()) throw new CpError("usage", "usage", '--text "<the answer, as the human gave it>" is required for a question');
    out = cmdAnswer(ctx, d.question.id, { answer: text, _relay: relay });
  } else if (d.kind === "manual-qa") {
    out = cmdQaManual(ctx, { manual: true, ac: d.ac, result: response, note: text, _relay: relay });
  } else if (d.subject === "publish") {
    out = recordPublish(ctx, d, response, text, relay);
  } else if (APPROVAL_KINDS.includes(d.subject)) {
    const o = { reject: response === "reject", note: text, _relay: relay };
    if (d.subject === "budget-override") Object.assign(o, { counter: d.counter, increment: opts.increment && opts.increment !== true ? opts.increment : 1 });
    if (d.subject === "scope-extension" && opts.scope && opts.scope !== true) o.scope = opts.scope;
    out = cmdApprove(ctx, d.subject, o);
  } else throw new CpError("error", "runner-bug", `unknown decision kind ${d.kind}`);
  ctx.event("DECISION_RELAYED", { key: d.key, subject: d.subject, response, outcome: out?.result ?? null });
  return { ...out, decision: d };
}

/** Record the first-push authorization (`approvals/<seq>-publish.json`). A refusal blocks the run until the user asks again. */
function recordPublish(ctx, d, response, text, relay) {
  const decision = response === "approve" ? "approved" : "rejected";
  const seq = ctx.approvals().length + 1;
  const file = `approvals/${String(seq).padStart(3, "0")}-publish.json`;
  const rec = { schemaVersion: 1, changeId: ctx.id, seq, subject: "publish", decision, ...d.publish, refs: [], note: text, at: nowIso(), source: "cp decide", stage: ctx.run.stage, relay };
  ctx.writeJson(file, rec, "approval");
  ctx.event("APPROVAL_RECORDED", { file, subject: "publish", decision, refs: [], sha256: fileHash(join(ctx.dir, file)), relay });
  if (decision === "rejected") {
    ctx.block("publish-declined", "the user declined the first push", "the user asks to publish later; then resume with clear");
    return result("decide", "block", { code: "publish-declined", reasons: ["the first push was declined; nothing was pushed"] });
  }
  return result("decide", "pass", { code: "publish-authorized", reasons: [`the first push of ${d.publish.branch} to ${d.publish.repository} (base ${d.publish.base}) is authorized`], next: nextHint(ctx) });
}
