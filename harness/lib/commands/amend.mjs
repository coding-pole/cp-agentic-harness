// Plan amendments approved in place (contracts §6.1, §5 I2/I4, D-10, phase 2).
//
// A feedback item that the approved plan contradicts is `deferred`. Instead of the full replanning route the run opens an
// amendment: `run.amendment = { n, status, items, basePlan, baseRequirements, returnTo }`, moves to planning without
// invalidating anything (pins, checkpoints and approvals stay until the amendment is approved), asks the product question
// as a blocking ledger question right away (2b), and names `cp start <id> plan --amend`. cp-plan edits plan.md and writes
// amendments/A<n>.json (+ .md, and .requirements.md when ACs change). I2 in amend mode validates the plan as usual and
// checks eligibility; an amendment that is not eligible falls back to the full route. A human approves it with
// `cp approve <id> amendment`; approval pins the new plan (and the amended requirements snapshot), carries the checkpoints
// forward, and opens one R step for the items.
//
// run.amendment.status: drafting (planning) -> proposed (plan-review | plan-approval) -> repair-pending (approved; new
// phases run first) -> null (the R step is open). A rejection returns to drafting; `cp revise --drop` of every item cancels it.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { reject, readText, readJson, fileHash, atomicWrite, nowIso, crashPoint, mkdirp, copyFile } from "../util.mjs";
import { validate } from "../schema.mjs";
import { validatePlan, validateLedger } from "../validators.mjs";
import { parseFrontmatter, sections, parseTicket, parsePlanPhases, parseScopeBlock, planRevisionHash, normalizePlanText, parseReview, AC_LINE } from "../markdown.mjs";
import { result, loadProfile, planText, currentPlanHash, checkpointRecord, nextPlanStep, openBlockingQuestions } from "./common.mjs";
import { parseTicket as parseTicketV2, canonical as canonicalTicket } from "../ticket.mjs";
import { readinessPaths } from "../readiness.mjs";
import { open as openTracker, readyOne } from "./ticket.mjs";
import { allItems, feedbackRecords, feedbackRel, saveRecord, updateItems } from "../feedback.mjs";
import { returnToIntake } from "./intake.mjs";
import { acceptPlanBudgets, carryCheckpoints, latestPlanReview, ticketEditedSinceApproval } from "./steps.mjs";

export const AMEND_DIR = "amendments";
/** ext: json | md | base-plan.md | requirements.md */
export const amendRel = (n, ext) => `${AMEND_DIR}/A${n}.${ext}`;

const short = (h) => (h ? String(h).replace("sha256:", "").slice(0, 12) : "—");

// ---------------------------------------------------------------- state helpers

/** The plan hash a pending plan review or plan-approval binds to: the proposed amendment plan, or the pinned plan. */
export function pendingPlanHash(ctx) {
  const A = ctx.run.amendment;
  return A?.status === "proposed" && A.proposed?.plan ? A.proposed.plan : ctx.run.pins.plan;
}

/** Feedback items that wait for an amendment, a replan, or a human's `--drop`. */
export function deferredPending(ctx) {
  return allItems(ctx).filter((it) => it.status === "deferred");
}

function nextAmendmentNumber(ctx) {
  const d = join(ctx.dir, AMEND_DIR);
  const have = existsSync(d) ? readdirSync(d).map((f) => /^A(\d+)\./.exec(f)?.[1]).filter(Boolean).map(Number) : [];
  const fromEvents = ctx.events().filter((e) => e.type === "AMENDMENT_STARTED").map((e) => e.n);
  return Math.max(0, ...have, ...fromEvents) + 1;
}

export function readDeclaration(ctx, n) {
  const p = ctx.abs(amendRel(n, "json"));
  if (!existsSync(p)) return { error: `${amendRel(n, "json")} does not exist` };
  let d;
  try { d = readJson(p); } catch (e) { return { error: `${amendRel(n, "json")} is not valid JSON: ${e.message}` }; }
  const errs = validate("amendment", d);
  if (errs.length) return { error: `${amendRel(n, "json")} does not match amendment.schema.json: ${errs.join("; ")}` };
  return { decl: d, sha256: fileHash(p) };
}

// ---------------------------------------------------------------- the product question (2b)

/** A blocking ledger question, owner approver, for each deferred item that has none yet. Idempotent. Returns the question IDs. */
export function askQuestions(ctx, items) {
  const todo = items.filter((it) => !it.questionId);
  if (!todo.length) return [];
  const l = ctx.ledger();
  if (validateLedger(l).length) return [];
  let n = Math.max(0, ...l.questions.map((q) => Number(q.id.slice(2))));
  const updates = [];
  for (const it of todo) {
    const q = {
      id: `Q-${++n}`,
      text: `Plan amendment needed for ${it.id} "${it.title}": ${it.detail || it.cites || "the approved plan contradicts this fix"}${it.cites ? ` (cites: ${it.cites})` : ""}. What rule should apply instead? cp-plan drafts the amendment from your answer.`,
      recommendedAnswer: null, blocking: true, status: "open", owner: "approver", askedAt: nowIso(), answer: null, resolvedAt: null,
    };
    l.questions.push(q);
    updates.push({ id: it.id, patch: { questionId: q.id } });
    ctx.event("LEDGER_QUESTION_RECORDED", { question: q.id, by: "runner", why: `amendment item ${it.id}` });
  }
  ctx.saveLedger(l);
  updateItems(ctx, updates);
  return updates.map((u) => u.patch.questionId);
}

function withdrawQuestions(ctx, itemIds) {
  const qids = allItems(ctx).filter((it) => itemIds.includes(it.id) && it.questionId).map((it) => it.questionId);
  if (!qids.length) return;
  const l = ctx.ledger();
  let touched = false;
  for (const q of l.questions) if (qids.includes(q.id) && q.status === "open") { q.status = "withdrawn"; q.resolvedAt = nowIso(); touched = true; }
  if (touched && !validateLedger(l).length) ctx.saveLedger(l);
}

// ---------------------------------------------------------------- trigger

/**
 * Open an amendment for the deferred feedback items (the interim "return to planning" paths call this). Nothing is invalidated:
 * pins, approvals and checkpoints stay. Returns a gate result, or null when there is nothing to amend or the run has no approved
 * plan to amend (the caller then keeps its full-route fallback).
 * returnTo: where the run goes back to when every item is dropped (pr-checks, or verifying when a checkpointed fix is unverified).
 */
export function startAmendment(ctx, { returnTo, gate, why, evidence = [] }) {
  const r = ctx.run;
  if (r.amendment) return null;
  const items = deferredPending(ctx);
  if (!items.length || !r.pins.plan || !r.pins.requirements) return null;
  if (validateLedger(ctx.ledger()).length) {
    ctx.block("ledger-invalid", "questions.json is invalid, so the amendment question could not be recorded", `repair questions.json by hand, then cp resume ${ctx.id} --clear`);
    return result(gate, "block", { code: "ledger-invalid" });
  }
  const n = nextAmendmentNumber(ctx);
  mkdirp(join(ctx.dir, AMEND_DIR));
  atomicWrite(ctx.abs(amendRel(n, "base-plan.md")), planText(ctx));
  const questions = askQuestions(ctx, items);
  r.amendment = { n, status: "drafting", items: items.map((i) => i.id), basePlan: r.pins.plan, baseRequirements: r.pins.requirements, returnTo };
  ctx.event("AMENDMENT_STARTED", { n, items: r.amendment.items, returnTo, basePlan: r.pins.plan, baseRequirements: r.pins.requirements, ...(questions.length ? { questions } : {}), why });
  const open = openBlockingQuestions(ctx);
  const draft = `cp start ${ctx.id} plan --amend`;
  const names = r.amendment.items.join(", ");
  const drop = `cp revise ${ctx.id} --drop ${r.amendment.items.join(",")} --reason "…" to decline them`;
  if (open.length) {
    ctx.setState({ stage: "planning", status: "waiting", currentStep: null, blocker: { code: "question-open", detail: `amendment ${`A${n}`} for ${names} waits for the product answer`, clearedBy: `cp answer ${ctx.id} ${open[0].id} --answer "…", then ${draft}`, owner: "approver" } }, why);
  } else ctx.setState({ stage: "planning", status: "active", currentStep: null }, why);
  return result(gate, "return", {
    code: "amendment-needed", reasons: [why, `amendment A${n} for ${names}`], evidence,
    next: open.length ? `cp answer ${ctx.id} ${open[0].id} --answer "…", then ${draft}   (or ${drop})` : `${draft}   (or ${drop})`,
  });
}

/** After any repair checkpoint: deferred items that wait for an amendment start one (the fixed items stay checkpointed). */
export function maybeStartAmendment(ctx, returnTo, why) {
  if (ctx.run.amendment || !deferredPending(ctx).length) return null;
  return startAmendment(ctx, { returnTo, gate: "I5", why: `${why}; deferred feedback items need a plan amendment` });
}

/**
 * Put plan.md back to the approved base (amendments/A<n>.base-plan.md) when an unapproved amendment draft is abandoned, so
 * cp-plan's edits never ship. Returns null when nothing needed doing or it worked, else the reason it could not.
 */
function restoreBasePlan(ctx, A) {
  if (A.status !== "drafting" && A.status !== "proposed") return null; // repair-pending: plan.md is the approved plan
  let cur = null;
  try { cur = currentPlanHash(ctx); } catch { /* missing plan.md is restored below */ }
  if (cur === A.basePlan) return null;
  const baseAbs = ctx.abs(amendRel(A.n, "base-plan.md"));
  const baseText = existsSync(baseAbs) ? readText(baseAbs) : null;
  if (!baseText || planRevisionHash(baseText) !== A.basePlan) return `${amendRel(A.n, "base-plan.md")} is missing or no longer matches the approved plan ${short(A.basePlan)}`;
  atomicWrite(ctx.abs("plan.md"), baseText);
  ctx.event("AMENDMENT_PLAN_RESTORED", { n: A.n, from: cur, to: A.basePlan });
  return null;
}

/**
 * Every exit that leaves an amendment unfinished (full replan, return to discovery, light fallback) clears it, so
 * `cp start plan` is not refused forever, and restores plan.md when a draft was never approved. `event` is the ledger record.
 */
export function clearAmendmentFor(ctx, event, payload = {}) {
  const A = ctx.run.amendment;
  if (!A) return null;
  const failed = restoreBasePlan(ctx, A);
  ctx.run.amendment = null;
  ctx.event(event, { n: A.n, status: A.status, ...payload, ...(failed ? { planRestoreFailed: failed } : {}) });
  ctx.save();
  return failed;
}

// ---------------------------------------------------------------- cp revise --drop

/** After a human dropped items: an amendment whose items are all gone is cancelled and the run returns to where it came from. */
export function afterDrop(ctx, droppedIds) {
  const r = ctx.run;
  const A = r.amendment;
  if (!A || A.status === "repair-pending") return null;
  const gone = A.items.filter((id) => droppedIds.includes(id));
  if (!gone.length) return null;
  withdrawQuestions(ctx, gone);
  const items = allItems(ctx);
  const still = A.items.filter((id) => items.find((x) => x.id === id)?.status === "deferred");
  if (!still.length) {
    const failed = restoreBasePlan(ctx, A);
    if (failed) {
      ctx.block("amendment-plan-unrestorable", `amendment A${A.n} cannot be cancelled cleanly: ${failed}`, `restore plan.md to the approved revision ${short(A.basePlan)} by hand, then cp resume ${ctx.id} --clear and cp revise --drop again`);
      return result("revise", "block", { code: "amendment-plan-unrestorable", reasons: [failed] });
    }
    r.amendment = null;
    ctx.event("AMENDMENT_CANCELLED", { n: A.n, why: "every item was dropped", dropped: gone, returnTo: A.returnTo });
    ctx.setState({ stage: A.returnTo || "pr-checks", status: "active", currentStep: null }, `amendment A${A.n} cancelled: every item was dropped`);
    return result("revise", "pass", { reasons: [`dropped ${gone.join(", ")}; amendment A${A.n} cancelled`], next: A.returnTo === "verifying" ? `cp verify ${ctx.id}` : `cp ci / cp ready ${ctx.id}` });
  }
  A.items = still;
  ctx.event("AMENDMENT_ITEMS_DROPPED", { n: A.n, dropped: gone, items: still });
  if (A.status === "proposed") {
    A.status = "drafting";
    delete A.proposed;
    ctx.setState({ stage: "planning", status: "active", currentStep: null }, `amendment A${A.n} items changed; draft it again`);
    return result("revise", "pass", { reasons: [`dropped ${gone.join(", ")}; the proposed amendment covered them, so it is drafted again`], next: `cp start ${ctx.id} plan --amend` });
  }
  ctx.save();
  return null;
}

// ---------------------------------------------------------------- diff and declaration checks

const sectionKey = (title) => {
  const m = /^(?:Phase|Faza) (\d+):/.exec(title);
  return m ? `Phase ${m[1]}` : title;
};

/** Plan sections keyed for the amendment diff: titles, `Phase N`, `Progress Phase N`; Progress rows normalized. */
export function planSectionMap(text) {
  const norm = normalizePlanText(text);
  const { body } = parseFrontmatter(norm);
  const map = new Map();
  for (const s of sections(body)) {
    if (s.title === "Progress") {
      let cur = "Progress";
      const buf = new Map([[cur, []]]);
      for (const line of s.text.split("\n")) {
        const h = /^### Phase (\d+):/.exec(line);
        if (h) { cur = `Progress Phase ${h[1]}`; buf.set(cur, []); }
        buf.get(cur).push(line);
      }
      for (const [k, v] of buf) map.set(k, v.join("\n").trim());
    } else map.set(sectionKey(s.title), s.text.trim());
  }
  return map;
}

/** Section keys whose text differs between two plans (added, removed or modified). */
export function changedPlanSections(baseText, newText) {
  const a = planSectionMap(baseText), b = planSectionMap(newText);
  const keys = new Set([...a.keys(), ...b.keys()]);
  return [...keys].filter((k) => a.get(k) !== b.get(k));
}

/** A small line diff (LCS), `- old` / `+ new` / `  same`, for the approval view. */
export function lineDiff(a, b) {
  const x = a.split("\n"), y = b.split("\n");
  const L = Array.from({ length: x.length + 1 }, () => new Array(y.length + 1).fill(0));
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) { out.push(`  ${x[i]}`); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) out.push(`- ${x[i++]}`); else out.push(`+ ${y[j++]}`);
  }
  while (i < x.length) out.push(`- ${x[i++]}`);
  while (j < y.length) out.push(`+ ${y[j++]}`);
  return out;
}

/** The plan diff shown to the approver: only the changed sections, with changed lines and one line of context. */
export function planDiffText(baseText, newText) {
  const a = planSectionMap(baseText), b = planSectionMap(newText);
  const out = [];
  for (const k of changedPlanSections(baseText, newText)) {
    out.push(`## ${k}`);
    const d = lineDiff(a.get(k) ?? "", b.get(k) ?? "");
    d.forEach((l, i) => { if (!l.startsWith("  ") || (d[i - 1] || "  ").startsWith("  ") === false || (d[i + 1] || "  ").startsWith("  ") === false) out.push(l); });
  }
  return out.join("\n");
}

function acBlocks(text) {
  const t = parseFrontmatter(text.replace(/\r\n?/g, "\n"));
  const sec = sections(t.body).find((s) => s.title.toLowerCase() === "acceptance criteria");
  const blocks = new Map();
  let cur = null;
  for (const line of (sec?.text || "").split("\n")) {
    const m = line.match(AC_LINE);
    if (m) { cur = m[1]; blocks.set(cur, [line]); } else if (cur) blocks.get(cur).push(line);
  }
  return new Map([...blocks].map(([k, v]) => [k, v.join("\n").trim()]));
}

/** Requirements text without the Acceptance Criteria section and the amended-by line: what an amendment may never change. */
function requirementsFixedPart(text) {
  const t = parseFrontmatter(text.replace(/\r\n?/g, "\n"));
  const fm = { ...(t.data || {}) };
  delete fm["amended-by"];
  const secs = sections(t.body);
  const pre = t.body.split(/^## /m)[0].trim();
  return { fm: JSON.stringify(fm), pre, sections: new Map(secs.filter((s) => s.title.toLowerCase() !== "acceptance criteria").map((s) => [s.title, s.text.trim()])), order: secs.map((s) => s.title).join("|") };
}

/**
 * Eligibility and consistency of a drafted amendment (the I2 amend branch, and `cp-plan check`). Pure reads.
 * hard: reasons the amendment must be refused (full replan route). soft: errors cp-plan fixes and offers again.
 */
export function amendmentChecks(ctx, { plan = planText(ctx) } = {}) {
  const r = ctx.run, A = r.amendment;
  const hard = [], soft = [];
  const out = { hard, soft, decl: null, declSha: null, planHash: planRevisionHash(plan), requirementsHash: null, changedSections: [], acs: [], validation: null };
  if (!A) { soft.push("no amendment is open for this run"); return out; }
  const baseFile = ctx.abs(amendRel(A.n, "base-plan.md"));
  if (!existsSync(baseFile) || planRevisionHash(readText(baseFile)) !== A.basePlan) { hard.push(`${amendRel(A.n, "base-plan.md")} is missing or does not match the plan the amendment started from`); return out; }
  const baseText = readText(baseFile);
  const hd = ctx.handoffDirName();
  const baseReqPath = join(ctx.dir, hd, "requirements.md");
  const baseReq = existsSync(baseReqPath) ? readText(baseReqPath) : "";
  const { decl, sha256, error } = readDeclaration(ctx, A.n);
  if (error) { soft.push(error); return out; }
  out.decl = decl;
  out.declSha = sha256;
  if (decl.amendment !== A.n) soft.push(`amendment is ${decl.amendment}, the open amendment is A${A.n}`);
  if (decl.changeId !== ctx.id) soft.push(`changeId is ${decl.changeId}`);
  if (decl.basePlan !== A.basePlan) soft.push(`basePlan must be ${A.basePlan} (the plan the amendment started from)`);
  if (decl.baseRequirements !== A.baseRequirements) soft.push(`baseRequirements must be ${A.baseRequirements}`);
  const want = [...A.items].sort().join(","), have = [...decl.items].sort().join(",");
  if (want !== have) soft.push(`items must be exactly the open amendment's items: ${A.items.join(", ")}`);
  if (!existsSync(ctx.abs(amendRel(A.n, "md"))) || !readText(ctx.abs(amendRel(A.n, "md"))).trim()) soft.push(`${amendRel(A.n, "md")} (the human-readable amendment) is missing or empty`);

  // Hard: research, and files the amendment may not touch.
  const bf = parseFrontmatter(baseText).data || {}, nf = parseFrontmatter(plan).data || {};
  if ((bf.research_sha256 ?? null) !== (nf.research_sha256 ?? null)) hard.push("research_sha256 changed: an amendment cannot depend on new research");
  if (ticketEditedSinceApproval(ctx)) hard.push("the ticket changed after the snapshot was frozen");

  // Requirements: only AC text may change, never an ID, the Outcome, Scope or Exclusions.
  let reqText = baseReq;
  if (decl.requirements) {
    const reqAbs = ctx.abs(decl.requirements);
    if (decl.requirements !== amendRel(A.n, "requirements.md")) soft.push(`requirements must be ${amendRel(A.n, "requirements.md")}`);
    else if (!existsSync(reqAbs)) soft.push(`${decl.requirements} does not exist`);
    else {
      reqText = readText(reqAbs);
      out.requirementsHash = fileHash(reqAbs);
      const a = requirementsFixedPart(baseReq), b = requirementsFixedPart(reqText);
      if (a.fm !== b.fm || a.pre !== b.pre) hard.push("the amended requirements change the frontmatter or the title");
      for (const [t, text] of a.sections) if (b.sections.get(t) !== text) hard.push(`the amended requirements change ## ${t}${/^(outcome|exclusions)$/i.test(t) ? " (Outcome and Exclusions are fixed; the user changes them by grooming the ticket)" : ""}`);
      if (a.order !== b.order) hard.push("the amended requirements add, remove or reorder sections");
      // The amended snapshot is written back to the ticket, so it must stay the canonical rendering of a ticket.
      const tv = parseTicketV2(reqText);
      if (tv.errors.length || canonicalTicket({ title: tv.title, sections: tv.sections, meta: tv.meta }) !== reqText) soft.push("the amended requirements must stay the canonical rendering of the ticket: change only the text of the declared ACs");
      const x = acBlocks(baseReq), y = acBlocks(reqText);
      if ([...x.keys()].join(",") !== [...y.keys()].join(",")) hard.push("the amended requirements add, remove or renumber an AC");
      const changed = [...x.keys()].filter((k) => y.get(k) !== undefined && y.get(k) !== x.get(k));
      out.acs = changed;
      const declared = decl.acs.map((a2) => a2.ac).sort().join(","), actual = [...changed].sort().join(",");
      if (declared !== actual) hard.push(`the amended requirements change ${actual || "no AC"} but the declaration lists ${declared || "none"}`);
      for (const c of decl.acs) {
        if (x.has(c.ac) && !x.get(c.ac).includes(c.before)) soft.push(`${c.ac}: "before" is not quoted from the current requirements`);
        if (y.has(c.ac) && !y.get(c.ac).includes(c.after)) soft.push(`${c.ac}: "after" is not quoted from ${decl.requirements}`);
      }
    }
  } else if (decl.acs.length) soft.push("acs are declared but requirements is null: write amendments/A<n>.requirements.md");
  if (!decl.acs.length && decl.requirements) soft.push("requirements is set but no AC change is declared");

  // The plan: which sections changed, and whether the declaration covers them.
  const changed = changedPlanSections(baseText, plan);
  out.changedSections = changed;
  const baseKeys = [...planSectionMap(baseText).keys()], newKeys = [...planSectionMap(plan).keys()];
  const allKeys = [...new Set([...baseKeys, ...newKeys])];
  const allowed = new Set();
  for (const rule of decl.rules) {
    const loc = rule.location.toLowerCase();
    const hits = allKeys.filter((k) => new RegExp(`(^|[^a-z0-9])${k.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`).test(loc));
    if (!hits.length) soft.push(`rule location "${rule.location}" does not name a plan section (use "## Scope", "Phase 2", …)`);
    for (const k of hits) allowed.add(k);
    const phase = /(?:phase|faza)\s+(\d+)/i.exec(rule.location);
    if (phase) allowed.add(`Progress Phase ${phase[1]}`);
    if (!baseText.includes(rule.old) && !baseReq.includes(rule.old)) soft.push(`rule "${rule.old.slice(0, 60)}": old is not quoted from the current plan`);
    if (!plan.includes(rule.new) && !reqText.includes(rule.new)) soft.push(`rule "${rule.new.slice(0, 60)}": new is not in the amended plan`);
    if (rule.item && !A.items.includes(rule.item)) soft.push(`rule cites ${rule.item}, which is not an item of this amendment`);
  }
  for (const p of [...decl.affectedPhases, ...decl.newPhases]) { allowed.add(`Phase ${p.slice(1)}`); allowed.add(`Progress Phase ${p.slice(1)}`); }
  if (decl.acs.length) allowed.add("Acceptance Mapping");
  if (decl.scope.added.length) allowed.add("Scope");
  const undeclared = changed.filter((k) => !allowed.has(k));
  if (undeclared.length) hard.push(`sections changed beyond the declaration: ${undeclared.map((k) => `## ${k}`).join(", ")}`);
  if (changed.includes("What We're NOT Doing")) hard.push("the plan's exclusions (## What We're NOT Doing) changed; Exclusions are fixed");
  // Frontmatter: only requirements_sha256 (with an AC change) and plan_revision may move.
  for (const k of new Set([...Object.keys(bf), ...Object.keys(nf)])) {
    if (JSON.stringify(bf[k] ?? null) === JSON.stringify(nf[k] ?? null)) continue;
    if (k === "plan_revision") continue;
    if (k === "requirements_sha256" && decl.requirements) continue;
    if (k === "research_sha256") continue; // reported above
    hard.push(`plan frontmatter ${k} changed`);
  }

  // Phases: checkpointed ones keep their ID and name; new and affected phases match the declaration.
  const bp = parsePlanPhases(baseText), np = parsePlanPhases(plan);
  const hasCheckpoint = (id) => { const cp = checkpointRecord(ctx, id); return Boolean(cp && (cp.planHash === A.basePlan || (cp.carried || []).some((c) => c.planHash === A.basePlan))); };
  for (const p of bp) {
    const q = np.find((x) => x.id === p.id);
    if (!hasCheckpoint(p.id)) continue;
    if (!q) hard.push(`${p.id} has a checkpoint and the amended plan removes it`);
    else if (q.name !== p.name) hard.push(`${p.id} has a checkpoint and was renamed "${p.name}" -> "${q.name}" (renumbered?)`);
  }
  const added = np.filter((x) => !bp.some((p) => p.id === x.id)).map((x) => x.id);
  if (added.join(",") !== [...decl.newPhases].sort().join(",")) soft.push(`newPhases must list exactly the phases added to the plan (${added.join(", ") || "none"})`);
  for (const id of decl.affectedPhases) {
    if (!bp.some((p) => p.id === id)) soft.push(`affectedPhases lists ${id}, which is not a phase of the current plan`);
    else if (!changed.includes(`Phase ${id.slice(1)}`) && !changed.includes(`Progress Phase ${id.slice(1)}`)) soft.push(`affectedPhases lists ${id}, but its text did not change`);
  }
  // Scope may only grow, by exactly the declared globs; prohibited stays.
  const bs = parseScopeBlock(baseText).scope, ns = parseScopeBlock(plan).scope;
  if (bs && ns) {
    if (JSON.stringify(bs.prohibited || []) !== JSON.stringify(ns.prohibited || [])) hard.push("the amendment changes the prohibited scope");
    const baseAll = [...(bs.allowed || []), ...(bs.requires_approval || [])], newAll = [...(ns.allowed || []), ...(ns.requires_approval || [])];
    const removed = baseAll.filter((g) => !newAll.includes(g));
    if (removed.length) hard.push(`the amendment removes scope globs: ${removed.join(", ")}`);
    const grew = newAll.filter((g) => !baseAll.includes(g));
    const missing = grew.filter((g) => !decl.scope.added.includes(g)), extra = decl.scope.added.filter((g) => !grew.includes(g));
    if (missing.length) hard.push(`scope globs added beyond the declaration: ${missing.join(", ")}`);
    if (extra.length) soft.push(`scope.added lists globs the plan does not add: ${extra.join(", ")}`);
  }

  // The normal plan validation, against the amended requirements when ACs change.
  let acs;
  try { acs = parseTicket(reqText).acs; } catch { acs = []; }
  let profile = null;
  try { profile = loadProfile(ctx).profile; } catch (e) { soft.push(e.message); }
  const researchAbs = join(ctx.dir, "research.md");
  const v = validatePlan(plan, {
    requirementsHash: out.requirementsHash || r.pins.requirements, baseSha: r.repository.baseSha, researchHash: existsSync(researchAbs) ? fileHash(researchAbs) : null,
    acs, profile, ticket: r.source.ref,
  });
  out.validation = v;
  for (const e of v.errors) soft.push(`I2: ${e}`);
  return out;
}

// ---------------------------------------------------------------- I2 amend branch

/** Refuse the amendment: the full replanning route takes over (the deferred items stay readiness gaps). */
function refuse(ctx, reasons, why) {
  const r = ctx.run;
  const A = r.amendment;
  r.amendment = null;
  r.pins.plan = null;
  r.pins.planReview = null;
  r.repair = null;
  // The pin is cleared, so the draft in plan.md is the starting text of the full replan and can never be pinned unapproved.
  ctx.event("AMENDMENT_REFUSED", { n: A?.n, reasons, why });
  ctx.event("INVALIDATED", { what: ["plan-approval", "reviews", "qa", "ci"], why: `amendment refused: ${why}` });
  ctx.setState({ stage: "planning", status: "active", currentStep: null }, `amendment refused: ${why}`);
  return result("I2", "return", { code: "amendment-refused", reasons: [...reasons, "the full replanning route applies: checkpoints of unchanged phases carry forward when the new plan is approved"], next: `cp start ${ctx.id} plan   (the deferred items stay readiness gaps; cp revise ${ctx.id} --drop … declines them)` });
}

export function routeAmendPlan(ctx, h) {
  const r = ctx.run;
  const A = r.amendment;
  if (!A || A.status !== "drafting") {
    ctx.finishAttempt("no-amendment");
    throw reject("no-amendment", "no amendment is being drafted");
  }
  if (h.status === "needs-input" && h.proposal === "research") {
    ctx.finishAttempt("research-proposed");
    return refuse(ctx, ["cp-plan proposes research"], "research is needed");
  }
  if (h.status !== "completed") {
    ctx.finishAttempt(h.status);
    const b = h.blockers[0] || { code: "needs-input", detail: "amendment needs input" };
    if (b.code === "needs-replan") return refuse(ctx, [b.detail], "cp-plan cannot express the change as an amendment");
    if (b.code === "product-gap" || b.code === "product-decision") return returnToIntake(ctx, b.detail);
    if (h.status === "needs-input") {
      ctx.wait("question-open", b.detail, `cp answer ${ctx.id} <Q-id> …, then cp start ${ctx.id} plan --amend`, "approver");
      return result("I2", "wait", { code: "question-open" });
    }
    ctx.block(b.code, b.detail);
    return result("I2", "block", { code: b.code, reasons: [b.detail] });
  }
  const hd = ctx.handoffDirName();
  if (fileHash(join(ctx.dir, hd, "requirements.md")) !== r.pins.requirements) {
    ctx.finishAttempt("snapshot-tampered");
    ctx.block("snapshot-tampered", `${hd}/requirements.md no longer matches the frozen hash`);
    return result("I2", "block", { code: "snapshot-tampered" });
  }
  const c = amendmentChecks(ctx);
  if (c.hard.length) {
    ctx.finishAttempt("amendment-refused");
    return refuse(ctx, c.hard, c.hard[0]);
  }
  ctx.finishAttempt(c.soft.length ? "plan-invalid" : "completed");
  if (c.soft.length) {
    ctx.event("GUARD_RESULT", { gate: "I2", result: "return", mode: "amend", reasons: c.soft, qaStates: c.validation?.qaStates });
    return result("I2", "return", { code: "amendment-invalid", reasons: c.soft, qaStates: c.validation?.qaStates, next: `cp start ${ctx.id} plan --amend` });
  }
  A.status = "proposed";
  A.proposed = { plan: c.planHash, json: c.declSha, requirements: c.requirementsHash, review: null };
  ctx.event("GUARD_RESULT", { gate: "I2", result: "pass", mode: "amend", plan: c.planHash, qaStates: c.validation.qaStates });
  ctx.event("AMENDMENT_PROPOSED", { n: A.n, plan: c.planHash, json: c.declSha, requirements: c.requirementsHash, changedSections: c.changedSections, acs: c.acs });
  let fresh = false;
  try { fresh = loadProfile(ctx).profile?.amendments?.review === "fresh"; } catch { fresh = false; }
  if (fresh) {
    ctx.setState({ stage: "plan-review", status: "active" }, `amendment A${A.n} passes I2; the profile asks for a fresh plan review`);
    return result("I2", "pass", { evidence: [{ path: "plan.md", sha256: c.planHash }], next: `cp start ${ctx.id} plan-review   (fresh session; amendments.review: fresh)` });
  }
  const next = `cp approve ${ctx.id} amendment`;
  ctx.setState({ stage: "plan-approval", status: "waiting", blocker: { code: "approval-pending", detail: `amendment A${A.n} awaits one human decision`, clearedBy: next, owner: "approver" } }, `amendment A${A.n} passes I2`);
  return result("I2", "pass", { evidence: [{ path: "plan.md", sha256: c.planHash }, { path: amendRel(A.n, "json"), sha256: c.declSha }], next });
}

/** Plan review of a proposed amendment returned a stale plan (plan.md changed): draft again. */
export function amendmentToDrafting(ctx, why) {
  const A = ctx.run.amendment;
  if (!A) return;
  A.status = "drafting";
  delete A.proposed;
  ctx.event("AMENDMENT_STALE", { n: A.n, why });
  ctx.setState({ stage: "planning", status: "active", currentStep: null }, `amendment A${A.n}: ${why}`);
}

// ---------------------------------------------------------------- decision and approval

/** What the approver sees and what the approval cites. Read-only. `stale` says why the proposal cannot be approved as shown. */
export function amendmentFacts(ctx) {
  const r = ctx.run, A = r.amendment;
  if (!A || A.status !== "proposed" || !A.proposed) return null;
  const rel = (e) => amendRel(A.n, e);
  const out = { n: A.n, items: A.items, stale: null, refs: [], show: [], rules: [], acs: [], changedSections: [], diff: "", review: null };
  let cur = null;
  try { cur = currentPlanHash(ctx); } catch { /* handled below */ }
  const baseAbs = ctx.abs(rel("base-plan.md")), jsonAbs = ctx.abs(rel("json")), reqAbs = ctx.abs(rel("requirements.md"));
  const baseText = existsSync(baseAbs) ? readText(baseAbs) : null;
  out.refs.push({ path: rel("base-plan.md"), sha256: baseText ? planRevisionHash(baseText) : A.basePlan }, { path: "plan.md", sha256: cur }, { path: rel("json"), sha256: existsSync(jsonAbs) ? fileHash(jsonAbs) : null });
  if (A.proposed.requirements) out.refs.push({ path: rel("requirements.md"), sha256: existsSync(reqAbs) ? fileHash(reqAbs) : null });
  out.show = ["plan.md", rel("md"), rel("json")];
  const stale = [];
  if (!baseText || planRevisionHash(baseText) !== A.basePlan) stale.push("the base plan snapshot is missing or changed");
  if (cur !== A.proposed.plan) stale.push("plan.md changed after the amendment passed I2");
  if (!existsSync(jsonAbs) || fileHash(jsonAbs) !== A.proposed.json) stale.push(`${rel("json")} changed after the amendment passed I2`);
  if (A.proposed.requirements && (!existsSync(reqAbs) || fileHash(reqAbs) !== A.proposed.requirements)) stale.push(`${rel("requirements.md")} changed after the amendment passed I2`);
  let fresh = false;
  try { fresh = loadProfile(ctx).profile?.amendments?.review === "fresh"; } catch { fresh = false; }
  if (fresh) {
    const file = latestPlanReview(ctx);
    const rep = file ? parseReview(readText(join(ctx.dir, file)), "plan") : null;
    if (!A.proposed.review || !file || A.proposed.review.path !== file || fileHash(join(ctx.dir, file)) !== A.proposed.review.sha256 || rep?.header["plan sha256"] !== A.proposed.plan) stale.push("the plan review of the amendment is missing or does not cover the proposed plan (amendments.review: fresh)");
    else {
      out.review = { path: file, verdict: rep.header.verdict || null, blocking: rep.blocking.map((f) => f.id) };
      out.refs.push({ path: file, sha256: A.proposed.review.sha256 });
      out.show.push(file);
    }
  }
  out.stale = stale.length ? stale.join("; ") : null;
  const d = readDeclaration(ctx, A.n).decl;
  if (d) {
    out.rules = d.rules;
    out.acs = d.acs;
    out.summary = d.summary;
    out.affectedPhases = d.affectedPhases;
    out.newPhases = d.newPhases;
    out.scopeAdded = d.scope.added;
  }
  if (baseText && cur) {
    const text = planText(ctx);
    out.changedSections = changedPlanSections(baseText, text);
    out.diff = planDiffText(baseText, text);
  }
  return out;
}

/** The prompt `cp decision` shows for a proposed amendment. */
export function amendmentPrompt(f) {
  const lines = [`Approve plan amendment A${f.n} for ${f.items.join(", ")}?`];
  if (f.summary) lines.push(f.summary);
  for (const rule of f.rules) lines.push(`Rule${rule.item ? ` (${rule.item})` : ""} at ${rule.location}:\n  old: ${rule.old}\n  new: ${rule.new}`);
  for (const a of f.acs) lines.push(`${a.ac}:\n  before: ${a.before}\n  after:  ${a.after}`);
  if (f.affectedPhases?.length) lines.push(`Affected phases: ${f.affectedPhases.join(", ")}`);
  if (f.newPhases?.length) lines.push(`New phases: ${f.newPhases.join(", ")}`);
  if (f.scopeAdded?.length) lines.push(`New scope globs: ${f.scopeAdded.join(", ")}`);
  if (f.diff) lines.push(`Plan diff:\n${f.diff}`);
  if (f.review) lines.push(`Fresh plan review ${f.review.path}: ${f.review.verdict || "?"}${f.review.blocking.length ? `; blocking findings ${f.review.blocking.join(", ")}` : ""}`);
  return lines.join("\n");
}

/** The amendment is stale (a file changed after I2): back to drafting, nothing recorded. */
export function staleAmendment(ctx, why) {
  amendmentToDrafting(ctx, why);
  return result("I4", "return", { code: "stale-amendment", reasons: [why], next: `cp start ${ctx.id} plan --amend` });
}

/** Rejection: the items stay deferred, the run is back in planning for another amendment (or a drop). */
export function rejectAmendment(ctx, file) {
  const A = ctx.run.amendment;
  A.status = "drafting";
  A.rejections = (A.rejections || 0) + 1;
  delete A.proposed;
  ctx.event("AMENDMENT_REJECTED", { n: A.n, approval: file, items: A.items });
  ctx.setState({ stage: "planning", status: "active", currentStep: null }, `amendment A${A.n} rejected`);
  return result("I4", "return", {
    code: "amendment-rejected", reasons: [`the items ${A.items.join(", ")} stay deferred (readiness gaps)`],
    next: `cp start ${ctx.id} plan --amend   (another amendment; the note is in ${file}), or cp revise ${ctx.id} --drop ${A.items.join(",")} --reason "…"`,
  });
}

/** An amendment approval that was recorded and never applied (the apply was interrupted), or null. */
function unappliedApproval(ctx) {
  const last = ctx.approvals().filter((a) => a.subject === "amendment" && a.decision === "approved").pop();
  if (!last) return null;
  const evs = ctx.events();
  const iRec = evs.findLastIndex((e) => e.type === "APPROVAL_RECORDED" && e.file === last.file);
  if (iRec < 0 || evs.some((e, i) => i > iRec && e.type === "AMENDMENT_APPLIED" && e.approval === last.file)) return null;
  return last;
}

/** An approval record for the proposal on the table that was never applied is adopted, not repeated (§8 rule 2). */
export function pendingAmendmentApproval(ctx, refs) {
  const last = unappliedApproval(ctx);
  const key = (rs) => rs.map((x) => `${x.path}@${x.sha256}`).sort().join("|");
  return last && key(last.refs) === key(refs) ? last : null;
}

/** `cp resume`: an amendment approval that was recorded but not applied is completed against its recorded hashes. */
export function reconcileAmendment(ctx) {
  const r = ctx.run;
  if (r.amendment?.status === "repair-pending" && r.stage === "plan-approval") {
    // Crash after the repair-pending save, before the stage moved: re-run the idempotent tail against the recorded approval.
    const done = ctx.approvals().filter((a) => a.subject === "amendment" && a.decision === "approved").pop();
    if (!done) return null;
    ctx.event("RECONCILED", { what: "amendment apply", adopted: done.file });
    return applyAmendment(ctx, done, done.file);
  }
  if (!r.amendment || r.amendment.status !== "proposed" || r.stage !== "plan-approval") return null;
  const last = unappliedApproval(ctx);
  if (!last) return null;
  ctx.event("RECONCILED", { what: "amendment approval", adopted: last.file });
  return applyAmendment(ctx, last, last.file);
}

// ---------------------------------------------------------------- apply

/** The ACs the approved amendment declares as changed (amendments/A<n>.json). */
function declaredAcs(ctx, A) {
  try { return (readJson(ctx.abs(`amendments/A${A.n}.json`)).acs || []).map((a) => a.ac).filter((x) => /^AC-[1-9]\d*$/.test(x)); } catch { return []; }
}

/** Freeze the amended requirements snapshot (handoff-r<k+1>): byte copies, the amended AC text, handoff.json. No retire. */
function freezeAmendedRequirements(ctx, A, approvalFile) {
  const r = ctx.run;
  const reqAbs = ctx.abs(amendRel(A.n, "requirements.md"));
  const newHash = fileHash(reqAbs);
  if (r.pins.requirements === newHash) return null; // already applied (a resumed apply)
  const oldDir = ctx.handoffDirName();
  const k = r.handoffRevision + 1;
  const dirName = `handoff-r${k}`;
  const hd = join(ctx.dir, dirName);
  const old = readJson(join(ctx.dir, oldDir, "handoff.json"));
  const place = (src, name, want) => {
    const dst = join(hd, name);
    if (existsSync(dst)) {
      if (fileHash(dst) !== want) throw reject("reconcile-ambiguous", `${dirName}/${name} exists with other bytes than the approved ${short(want)}`);
    } else copyFile(src, dst);
  };
  place(reqAbs, "requirements.md", newHash);
  crashPoint("amend-after-requirements");
  // The frozen document copies carry over unchanged (the amendment changes the ticket, not the documents).
  for (const [path, hash] of Object.entries(old.docs || {})) {
    const rel = `docs/${path.replace(/^context\//, "")}`;
    place(join(ctx.dir, oldDir, rel), rel, hash);
  }
  // The AC change is written to the ticket through the tracker and the readiness record is written again (contracts-v2 §4.9 step 4).
  const { tracker } = openTracker(ctx.root);
  const ref = r.source.ref;
  tracker.updateTicket(ref, { sections: parseTicketV2(readText(reqAbs)).sections });
  readyOne(ctx.root, tracker, ref, newHash, [], { source: "cp decide", relay: "conversation", amendedAcs: declaredAcs(ctx, A) });
  try { tracker.setStatus(ref, "in-progress"); } catch { /* a sync that cannot be done is retried by the status sync (S07) */ }
  crashPoint("amend-after-ticket");
  const rec = readinessPaths(ctx.root, ref);
  const hj = {
    ...old, revision: k, dir: dirName, requirements: { path: `${dirName}/requirements.md`, sha256: newHash }, contentHash: newHash,
    readinessRecord: { path: rec.relJson, sha256: fileHash(rec.json) },
    approval: { path: approvalFile, sha256: fileHash(join(ctx.dir, approvalFile)) }, amendedBy: `A${A.n}`, frozenAt: nowIso(),
  };
  ctx.writeJson(`${dirName}/handoff.json`, hj, "requirements-handoff");
  r.handoffRevision = k;
  r.pins.requirements = newHash;
  r.source.revision = newHash;
  ctx.event("FROZEN", { dir: dirName, ticket: ref, contentHash: newHash, requirements: newHash, docs: old.docs || {}, amendedBy: `A${A.n}`, approval: approvalFile });
  ctx.save();
  return dirName;
}

/** The successor revision: the amended items as open items an R step fixes. The originals become `amended`. Idempotent. */
function successorRevision(ctx, A, approval, file) {
  const recs = feedbackRecords(ctx);
  const have = recs.find((x) => x.rec.amendment === `A${A.n}`);
  if (have) return { file: have.file, rec: have.rec };
  const items = allItems(ctx).filter((it) => A.items.includes(it.id) && it.status === "deferred");
  const revision = (recs.length ? Math.max(...recs.map((x) => x.rec.revision)) : 0) + 1;
  const rel = feedbackRel(revision);
  const r = ctx.run;
  const rec = {
    schemaVersion: 1, changeId: ctx.id, revision, initiatedBy: "human", source: "amendment", amendment: `A${A.n}`,
    reason: `amendment A${A.n} approved: ${items.map((i) => i.id).join(", ")} can now be fixed`,
    items: items.map((it, i) => ({
      id: `FB${revision}.${i + 1}`, title: it.title, detail: `${it.detail || ""}${it.detail ? "\n" : ""}Amends ${it.id} (A${A.n}): the plan now allows this fix; see ${amendRel(A.n, "json")}.`,
      ...(it.location ? { location: it.location } : {}), status: "open", from: it.id, amendedBy: `A${A.n}`,
    })),
    prNumber: r.pr?.number ?? null, prHead: r.pr?.headSha ?? null, codeTree: null, planHash: r.pins.plan, withdrewReadiness: false, at: nowIso(),
  };
  saveRecord(ctx, rel, rec);
  updateItems(ctx, items.map((it, i) => ({ id: it.id, patch: { status: "amended", amendedBy: `A${A.n}`, successor: rec.items[i].id } })));
  ctx.event("FEEDBACK_RECORDED", { revision, file: rel, initiatedBy: "human", source: "amendment", amendment: `A${A.n}`, items: rec.items.map((x) => x.id), from: items.map((x) => x.id) });
  return { file: rel, rec };
}

/** Open the one R step for an approved amendment's items (after its new phases ran). */
export function openAmendmentRepair(ctx) {
  const r = ctx.run;
  const A = r.amendment;
  const rec = feedbackRecords(ctx).find((x) => x.rec.revision === A.successorRevision);
  const n = ++r.repairCount;
  const step = `R${n}`;
  r.pr.finalSha = null;
  r.repair = { kind: "feedback", n, step, mode: "fix-feedback", reason: rec.rec.reason, evidence: [rec.file, amendRel(A.n, "json")], revision: rec.rec.revision };
  rec.rec.repairStep = step;
  saveRecord(ctx, rec.file, rec.rec);
  r.amendment = null;
  ctx.event("AMENDMENT_REPAIR_OPENED", { n: A.n, step, revision: rec.rec.revision, items: rec.rec.items.map((x) => x.id) });
  ctx.setState({ stage: "implementing", status: "active", currentStep: step }, `amendment A${A.n} applied; fix ${rec.rec.items.map((x) => x.id).join(", ")}`);
  return result("I4", "pass", {
    code: "amendment-applied", reasons: [`amendment A${A.n} applied; ${rec.rec.items.map((x) => x.id).join(", ")} open for ${step}`], evidence: [{ path: rec.file }],
    next: `cp start ${ctx.id} implement   (repair step ${step}, mode fix-feedback)`,
  });
}

/**
 * Apply an approved amendment. Idempotent per step so `cp resume` can finish an interrupted apply (the approval record cites
 * every hash the apply needs). `approval` is the record, `file` its path.
 */
export function applyAmendment(ctx, approval, file) {
  const r = ctx.run;
  const A = r.amendment;
  const recEv = [...ctx.events()].reverse().find((e) => e.type === "APPROVAL_RECORDED" && e.file === file);
  if (recEv?.sha256 && fileHash(join(ctx.dir, file)) !== recEv.sha256) throw reject("approval-tampered", `${file} is not the record cp approve wrote (its hash differs from the APPROVAL_RECORDED event); record a new approval`);
  const facts = amendmentFacts(ctx);
  const key = (rs) => rs.map((x) => `${x.path}@${x.sha256}`).sort().join("|");
  if (facts && (facts.stale || key(facts.refs) !== key(approval.refs))) return staleAmendment(ctx, facts.stale || "the proposal no longer matches the recorded approval");
  if (!facts) {
    // Already past the proposal (a resumed apply that got as far as the repair-pending state).
    if (A?.status !== "repair-pending") throw reject("no-amendment", "no proposed amendment matches this approval");
  }
  const refOf = (p) => approval.refs.find((x) => x.path === p)?.sha256;
  if (A.status === "proposed") {
    // 1. requirements snapshot (only when ACs change)
    const newPlan = refOf("plan.md");
    if (A.proposed.requirements) freezeAmendedRequirements(ctx, A, file);
    crashPoint("amend-after-freeze");
    // 2. pins, budgets, checkpoints
    r.pins.plan = newPlan;
    r.pins.planReview = null;
    const from = acceptPlanBudgets(ctx, file);
    const decl = readDeclaration(ctx, A.n).decl;
    const carried = carryCheckpoints(ctx, A.basePlan, file, { alsoCarry: decl?.affectedPhases || [], fromRequirements: A.baseRequirements });
    ctx.save();
    crashPoint("amend-after-pins");
    // 3. the successor revision for the items
    const succ = successorRevision(ctx, A, approval, file);
    A.status = "repair-pending";
    A.successorRevision = succ.rec.revision;
    delete A.proposed;
    ctx.event("AMENDMENT_APPLIED", { n: A.n, approval: file, plan: newPlan, requirements: r.pins.requirements, carried, skipped: carried.skipped || [], from, successor: succ.file, items: A.items });
    ctx.save();
    crashPoint("amend-after-applied");
  }
  const note = [`amendment A${A.n} applied`];
  const first = nextPlanStep(ctx);
  if (first) {
    ctx.setState({ stage: "implementing", status: "active", currentStep: first.id }, `amendment A${A.n} approved; new phases first`);
    return result("I4", "pass", { reasons: [...note, `${first.id} runs before the R step`], next: `cp start ${ctx.id} ${parsePlanPhases(planText(ctx)).find((p) => p.id === first.id)?.skill || "implement"} ${first.id}` });
  }
  return openAmendmentRepair(ctx);
}

// ---------------------------------------------------------------- legacy checkpoint carry (0.3.1)

/**
 * An amendment applied by 0.3.0 over checkpoints from 0.2.x skipped them only because their requirements/phase hash was not
 * recorded, and left the run at the first phase (it rebuilds every phase and never opens the R step). Returns
 * `{ applied, steps }` while that carry has not been reconciled, else null. Pure: nextHint uses it to name cp resume.
 */
export function legacyCarryPending(ctx) {
  const r = ctx.run;
  const A = r.amendment;
  if (!A || A.status !== "repair-pending" || r.stage !== "implementing" || r.repair || ctx.openAttempt()) return null;
  const evs = ctx.events();
  const applied = evs.findLast((e) => e.type === "AMENDMENT_APPLIED" && e.n === A.n);
  if (!applied || applied.plan !== r.pins.plan) return null;
  if (evs.some((e) => e.type === "RECONCILED" && e.what === "legacy checkpoint carry" && e.approval === applied.approval)) return null;
  const steps = (applied.skipped || []).map((x) => /^(P\d+) has no recorded (?:requirements|phase) hash/.exec(x)?.[1]).filter((id) => {
    const cp = id && checkpointRecord(ctx, id);
    return cp && cp.planHash !== r.pins.plan && !(cp.carried || []).some((c) => c.planHash === r.pins.plan) && (!cp.requirementsHash || !cp.phaseHash);
  });
  return steps.length ? { applied, steps } : null;
}

/**
 * `cp resume`: re-run the (0.3.1) checkpoint carry for such an amendment against its recorded approval, then route the run: the
 * first phase still unfinished, or the amendment's R step. Idempotent: the RECONCILED event closes it, and carryCheckpoints never
 * carries a checkpoint to the same plan twice.
 */
export function reconcileLegacyCarry(ctx) {
  const pending = legacyCarryPending(ctx);
  if (!pending) return null;
  const A = ctx.run.amendment;
  const decl = readDeclaration(ctx, A.n).decl;
  const carried = carryCheckpoints(ctx, A.basePlan, pending.applied.approval, { alsoCarry: decl?.affectedPhases || [], fromRequirements: A.baseRequirements, reconciled: true });
  ctx.event("RECONCILED", { what: "legacy checkpoint carry", amendment: A.n, approval: pending.applied.approval, carried, skipped: carried.skipped });
  const reasons = [
    carried.length ? `checkpoints carried forward (hashes recovered from the saved plans and the event log): ${carried.join(", ")}` : "no checkpoint could be carried forward",
    ...carried.skipped,
  ];
  const first = nextPlanStep(ctx);
  if (first) {
    ctx.setState({ stage: "implementing", status: "active", currentStep: first.id }, `amendment A${A.n} legacy checkpoint carry reconciled; ${first.id} runs before the R step`);
    return result("resume", "pass", { reasons, next: `cp start ${ctx.id} ${parsePlanPhases(planText(ctx)).find((p) => p.id === first.id)?.skill || "implement"} ${first.id}` });
  }
  const out = openAmendmentRepair(ctx);
  return { ...out, gate: "resume", reasons: [...reasons, ...out.reasons] };
}

/** Exposed for cp status. */
export function amendmentSummary(ctx) {
  const A = ctx.run.amendment;
  return A ? { n: A.n, status: A.status, items: A.items, returnTo: A.returnTo ?? null } : null;
}
