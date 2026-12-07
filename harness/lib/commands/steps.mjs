// cp start / cp gate <skill> / cp checkpoint / cp approve.
import { existsSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { CpError, reject, readText, readJson, fileHash, atomicWrite, nowIso, crashPoint, revisionHash, listFiles, sha256Hex } from "../util.mjs";
import { assertEnabled, newRepairBudgets } from "../state.mjs";
import { validateHandoff, validatePlan, validateLedger, validatePrdText } from "../validators.mjs";
import { parseReview, parsePlanPhases, parseProgress, appendProgressSha, planRevisionHash, phaseRevisionHash, parseTicket, parseFrontmatter } from "../markdown.mjs";
import * as G from "../git.mjs";
import {
  result, loadProfile, revisionOf, planText, currentPlanHash, worktreePath, codeTree, mirror,
  classifyScope, planSteps, nextPlanStep, routeRepair, uiQaAcs, onlyContextSince, checkpointRecord, PROFILE_PATH,
} from "./common.mjs";
import { gateBaseline, frozenPrdChange, pairRevision, unfrozenApproval, prdChangeInPair, prdApprovalState, routeTicket, routeShape, routePrd, handoffGateAndFreeze, discoveryHandoffErrors, shapingStep, prdApproved, prdStartMode, prdSnapshot, prdChangePending, notesEditedSinceD2, recordGapQuestion, reconcileFreeze, needsRetire, roadmapForTicket, PRD_PATH, ROADMAP_PATH } from "./discovery.mjs";
import { routeImplReview, routeQa } from "./pr.mjs";
import { onLightRoute, fallBackToFull, lightPlanFallback, lightApprovalFacts, freezeLightApproval } from "./light.mjs";
import { tddGate, tddRecord } from "./tdd.mjs";
import { feedbackRepairOf, feedbackHandoffErrors, applyOutcomes } from "../feedback.mjs";
import { legacyCarryPending, routeAmendPlan, startAmendment, maybeStartAmendment, openAmendmentRepair, pendingPlanHash, amendmentFacts, staleAmendment, rejectAmendment, applyAmendment, pendingAmendmentApproval, amendmentToDrafting, amendRel, clearAmendmentFor } from "./amend.mjs";
import { routeRoadmap, roadmapStartDetails, roadmapEditedSinceApproval, roadmapDrift, frozenHandoff } from "./sequencing.mjs";
import { latestSelection, openBlockingQuestions } from "./discovery.mjs";
import { researchRoute, researchStartDetails, researchHandoffErrors, routeResearch, researchStale, researchQuestions, latestResearchApproval, setAsideResearch, researchVsPlan, researchOutOfScope } from "./research.mjs";
import { parseRoadmap, sliceDependencies } from "../roadmap.mjs";
import { onboardStartCheck, onboardStartDetails, onboardHandoffErrors, techStackHandoffErrors, bootstrapperHandoffErrors, routeOnboard, routeTechStack, routeBootstrap, STEP_ALIASES, ONBOARD_STEPS } from "./onboard.mjs";

/** Step catalogue: which stages each skill may start in (§6). */
export const STEPS = {
  ticket: { skill: "cp-ticket", stages: ["shaping", "requirements"], m1: true },
  plan: { skill: "cp-plan", stages: ["planning"], m1: true },
  "plan-review": { skill: "cp-plan-review", stages: ["plan-review"], m1: true },
  implement: { skill: "cp-implement", stages: ["implementing"], m1: true },
  tdd: { skill: "cp-tdd", stages: ["implementing"], m1: true },
  "impl-review": { skill: "cp-impl-review", stages: ["pr-checks"], m1: true },
  qa: { skill: "cp-qa", stages: ["pr-checks"], m1: true },
  shape: { skill: "cp-shape", stages: ["baseline", "shaping"], m1: true, row: "S07" },
  prd: { skill: "cp-prd", stages: ["baseline", "requirements"], m1: true, row: "S08" },
  roadmap: { skill: "cp-roadmap", stages: ["sequencing", "requirements", "requirements-approval"], m1: true, row: "S09" },
  research: { skill: "cp-research", stages: ["research", "planning"], m1: true, row: "S10" },
  onboard: { skill: "cp-onboard", stages: ["entry"], m1: true, row: "S12" },
  "tech-stack-selector": { skill: "cp-tech-stack-selector", stages: ["entry"], m1: true, row: "S12" },
  bootstrapper: { skill: "cp-bootstrapper", stages: ["entry"], m1: true, row: "S12" },
};

export function ticketEditedSinceApproval(ctx) {
  const tp = join(ctx.dir, "requirements", "ticket.md");
  return ctx.run.pins.requirements && existsSync(tp) && fileHash(tp) !== ctx.run.pins.requirements;
}
/** AS-02, §7.1: The approval covers the PRD and ticket pair, so a PRD edited after the freeze voids it exactly as a ticket edit does. */
export function prdEditedSinceApproval(ctx) {
  const pp = join(ctx.root, PRD_PATH);
  if (!ctx.run.pins.requirements) return false;
  if (ctx.run.pins.prd && existsSync(pp) && fileHash(pp) !== ctx.run.pins.prd) return true;
  // The delta frozen with the pair is part of it.
  const frozen = frozenPrdChange(ctx);
  const pc = join(ctx.dir, "discovery", "prd-change.md");
  return Boolean(frozen && (!existsSync(pc) || fileHash(pc) !== frozen.sha256));
}

function attemptNumber(ctx, stepKey) {
  const re = new RegExp(`-${stepKey}-a\\d+$`);
  return ctx.events().filter((e) => e.type === "ATTEMPT_STARTED" && e.kind === "skill" && re.test(e.attempt)).length + 1;
}

// ---------------------------------------------------------------- cp start

export function cmdStart(ctx, step, stepArg, opts = {}) {
  assertEnabled(ctx.root, ctx.id);
  step = STEP_ALIASES[step] || step;
  const def = STEPS[step];
  if (!def) throw new CpError("usage", "usage", `unknown step "${step}"; one of ${Object.keys(STEPS).join(", ")}`);
  if (!def.m1) throw reject("not-in-m1", `${def.skill} is not enabled in this runner; it rejects the step`);
  const r = ctx.run;
  if (ctx.openAttempt()) throw reject("attempt-open", `attempt ${r.attempt.id} is unfinished; run cp gate ${ctx.id} ${r.attempt.skill ? r.attempt.skill.replace(/^cp-/, "") : ""} or cp resume ${ctx.id}`);
  if (!def.stages.includes(r.stage)) {
    throw reject("out-of-order", `${def.skill} cannot start in stage ${r.stage} (allowed: ${def.stages.join(", ")})`, { next: nextHint(ctx) });
  }
  // cp-roadmap runs in sequencing. Before the freeze it may also run once to re-pin a roadmap that changed after the slice was selected
  // (another change closed and moved a status): the exact hashes in the ticket and the approval would otherwise never match again.
  const roadmapResync = step === "roadmap" && r.stage !== "sequencing";
  if (roadmapResync && !(latestSelection(ctx.events()) && roadmapDrift(ctx))) {
    throw reject("out-of-order", `cp-roadmap starts in stage sequencing (the run is in ${r.stage}); before the freeze it re-pins the roadmap only when ${ROADMAP_PATH} no longer matches the revision pinned at D3, which it does`, { next: nextHint(ctx) });
  }
  // cp-prd has its own start rules (baseline PRD, or a change revision after prd-change-required); they decide the run status check too.
  const prdMode = step === "prd" ? prdStartMode(ctx).mode : null;
  const prChecksParallel = r.stage === "pr-checks" && r.status === "waiting" && ["impl-review", "qa"].includes(step);
  // cp-shape may start while the baseline waits for a PRD that does not exist yet.
  const shapeAtBaseline = step === "shape" && r.stage === "baseline" && r.status === "waiting" && r.blocker?.code === "prd-missing";
  // At the baseline only an idea can be shaped. A ticket or spec with no PRD goes to cp-prd.
  if (step === "shape" && r.stage === "baseline" && r.source.kind !== "idea") {
    throw reject("out-of-order", `cp-shape at the baseline is only for an idea source; this run's source is ${r.source.kind}:${r.source.ref}. cp start ${ctx.id} prd builds ${PRD_PATH} from the repository docs and a gap questionnaire (or write it by hand with status reviewed or locked, then cp gate ${ctx.id} baseline)`, { next: `cp start ${ctx.id} prd` });
  }
  if (step === "shape" && r.stage === "baseline" && prdApproved(ctx)) {
    throw reject("out-of-order", `an approved PRD exists at ${PRD_PATH}; run cp gate ${ctx.id} baseline first`, { next: `cp gate ${ctx.id} baseline` });
  }
  // A resync runs only when the run is active, or waiting for the approval or a dependency. It never clears another blocker.
  if (roadmapResync && !(r.status === "active" || (r.status === "waiting" && ["approval-pending", "dependency-unmet"].includes(r.blocker?.code)))) {
    throw reject("not-active", `run is ${r.status}${r.blocker ? ` (${r.blocker.code}: ${r.blocker.detail})` : ""}; a roadmap resync does not clear another blocker; clear it with: ${r.blocker?.clearedBy || "cp resume"}`);
  }
  // The onboarding steps run in a blocked entry (onboarding-required) as well as an active one.
  const onboardStep = ONBOARD_STEPS.includes(step);
  const entryOnboarding = onboardStep && r.status === "blocked" && r.blocker?.code === "onboarding-required";
  if (onboardStep) onboardStartCheck(ctx, step, (code, msg, extra) => reject(code, msg, extra));
  if (r.status !== "active" && !prChecksParallel && !shapeAtBaseline && step !== "prd" && !roadmapResync && !entryOnboarding) {
    throw reject("not-active", `run is ${r.status}${r.blocker ? ` (${r.blocker.code}: ${r.blocker.detail})` : ""}; clear it with: ${r.blocker?.clearedBy || "cp resume"}`);
  }
  // The product-gap route is enforced, not advisory. While shaping says cp-shape is next, cp-ticket cannot start.
  if (step === "ticket" && r.stage === "shaping" && shapingStep(ctx) === "shape") {
    throw reject("out-of-order", `cp-shape is the next step in shaping (a product gap was routed back, or the idea is not shaped yet); cp start ${ctx.id} shape`, { next: `cp start ${ctx.id} shape` });
  }
  // While a PRD change is pending (cp-ticket stopped, or the pair was rejected after a revision) the ticket waits for cp-prd.
  if (step === "ticket" && prdChangePending(ctx) && !notesEditedSinceD2(ctx)) {
    throw reject("out-of-order", `a PRD change is pending: cp start ${ctx.id} prd (cp-prd revises from the pinned PRD); the ticket follows after`, { next: `cp start ${ctx.id} prd` });
  }
  // Nothing to shape means no attempt: a ticket or spec run in shaping can start cp-shape only when a gap or a re-shape was routed back.
  if (step === "shape" && r.stage === "shaping" && r.source.kind !== "idea" && shapingStep(ctx) !== "shape") {
    throw reject("out-of-order", `nothing to shape: this run's source is ${r.source.kind} and no product gap or re-shape was routed back; cp start ${ctx.id} ticket`, { next: `cp start ${ctx.id} ticket` });
  }
  let stepKey = step, mode = null, intent = def.skill;
  // cp-research runs in stage research (after an approved proposal), or directly from planning by the operator.
  const researchDirect = step === "research" && r.stage === "planning";
  if (onLightRoute(ctx) && step === "research") throw reject("out-of-order", "research is part of the full route; have cp-plan report the need for research first");
  if (step === "research" && !researchDirect && researchRoute(ctx) === "approved") {
    const extra = researchOutOfScope(ctx);
    if (extra.length) throw reject("research-scope-changed", `${extra.join(", ")} ${extra.length > 1 ? "are" : "is"} open for cp-research but the research approval does not cover ${extra.length > 1 ? "them" : "it"}`, { next: `cp approve ${ctx.id} research --reject --approver "<name>" (then a direct cp start ${ctx.id} research, or cp-plan proposes again and a human approves the new set)` });
  }
  if (step === "plan-review" || step === "implement" || step === "tdd") {
    const off = researchVsPlan(ctx);
    if (off) throw reject("stale-research", off, { next: `cp start ${ctx.id} research` });
  }
  if (step === "plan") {
    const am = r.amendment;
    if (opts.amend) {
      if (!am || am.status !== "drafting") throw reject("no-amendment", "no amendment is being drafted; an amendment starts when feedback items are deferred (cp revise, cp-implement, cp-impl-review)", { next: nextHint(ctx) });
      let open = [];
      try { open = openBlockingQuestions(ctx); } catch { open = []; }
      if (open.length) throw reject("question-open", `answer ${open[0].id} first: the amendment is drafted from the product answer`, { next: `cp answer ${ctx.id} ${open[0].id} --answer "…" --by "<name>"` });
    } else if (am) {
      throw reject("amendment-pending", `amendment A${am.n} for ${am.items.join(", ")} is open: cp start ${ctx.id} plan --amend (or decline the items: cp revise ${ctx.id} --drop … --by "<name>" --reason "…")`, { next: `cp start ${ctx.id} plan --amend` });
    }
  } else if (opts.amend) throw new CpError("usage", "usage", "--amend belongs to cp start <id> plan");
  if (step === "plan") {
    const stale = researchStale(ctx);
    if (stale) throw reject("stale-research", `${stale}; the plan must cite the research hash the gate pinned`, { next: `cp start ${ctx.id} research` });
  }
  if (step === "plan" && onLightRoute(ctx) && ticketEditedSinceApproval(ctx)) return fallBackToFull(ctx, "the requirements changed after the light-route snapshot was prepared");
  if (step === "plan" && ticketEditedSinceApproval(ctx)) {
    throw reject("stale-requirements", "requirements/ticket.md changed after approval; approve the new revision first (AS-06)", { next: `cp approve ${ctx.id} requirements` });
  }
  if (step === "plan" && prdEditedSinceApproval(ctx)) {
    throw reject("stale-requirements", `${PRD_PATH} changed after the requirements approval (the approval covers the ticket and PRD pair); approve the new pair first (AS-02, AS-06)`, { next: `cp approve ${ctx.id} requirements` });
  }
  if (step === "plan" && roadmapEditedSinceApproval(ctx)) {
    throw reject("stale-requirements", `${ROADMAP_PATH} changed after the requirements approval (the approval covers the roadmap revision it pins, §7.1)`, { next: `restore ${ROADMAP_PATH} to the pinned revision ${String(ctx.run.pins.roadmap).slice(7, 19)}, or let cp-plan stop with roadmap-change so that cp-roadmap revises it and a new pair is approved` });
  }
  if (step === "implement" || step === "tdd") {
    if (r.repair) {
      if (stepArg && stepArg !== r.repair.step) throw reject("out-of-order", `a ${r.repair.kind} repair (${r.repair.step}) is pending; ${stepArg} cannot start`);
      if (step !== "implement") throw reject("wrong-skill", "repairs run through cp-implement");
      stepKey = r.repair.step;
      mode = r.repair.mode;
    } else {
      const next = nextPlanStep(ctx);
      if (!next) throw reject("out-of-order", "every plan step already has a checkpoint");
      if (stepArg && stepArg !== next.id) throw reject("out-of-order", `${stepArg} cannot start: the first unfinished step is ${next.id} (AS-08)`);
      const phase = parsePlanPhases(planText(ctx)).find((p) => p.id === next.id);
      if (phase?.skill && phase.skill !== step) throw reject("wrong-skill", `${next.id} declares Skill: ${phase.skill}, not ${step}`);
      stepKey = next.id;
      mode = existsSync(join(ctx.dir, "handoffs")) && readdirSync(join(ctx.dir, "handoffs")).some((f) => f.startsWith(`${next.id}-a`)) ? "resume" : "initial";
    }
    intent = `${def.skill} ${stepKey}`;
  } else if (stepArg) {
    throw new CpError("usage", "usage", `${step} takes no step argument`);
  }
  if (step === "impl-review" || step === "qa") {
    if (!r.pr.headSha) throw reject("out-of-order", "no published PR head yet");
  }
  const n = attemptNumber(ctx, stepKey);
  ctx.run.currentStep = stepKey;
  const details = { stepKey };
  if (step === "plan" && opts.amend) details.amend = { n: r.amendment.n };
  if (step === "implement" || step === "tdd") {
    const wtp = worktreePath(ctx);
    const last = r.worktree.lastCheckpoint || r.repository.baseSha;
    const wh = G.headSha(wtp);
    if (!onlyContextSince(ctx, last, wh)) throw reject("worktree-moved", `worktree HEAD ${wh.slice(0, 7)} is not the last checkpoint ${last.slice(0, 7)} plus context-only commits`);
    details.parent = wh;
  }
  if (step === "impl-review" || step === "qa") details.headSha = r.pr.headSha;
  if (step === "prd") { details.mode = prdMode; details.prdBefore = prdSnapshot(ctx, prdMode); }
  if (onboardStep) Object.assign(details, onboardStartDetails(ctx, step));
  if (step === "research") Object.assign(details, researchStartDetails(ctx, researchDirect ? "direct" : researchRoute(ctx)));
  if (step === "roadmap") {
    const rd = roadmapStartDetails(ctx);
    if (rd.blocked) throw new CpError("block", rd.blocked.code, rd.blocked.detail, { next: rd.blocked.clearedBy });
    Object.assign(details, rd);
  }
  ctx.beginAttempt({ id: `${step}-${stepKey}-a${n}`, kind: "skill", intent, step: stepKey, skill: def.skill, number: n, mode, handoffRepairs: 0, details });
  if (researchDirect) {
    ctx.event("RESEARCH_STARTED", { attempt: ctx.run.attempt.id, route: "direct", questions: details.questions });
    ctx.setState({ stage: "research", status: "active", currentStep: "research" }, "research started by the operator (direct invocation)");
  }
  const where = step === "implement" || step === "tdd" || step === "plan" ? ` in the worktree ${r.worktree.path}` : "";
  return result("start", "pass", {
    reasons: [`attempt ${ctx.run.attempt.id} recorded`],
    next: `run ${def.skill}${mode ? ` (mode ${mode})` : ""}${opts.amend ? ` in amend mode (A${r.amendment.n}: edits plan.md, writes ${amendRel(r.amendment.n, "json")}, .md and, when ACs change, .requirements.md)` : ""} for ${stepKey}${where}; it writes handoffs/${stepKey}-a${n}.json; then cp gate ${ctx.id} ${step}`,
  });
}

function lastSkill(ctx, skill) {
  const a = ctx.run.attempt;
  return Boolean(a && a.kind === "skill" && a.finishedAt && a.skill === skill);
}

function lastShape(ctx) {
  const a = ctx.run.attempt;
  return Boolean(a && a.kind === "skill" && a.finishedAt && a.skill === "cp-shape");
}

/**
 * The `cp start` that the implementing stage accepts next (it must never be one cp start refuses): the open repair's R step
 * through cp-implement, else the first unfinished phase with the skill it declares. An amendment applied by 0.3.0 over legacy
 * checkpoints is first reconciled by cp resume (reconcileLegacyCarry).
 */
function implementingHint(ctx) {
  const r = ctx.run;
  if (r.stage !== "implementing") return null;
  if (r.repair) return `cp start ${ctx.id} implement ${r.repair.step}`;
  try {
    if (legacyCarryPending(ctx)) return `cp resume ${ctx.id}   (carries forward the checkpoints an older runner recorded without hashes, then names the next step)`;
    const next = nextPlanStep(ctx);
    if (!next) return `cp resume ${ctx.id}`;
    return `cp start ${ctx.id} ${parsePlanPhases(planText(ctx)).find((p) => p.id === next.id)?.skill || "implement"} ${next.id}`;
  } catch {
    return `cp start ${ctx.id} implement`; // plan.md is unreadable: cp start reports why
  }
}

export function nextHint(ctx) {
  const r = ctx.run;
  const map = {
    sequencing: `cp start ${ctx.id} roadmap`,
    baseline: lastShape(ctx) ? `cp start ${ctx.id} shape` : lastSkill(ctx, "cp-prd") ? `cp start ${ctx.id} prd` : `cp gate ${ctx.id} baseline`, shaping: `cp start ${ctx.id} ${shapingStep(ctx)}`, requirements: prdChangePending(ctx) ? `cp start ${ctx.id} prd` : `cp start ${ctx.id} ticket`,
    "requirements-approval": `cp approve ${ctx.id} requirements`, entry: `cp gate ${ctx.id} entry`, planning: `cp start ${ctx.id} plan${r.amendment ? " --amend" : ""}`, research: `cp start ${ctx.id} research`,
    "plan-review": `cp start ${ctx.id} plan-review`, "plan-approval": `cp approve ${ctx.id} ${r.amendment ? "amendment" : onLightRoute(ctx) ? "light-plan" : "plan"}`, implementing: implementingHint(ctx),
    verifying: `cp verify ${ctx.id}`, publishing: `cp publish ${ctx.id}`, "pr-checks": `cp ci / cp start impl-review / cp ready ${ctx.id}   (feedback on the PR: cp revise ${ctx.id})`,
    "ready-for-human-approval": `a human reviews and merges the PR, then cp close; feedback instead: cp revise ${ctx.id} --by "<name>" --reason "…"`, closed: "—",
  };
  if (r.attempt && !r.attempt.finishedAt) return `finish attempt ${r.attempt.id}: cp gate ${ctx.id} ${(r.attempt.skill || r.attempt.kind).replace(/^cp-/, "")} or cp resume ${ctx.id}`;
  if (r.status === "waiting" || r.status === "blocked") return r.blocker.clearedBy;
  return map[r.stage] || "cp status";
}

// ---------------------------------------------------------------- cp gate <skill>

const REQUIRED_INPUTS = {
  ticket: () => [],
  shape: () => [],
  prd: () => [],
  roadmap: () => [],
  research: () => [],
  onboard: () => [],
  "tech-stack-selector": () => [],
  bootstrapper: () => [],
  plan: (ctx) => [`${ctx.handoffDirName()}/requirements.md`],
  "plan-review": () => ["plan.md"],
  implement: () => ["plan.md"],
  tdd: () => ["plan.md"],
  "impl-review": (ctx) => ["plan.md", `${ctx.handoffDirName()}/requirements.md`],
  qa: (ctx) => ["plan.md", `${ctx.handoffDirName()}/requirements.md`],
};

function pinnedMap(ctx) {
  const p = ctx.run.pins, hd = ctx.handoffDirName(), m = {};
  if (p.requirements) m[`${hd}/requirements.md`] = p.requirements;
  if (p.prd) { m[`${hd}/prd.md`] = p.prd; m[PRD_PATH] = p.prd; }
  if (p.roadmap) m[`${hd}/roadmap.md`] = p.roadmap;
  if (p.plan) m["plan.md"] = pendingPlanHash(ctx);
  return m;
}

const MAX_HANDOFF_REPAIRS = 2;

/** Snapshot repair inputs and outputs independently of the invalid handoff's claims. */
function repairBaseline(ctx, file, errorsFile, wt) {
  const excluded = new Set([file, errorsFile, "run.json", "events.jsonl", "change.md"]);
  // A validated implementation handoff can be gated again after a scope approval.
  const paths = [...listFiles(ctx.dir).filter((p) => !excluded.has(p) && !p.startsWith("approvals/") && !p.startsWith("evidence/checkpoints/")), PRD_PATH, ROADMAP_PATH, PROFILE_PATH];
  const artifacts = Object.fromEntries(paths.map((p) => {
    const abs = ctx.abs(p);
    return [p, existsSync(abs) ? sha256Hex(readFileSync(abs)) : null];
  }));
  let tree = null;
  if (wt) {
    G.git(wt, ["add", "-A"]);
    tree = G.git(wt, ["write-tree"]);
    G.unstageAll(wt);
  }
  return { artifacts, tree };
}

export function cmdGateSkill(ctx, step) {
  assertEnabled(ctx.root, ctx.id);
  step = STEP_ALIASES[step] || step;
  const def = STEPS[step];
  if (!def) throw new CpError("usage", "usage", `unknown gate "${step}"`);
  if (!def.m1) throw reject("not-in-m1", `${def.skill} is not enabled in this runner`);
  const a = ctx.openAttempt();
  if (!a) throw reject("no-attempt", `no open attempt; start one with cp start ${ctx.id} ${step}`);
  if (a.kind === "checkpoint" && (step === "implement" || step === "tdd")) throw reject("attempt-open", `checkpoint for ${a.step} is unfinished; run cp resume ${ctx.id}`);
  if (a.kind !== "skill" || a.skill !== def.skill) throw reject("wrong-attempt", `the open attempt is ${a.id}, not ${def.skill}`);
  const file = `handoffs/${a.step}-a${a.number}.json`;
  const errorsFile = file.replace(/\.json$/, ".errors.json");
  if (!existsSync(join(ctx.dir, file))) throw reject("no-handoff", `${file} not written yet; the skill writes it when it stops`);
  let h;
  try {
    h = readJson(join(ctx.dir, file));
  } catch (e) {
    h = null;
  }
  const isImpl = step === "implement" || step === "tdd";
  const wt = isImpl ? worktreePath(ctx) : null;
  let actualDiff;
  if (isImpl && h && h.status === "completed") {
    actualDiff = G.stagedChanges(wt, a.details.parent).map((c) => c.path);
    G.unstageAll(wt);
  }
  const errors = h ? validateHandoff(h, {
    run: ctx.run, attempt: a, expectedSkill: def.skill,
    ledgerIds: new Set(ctx.ledger().questions.map((q) => q.id)),
    revisionOf: (p) => revisionOf(ctx, p), pinned: pinnedMap(ctx),
    requiredInputs: REQUIRED_INPUTS[step](ctx), actualDiff,
  }) : [`${file} is not valid JSON`];

  const fbRepair = isImpl && h ? feedbackRepairOf(ctx, a) : null;
  if (h && !errors.length && fbRepair && h.status === "completed") errors.push(...feedbackHandoffErrors(ctx, h, fbRepair, actualDiff));
  if (h && !errors.length && step === "research") errors.push(...researchHandoffErrors(ctx, h));
  if (h && !errors.length && step === "onboard") errors.push(...onboardHandoffErrors(ctx, h));
  if (h && !errors.length && step === "tech-stack-selector") errors.push(...techStackHandoffErrors(ctx, h));
  if (h && !errors.length && step === "bootstrapper") errors.push(...bootstrapperHandoffErrors(ctx, h));
  if (h && !errors.length && (step === "ticket" || step === "shape" || step === "prd" || step === "roadmap")) errors.push(...discoveryHandoffErrors(ctx, step, h));

  if (a.repairBaseline) {
    // The repair pass may modify only the handoff file.
    const now = repairBaseline(ctx, file, errorsFile, wt);
    const paths = new Set([...Object.keys(a.repairBaseline.artifacts), ...Object.keys(now.artifacts)]);
    const touched = [...paths].filter((p) => now.artifacts[p] !== a.repairBaseline.artifacts[p]);
    if (a.repairBaseline.tree && now.tree !== a.repairBaseline.tree) touched.push("(worktree)");
    if (touched.length) errors.push(`the repair pass changed files other than the handoff: ${touched.join(", ")}`);
  }

  if (errors.length) {
    ctx.event("HANDOFF_INVALID", { attempt: a.id, file, errors, repairPass: a.handoffRepairs });
    atomicWrite(join(ctx.dir, errorsFile), JSON.stringify({ file, errors, at: nowIso() }, null, 2) + "\n");
    if (a.handoffRepairs < MAX_HANDOFF_REPAIRS) {
      a.repairBaseline ??= repairBaseline(ctx, file, errorsFile, wt);
      a.handoffRepairs += 1;
      ctx.save();
      return result("handoff", "return", { code: "handoff-invalid", reasons: errors, next: `repair pass ${a.handoffRepairs}/${MAX_HANDOFF_REPAIRS}: fix only ${file} (errors in ${errorsFile}), then cp gate ${ctx.id} ${step}` });
    }
    ctx.finishAttempt("handoff-invalid");
    ctx.block("handoff-invalid", `handoff for ${a.id} is invalid after ${MAX_HANDOFF_REPAIRS} repair passes`, `inspect ${errorsFile}; restart with cp resume ${ctx.id} --clear and a new attempt`, errors.map((e) => ({ error: e })));
    return result("handoff", "block", { code: "handoff-invalid", reasons: errors });
  }
  ctx.event("HANDOFF_VALIDATED", { attempt: a.id, file, sha256: fileHash(join(ctx.dir, file)), status: h.status });
  ctx.run.skillHashes[h.skill] = h.skillHash;
  for (const u of h.untrustedInstructions) ctx.event("UNTRUSTED_INSTRUCTION_LOGGED", { attempt: a.id, source: u.source, text: u.text });
  // No save here: a later reject must leave run.json unchanged; routing persists skillHashes.
  const href = { path: file, sha256: fileHash(join(ctx.dir, file)) };
  switch (step) {
    case "ticket": ctx.finishAttempt(h.status); return routeTicket(ctx, h);
    case "shape": ctx.finishAttempt(h.status); return routeShape(ctx, h);
    case "prd": ctx.finishAttempt(h.status); return routePrd(ctx, h);
    case "roadmap": ctx.finishAttempt(h.status); return routeRoadmap(ctx, h);
    case "research": ctx.finishAttempt(h.status); return routeResearch(ctx, h);
    case "onboard": ctx.finishAttempt(h.status); return routeOnboard(ctx, h);
    case "tech-stack-selector": ctx.finishAttempt(h.status); return routeTechStack(ctx, h);
    case "bootstrapper": ctx.finishAttempt(h.status); return routeBootstrap(ctx, h);
    case "plan": return routePlan(ctx, h);
    case "plan-review": return routePlanReview(ctx, h);
    case "implement": case "tdd": return checkpoint(ctx, h, href);
    case "impl-review": return routeImplReview(ctx, h);
    case "qa": return routeQa(ctx, h);
  }
}

// ---------------------------------------------------------------- plan (I2)

function routePlan(ctx, h) {
  if (ctx.run.attempt?.details?.amend) return routeAmendPlan(ctx, h);
  const light = onLightRoute(ctx);
  if (light && (h.status !== "completed" || ctx.ledger().questions.some((q) => q.blocking && q.status === "open"))) {
    ctx.finishAttempt(h.status);
    return fallBackToFull(ctx, h.blockers[0]?.detail || "planning identified unresolved work that requires the full route");
  }
  if (h.status === "needs-input" && h.proposal === "research") {
    ctx.finishAttempt("research-proposed");
    ctx.wait("research-proposed", `cp-plan proposes research for ${h.questions.join(", ") || "recorded questions"}`, `cp approve ${ctx.id} research --approver "<name>" (or --reject to decline)`, "approver");
    return result("I2", "wait", { code: "research-proposed", next: ctx.run.blocker.clearedBy });
  }
  if (h.status !== "completed") {
    ctx.finishAttempt(h.status);
    const b = h.blockers[0] || { code: "needs-input", detail: "plan needs input" };
    if (b.code === "product-decision" || b.code === "roadmap-change") return returnToDiscovery(ctx, b.code === "product-decision" ? "shaping" : "sequencing", b.detail);
    if (h.status === "needs-input") {
      ctx.wait("question-open", b.detail, `cp answer ${ctx.id} <Q-id> …, then cp start ${ctx.id} plan`, "approver");
      return result("I2", "wait", { code: "question-open" });
    }
    ctx.block(b.code, b.detail);
    return result("I2", "block", { code: b.code, reasons: [b.detail] });
  }
  if (light && ticketEditedSinceApproval(ctx)) {
    ctx.finishAttempt("stale-requirements");
    return fallBackToFull(ctx, "the requirements changed after the light-route snapshot was prepared");
  }
  if (ticketEditedSinceApproval(ctx)) {
    throw reject("stale-requirements", "requirements/ticket.md changed after approval; the plan gate refuses the stale requirements hash until a new approval exists (AS-06)", { next: `cp approve ${ctx.id} requirements` });
  }
  if (prdEditedSinceApproval(ctx)) {
    throw reject("stale-requirements", `${PRD_PATH} changed after the requirements approval; the plan gate refuses the stale PRD hash until a new approval of the pair exists (AS-02)`, { next: `cp approve ${ctx.id} requirements` });
  }
  if (roadmapEditedSinceApproval(ctx)) {
    throw reject("stale-requirements", `${ROADMAP_PATH} changed after the requirements approval; the plan gate refuses the stale roadmap hash (§7.1)`, { next: `restore ${ROADMAP_PATH} to the pinned revision, or let cp-plan stop with roadmap-change` });
  }
  const staleRes = researchStale(ctx);
  if (staleRes) throw reject("stale-research", `${staleRes}; the plan gate refuses a plan that cites it until cp-research has run again`, { next: `cp start ${ctx.id} research` });
  const hd = ctx.handoffDirName();
  // The frozen roadmap copy is part of the approved snapshot, like requirements.md.
  if (ctx.run.pins.roadmap && existsSync(join(ctx.dir, hd, "roadmap.md")) && fileHash(join(ctx.dir, hd, "roadmap.md")) !== ctx.run.pins.roadmap) {
    ctx.finishAttempt("snapshot-tampered");
    ctx.block("snapshot-tampered", `${hd}/roadmap.md no longer matches the frozen hash`);
    return result("I2", "block", { code: "snapshot-tampered" });
  }
  if (fileHash(join(ctx.dir, hd, "requirements.md")) !== ctx.run.pins.requirements) {
    ctx.finishAttempt("snapshot-tampered");
    ctx.block("snapshot-tampered", `${hd}/requirements.md no longer matches the frozen hash`);
    return result("I2", "block", { code: "snapshot-tampered" });
  }
  const profile = loadProfile(ctx).profile;
  const acs = parseTicket(readText(join(ctx.dir, hd, "requirements.md"))).acs;
  const research = existsSync(join(ctx.dir, "research.md")) ? fileHash(join(ctx.dir, "research.md")) : null;
  const hj = frozenHandoff(ctx);
  const v = validatePlan(planText(ctx), { requirementsHash: ctx.run.pins.requirements, baseSha: ctx.run.repository.baseSha, researchHash: research, acs, profile, roadmapHash: ctx.run.pins.roadmap || null, milestone: hj?.milestone ?? null, slice: hj?.slice ?? null });
  ctx.finishAttempt(v.errors.length ? "plan-invalid" : "completed");
  if (v.errors.length) {
    ctx.event("GUARD_RESULT", { gate: "I2", result: "return", reasons: v.errors, qaStates: v.qaStates });
    return result("I2", "return", { code: "plan-invalid", reasons: v.errors, qaStates: v.qaStates, next: `cp start ${ctx.id} plan` });
  }
  if (light) {
    const fallback = lightPlanFallback(v);
    if (fallback) return fallBackToFull(ctx, fallback);
  }
  ctx.run.pins.plan = v.hash;
  ctx.run.pins.planReview = null;
  ctx.event("GUARD_RESULT", { gate: "I2", result: "pass", plan: v.hash, qaStates: v.qaStates });
  if (light) {
    ctx.event("LIGHT_ROUTE", { status: "plan-proposed", plan: v.hash });
    ctx.setState({ stage: "plan-approval" }, "light-route plan passes I2");
    ctx.wait("approval-pending", "the light route, requirements, scope and verification await one human decision", `cp approve ${ctx.id} light-plan --approver "<name>" or add --reject for the full route`, "approver");
    return result("I2", "pass", { evidence: [{ path: "plan.md", sha256: v.hash }], qaStates: v.qaStates, next: ctx.run.blocker.clearedBy });
  }
  ctx.setState({ stage: "plan-review", status: "active" }, "plan passes I2");
  return result("I2", "pass", { evidence: [{ path: "plan.md", sha256: v.hash }], qaStates: v.qaStates, next: `cp start ${ctx.id} plan-review   (fresh session)` });
}

export function returnToDiscovery(ctx, stage, why) {
  if (onLightRoute(ctx)) return fallBackToFull(ctx, why);
  // An invalid ledger cannot take the gap. Block with ledger-invalid before anything is invalidated or moved.
  if (stage === "shaping" || stage === "sequencing") {
    let lerr;
    try { lerr = validateLedger(ctx.ledger()); } catch (e) { lerr = [e.message]; }
    if (lerr.length) {
      ctx.block("ledger-invalid", `discovery/questions.json invalid, so the ${stage === "shaping" ? "product gap" : "roadmap change"} could not be recorded as a question: ${lerr.join("; ")}`, `repair discovery/questions.json by hand, then cp resume ${ctx.id} --clear and cp start ${ctx.id} plan again`);
      return result("I2", "block", { code: "ledger-invalid", reasons: lerr });
    }
  }
  ctx.run.pins.plan = null;
  ctx.run.pins.planReview = null;
  ctx.run.repair = null;
  clearAmendmentFor(ctx, "AMENDMENT_REFUSED", { why: `return to ${stage}: ${why}` });
  // §6.1: The frozen snapshot, plan, approvals, reviews and evidence stay on disk as history and stop
  // satisfying gates (every gate binds to a pin or a plan hash). A later freeze goes to handoff-r<k>/ because
  // handoffRevision is never reset. The gap becomes a blocking ledger question if none is open (§6 "Recorded question").
  const gapQuestion = recordGapQuestion(ctx, why, stage === "sequencing" ? "roadmap" : "product");
  // §6.1: A return to sequencing cancels the slice selection until cp-roadmap selects again.
  if (stage === "sequencing") ctx.event("GUARD_RESULT", { gate: "D3", result: "return", code: "roadmap-change", reasons: [why], from: "planning" });
  ctx.event("INVALIDATED", { what: ["requirements-approval", "snapshot", "plan", "plan-approval", "reviews", "evidence"], why, keptAsHistory: ctx.handoffDirName(), nextFreeze: `handoff-r${ctx.run.handoffRevision + 1}`, ...(gapQuestion ? { question: gapQuestion } : {}) });
  ctx.setState({ stage, status: "active", currentStep: null }, why);
  return result("I2", "return", { code: "return-to-discovery", reasons: [why], next: stage === "shaping" ? `cp start ${ctx.id} shape   (open blocking question${gapQuestion ? ` ${gapQuestion}` : ""}; the next freeze is handoff-r${ctx.run.handoffRevision + 1}/)` : `cp start ${ctx.id} roadmap   (open blocking question${gapQuestion ? ` ${gapQuestion}` : ""}; cp-roadmap revises the roadmap and selects the slice; the next freeze is handoff-r${ctx.run.handoffRevision + 1}/${needsRetire(ctx) ? `; the old worktree is retired first: cp retire ${ctx.id}` : ""})` });
}

// ---------------------------------------------------------------- plan review (I3)

function routePlanReview(ctx, h) {
  if (h.status !== "completed") {
    ctx.finishAttempt(h.status);
    ctx.block(h.blockers[0]?.code || "review-blocked", h.blockers[0]?.detail || "plan review did not complete");
    return result("I3", "block", { code: ctx.run.blocker.code });
  }
  const out = h.outputs.find((o) => /^reviews\/plan-review-r\d+\.md$/.test(o.path));
  if (!out) throw reject("no-report", "the handoff lists no reviews/plan-review-r<k>.md output");
  const rep = parseReview(readText(join(ctx.dir, out.path)), "plan");
  const cur = currentPlanHash(ctx);
  const amending = ctx.run.amendment?.status === "proposed" ? ctx.run.amendment : null;
  const want = pendingPlanHash(ctx);
  if (cur !== want) {
    ctx.finishAttempt("plan-changed");
    if (amending) {
      amendmentToDrafting(ctx, "plan.md changed after the amendment gate");
      return result("I3", "return", { code: "plan-changed", next: `cp start ${ctx.id} plan --amend` });
    }
    ctx.run.pins.plan = null;
    ctx.event("INVALIDATED", { what: ["plan-pin"], why: "plan.md changed after the plan gate" });
    ctx.setState({ stage: "planning", status: "active" }, "plan changed after the plan gate");
    return result("I3", "return", { code: "plan-changed", next: `cp start ${ctx.id} plan` });
  }
  const reviewed = rep.header["plan sha256"];
  if (rep.errors.length) throw reject("report-invalid", `plan review report does not parse: ${rep.errors.join("; ")}`);
  if (reviewed !== want) throw reject("stale-review", `report reviews plan ${reviewed || "(no Plan sha256 header)"}, current plan is ${want} (§5 I3)`);
  ctx.finishAttempt("completed");
  const subject = amending ? "amendment" : "plan";
  if (amending) amending.proposed.review = { path: out.path, sha256: fileHash(join(ctx.dir, out.path)) };
  else ctx.run.pins.planReview = fileHash(join(ctx.dir, out.path));
  ctx.event("GUARD_RESULT", { gate: "I3", result: "pass", report: out.path, blocking: rep.blocking.map((f) => f.id), ...(amending ? { amendment: amending.n } : {}) });
  ctx.setState({ stage: "plan-approval" }, "report on the current hash");
  const next = rep.blocking.length
    ? `blocking findings ${rep.blocking.map((f) => f.id).join(", ")}: cp approve ${ctx.id} ${subject} --reject --approver "<name>" and revise`
    : `cp approve ${ctx.id} ${subject} --approver "<name>"`;
  ctx.wait("approval-pending", amending ? `the reviewed amendment A${amending.n} awaits a human approver` : "the reviewed plan awaits a human approver", next, "approver");
  return result("I3", "pass", { evidence: [{ path: out.path, sha256: amending ? amending.proposed.review.sha256 : ctx.run.pins.planReview }], next });
}

// ---------------------------------------------------------------- checkpoint (I5, §7.2)

export function checkpoint(ctx, h, href) {
  const a = ctx.run.attempt;
  const step = a.step;
  if (h.status !== "completed") {
    ctx.finishAttempt(h.status);
    const b = h.blockers[0] || { code: "needs-input", detail: "implementation needs input" };
    if (b.code === "needs-replan") {
      ctx.run.pins.plan = null;
      ctx.run.pins.planReview = null;
      // The repair ends here. Its budget stays spent until approval of a revised plan (§6.1).
      const repair = ctx.run.repair;
      ctx.run.repair = null;
      clearAmendmentFor(ctx, "AMENDMENT_REFUSED", { why: `needs-replan: ${b.detail}` });
      ctx.event("INVALIDATED", { what: ["plan-approval", "reviews", "qa", "ci"], why: b.detail, ...(repair ? { repairClosed: repair.step } : {}) });
      ctx.setState({ stage: "planning", status: "active" }, "repair needs a different plan");
      return result("I5", "return", { code: "needs-replan", next: `cp start ${ctx.id} plan` });
    }
    ctx.block(b.code, b.detail);
    return result("I5", "block", { code: b.code, reasons: [b.detail] });
  }
  // §6.1: a feedback repair whose items are all deferred or out-of-scope has nothing to commit. Deferred items open a plan
  // amendment (D-10 phase 2); the items stay readiness gaps until a human drops them or the amendment is approved and verified.
  const fb = feedbackRepairOf(ctx, a);
  if (fb && !(h.feedbackOutcomes || []).some((o) => o.outcome === "fixed")) {
    const applied = applyOutcomes(ctx, h, fb, { step: a.step });
    ctx.finishAttempt("all-deferred");
    // D-10 phase 2: deferred items open a plan amendment (cp start <id> plan --amend). Nothing is invalidated. Items that are only
    // out-of-scope (no deferred one) keep the full route below.
    if (applied.some((x) => x.status === "deferred")) {
      ctx.run.repair = null;
      const am = startAmendment(ctx, { returnTo: "pr-checks", gate: "I5", why: `every feedback item of revision ${fb.revision} is deferred or out of scope`, evidence: [{ path: `feedback/rev-${fb.revision}.json` }] });
      if (am) return am;
    }
    ctx.run.pins.plan = null;
    ctx.run.pins.planReview = null;
    ctx.run.repair = null;
    clearAmendmentFor(ctx, "AMENDMENT_REFUSED", { why: "feedback needs a different plan" });
    ctx.event("INVALIDATED", { what: ["plan-approval", "reviews", "qa", "ci"], why: `every feedback item of revision ${fb.revision} is deferred or out of scope`, repairClosed: fb.step });
    ctx.setState({ stage: "planning", status: "active" }, "feedback needs a different plan");
    return result("I5", "return", { code: "needs-replan", reasons: applied.map((x) => `${x.id}: ${x.status}`), next: `cp start ${ctx.id} plan   (or cp revise ${ctx.id} --drop ${applied.map((x) => x.id).join(",")} --by "<name>" --reason "…" to decline the items)` });
  }
  const wt = worktreePath(ctx);
  const parent = a.details.parent;
  if (G.headSha(wt) !== parent) {
    ctx.finishAttempt("skill-committed");
    ctx.block("skill-committed", `worktree HEAD moved from ${parent.slice(0, 7)}; skills must not commit (§1)`);
    return result("I5", "block", { code: "skill-committed" });
  }
  const profile = loadProfile(ctx).profile;
  const text = planText(ctx);
  if (planRevisionHash(text) !== ctx.run.pins.plan) {
    ctx.finishAttempt("plan-changed");
    ctx.block("plan-changed", "plan.md text changed after approval; only Progress rows may change during implementation");
    return result("I5", "block", { code: "plan-changed" });
  }
  const changes = G.stagedChanges(wt, parent);
  const scope = classifyScope(ctx, profile, changes, text);
  ctx.event("GUARD_RESULT", { gate: "scope", result: scope.result, classified: scope.classified });
  // A prohibited path blocks first; the red and green gate answers before a scope wait.
  let runnerGreen = null;
  let tddReplay;
  if (a.skill === "cp-tdd" && /^P\d+$/.test(step) && scope.result !== "block") {
    let tg;
    try { tg = tddGate(ctx, h, { profile, planText: text, changes, tree: G.git(wt, ["write-tree"]), wt, parent }); } catch (e) { tg = { errors: [`the red and green evidence could not be checked: ${e.message}`] }; }
    if (tg.errors.length) {
      G.unstageAll(wt);
      ctx.finishAttempt("tdd-evidence-invalid");
      ctx.event("GUARD_RESULT", { gate: "I5", result: "return", code: "tdd-evidence-invalid", reasons: tg.errors });
      return result("I5", "return", { code: "tdd-evidence-invalid", reasons: tg.errors, next: `cp start ${ctx.id} tdd ${step}  (resume mode; the evidence is recorded by cp-tdd's red and green commands)` });
    }
    runnerGreen = tg.runnerGreen;
    tddReplay = tg.replay;
  }
  if (scope.result !== "pass") {
    G.unstageAll(wt);
    const bad = scope.classified.filter((c) => c.cls !== "allowed");
    if (scope.result === "block") {
      ctx.finishAttempt("scope-prohibited");
      ctx.block("scope-prohibited", `prohibited paths changed: ${bad.filter((c) => c.cls === "prohibited").map((c) => c.path).join(", ")}`, "revert the prohibited changes and restart the step (cp resume --clear), or replan", bad);
      return result("scope", "block", { code: "scope-prohibited", reasons: bad.map((c) => `${c.path}: ${c.cls} (${c.why})`) });
    }
    ctx.wait("scope-extension-required", `paths need a scope extension: ${bad.map((c) => c.path).join(", ")}`, `cp approve ${ctx.id} scope-extension --scope "<globs>" --approver "<name>", then cp checkpoint ${ctx.id}; or replan`, "approver", bad);
    return result("scope", "wait", { code: "scope-extension-required", reasons: bad.map((c) => `${c.path}: ${c.cls}`) });
  }
  const isPlanStep = /^P\d+$/.test(step);
  if (isPlanStep) {
    const s = planSteps(ctx).find((x) => x.id === step);
    const pending = s.rows.filter((r) => r.kind === "automated" && !r.done);
    if (pending.length) {
      G.unstageAll(wt);
      ctx.finishAttempt("rows-unflipped");
      return result("I5", "return", { code: "rows-unflipped", reasons: pending.map((r) => `${r.id} ${r.title} is not flipped`), next: `cp start ${ctx.id} ${parsePlanPhases(text).find((p) => p.id === step)?.skill || "implement"} ${step}  (resume mode)` });
    }
  }
  // Commit: intent first (§8.1), then mirror and commit with the CP-Step trailer.
  const skillAttempt = { ...a, repairBaseline: null };
  ctx.finishAttempt("handoff-valid");
  ctx.beginAttempt({ id: `checkpoint-${step}-${a.number}`, kind: "checkpoint", intent: `checkpoint commit ${step}`, step, details: { parent, handoff: href, changedFiles: changes.map((c) => c.path), scope: scope.classified, skillAttempt, ...(a.skill === "cp-tdd" ? { tdd: { ...tddRecord(ctx, h), ...(tddReplay ? { replay: tddReplay } : {}) }, runnerGreen } : {}) } }, "COMMIT_INTENDED");
  mirror(ctx, profile);
  G.git(wt, ["add", "-A"]);
  const phaseName = isPlanStep ? (parsePlanPhases(text).find((p) => p.id === step)?.name || step) : `${ctx.run.repair?.mode || "repair"}`;
  const sha = G.commit(wt, `cp(${ctx.id}): ${step} ${phaseName}\n\nCP-Step: ${ctx.id}/${step}\n`);
  crashPoint("after-checkpoint-commit");
  return finalizeCheckpoint(ctx, { step, parent, sha, adopted: false });
}

/** Evidence, Progress SHA, then state (§8.1). Shared by checkpoint and resume adoption (AS-04). */
export function finalizeCheckpoint(ctx, { step, parent, sha, adopted }) {
  const a = ctx.run.attempt;
  const wt = worktreePath(ctx);
  ctx.event("COMMIT_COMPLETED", { kind: "checkpoint", step, sha, parent, adopted });
  const planPath = join(ctx.dir, "plan.md");
  const isPlanStep = /^P\d+$/.test(step);
  if (isPlanStep) atomicWrite(planPath, appendProgressSha(readText(planPath), Number(step.slice(1)), sha));
  const changed = G.git(wt, ["diff", "--name-only", parent, sha]).split("\n").filter((p) => p && !p.startsWith(`context/changes/${ctx.id}/`));
  ctx.writeJson(`evidence/checkpoints/${step}.json`, {
    schemaVersion: 1, changeId: ctx.id, step, commitSha: sha, parentSha: parent, planHash: ctx.run.pins.plan, ...(ctx.run.pins.requirements ? { requirementsHash: ctx.run.pins.requirements } : {}), ...(isPlanStep ? { phaseHash: phaseRevisionHash(readText(planPath), step) } : {}),
    codeTreeHash: G.codeTreeHash(wt, sha, ctx.id), changedFiles: changed, scope: { result: "pass", classified: a?.details?.scope || [] },
    handoff: a?.details?.handoff || null, ...(a?.details?.tdd ? { tdd: a.details.tdd, runnerGreen: a.details.runnerGreen ?? null } : {}), adopted, at: nowIso(),
  }, "evidence-checkpoint");
  ctx.run.worktree.lastCheckpoint = sha;
  ctx.finishAttempt(adopted ? "adopted" : "committed");
  if (!isPlanStep) {
    const fb = feedbackRepairOf(ctx, { step });
    if (fb && a?.details?.handoff?.path) applyOutcomes(ctx, readJson(join(ctx.dir, a.details.handoff.path)), fb, { step, commit: sha });
    ctx.run.repair = null;
    // D-10 phase 2: a repair that left some items deferred opens the amendment right after its checkpoint. The fixed code is already
    // committed; one verify, publish and review then covers it together with the amended rule's fix.
    const am = maybeStartAmendment(ctx, "verifying", `repair ${step} checkpointed`);
    if (am) return am;
    ctx.setState({ stage: "verifying", status: "active", currentStep: null }, `repair ${step} checkpointed`);
    return result("I5", "pass", { evidence: [{ commit: sha }], next: `cp verify ${ctx.id}` });
  }
  const next = nextPlanStep(ctx);
  if (!next && ctx.run.amendment?.status === "repair-pending") return openAmendmentRepair(ctx);
  if (next) {
    ctx.setState({ stage: "implementing", status: "active", currentStep: next.id }, `${step} checkpoint passed, steps remain`);
    return result("I5", "pass", { evidence: [{ commit: sha }], next: `cp start ${ctx.id} ${parsePlanPhases(planText(ctx)).find((p) => p.id === next.id)?.skill || "implement"} ${next.id}` });
  }
  ctx.setState({ stage: "verifying", status: "active", currentStep: null }, "last step checkpoint passed");
  return result("I5", "pass", { evidence: [{ commit: sha }], next: `cp verify ${ctx.id}` });
}

/** cp checkpoint: re-run the I5 gate for the open implementation attempt (e.g. after a scope extension). */
export function cmdCheckpoint(ctx) {
  const a = ctx.openAttempt("skill");
  if (!a || !["cp-implement", "cp-tdd"].includes(a.skill)) throw reject("no-attempt", "no open implementation attempt to checkpoint");
  if (ctx.run.status === "waiting" && ctx.run.blocker?.code === "scope-extension-required") {
    throw reject("waiting", `still waiting: ${ctx.run.blocker.clearedBy}`);
  }
  return cmdGateSkill(ctx, a.skill.replace(/^cp-/, ""));
}

// ---------------------------------------------------------------- cp approve

/** The exact revisions one requirements approval covers (§7.1, AS-02): ticket, PRD, the pinned roadmap, and the PRD delta in the pair. */
export function requirementsRefs(ctx) {
  const refs = [{ path: "requirements/ticket.md", sha256: revisionOf(ctx, "requirements/ticket.md") }];
  refs.push({ path: PRD_PATH, sha256: fileHash(join(ctx.root, PRD_PATH)) });
  const fm = parseTicket(readText(join(ctx.dir, "requirements", "ticket.md"))).frontmatter || {};
  if (fm.roadmap_revision && existsSync(join(ctx.root, ROADMAP_PATH))) refs.push({ path: ROADMAP_PATH, sha256: roadmapForTicket(ctx).hash });
  if (prdChangeInPair(ctx) || frozenPrdChange(ctx)) refs.push({ path: "discovery/prd-change.md", sha256: revisionOf(ctx, "discovery/prd-change.md") });
  return refs;
}

/** Refresh repair allowances when the human accepts a different plan revision (§6.1). */
export function acceptPlanBudgets(ctx, approval) {
  const r = ctx.run;
  const from = r.lastApprovedPlan;
  if (from && from !== r.pins.plan) {
    const previous = r.budgets;
    r.budgets = newRepairBudgets();
    ctx.event("BUDGET_RESET", { approval, previous, budgets: r.budgets });
  }
  r.lastApprovedPlan = r.pins.plan;
  return from;
}

const isPlanApproval = (e) => e.type === "APPROVAL_RECORDED" && ["plan", "light-plan", "amendment"].includes(e.subject) && e.decision === "approved";

/**
 * The plan bytes a checkpoint was made under, found by its `planHash` (0.3.1). Sources, each accepted only when its
 * planRevisionHash equals `cp.planHash`: an amendment's base plan (`amendments/A<n>.base-plan.md`), the plan.md mirrored into the
 * checkpoint commit, and `plan-history/*.md`. Returns `{ text, source }` or null.
 */
function planTextAt(ctx, cp) {
  const tries = [];
  const amDir = join(ctx.dir, "amendments");
  if (existsSync(amDir)) for (const f of readdirSync(amDir).filter((x) => /^A\d+\.base-plan\.md$/.test(x)).sort()) tries.push([`amendments/${f}`, () => readText(join(amDir, f))]);
  if (cp.commitSha) tries.push([`${cp.commitSha.slice(0, 7)}:context/changes/${ctx.id}/plan.md`, () => G.git(ctx.root, ["show", `${cp.commitSha}:context/changes/${ctx.id}/plan.md`], { allowFail: true, raw: true })]);
  const hist = join(ctx.dir, "plan-history");
  if (existsSync(hist)) for (const f of readdirSync(hist).filter((x) => x.endsWith(".md")).sort()) tries.push([`plan-history/${f}`, () => readText(join(hist, f))]);
  for (const [source, get] of tries) {
    let text = null;
    try { text = get(); } catch { text = null; }
    if (text && planRevisionHash(text) === cp.planHash) return { text, source };
  }
  return null;
}

/**
 * The requirements snapshot in force when a checkpoint without `requirementsHash` (0.2.x) was made, from the event log: the last
 * FROZEN before the checkpoint's COMMIT_COMPLETED (or, without that event, the approval that produced `cp.planHash`), with no
 * snapshot invalidation in between. Returns `{ hash, source }` or null when the log does not show it.
 */
function requirementsAtCheckpoint(cp, evs) {
  let at = evs.findIndex((e) => e.type === "COMMIT_COMPLETED" && e.kind === "checkpoint" && e.sha === cp.commitSha);
  if (at < 0) {
    at = evs.findLastIndex((e) => isPlanApproval(e) && (e.refs || []).some((x) => x.path === "plan.md" && x.sha256 === cp.planHash));
    if (at < 0) return null;
    // A light-plan approval freezes the snapshot right after it is recorded.
    const light = evs.findIndex((e, i) => i > at && e.type === "FROZEN" && e.approval === evs[at].file);
    at = light >= 0 ? light + 1 : at + 1;
  }
  const f = evs.slice(0, at).findLastIndex((e) => e.type === "FROZEN" && e.requirements);
  if (f < 0) return null;
  if (evs.slice(f + 1, at).some((e) => e.type === "INVALIDATED" && (e.what || []).includes("snapshot"))) return null;
  return { hash: evs[f].requirements, source: `events.jsonl line ${f + 1} (FROZEN ${evs[f].dir || ""})`.replace(/ \)$/, ")") };
}

/**
 * §6.1: Approval of a new plan revision carries forward the checkpoints that were valid under the previous approved plan
 * and whose phase text is unchanged (checkpoint `phaseHash` equals the phase's hash in the new plan). A phase whose text
 * changed is re-implemented. `alsoCarry` lists phase IDs a plan amendment explicitly keeps although their text changed
 * (phase 2 hook). Returns the carried IDs; `.skipped` lists "P2 changed: re-implement" reasons.
 * Only within planning: a return to discovery (the snapshot was invalidated since the previous approval) carries nothing.
 *
 * A checkpoint made before 0.3.0 has only `planHash`. Its missing hashes are recovered from evidence, never assumed (0.3.1):
 * `requirementsHash` from the event log (requirementsAtCheckpoint, cross-checked with the plan's `requirements_sha256` when the
 * plan bytes are found), `phaseHash` from the plan bytes it was made under (planTextAt). Recovered hashes are written back onto
 * the record with `recovered` naming their sources, so the recovery runs once; CHECKPOINT_CARRIED names them too. Without
 * evidence, or under other requirements, the checkpoint is re-implemented as before.
 */
export function carryCheckpoints(ctx, from, approval, { alsoCarry = [], fromRequirements = null, reconciled = false } = {}) {
  const to = ctx.run.pins.plan;
  const carried = [];
  carried.skipped = [];
  if (!from || !to || from === to) return carried;
  const evs = ctx.events();
  const last = evs.findLastIndex(isPlanApproval);
  const prev = evs.slice(0, last).findLastIndex(isPlanApproval);
  if (prev >= 0 && evs.slice(prev + 1, last).some((e) => e.type === "INVALIDATED" && (e.what || []).includes("snapshot"))) return carried;
  const text = planText(ctx);
  for (const p of parseProgress(text).phases) {
    const cp = checkpointRecord(ctx, p.id);
    if (!cp || cp.planHash === to || (cp.carried || []).some((c) => c.planHash === to)) continue;
    if (cp.planHash !== from && !(cp.carried || []).some((c) => c.planHash === from)) continue;
    // The checkpoint was made (or last carried) under one requirements snapshot. It carries only under the same snapshot, or from
    // the snapshot an amendment just replaced (`fromRequirements`).
    const carriedUnder = [...(cp.carried || [])].reverse().find((c) => c.requirementsHash)?.requirementsHash;
    let madeUnder = carriedUnder || cp.requirementsHash || null;
    let phaseHash = cp.phaseHash || null;
    const recovered = {};
    let missing = null;
    if (!madeUnder || !phaseHash) {
      const old = planTextAt(ctx, cp);
      if (!madeUnder) {
        const ev = requirementsAtCheckpoint(cp, evs);
        const fm = old ? parseFrontmatter(old.text).data?.requirements_sha256 || null : null;
        if (ev && fm && ev.hash !== fm) missing = `the event log (${ev.hash.slice(7, 19)}) and its plan (${fm.slice(7, 19)}) disagree on the requirements it was made under`;
        else if (ev) {
          madeUnder = ev.hash;
          recovered.requirementsHash = fm ? `${ev.source}; agrees with ${old.source} requirements_sha256` : ev.source;
          cp.requirementsHash = madeUnder;
        }
      }
      if (!phaseHash && old) {
        phaseHash = phaseRevisionHash(old.text, p.id);
        if (phaseHash) { recovered.phaseHash = old.source; cp.phaseHash = phaseHash; }
      }
      if (Object.keys(recovered).length) {
        cp.recovered = { ...(cp.recovered || {}), ...recovered, approval, at: nowIso() };
        ctx.writeJson(`evidence/checkpoints/${p.id}.json`, cp, "evidence-checkpoint");
      }
    }
    if (!madeUnder || (madeUnder !== ctx.run.pins.requirements && madeUnder !== fromRequirements)) {
      carried.skipped.push(`${p.id} ${madeUnder ? "was made under other requirements" : `has no recorded requirements hash and ${missing || "the event log does not show the snapshot it was made under"}`}: re-implement`);
      continue;
    }
    if (!alsoCarry.includes(p.id) && (!phaseHash || phaseHash !== phaseRevisionHash(text, p.id))) {
      carried.skipped.push(`${p.id} ${phaseHash ? "changed" : `has no recorded phase hash and the plan it was made under (${String(cp.planHash).slice(7, 19)}) is not on disk`}: re-implement`);
      continue;
    }
    cp.carried = [...(cp.carried || []), { planHash: to, approval, requirementsHash: ctx.run.pins.requirements }];
    ctx.writeJson(`evidence/checkpoints/${p.id}.json`, cp, "evidence-checkpoint");
    ctx.event("CHECKPOINT_CARRIED", { step: p.id, fromPlan: from, toPlan: to, approval, ...(Object.keys(recovered).length ? { recovered } : {}), ...(reconciled ? { reconciled: true } : {}) });
    carried.push(p.id);
  }
  if (carried.skipped.length) ctx.event("CHECKPOINT_CARRY_SKIPPED", { fromPlan: from, toPlan: to, approval, reasons: carried.skipped, ...(reconciled ? { reconciled: true } : {}) });
  return carried;
}

/** After a plan approval: the first unfinished step, or verification when every step was carried forward. */
function startAfterPlanApproval(ctx, why, refs, carried) {
  const first = nextPlanStep(ctx);
  const note = [...(carried.length ? [`checkpoints carried forward: ${carried.join(", ")}`] : []), ...(carried.skipped || [])];
  if (!first) {
    ctx.setState({ stage: "verifying", status: "active", currentStep: null }, `${why}; every step checkpoint carried forward`);
    return result("I4", "pass", { evidence: refs, reasons: note, next: `cp verify ${ctx.id}` });
  }
  ctx.setState({ stage: "implementing", status: "active", currentStep: first.id }, why);
  return result("I4", "pass", { evidence: refs, reasons: note, next: `cp start ${ctx.id} ${parsePlanPhases(planText(ctx)).find((p) => p.id === first.id)?.skill || "implement"} ${first.id}` });
}

/**
 * Record a human decision (§4 approval record). Any human, or the agent relaying a human's reply in the conversation
 * (cp decide passes opts._relay; the record then carries source "cp decide" and the relay), D-2.
 */
export function cmdApprove(ctx, subject, opts) {
  const SUBJECTS = ["requirements", "prd", "plan", "light-plan", "research", "budget-override", "scope-extension", "amendment"];
  if (!SUBJECTS.includes(subject)) throw new CpError("usage", "usage", `cp approve <change-id> <${SUBJECTS.join("|")}> --approver "<name>" [--reject] [--note …]`);
  if (!opts.approver || opts.approver === true) throw new CpError("usage", "usage", "--approver <name> is required (free text, D-2)");
  const openA = ctx.openAttempt();
  if (openA && !(subject === "scope-extension" && openA.kind === "skill")) throw reject("attempt-open", `attempt ${ctx.run.attempt.id} is unfinished`);
  const decision = opts.reject ? "rejected" : "approved";
  const r = ctx.run;
  if (onLightRoute(ctx) && ["requirements", "plan"].includes(subject)) {
    throw reject("out-of-order", "the light route uses one combined light-plan approval after planning");
  }
  const refs = [];
  const extra = {};
  const ref = (rel, sha) => refs.push({ path: rel, sha256: sha ?? revisionOf(ctx, rel) });

  if (subject === "prd") {
    // The baseline approval of a PRD that cp-prd wrote. The record cites the exact PRD hash; D1 passes on it.
    if (r.stage !== "baseline" || r.blocker?.code !== "prd-not-approved") throw reject("out-of-order", `a PRD approval is accepted at the baseline while the PRD awaits approval (blocker prd-not-approved); run is in ${r.stage}${r.blocker ? ` (${r.blocker.code})` : ""}. After the baseline, the PRD is approved together with the ticket (cp approve ${ctx.id} requirements).`);
    if (!existsSync(join(ctx.root, PRD_PATH))) throw reject("no-prd", `${PRD_PATH} missing`);
    // The approver may accept a draft a human edited after the gate. The record cites the bytes approved and, when they differ,
    // the hash the gate accepted, and is marked edited.
    if (decision === "approved") {
      // The bytes approved must be a schema-conforming PRD (structure only: the version and history rules belong to the gate).
      const v = validatePrdText(readText(join(ctx.root, PRD_PATH)), { mode: "change", before: null, exists: (rel) => existsSync(join(ctx.root, rel)), foundationFiles: readdirSync(join(ctx.root, "context", "foundation")) });
      if (v.errors.length) {
        // A status other than draft is the one error a human fixes by hand: say so, and never point at a status edit that approves.
        const notDraft = v.frontmatter && v.frontmatter.status !== "draft";
        throw reject("prd-invalid", `${PRD_PATH} does not pass the PRD schema check, so it cannot be approved: ${v.errors.join("; ")}`, { next: notDraft && v.errors.length === 1 ? `a human sets status: draft in ${PRD_PATH}, then cp approve ${ctx.id} prd --approver "<name>" again (the approval is the record; the status line never approves)` : `cp start ${ctx.id} prd` });
      }
    }
    const st0 = prdApprovalState(ctx);
    if (st0.approved) throw reject("nothing-to-approve", `${PRD_PATH} is already approved (${st0.state}${st0.record ? `: ${st0.record}` : ""}); run cp gate ${ctx.id} baseline`, { next: `cp gate ${ctx.id} baseline` });
    const gated = [...ctx.events()].reverse().find((e) => e.type === "PRD_WRITTEN" && e.mode === "baseline");
    extra.edited = st0.state !== "awaiting";
    extra.gatedHash = gated?.prd?.sha256 ?? null;
    ref(PRD_PATH, fileHash(join(ctx.root, PRD_PATH)));
  } else if (subject === "requirements") {
    const ok = ["requirements-approval", "entry", "planning", "plan-review", "plan-approval"];
    if (!ok.includes(r.stage)) throw reject("out-of-order", `requirements approval is not accepted in stage ${r.stage}`);
    if (!existsSync(join(ctx.dir, "requirements", "ticket.md"))) throw reject("no-ticket", "requirements/ticket.md missing");
    if (r.stage !== "requirements-approval" && !ticketEditedSinceApproval(ctx) && !prdEditedSinceApproval(ctx)) throw reject("nothing-to-approve", "the ticket and the PRD match the frozen snapshot already");
    // §6.1: A return to discovery after a checkpoint or a publication needs the old worktree and branch retired before the next freeze.
    if (decision === "approved" && r.stage === "requirements-approval" && needsRetire(ctx)) {
      throw reject("retire-required", `a return to discovery came after implementation started (worktree ${r.worktree.path}${r.pr.number ? `, PR #${r.pr.number}` : ""}); retire the old worktree and branch before the next freeze: cp retire ${ctx.id} --reason "<why>"`, { next: `cp retire ${ctx.id} --reason "<why>"` });
    }
    if (opts["ticket-only"] && decision !== "rejected") throw new CpError("usage", "usage", "--ticket-only belongs to a rejection (cp approve <id> requirements --reject --ticket-only --note \"…\")");
    if (opts["ticket-only"] && (!opts.note || opts.note === true || !String(opts.note).trim())) throw new CpError("usage", "usage", '--ticket-only needs --note "<what is wrong with the ticket>": the note is what the next ticket attempt works from');
    if (opts["ticket-only"]) extra.ticketOnly = true;
    // §7.1, AS-02: The one requirements approval covers the ticket, the PRD, the roadmap the ticket pins and the PRD delta in the pair.
    refs.push(...requirementsRefs(ctx));
    const fm = parseTicket(readText(join(ctx.dir, "requirements", "ticket.md"))).frontmatter || {};
    // A human may override one roadmap blocking dependency; the record carries the ref and the reason.
    if (opts["override-dependency"]) {
      if (decision !== "approved") throw new CpError("usage", "usage", "--override-dependency belongs to an approval");
      if (!opts.note || opts.note === true || !String(opts.note).trim()) throw new CpError("usage", "usage", '--override-dependency needs --note "<why the dependency may be treated as met>"');
      const refsO = String(opts["override-dependency"]).split(",").map((x) => x.trim()).filter(Boolean);
      const rmSrc = fm.roadmap_revision ? roadmapForTicket(ctx) : null;
      const blocking = rmSrc && fm.slice ? sliceDependencies(parseRoadmap(rmSrc.text), fm.slice).filter((d) => d.kind === "blocks").map((d) => d.ref) : [];
      for (const x of refsO) if (!blocking.includes(x)) throw reject("not-a-roadmap-dependency", `${x} is not a blocking dependency of the slice in the pinned roadmap; only those are overridden this way`);
      extra.overrides = refsO.map((x) => ({ ref: x, note: String(opts.note) }));
    }
  } else if (subject === "light-plan") {
    if (!onLightRoute(ctx) || r.stage !== "plan-approval") throw reject("out-of-order", "the light route is only approved after its plan passes");
    if (r.amendment) throw reject("out-of-order", `amendment A${r.amendment.n} is open: its approval is cp approve ${ctx.id} amendment`);
    const facts = lightApprovalFacts(ctx);
    if (decision === "approved" && facts.stale) return returnStaleLightPlan(ctx, facts.stale);
    refs.push(...facts.refs.filter((r) => r.sha256));
  } else if (subject === "amendment") {
    if (r.stage !== "plan-approval" || r.amendment?.status !== "proposed") throw reject("out-of-order", `an amendment approval is accepted in stage plan-approval while a proposed amendment waits; the run is in ${r.stage}${r.amendment ? ` (amendment A${r.amendment.n} is ${r.amendment.status})` : ""}`);
    const f = amendmentFacts(ctx);
    if (f.stale) return staleAmendment(ctx, f.stale);
    if (decision === "approved" && f.review?.blocking.length) throw reject("blocking-findings", `blocking findings ${f.review.blocking.join(", ")} remain in ${f.review.path}; revise the amendment or approve with --reject`);
    refs.push(...f.refs);
    extra.amendment = `A${f.n}`;
    extra.items = f.items;
  } else if (subject === "plan") {
    if (r.amendment) throw reject("out-of-order", `amendment A${r.amendment.n} is open: its approval is cp approve ${ctx.id} amendment`);
    if (r.stage !== "plan-approval") throw reject("out-of-order", `plan approval is not accepted in stage ${r.stage} (AS-05)`);
    const cur = currentPlanHash(ctx);
    const reviewFile = latestPlanReview(ctx);
    const rep = reviewFile ? parseReview(readText(join(ctx.dir, reviewFile)), "plan") : null;
    const staleResearch = researchStale(ctx);
    if (staleResearch) {
      r.pins.plan = null;
      r.pins.planReview = null;
      ctx.event("INVALIDATED", { what: ["plan", "plan-review"], why: staleResearch });
      ctx.setState({ stage: "planning", status: "active" }, "research changed after the plan");
      return result("I4", "return", { code: "stale-research", reasons: [`${staleResearch}; the plan was written against other research`], next: `cp start ${ctx.id} research (then cp start ${ctx.id} plan)` });
    }
    if (cur !== r.pins.plan || !rep || rep.header["plan sha256"] !== cur || fileHash(join(ctx.dir, reviewFile)) !== r.pins.planReview) {
      // AS-07: the plan changed after review → refuse, return to planning for a new gate and review.
      r.pins.plan = null;
      r.pins.planReview = null;
      ctx.event("INVALIDATED", { what: ["plan-review"], why: "plan changed after review" });
      ctx.setState({ stage: "planning", status: "active" }, "plan changed after review");
      return result("I4", "return", { code: "unreviewed-plan", reasons: ["the current plan hash is not the reviewed hash; approval refused"], next: `cp start ${ctx.id} plan` });
    }
    if (decision === "approved" && rep.blocking.length) throw reject("blocking-findings", `blocking findings ${rep.blocking.map((f) => f.id).join(", ")} remain; revise the plan or approve with --reject`);
    ref("plan.md", cur);
    ref(reviewFile);
  } else if (subject === "research") {
    // A proposal is approved or declined in planning; research that is under way (stage research, no attempt open) can only be abandoned.
    const proposal = r.stage === "planning" && r.blocker?.code === "research-proposed";
    const abandon = r.stage === "research" && decision === "rejected";
    if (!proposal && !abandon) throw reject("out-of-order", r.stage === "research" ? "research is under way: finish it (cp start <id> research, cp gate <id> research) or abandon it with --reject" : "no research proposal is pending");
    const qs = researchQuestions(ctx).map((q) => q.id);
    if (decision === "approved" && !qs.length) throw reject("no-research-question", "the ledger holds no open question with owner cp-research: there is nothing to approve");
    extra.questions = qs;
    if (existsSync(join(ctx.dir, "plan.md"))) ref("plan.md");
    ref("discovery/questions.json");
  } else if (subject === "budget-override") {
    if (r.blocker?.code !== "budget-exhausted") throw reject("out-of-order", "no budget is exhausted");
    const counter = opts.counter, inc = Number(opts.increment);
    if (!Object.hasOwn(r.budgets, counter) || !Number.isSafeInteger(inc) || inc < 1 || !Number.isSafeInteger(r.budgets[counter].max + inc)) throw new CpError("usage", "usage", "--counter checkRepairs|reviewRepairs|qaRepairs|repairTotal --increment <positive integer> (D-3)");
    if (r.blocker.facts?.[0]?.counter !== counter) throw reject("wrong-counter", `the exhausted counter is ${r.blocker.facts?.[0]?.counter}`);
    Object.assign(extra, { counter, increment: inc });
  } else if (subject === "scope-extension") {
    if (r.blocker?.code !== "scope-extension-required") throw reject("out-of-order", "no scope extension is pending");
    const scope = opts.scope ? String(opts.scope).split(",").map((s) => s.trim()).filter(Boolean) : r.blocker.facts.map((f) => f.path);
    extra.scope = scope;
    ref("plan.md", r.pins.plan);
  }

  // §8 rule 2: An approval record that already cites these exact hashes and was never frozen is adopted, not repeated
  // (the freeze was interrupted: the destinations are reconciled against the recorded hashes).
  const pending = subject === "requirements" && decision === "approved" && r.stage === "requirements-approval" && !extra.overrides ? unfrozenApproval(ctx, refs) : null;
  if (pending) {
    ctx.event("RECONCILED", { what: "approval", adopted: pending.file });
    return handoffGateAndFreeze(ctx, pending, pending.file);
  }
  if (subject === "light-plan") {
    const reconciled = reconcileLightApproval(ctx);
    if (reconciled) return reconciled;
  }
  const pendingAmend = subject === "amendment" && decision === "approved" ? pendingAmendmentApproval(ctx, refs) : null;
  if (pendingAmend) {
    ctx.event("RECONCILED", { what: "amendment approval", adopted: pendingAmend.file });
    return applyAmendment(ctx, pendingAmend, pendingAmend.file);
  }
  const seq = ctx.approvals().length + 1;
  const file = `approvals/${String(seq).padStart(3, "0")}-${subject}.json`;
  const relay = opts._relay || null;
  const rec = { schemaVersion: 1, changeId: ctx.id, seq, subject, decision, approver: String(opts.approver), refs, note: opts.note ? String(opts.note) : null, at: nowIso(), source: relay ? "cp decide" : "cp approve", stage: r.stage, ...extra, ...(relay ? { relay } : {}) };
  ctx.writeJson(file, rec, "approval");
  ctx.event("APPROVAL_RECORDED", { file, subject, decision, approver: rec.approver, refs, sha256: fileHash(join(ctx.dir, file)), ...(extra.overrides ? { overrides: extra.overrides } : {}), ...(relay ? { relay } : {}) });

  if (subject === "prd") {
    if (decision === "rejected") {
      ctx.run.blocker.clearedBy = `cp start ${ctx.id} prd (revise the draft; the rejection note is in ${file}), or write ${PRD_PATH} by hand with status reviewed or locked`;
      ctx.save();
      return result("D1", "return", { code: "rejected", next: ctx.run.blocker.clearedBy });
    }
    return gateBaseline(ctx);
  }

  if (subject === "requirements") {
    if (decision === "rejected") {
      const ticketOnly = Boolean(extra.ticketOnly);
      if (r.stage === "requirements-approval") ctx.setState({ stage: "requirements", status: "active" }, "requirements rejected");
      // A rejected pair whose PRD half is a cp-prd revision goes back to cp-prd, from the pin before that revision.
      const pw = pairRevision(ctx);
      if (pw && r.stage === "requirements" && ticketOnly) {
        // The approver says only the ticket is wrong. The PRD revision and its delta stay as the pair's PRD half; cp-ticket revises the ticket
        // against them and the next approval covers the same PRD bytes. No cp-prd attempt is spent on a delta that nobody disputed.
        ctx.event("GUARD_RESULT", { gate: "D5", result: "return", code: "rejected", ticketOnly: true, reasons: ["the pair was rejected for the ticket only; the PRD revision and its delta stand"] });
        ctx.save();
        return result("D5", "return", { code: "rejected", reasons: ["ticket-only rejection: the PRD revision and its delta are kept"], next: `cp start ${ctx.id} ticket   (revise the ticket; the rejection note is in ${file}; one approval then covers the same PRD revision)` });
      }
      if (pw && r.stage === "requirements") {
        r.pins.prd = pw.from;
        // The rejected delta is invalidated: it is moved aside, so the next revision must write a new one.
        const pc = join(ctx.dir, "discovery", "prd-change.md");
        if (existsSync(pc)) renameSync(pc, join(ctx.dir, "discovery", `prd-change.rejected-${fileHash(pc).slice(7, 15)}.md`));
        ctx.event("GUARD_RESULT", { gate: "D4", result: "block", code: "prd-change-required", pairRejected: true, reasons: ["the pair was rejected; cp-prd revises again from the pinned PRD"] });
        ctx.save();
        return result("D5", "return", { code: "rejected", next: `cp start ${ctx.id} prd   (revise from the pre-change pin; the rejection note is in ${file})` });
      }
      return result("D5", "return", { code: "rejected", next: `cp start ${ctx.id} ticket` });
    }
    return handoffGateAndFreeze(ctx, rec, file);
  }
  if (subject === "light-plan") {
    crashPoint("light-after-approval-record");
    if (decision === "rejected") return fallBackToFull(ctx, "the operator declined the light route");
    return acceptLightPlan(ctx, file, refs);
  }
  if (subject === "amendment") {
    crashPoint("amend-after-approval-record");
    if (decision === "rejected") return rejectAmendment(ctx, file);
    return applyAmendment(ctx, rec, file);
  }
  if (subject === "plan") {
    if (decision === "rejected") {
      r.pins.plan = null;
      r.pins.planReview = null;
      ctx.setState({ stage: "planning", status: "active" }, "plan changes required");
      return result("I4", "return", { code: "changes-required", next: `cp start ${ctx.id} plan` });
    }
    const carried = carryCheckpoints(ctx, acceptPlanBudgets(ctx, file), file);
    return startAfterPlanApproval(ctx, "plan approved, no blocking finding", refs, carried);
  }
  if (subject === "research") {
    if (decision === "rejected") {
      const sa = setAsideResearch(ctx);
      if (sa.baselineBad) ctx.event("RESEARCH_BASELINE_BAD", { why: "the pinned copy is missing or altered" });
      ctx.setState({ stage: "planning", status: "active", currentStep: null }, r.stage === "research" ? "research abandoned" : "research declined");
      return result("I2a", "pass", { reasons: ["research declined; planning continues with the recorded questions (AS-18)", ...(sa.setAside ? [`the unpinned draft was set aside as ${sa.setAside}`] : []), ...(sa.restored ? ["the pinned research.md was restored"] : []), ...(sa.baselineBad ? ["the pinned copy (discovery/research-baseline.md) is missing or altered, so research.md could not be restored: run cp-research again"] : [])], next: `cp start ${ctx.id} plan` });
    }
    ctx.setState({ stage: "research", status: "active", currentStep: "research" }, "research approved");
    ctx.event("RESEARCH_APPROVED", { approval: file, questions: extra.questions });
    return result("I2a", "pass", { reasons: [`research approved for ${extra.questions.join(", ")}`], next: `cp start ${ctx.id} research   (cp-research writes research.md; then cp gate ${ctx.id} research)` });
  }
  if (subject === "budget-override") {
    if (decision === "rejected") return result("budget", "block", { next: `cp close ${ctx.id} --abandon` });
    const f = r.blocker.facts[0];
    r.budgets[extra.counter].max += extra.increment;
    ctx.event("BUDGET_EXTENDED", { counter: extra.counter, increment: extra.increment, max: r.budgets[extra.counter].max });
    ctx.save();
    return routeRepair(ctx, f.repairKind, f.reason, f.evidence || []);
  }
  if (subject === "scope-extension") {
    if (decision === "rejected") {
      ctx.block("scope-extension-rejected", "the scope extension was rejected", "revert the out-of-scope changes and restart the step, or replan");
      return result("scope", "block", { code: "scope-extension-rejected" });
    }
    ctx.setState({ status: "active" }, "scope extension approved");
    return result("scope", "pass", { next: `cp checkpoint ${ctx.id}` });
  }
}

export function returnStaleLightPlan(ctx, reason) {
  if (reason !== "the plan changed after planning") return fallBackToFull(ctx, reason);
  ctx.run.pins.plan = null;
  ctx.event("INVALIDATED", { what: ["plan"], why: reason });
  ctx.setState({ stage: "planning", status: "active", currentStep: null }, reason);
  return result("I4", "return", { code: "stale-light-plan", reasons: [reason], next: `cp start ${ctx.id} plan` });
}

export function reconcileLightApproval(ctx) {
  if (!onLightRoute(ctx) || ctx.run.stage !== "plan-approval") return null;
  const events = ctx.events();
  const proposal = events.findLastIndex((e) => e.type === "LIGHT_ROUTE" && e.status === "plan-proposed");
  const recorded = events.slice(proposal + 1).find((e) => e.type === "APPROVAL_RECORDED" && e.subject === "light-plan");
  if (!recorded) return null;
  const path = join(ctx.dir, recorded.file);
  if (!existsSync(path) || fileHash(path) !== recorded.sha256) throw reject("approval-tampered", `${recorded.file} does not match the recorded light-plan approval`);
  if (recorded.decision === "rejected") return fallBackToFull(ctx, "the operator declined the light route");
  const facts = lightApprovalFacts(ctx);
  if (facts.stale || JSON.stringify(facts.refs) !== JSON.stringify(recorded.refs)) {
    return fallBackToFull(ctx, facts.stale || "the recorded light-plan approval no longer matches the proposal");
  }
  ctx.event("RECONCILED", { what: "light-plan approval", adopted: recorded.file });
  return acceptLightPlan(ctx, recorded.file, facts.refs);
}

function acceptLightPlan(ctx, file, refs) {
  freezeLightApproval(ctx, file);
  const carried = carryCheckpoints(ctx, acceptPlanBudgets(ctx, file), file);
  return startAfterPlanApproval(ctx, "operator approved the light route, requirements and plan", refs, carried);
}

export function latestPlanReview(ctx) {
  const d = join(ctx.dir, "reviews");
  if (!existsSync(d)) return null;
  const files = readdirSync(d).filter((f) => /^plan-review-r\d+\.md$/.test(f)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
  return files.length ? `reviews/${files[files.length - 1]}` : null;
}
