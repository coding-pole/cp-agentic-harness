// cp next / cp advance / cp attempt: the conversational runner surface (architecture §7, contracts-v2 §4.10).
//
//   cp next <id>      read-only: the one action the run waits on (validated by schemas/action.schema.json).
//   cp advance <id>   runs every runner-owned step that is allowed now, then returns the action it stopped at, plus did[].
//   cp attempt <id> <step> [P<N>|R<n>]   a stage skill opens its own attempt (idempotent), so a skill works on its own.
//
// buildAction() maps the existing run state (stage, status, blocker, attempt, pending decision) to either an action
// or a runner-owned step. It reuses the logic of nextHint, but returns structure and never a command string.
import { existsSync, statSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { CpError, reject, sha7 } from "../util.mjs";
import { assertEnabled, RunCtx } from "../state.mjs";
import { parsePlanPhases } from "../markdown.mjs";
import { codeTree, loadProfile, nextPlanStep, planText, uiQaAcs, result, openBlockingQuestions, PROFILE_PATH } from "./common.mjs";
import { validateProfileText } from "../validators.mjs";
import { validate } from "../schema.mjs";
import { getTracker, loadProfileSettings } from "../tracker/index.mjs";
import { trackerDown } from "../tracker/exec.mjs";
import { refId } from "../refs.mjs";
import { gateIntake, isClosedRun, gateEntry, needsRetire, reopenIntake } from "./intake.mjs";
import { STEPS, cmdStart, cmdGateSkill, ticketEditedSinceApproval } from "./steps.mjs";
import { cmdVerify, cmdPublish, cmdCi, cmdReady, cmdQaEnv, acceptedReviewEvents, acceptedQaEvents } from "./pr.mjs";
import { cmdResume } from "./resume.mjs";
import { pendingDecision } from "./decision.mjs";
import { legacyCarryPending } from "./amend.mjs";
import { STEP_ALIASES, isTemplateProfile } from "./onboard.mjs";
import { retryPending, pendingSyncs, PENDING_SAY } from "../tracker/sync.mjs";

const MAX_ITERATIONS = 20;
const FRESH = new Set(["plan-review", "impl-review", "qa"]);

// ---------------------------------------------------------------- plain language

export const STAGE_TEXT = {
  intake: "checking that the ticket is ready", "requirements-approval": "waiting for the ticket to be confirmed as ready", entry: "preparing the work area",
  planning: "planning", research: "researching", "plan-review": "reviewing the plan", "plan-approval": "waiting for the plan to be approved",
  implementing: "implementing", verifying: "running the full check", publishing: "publishing the draft pull request",
  "pr-checks": "checking the pull request", "ready-for-human-approval": "ready for the human review", closed: "closed",
};

const SKILL_TEXT = {
  "cp-groom": "grooming the ticket", "cp-research": "researching the open questions", "cp-plan": "drafting the implementation plan",
  "cp-plan-review": "reviewing the plan", "cp-implement": "implementing the next step", "cp-tdd": "implementing the next step test first",
  "cp-impl-review": "reviewing the pull request", "cp-qa": "checking the interface in a browser", "cp-onboard": "setting up the repository profile",
  "cp-tech-stack-selector": "choosing the technology stack", "cp-bootstrapper": "scaffolding the repository",
};

const DECISION_TEXT = {
  requirements: "The ticket needs the user's confirmation that it is ready.",
  "doc-change": "A document above the ticket has to change. The user decides.",
  plan: "The reviewed plan needs the user's approval.",
  "light-plan": "The small-change plan needs the user's approval.",
  research: "The user decides whether the proposed research should run.",
  "scope-extension": "The work touched files outside the approved plan. The user decides whether to allow it.",
  "budget-override": "A repair budget is used up. The user decides whether to allow one more attempt.",
  amendment: "A plan amendment needs the user's approval.",
  publish: "The first push needs the user's authorization.",
  question: "A question needs the user's answer before the work can continue.",
  "manual-qa": "A manual check needs the user's result.",
};

const OPERATOR_TEXT = {
  "onboarding-required": "This repository has not been set up for the harness yet. Setting it up writes the repository profile, so the user decides first.",
  "dependency-unmet": "Another change this one depends on is not done yet. It has to finish first.",
  "retire-required": "The change went back to an earlier stage after implementation had started. The old work area has to be retired before it continues.",
  "ci-not-passing": "A required CI check was skipped or cancelled. It has to be run again outside this conversation.",
  "qa-env-unavailable": "The app for the browser check did not start. The environment has to be fixed first.",
  "qa-env-busy": "Something else already answers on the browser check's address. It has to be stopped first.",
  "browser-unavailable": "The browser tool for the check is not available. It has to be made available first.",
  "publish-declined": "The user declined the first push, so the change stays local. When the user wants it published, the run can be resumed and asked again.",
  "approval-pending": "An approval is pending, but the runner cannot show it yet.",
  "base-synced": "The base branch is merged into the pull request's branch. The full check runs next.",
  "up-to-date": "The pull request already contains everything on the base branch.",
  "base-conflict-protected": "The base branch conflicts with the pull request in files no step may change. A person has to resolve them.",
  "conflict-markers": "Some conflicts with the base branch are not resolved yet.",
  "worktree-moved": "The work area holds a commit the harness did not make.",
  "evidence-missing": "Some evidence for the pull request is still missing.",
  "advance-limit": "The runner stopped after many steps in a row without reaching a stop point.",
  stalled: "The runner could not move this change forward on its own.",
  "plan-not-approvable": "The plan cannot be approved in its current state.",
  "tracker-auth": "Log in to the ticket tracker in your terminal, then tell me to continue.",
};

/** Make runner text safe for the user: no command syntax, no flags, no file-style command lines. */
export function plain(s) {
  return String(s ?? "")
    .replace(/`[^`]*`/g, "")
    .replace(/\b(?:node|cp)\s+[\w.\/-]+(?:\s+[\w<>.\/=:-]+)*/g, "")
    .replace(/--+/g, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([.,;:])/g, "$1")
    .trim();
}

const humanCode = (code) => String(code || "unknown").replace(/-/g, " ");

// ---------------------------------------------------------------- state helpers

/** A signature of everything an advance step can change. Unchanged after a runner step means the loop is stuck. */
function signature(ctx) {
  const r = ctx.run, a = r.attempt;
  return JSON.stringify([r.stage, r.status, r.blocker?.code ?? null, a?.id ?? null, a?.finishedAt ?? null, a?.handoffRepairs ?? null, r.pr.headSha, r.pr.number, r.currentStep, r.repair?.step ?? null]);
}

function lastSkillFinished(ctx, skill) {
  const a = ctx.run.attempt;
  return Boolean(a && a.kind === "skill" && a.finishedAt && a.skill === skill);
}

const stepOfSkill = (skill) => skill.replace(/^cp-/, "");

function ciPassed(ctx, head) {
  const p = ctx.abs(`evidence/ci-${sha7(head)}.json`);
  if (!existsSync(p)) return false;
  try { const rec = JSON.parse(readFileSync(p, "utf8")); return rec.headSha === head && rec.result === "passed"; } catch { return false; }
}

/** True while the QA app the runner started for this head is up (the latest QA_ENV_RECORDED says up and healthy). */
function qaEnvUp(ctx, head) {
  const evs = ctx.events();
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i];
    if (e.type === "QA_ENV_RECORDED" && (e.action === "down" || e.head === head)) return e.action === "up" && e.head === head && e.health === "pass";
  }
  return false;
}

/** The `cp start`-style step a blocker's clearing text names, for the few waits whose next skill only the blocker knows. */
function stepFromBlocker(ctx) {
  const m = /cp start \S+ ([a-z-]+)/.exec(ctx.run.blocker?.clearedBy || "");
  const step = m ? STEP_ALIASES[m[1]] || m[1] : null;
  return step && STEPS[step] ? step : null;
}

// ---------------------------------------------------------------- action builders

const skillAction = (step, stepArg = null, mode = "initial") => {
  const def = STEPS[step];
  return {
    kind: "skill",
    say: `Next up: ${SKILL_TEXT[def.skill] || def.skill}.`,
    skill: def.skill, step, ...(stepArg ? { stepArg } : {}), mode: step === "groom" ? "in-run" : mode, fresh: FRESH.has(step),
  };
};

const waitAction = (code, say, retryAfterSeconds = 60) => ({ kind: "wait", say, wait: { code, retryAfterSeconds } });

const operatorAction = (code, say, offer) => ({ kind: "operator", say, operator: { code, say, ...(offer ? { offer } : {}) } });

function decisionAction(d) {
  const { changeId, stage, ...rest } = d;
  return { kind: "decision", say: DECISION_TEXT[d.subject] || "A decision from the user is needed.", decision: { ...rest, kind: d.kind === "approval" ? d.subject : d.kind } };
}

function operatorFor(ctx, code, detail) {
  const r = ctx.run;
  code = code || r.blocker?.code || "stalled";
  const text = OPERATOR_TEXT[code] || `The change is paused (${humanCode(code)}).${detail ? ` ${plain(detail)}` : ""}`;
  let offer = null;
  if (code === "onboarding-required") offer = STEPS[stepFromBlocker(ctx) || "onboard"].skill;
  return operatorAction(code, plain(text), offer);
}

const doneAction = (ctx) => {
  const r = ctx.run;
  if (r.stage === "closed") return { kind: "done", say: "This change is closed. Nothing is left to do." };
  const url = r.pr.url ? ` ${r.pr.url}` : "";
  return { kind: "done", say: `The pull request is ready for the human review.${url} The harness never merges. Feedback on the pull request can still be fixed on the same one.` };
};

// ---------------------------------------------------------------- the plan: action or runner-owned step

const op = (name, extra = {}) => ({ op: name, ...extra });

const OP_TEXT = {
  "gate-intake": "check that the ticket is ready and take the snapshot",
  "reopen-intake": "take the changed ticket back to the readiness check",
  "gate-entry": "check the repository profile and prepare the work area",
  "gate-skill": "check the result of the finished step",
  verify: "run the project's full check on the finished work",
  publish: "push the branch and open the draft pull request",
  ci: "collect the CI results for the pull request",
  ready: "check all the evidence and prepare the pull request for review",
  resume: "reconcile an interrupted step",
  "resume-clear": "clear a wait that no longer applies",
  "qa-env-up": "start the app for the browser check",
};

const DID_TEXT = {
  "gate-intake": "Checked that the ticket is ready and took its snapshot.",
  "reopen-intake": "Took the changed ticket back to the readiness check.",
  "gate-entry": "Checked the repository profile and prepared the work area.",
  verify: "Ran the project's full check on the finished work.",
  publish: "Pushed the branch and opened the draft pull request.",
  ci: "Collected the CI results for the pull request.",
  ready: "Checked all the evidence and prepared the pull request for review.",
  resume: "Reconciled an interrupted step.",
  "resume-clear": "Cleared a wait that no longer applied.",
  "qa-env-up": "Started the app for the browser check.",
  "qa-env-down": "Stopped the app after the browser check.",
};

function openAttemptPlan(ctx, a) {
  const r = ctx.run;
  if (a.kind !== "skill") return op("resume");
  const file = ctx.abs(`handoffs/${a.step}-a${a.number}.json`);
  // The runner rejected the handoff (an errors file newer than the handoff) and the skill has not rewritten it yet.
  const errors = ctx.abs(`handoffs/${a.step}-a${a.number}.errors.json`);
  const stale = existsSync(file) && existsSync(errors) && statSync(file).mtimeMs <= statSync(errors).mtimeMs;
  const waitingInvalid = r.status === "waiting" && r.blocker?.code === "handoff-invalid" && existsSync(file) && statSync(file).mtimeMs <= Date.parse(r.blocker.since);
  if (existsSync(file) && !stale && !waitingInvalid) return op("gate-skill", { step: stepOfSkill(a.skill), skill: a.skill });
  // No handoff yet (or the runner rejected it and the skill must rewrite it): the same skill continues the same attempt.
  const step = stepOfSkill(a.skill);
  return { action: skillAction(step, /^[PR]\d+$/.test(a.step) ? a.step : null, a.mode || "initial") };
}

function implementingPlan(ctx) {
  const r = ctx.run;
  if (r.repair) return { action: skillAction("implement", r.repair.step, r.repair.mode || "fix-check") };
  try {
    if (legacyCarryPending(ctx)) return op("resume");
    const next = nextPlanStep(ctx);
    if (!next) return op("resume");
    const skill = parsePlanPhases(planText(ctx)).find((p) => p.id === next.id)?.skill || "implement";
    const mode = existsSync(join(ctx.dir, "handoffs")) && listHandoffs(ctx).some((f) => f.startsWith(`${next.id}-a`)) ? "resume" : "initial";
    return { action: skillAction(skill, next.id, mode) };
  } catch {
    return { action: skillAction("implement") };
  }
}

const listHandoffs = (ctx) => readdirSync(join(ctx.dir, "handoffs"));

function prChecksPlan(ctx, mem) {
  const r = ctx.run;
  const head = r.pr.headSha;
  let tree;
  try { tree = codeTree(ctx, head); } catch { return { action: operatorFor(ctx, "stalled", "The pull request head could not be read.") }; }
  const ciOk = ciPassed(ctx, head);
  if (!ciOk && !mem.ci.has(head)) { mem.ci.add(head); return op("ci"); }
  if (!acceptedReviewEvents(ctx).some((e) => e.tree === tree && e.result === "pass")) return { action: skillAction("impl-review") };
  if (uiQaAcs(ctx).length) {
    const q = acceptedQaEvents(ctx).filter((e) => e.tree === tree && !e.manual && e.report).pop();
    if (!q || q.result !== "pass") {
      if (!qaEnvUp(ctx, head) && !mem.envUp.has(head)) { mem.envUp.add(head); return op("qa-env-up"); }
      return { action: skillAction("qa") };
    }
  }
  if (!ciOk) return { action: waitAction("ci-pending", "CI is still running on the pull request. Check again in about a minute.") };
  return op("ready");
}

/** Either `{ action }` (a stop point) or `{ op }` (a runner-owned step), from the run state alone. */
export function buildAction(ctx, mem = { ci: new Set(), envUp: new Set(), retried: new Set() }) {
  const r = ctx.run;
  if (r.stage === "closed") return { action: doneAction(ctx) };
  // The ticket changed after the snapshot was frozen and before implementation: the readiness check runs again (AS-v2-5).
  if (["entry", "planning", "plan-review", "plan-approval"].includes(r.stage) && !ctx.openAttempt() && r.status !== "blocked" && ticketEditedSinceApproval(ctx)) return op("reopen-intake");
  const d = pendingDecision(ctx);
  if (d) {
    // A manual check comes after CI, the reviews and the browser check (stage map order); the rest of pr-checks runs first.
    if (d.kind === "manual-qa" && r.stage === "pr-checks") {
      const pc = prChecksPlan(ctx, mem);
      if ((pc.op && pc.op !== "ready") || pc.action?.kind === "skill") return pc;
    }
    return { action: decisionAction(d) };
  }
  if (r.stage === "ready-for-human-approval") return { action: doneAction(ctx) };
  const a = ctx.openAttempt();
  if (a) return openAttemptPlan(ctx, a);
  const b = r.blocker;

  if (r.status === "blocked") {
    return { action: operatorFor(ctx, b.code, b.detail) };
  }
  if (r.status === "waiting") {
    switch (b.code) {
      case "question-open": {
        let open = [];
        try { open = openBlockingQuestions(ctx); } catch { open = []; }
        return open.length ? { action: operatorFor(ctx, b.code, b.detail) } : op("resume-clear");
      }
      case "external-unavailable": {
        const key = `${r.stage}:${r.pr.headSha}`;
        if (mem.retried.has(key)) return { action: waitAction("external-unavailable", "An outside service is not answering. Try again in about a minute.") };
        mem.retried.add(key);
        return r.stage === "publishing" ? op("publish") : r.stage === "pr-checks" ? op("ci") : op("resume");
      }
      case "grooming-required":
        return r.stage === "intake" ? { action: skillAction("groom") } : { action: operatorFor(ctx, b.code, b.detail) };
      case "tracker-auth": {
        // Only a login in the user's own terminal clears it. The gate is retried once per advance, then the user is told.
        const key = "intake:tracker-auth";
        if (r.stage !== "intake" || mem.retried.has(key)) return { action: operatorAction("tracker-auth", plain(b.facts?.say || OPERATOR_TEXT["tracker-auth"])) };
        mem.retried.add(key);
        return op("gate-intake");
      }
      case "dependency-unmet": case "tracker-unavailable": {
        // Both clear outside the run: the intake gate is retried once per advance, then the user is told.
        const key = `intake:${b.code}`;
        if (r.stage !== "intake" || mem.retried.has(key)) return b.code === "tracker-unavailable" ? { action: waitAction("external-unavailable", "The ticket tracker is not answering. Try again in about a minute.") } : { action: operatorFor(ctx, b.code, b.detail) };
        mem.retried.add(key);
        return op("gate-intake");
      }
      case "ci-pending": case "ci-pending-final": case "evidence-missing": case "qa-incomplete":
        if (r.stage === "pr-checks") break;
        return { action: operatorFor(ctx, b.code, b.detail) };
      default:
        return { action: operatorFor(ctx, b.code, b.detail) };
    }
  }

  switch (r.stage) {
    case "intake": return op("gate-intake");
    case "requirements-approval":
      return { action: operatorFor(ctx, needsRetire(ctx) ? "retire-required" : "approval-pending", b?.detail) };
    case "entry": return op("gate-entry");
    case "planning": return { action: skillAction("plan", null, r.amendment ? "amend" : "initial") };
    case "research": return { action: skillAction("research") };
    case "plan-review": return { action: skillAction("plan-review") };
    case "plan-approval": return { action: operatorFor(ctx, "plan-not-approvable") };
    case "implementing": return implementingPlan(ctx);
    case "verifying": return op("verify");
    case "publishing": return op("publish");
    case "pr-checks": return prChecksPlan(ctx, mem);
    default: return { action: operatorFor(ctx, "stalled") };
  }
}

// ---------------------------------------------------------------- cp next

/**
 * A tracker sync that is still pending is said, never blocking. A login problem becomes an operator action when nothing else
 * waits on the user, otherwise it is added to what the user is told.
 */
export function withSyncState(action, pending) {
  if (!pending.length) return action;
  const login = pending.find((p) => p.code === "tracker-auth");
  const loginSay = plain(login?.say || OPERATOR_TEXT["tracker-auth"]);
  if (login && ["wait", "done"].includes(action.kind)) return { ...operatorAction("tracker-auth", loginSay), ...(action.did ? { did: action.did } : {}) };
  return { ...action, say: `${action.say} ${PENDING_SAY}${login ? ` ${loginSay}` : ""}` };
}

export function cmdNext(ctx) {
  const plan = buildAction(ctx);
  const pending = pendingSyncs(ctx);
  // A runner-owned step is not a stop point: say so, and the agent calls advance.
  if (!plan.action) return { action: withSyncState(waitAction("runner-step", `The runner will ${OP_TEXT[plan.op]} when the work continues.`, 0), pending) };
  return { action: withSyncState(plan.action, pending) };
}

// ---------------------------------------------------------------- cp next with no change ID

const listDirs = (dir) => (existsSync(dir) ? readdirSync(dir).filter((n) => statSync(join(dir, n)).isDirectory()).sort() : []);

/** Releases whose planning has started and is not frozen yet. */
function planningInProgress(root) {
  const out = [];
  for (const rel of listDirs(join(root, "context", "planning"))) {
    try {
      const st = JSON.parse(readFileSync(join(root, "context", "planning", rel, "state.json"), "utf8"));
      if (st.stage && st.stage !== "frozen") out.push({ release: rel, stage: st.stage });
    } catch { /* a missing or unreadable planning state is not "in progress" */ }
  }
  return out;
}

/** Runs that are not closed and can be loaded by this runner. */
function openRuns(root) {
  const out = [];
  for (const id of listDirs(join(root, "context", "changes"))) {
    try { const ctx = new RunCtx(root, id).load(); if (ctx.run.stage !== "closed" && !isClosedRun(root, id, ctx.run)) out.push(ctx); } catch { /* an older or unreadable run is not this command's business */ }
  }
  return out;
}

const setupOffer = (code, say) => operatorAction(code, say, "cp-setup");

/**
 * The project-level next action, for a conversation that has no change yet ("what's next?"): setup first, then the tracker, planning
 * in progress, ready tickets and drafts, and last the open runs. Read-only. The same action shapes as cp next <id>.
 */
export function cmdNextProject(root) {
  const profilePath = join(root, PROFILE_PATH);
  if (!existsSync(profilePath)) return { action: setupOffer("setup-required", "This repository has not been set up for the harness yet. Setting it up writes the repository profile and connects the ticket tracker, so the user decides first.") };
  const v = validateProfileText(readFileSync(profilePath, "utf8"));
  if (isTemplateProfile(v.profile)) return { action: setupOffer("setup-required", "This repository has only the harness template, not a repository profile. Setting it up writes the real one, so the user decides first.") };
  if (v.errors.length) return { action: setupOffer("profile-invalid", plain(`The repository profile is not valid (${v.errors[0]}). Setting it up again repairs it, so the user decides first.`)) };

  let tickets;
  try {
    const tracker = getTracker(loadProfileSettings(root), root);
    tracker.ping();
    tickets = tracker.listTickets();
  } catch (e) {
    if (!(e instanceof CpError)) throw e;
    if (e.code === "tracker-auth") return { action: operatorAction("tracker-auth", plain(e.extra?.say || OPERATOR_TEXT["tracker-auth"])) };
    if (trackerDown(e)) return { action: waitAction("tracker-unreachable", "The ticket tracker is not answering. Try again in about a minute.") };
    return { action: setupOffer("tracker-invalid", plain(`The ticket tracker is not set up correctly (${e.message}). Setting it up again repairs it, so the user decides first.`)) };
  }

  const runs = openRuns(root);
  const alsoRuns = runs.length ? ` Also in progress: ${runs.map((c) => c.id).join(", ")}.` : "";
  const planning = planningInProgress(root);
  if (planning.length) {
    const p = planning[0];
    return { action: { kind: "skill", say: `Planning of the ${p.release} release is in progress (stage ${p.stage}). Continue it.${alsoRuns}`, skill: "cp-product", step: "plan", mode: "continue", fresh: false } };
  }
  // A ticket a run already works on is not offered again.
  const taken = new Set(runs.map((c) => refId(String(c.run.source?.ref))));
  tickets = tickets.filter((t) => !taken.has(refId(t.ref)));
  const ready = tickets.filter((t) => t.status === "ready");
  if (ready.length) {
    const names = ready.slice(0, 5).map((t) => t.key).join(", ");
    return { action: { kind: "skill", say: `${ready.length} ticket(s) are ready to implement: ${names}${ready.length > 5 ? ", and more" : ""}. Pick one to start.${alsoRuns}`, skill: "cp-run", step: "start", mode: "ticket", fresh: false } };
  }
  const drafts = tickets.filter((t) => t.status === "draft");
  if (drafts.length) return { action: { kind: "skill", say: `${drafts.length} ticket(s) are drafts and not ready yet. Groom them to make them ready.${alsoRuns}`, skill: "cp-groom", step: "groom", mode: "backlog", fresh: false } };
  if (runs.length) {
    const ctx = runs[0];
    const a = cmdNext(ctx).action;
    return { action: { ...a, say: `Change ${ctx.id}: ${a.say}${runs.length > 1 ? ` Also in progress: ${runs.slice(1).map((c) => c.id).join(", ")}.` : ""}` } };
  }
  return { action: { kind: "done", say: "The harness is set up and nothing is waiting. The user can plan a release or ask for a change." } };
}

// ---------------------------------------------------------------- cp advance

async function runOp(ctx, o) {
  try {
    switch (o.op) {
      case "gate-intake": return gateIntake(ctx);
      case "reopen-intake": return reopenIntake(ctx, "the ticket changed after the snapshot was frozen");
      case "gate-entry": return gateEntry(ctx);
      case "gate-skill": {
        const out = cmdGateSkill(ctx, o.step);
        if (o.skill === "cp-qa") {
          // The app the runner started for the browser check is stopped after its gate, whatever the verdict.
          try { await cmdQaEnv(ctx.load(), "down"); } catch { /* stopping is best effort */ }
        }
        return out;
      }
      case "verify": return cmdVerify(ctx);
      case "publish": return cmdPublish(ctx);
      case "ci": return cmdCi(ctx);
      case "ready": return cmdReady(ctx);
      case "resume": return cmdResume(ctx, {});
      case "resume-clear": return cmdResume(ctx, { clear: true });
      case "qa-env-up": return await cmdQaEnv(ctx, "up");
      default: throw new CpError("error", "runner-bug", `unknown runner step ${o.op}`);
    }
  } catch (e) {
    if (!(e instanceof CpError)) throw e;
    return { gate: o.op, result: e.result, code: e.code, message: e.message, reasons: e.extra.reasons || [], next: e.extra.next || null };
  }
}

function didLine(o, out) {
  let line = o.op === "gate-skill" ? `Checked the result of the finished step (${SKILL_TEXT[o.skill] || "a step"}).` : DID_TEXT[o.op];
  if (out.result === "return") line += " The change went back for another pass.";
  else if (out.result === "wait") line += " It has to wait.";
  else if (["reject", "block"].includes(out.result)) line += ` It was stopped: ${humanCode(out.code)}.`;
  return plain(line);
}

/** The stop point for a runner step that changed nothing. */
function stuckAction(ctx, out) {
  const code = ctx.run.blocker?.code || out.code;
  if (out.result === "wait" && ["ci-pending", "ci-pending-final"].includes(code)) return waitAction("ci-pending", "CI is still running on the pull request. Check again in about a minute.");
  if (out.result === "wait" && code === "external-unavailable") return waitAction("external-unavailable", "An outside service is not answering. Try again in about a minute.");
  return operatorFor(ctx, ["evidence-missing"].includes(code) ? code : out.code || code || "stalled", out.reasons?.length ? out.reasons.join(" ") : out.message);
}

export async function cmdAdvance(ctx) {
  assertEnabled(ctx.root, ctx.id);
  const mem = { ci: new Set(), envUp: new Set(), retried: new Set() };
  const did = [];
  let action = null;
  // Pending tracker syncs are retried first. A failure never blocks the run: it is said afterwards.
  const sync = retryPending(ctx);
  if (sync.retried) did.push("Finished updating the ticket in the tracker.");
  for (let i = 0; i < MAX_ITERATIONS && !action; i++) {
    const plan = buildAction(ctx, mem);
    if (plan.action) { action = plan.action; break; }
    const before = signature(ctx);
    const out = await runOp(ctx, plan);
    did.push(didLine(plan, out));
    ctx.load();
    if (signature(ctx) === before) action = stuckAction(ctx, out);
  }
  if (!action) action = operatorFor(ctx, "advance-limit");
  return { action: withSyncState({ ...action, ...(did.length ? { did } : {}) }, pendingSyncs(ctx)) };
}

// ---------------------------------------------------------------- cp attempt

/**
 * A stage skill opens its own attempt. Idempotent: an open attempt for the same skill is returned as it is. Otherwise the
 * stage must allow the step (the same checks as `cp start`), and a refusal changes nothing.
 */
export function cmdAttempt(ctx, step, stepArg, opts = {}) {
  assertEnabled(ctx.root, ctx.id);
  if (!step) throw new CpError("usage", "usage", "cp attempt <change-id> <step> [P<N>|R<n>]");
  const name = STEP_ALIASES[step] || step;
  const def = STEPS[name];
  if (!def) throw new CpError("usage", "usage", `unknown step "${step}"; one of ${Object.keys(STEPS).join(", ")}`);
  const info = (a, code) => ({
    ...result("attempt", "pass", { code, reasons: [code === "reused" ? "the open attempt is returned" : "the attempt is open"] }),
    attempt: { id: a.id, skill: a.skill, step: a.step, mode: a.mode || "initial", number: a.number, handoff: `handoffs/${a.step}-a${a.number}.json` },
    say: code === "reused" ? "The step is already open, so it carries on." : "The step is open and ready for its work.",
  });
  const open = ctx.openAttempt();
  if (open && open.kind === "skill" && open.skill === def.skill && (!stepArg || open.step === stepArg)) return info(open, "reused");
  const o = { ...opts };
  if (name === "plan" && ctx.run.amendment?.status === "drafting") o.amend = true;
  cmdStart(ctx, name, stepArg, o);
  return info(ctx.run.attempt, "opened");
}

// ---------------------------------------------------------------- say and fix for every JSON result

const SAY = {
  "out-of-order": "That step does not belong at this point of the change.",
  "attempt-open": "A step is still open, so the next one cannot start yet.",
  "not-active": "The change is paused, so nothing new can start.",
  "no-attempt": "No step is open right now.",
  "no-handoff": "The step has not written its result yet.",
  "wrong-attempt": "The open step is a different one.",
  "wrong-skill": "That skill does not match what the plan declares for this step.",
  "kill-switch": "The harness is switched off for this change. A human has taken over.",
  "no-run": "There is no change with that name yet.",
  "decision-stale": "The thing the user was asked about changed after it was shown. It has to be shown again.",
  "already-recorded": "That answer was already recorded.",
  "bad-response": "That reply does not fit the question that was asked.",
  "publish-authorization-required": "The first push has not been authorized yet. The change stays local until the user says yes.",
  "publish-authorized": "The first push is authorized.",
  "publish-declined": "The first push was declined. Nothing was pushed.",
  "unverified-head": "The code to publish is not the code that passed the full check.",
  "worktree-dirty": "The work area has uncommitted changes.",
  "steps-unfinished": "Some plan steps are not finished yet.",
  "budget-exhausted": "A repair budget is used up.",
  "handoff-invalid": "The step's result did not pass the checks and has to be rewritten.",
  "scope-extension-required": "The step changed files outside the approved plan.",
  "question-open": "A question is waiting for the user's answer.",
  "approval-pending": "An approval is waiting for the user.",
  "grooming-required": "The ticket has to be groomed before the work can start.",
  "doc-change-pending": "A document change is waiting for the user's decision.",
  "dependency-unmet": "Another ticket this one depends on is not done yet.",
  "ticket-active": "That ticket is already being worked on in another change.",
  "workflow-unsupported": "This change was started with an older version of the harness.",
  "ci-pending": "CI is still running.", "ci-pending-final": "CI is still running on the final commit.",
  "external-unavailable": "An outside service is not answering.",
  "evidence-missing": "Some evidence for the pull request is still missing.",
  "profile-invalid": "The repository profile is not valid.", "profile-drift": "The repository profile changed after the change started.",
  internal: "The runner hit an unexpected problem.",
  "runner-bug": "The runner hit an unexpected problem.",
  usage: "The call was not formed correctly.",
};

const FIX = {
  "out-of-order": "Do not start that step. Ask what the runner expects next and follow it.",
  "attempt-open": "Finish the open step first: continue with the runner's advance.",
  "not-active": "Tell the user in plain words that the change is paused and why, then stop.",
  "no-attempt": "Open the step first, then write its result.",
  "no-handoff": "Write the step's result file first, then advance again.",
  "kill-switch": "Tell the user a human has taken over this change, and stop.",
  "no-run": "Check the change name with the user, or start the change first.",
  "decision-stale": "Show the user the current question again and ask again. Never reuse an old answer.",
  "bad-response": "Map the user's reply to one of the allowed answers, or ask the user to clarify.",
  "publish-authorization-required": "Ask the user to authorize publishing, naming the repository, the base branch and the branch, then record the answer.",
  "unverified-head": "Do not push. Let the runner run the full check again.",
  "worktree-dirty": "Tell the user the work area has uncommitted changes that must be committed or removed first.",
  "profile-invalid": "Tell the user the repository profile needs fixing, and offer to set it up again.",
  internal: "Tell the user the runner hit an internal problem. Do not edit run files by hand. Stop.",
  "runner-bug": "Tell the user the runner hit an internal problem. Do not edit run files by hand. Stop.",
};

const FIX_BY_RESULT = {
  reject: "Do not repeat the call. Ask what the runner expects next and follow that, or tell the user what is in the way.",
  block: "Tell the user in plain words what is blocked and what has to be fixed outside this conversation, then stop.",
  usage: "The call was not formed correctly. Fix it against the calling convention and try once more.",
  error: "Tell the user the runner hit a problem. Do not edit run files by hand. Stop.",
};

function sayFor(o, state) {
  if (SAY[o.code]) return SAY[o.code];
  const where = state?.stage ? ` The change is ${STAGE_TEXT[state.stage] || state.stage}.` : "";
  switch (o.result) {
    case "pass": return `Done.${where}`;
    case "wait": return `The change is waiting.${where}`;
    case "return": return `The change went back to an earlier stage.${where}`;
    case "block": return `The change is blocked (${humanCode(o.code)}).${where}`;
    case "reject": return `That was refused (${humanCode(o.code)}).${where}`;
    case "usage": return SAY.usage;
    default: return `The runner could not do that (${humanCode(o.code)}).${where}`;
  }
}

/** Every JSON result carries a plain `say`; every error also carries a plain `fix`. */
export function decorate(out, state = {}) {
  const o = { ...out };
  o.say = plain(o.say || sayFor(o, state)) || "Done.";
  if (["reject", "block", "usage", "error"].includes(o.result)) o.fix = plain(o.fix || FIX[o.code] || FIX_BY_RESULT[o.result]);
  return o;
}
