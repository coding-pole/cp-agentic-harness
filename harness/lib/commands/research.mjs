// The research step. cp-research answers the research questions recorded in the ledger (owner cp-research) from the
// repository at the run's base commit, and writes research.md. The runner gates it (I2a), pins the research hash and returns the run to planning.
//
// Two entry points, one stage:
//   direct     `cp start <id> research` while the run is in planning (active): the operator invokes it. The runner moves the run to stage `research`.
//   approved   cp-plan proposed research (blocker research-proposed) and a human ran `cp approve <id> research`: the run is already in stage `research`.
// The operator may also decline (`cp approve <id> research --reject`): the run stays in planning with the questions recorded (AS-18).
//
// What the gate pins: `pins.research` is the hash of research.md. The next cp-plan attempt must cite it as `research_sha256` (the I2 plan gate already
// compares the plan frontmatter with research.md), and a research.md that changes after its gate is stale (`researchStale`): cp start plan, the plan gate
// and the plan approval refuse it until cp-research has run again.
import { existsSync, copyFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { readText, fileHash, atomicWrite, revisionHash } from "../util.mjs";
import { parseFrontmatter } from "../markdown.mjs";
import { validateLedger } from "../validators.mjs";
import { validateResearch } from "../research.mjs";
import * as G from "../git.mjs";
import { result } from "./common.mjs";
import { openBlockingQuestions } from "./discovery.mjs";

export const RESEARCH_ROUTE_REV = 8.1;
export const RESEARCH_BASELINE = "discovery/research-baseline.md";
export const RESEARCH_PATH = "research.md";
export const RESEARCH_OUTPUT = /^(research\.md|discovery\/questions\.json)$/;
export const RESEARCH_BLOCKERS = ["no-research-question", "source-unavailable"];

/** The recorded research questions: open ledger entries owned by cp-research, in ledger order. */
export function researchQuestions(ctx) {
  try {
    return ctx.ledger().questions.filter((q) => q.status === "open" && q.owner === "cp-research").map((q) => ({ id: q.id, text: q.text }));
  } catch { return []; }
}

/** The latest research approval record (any decision) after the run last entered planning, or null. */
export function latestResearchApproval(ctx) {
  const all = ctx.approvals().filter((a) => a.subject === "research");
  return all.length ? all[all.length - 1] : null;
}

/** How this research cycle began: the latest of a direct start and an approval of cp-plan's proposal. */
export function researchRoute(ctx) {
  const evs = ctx.events();
  for (let i = evs.length - 1; i >= 0; i--) {
    if (evs[i].type === "RESEARCH_APPROVED") return "approved";
    if (evs[i].type === "RESEARCH_STARTED") return "direct";
  }
  return "direct";
}

/** Canonical JSON (sorted keys): ledger entries are compared by value, not by key order. */
export const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((y) => [y, x[y]])) : x));

const porcelain = (ctx) => {
  const p = ctx.run.worktree?.path;
  if (!p || !existsSync(p)) return null;
  return G.git(p, ["status", "--porcelain"], { allowFail: true });
};

/** What `cp start <id> research` records in the attempt: the route and the files research may not touch. */
/** The primary checkout's tracked changes, as a digest: `git status` (tracked files only) and the content of the diff against HEAD, outside the run folders. */
export function checkoutDigest(ctx) {
  const st = G.git(ctx.root, ["status", "--porcelain", "--untracked-files=no", "--", ".", ":!context/changes"], { allowFail: true }) ?? "";
  const df = G.git(ctx.root, ["diff", "HEAD", "--", ".", ":!context/changes"], { allowFail: true, raw: true }) ?? "";
  const head = G.git(ctx.root, ["rev-parse", "HEAD"], { allowFail: true }) ?? ""; // A commit moves HEAD
  return `${head}\n${st}\n${fileHashText(df)}`;
}
const fileHashText = (t) => revisionHash(t);

/** The questions an I2a pass must cover: those recorded at the start, those the approval cites, and any cp-research question appended during the attempt. */
export function researchRequired(ctx) {
  const a = ctx.run.attempt;
  const d = a?.details || {};
  const ids = new Set(d.questions || []);
  if ((d.route || "direct") === "approved") { const ap = latestResearchApproval(ctx); if (ap?.decision === "approved") for (const q of ap.questions || []) ids.add(q); }
  const before = new Set(d.ledgerBefore?.map((q) => q.id) || []);
  let qs = [];
  try { qs = ctx.ledger().questions; } catch { /* the ledger gate reports it */ }
  for (const q of qs) if (!before.has(q.id) && q.owner === "cp-research" && q.status === "open") ids.add(q.id);
  return qs.filter((q) => ids.has(q.id)).map((q) => ({ id: q.id, text: q.text }));
}

export function researchStartDetails(ctx, route) {
  const hashIf = (p) => (existsSync(p) ? fileHash(p) : null);
  let ledgerBefore = [];
  try { ledgerBefore = ctx.ledger().questions; } catch { /* reported by the gate */ }
  return {
    ledgerBefore,
    prdBefore: hashIf(join(ctx.root, "context/foundation/prd.md")),
    briefBefore: hashIf(join(ctx.dir, "plan-brief.md")),
    checkoutBefore: checkoutDigest(ctx),
    route,
    baseSha: ctx.run.repository.baseSha,
    questions: researchQuestions(ctx).map((q) => q.id),
    planBefore: hashIf(join(ctx.dir, "plan.md")),
    ticketBefore: hashIf(join(ctx.dir, "requirements", "ticket.md")),
    researchBefore: hashIf(join(ctx.dir, RESEARCH_PATH)),
    worktreeBefore: { head: ctx.run.worktree?.path && existsSync(ctx.run.worktree.path) ? G.headSha(ctx.run.worktree.path) : null, porcelain: porcelain(ctx) },
  };
}

/** Semantic checks on a research handoff beyond the generic validator: outputs, blockers, and a read-only attempt. */
export function researchHandoffErrors(ctx, h) {
  const errs = [];
  const a = ctx.run.attempt;
  const d = a?.details || {};
  const open = ctx.ledger().questions.filter((q) => q.status === "open" && q.blocking).map((q) => q.id);
  if (h.status === "needs-input" && !h.questions.some((q) => open.includes(q))) errs.push("needs-input must list an open blocking ledger question");
  if (h.status === "completed" && !h.outputs.some((o) => o.path === RESEARCH_PATH)) errs.push(`a completed research handoff must list ${RESEARCH_PATH} as an output`);
  for (const o of h.outputs) if (!RESEARCH_OUTPUT.test(o.path)) errs.push(`output ${o.path} is not a cp-research artifact (${RESEARCH_PATH}, discovery/questions.json)`);
  for (const b of h.blockers) if (!RESEARCH_BLOCKERS.includes(b.code)) errs.push(`blocker code "${b.code}" is not one cp-research writes (${RESEARCH_BLOCKERS.join(", ")})`);
  if (h.proposal) errs.push("cp-research makes no proposal");
  // Read-only on source, plan and ticket (§2: never edits source code, the plan or the ticket).
  const hashIf = (p) => (existsSync(p) ? fileHash(p) : null);
  const planNow = hashIf(join(ctx.dir, "plan.md")), ticketNow = hashIf(join(ctx.dir, "requirements", "ticket.md"));
  if (planNow !== (d.planBefore ?? null)) errs.push("plan.md changed during the research attempt: cp-research never edits the plan");
  if (ticketNow !== (d.ticketBefore ?? null)) errs.push("requirements/ticket.md changed during the research attempt: cp-research never edits the ticket");
  // The ledger may only grow during the attempt; any change to an existing entry (owner, status, text, anything) is refused.
  if (d.ledgerBefore) {
    let now = null;
    try { now = ctx.ledger().questions; } catch { /* ledger-invalid is reported by the gate */ }
    if (now) {
      d.ledgerBefore.forEach((q, i) => { if (canon(now[i]) !== canon(q)) errs.push(`discovery/questions.json: ${q.id} was changed during the attempt; cp-research may only append new questions`); });
      if (now.length < d.ledgerBefore.length) errs.push("discovery/questions.json lost entries during the attempt; cp-research may only append");
    }
  }
  // The PRD, the brief and the primary checkout's tracked source are read-only too.
  if ((d.prdBefore ?? null) !== hashIf(join(ctx.root, "context/foundation/prd.md"))) errs.push("context/foundation/prd.md changed during the research attempt: cp-research never edits the PRD");
  if ((d.briefBefore ?? null) !== hashIf(join(ctx.dir, "plan-brief.md"))) errs.push("plan-brief.md changed during the research attempt: cp-research never edits the plan brief");
  if (d.checkoutBefore !== undefined && checkoutDigest(ctx) !== d.checkoutBefore) errs.push("tracked files in the primary checkout changed (by anyone): revert them, then cp gate again");
  const wt = d.worktreeBefore;
  if (wt && wt.head) {
    const head = G.headSha(ctx.run.worktree.path);
    if (head !== wt.head || porcelain(ctx) !== wt.porcelain) errs.push("the run worktree changed during the research attempt: cp-research never edits source code");
  }
  return errs;
}

/** Is research.md out of step with the hash the research gate pinned? Returns a message, or null. */
/** On the approved route the open cp-research questions must be a subset of the approval's questions. Returns the extra ids. */
export function researchOutOfScope(ctx) {
  const ap = latestResearchApproval(ctx);
  const cited = new Set(ap?.questions || []);
  return researchQuestions(ctx).map((q) => q.id).filter((id) => !cited.has(id));
}

export function researchStale(ctx) {
  const rp = join(ctx.dir, RESEARCH_PATH);
  const pin = ctx.run.pins.research ?? null;
  const bp = join(ctx.dir, RESEARCH_BASELINE);
  const baselineOk = existsSync(bp) && fileHash(bp) === pin;
  const how = baselineOk ? `copy ${RESEARCH_BASELINE} (the pinned copy) back to ${RESEARCH_PATH}, or run cp-research again` : "the pinned copy is missing or altered; run cp-research again";
  if (!existsSync(rp)) return pin ? `${RESEARCH_PATH} was removed after the research gate pinned ${pin.slice(7, 19)}; ${how}` : null;
  if (!pin) return `${RESEARCH_PATH} exists but never passed the research gate (I2a)`;
  if (fileHash(rp) !== pin) return `${RESEARCH_PATH} changed after the research gate pinned ${pin.slice(7, 19)}; ${how}`;
  return null;
}

/** Research is declined or abandoned. An unpinned or changed draft is set aside as research.rejected-<hash8>.md; the pinned copy (kept at the last I2a pass) is restored, or no research.md is left. */
export function setAsideResearch(ctx) {
  const rp = join(ctx.dir, RESEARCH_PATH), bp = join(ctx.dir, RESEARCH_BASELINE);
  const pin = ctx.run.pins.research ?? null;
  const out = { setAside: null, restored: false, baselineBad: false };
  if (existsSync(rp) && (!pin || fileHash(rp) !== pin)) {
    const dest = join(ctx.dir, `research.rejected-${fileHash(rp).slice(7, 15)}.md`);
    renameSync(rp, dest);
    out.setAside = dest.slice(ctx.dir.length + 1);
  }
  if (!existsSync(rp) && pin) { if (existsSync(bp) && fileHash(bp) === pin) { copyFileSync(bp, rp); out.restored = true; } else out.baselineBad = true; }
  if (out.setAside || out.restored) ctx.event("RESEARCH_SET_ASIDE", out);
  return out;
}

/** Once a plan exists, research.md must hash to the hash the plan cites (null when it cites none). Returns a message or null. */
export function researchVsPlan(ctx) {
  const pp = join(ctx.dir, "plan.md");
  if (!existsSync(pp)) return null;
  const cited = parseFrontmatter(readText(pp)).data?.research_sha256 ?? null;
  const rp = join(ctx.dir, RESEARCH_PATH);
  const actual = existsSync(rp) ? fileHash(rp) : null;
  return (cited ?? null) === actual ? null : `${RESEARCH_PATH} (${actual ? actual.slice(7, 19) : "absent"}) is not the research the plan cites (${cited ? String(cited).slice(7, 19) : "none"}); copy ${RESEARCH_BASELINE} back, or run cp-research and re-plan`;
}

const abandonHint = (ctx) => `cp approve ${ctx.id} research --reject --approver "<name>" (give up researching: back to planning with the questions recorded)`;

export function routeResearch(ctx, h) {
  const a = ctx.run.attempt;
  const route = a.details?.route || "direct";
  const lerr = validateLedger(ctx.ledger());
  if (lerr.length) {
    ctx.block("ledger-invalid", `discovery/questions.json invalid: ${lerr.join("; ")}`);
    return result("I2a", "block", { code: "ledger-invalid", reasons: lerr });
  }
  if (h.status === "blocked") {
    const b = h.blockers[0];
    const why = h.blockers.map((x) => x.detail);
    ctx.event("GUARD_RESULT", { gate: "I2a", result: "block", code: b.code, reasons: why });
    const clearedBy = `fix the cause, then cp resume ${ctx.id} --clear and cp start ${ctx.id} research; or ${abandonHint(ctx)}`;
    ctx.block(b.code, b.detail, clearedBy);
    return result("I2a", "block", { code: b.code, reasons: why, next: clearedBy });
  }
  const open = openBlockingQuestions(ctx);
  if (h.status === "needs-input" || open.length) {
    const first = open[0] || { id: h.questions[0] };
    ctx.wait("question-open", `blocking question(s) open: ${open.map((q) => q.id).join(", ") || h.questions.join(", ")}`,
      `cp answer ${ctx.id} ${first.id} --answer "…" --by "<name>", then cp start ${ctx.id} research`, "approver");
    return result("I2a", "wait", { code: "question-open", next: ctx.run.blocker.clearedBy });
  }
  // completed: research.md answers every recorded question (I2a).
  const questions = researchRequired(ctx);
  const rp = join(ctx.dir, RESEARCH_PATH);
  const back = (errors) => {
    ctx.event("GUARD_RESULT", { gate: "I2a", result: "return", code: "research-invalid", reasons: errors, ...(existsSync(rp) ? { written: { path: RESEARCH_PATH, sha256: fileHash(rp) } } : {}) });
    return result("I2a", "return", { code: "research-invalid", reasons: errors, next: `cp start ${ctx.id} research   (the skill repairs ${RESEARCH_PATH}; the reasons are in the events); or ${abandonHint(ctx)}` });
  };
  if (!existsSync(rp)) return back([`${RESEARCH_PATH} does not exist`]);
  const base = ctx.run.repository.baseSha;
  const v = validateResearch(readText(rp), {
    changeId: ctx.id, baseSha: base, questions,
    resolveRepo: (path, line) => {
      // A source is a regular file at the base commit: not a directory, not a symlink, not runner or run state.
      const kind = G.git(ctx.root, ["cat-file", "-t", `${base}:${path}`], { allowFail: true });
      if (kind === null) return `${path} does not exist at the base commit ${base.slice(0, 7)}`;
      if (kind !== "blob") return `${path} is a ${kind}, not a file`;
      const lsl = G.git(ctx.root, ["ls-tree", base, "--", path], { allowFail: true }) || "";
      if (lsl.startsWith("120000")) return `${path} is a symlink; cite the file it points at`;
      const body = G.git(ctx.root, ["show", `${base}:${path}`], { allowFail: true, raw: true });
      if (body === null) return `${path} does not exist at the base commit ${base.slice(0, 7)}`;
      const n = body.split("\n").length - (body.endsWith("\n") ? 1 : 0);
      return line > n ? `${path} has ${n} line(s) at the base commit; line ${line} does not exist` : null;
    },
  });
  const errors = [...v.errors];
  const appr = route === "approved" ? latestResearchApproval(ctx) : null;
  if (route === "approved" && (!appr || appr.decision !== "approved")) errors.push("no research approval record: an approved research starts from `cp approve <id> research`");
  if (errors.length) return back(errors);
  const hash = fileHash(rp);
  ctx.run.pins.research = hash;
  copyFileSync(rp, join(ctx.dir, RESEARCH_BASELINE)); // the pinned copy, runner-owned
  ctx.event("RESEARCH_WRITTEN", { research: { path: RESEARCH_PATH, sha256: hash }, route, base, questions: questions.map((q) => q.id), answered: v.answered, open: v.open, approval: appr?.file ?? null });
  ctx.setState({ stage: "planning", status: "active", currentStep: null }, "research findings saved; planning continues");
  return result("I2a", "pass", {
    evidence: [{ path: RESEARCH_PATH, sha256: hash }],
    reasons: [`${v.answered.length} answered, ${v.open.length} open${v.open.length ? ` (${v.open.map((o) => o.id).join(", ")}: cp-plan treats them as unresolved)` : ""}; the run returns to planning`],
    next: `cp start ${ctx.id} plan   (the plan must cite research_sha256 ${hash.slice(7, 19)}…; a changed research.md is stale until it is gated again)`,
  });
}
