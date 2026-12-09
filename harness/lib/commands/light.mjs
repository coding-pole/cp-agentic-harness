// The light route (contracts-v2 §6.2): a ready ticket, one plan, and one combined `light-plan` human decision.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileHash, nowIso, readJson, reject } from "../util.mjs";
import { validateLedger } from "../validators.mjs";
import { currentPlanHash, loadProfile, result } from "./common.mjs";
import { clearAmendmentFor } from "./amend.mjs";

export function onLightRoute(ctx) {
  return ["candidate", "approved"].includes(ctx.run.lightRoute?.status);
}

/**
 * Leave the light route for the full one. The snapshot is the ticket's readiness snapshot, so it stays; the plan and its
 * approval are redone, and the run goes back to `entry` (the full route continues from planning, contracts-v2 §6.2).
 */
export function fallBackToFull(ctx, reason) {
  const r = ctx.run;
  r.lightRoute.status = "full";
  r.repair = null;
  clearAmendmentFor(ctx, "AMENDMENT_REFUSED", { why: `full route required: ${reason}` });
  Object.assign(r.pins, { plan: null, planReview: null });
  ctx.event("LIGHT_ROUTE", { status: "full", reason });
  ctx.event("INVALIDATED", { what: ["plan", "plan-approval"], why: reason });
  ctx.setState({ stage: "entry", status: "active", currentStep: null }, reason);
  return result("light", "return", { code: "full-route-required", reasons: [reason], next: "advance" });
}

export function lightPlanFallback({ scope, mapping }) {
  const paths = [...scope.allowed, ...(scope.requires_approval || [])];
  if (!scope.allowed.length || paths.some((p) => /[*?\[\]{}]/.test(p))) {
    return "the light route needs explicit changed file paths, including any paths requiring approval";
  }
  if (mapping.some((r) => r.type === "manual" && (!r.detail || !r.evidence))) {
    return "each manual acceptance check needs an action and expected result";
  }
  return null;
}

export function lightApprovalFacts(ctx) {
  const r = ctx.run;
  const hd = ctx.handoffDirName();
  const reqPath = join(ctx.dir, hd, "requirements.md");
  const planPath = join(ctx.dir, "plan.md");
  const hjPath = join(ctx.dir, hd, "handoff.json");
  const hashIf = (p) => existsSync(p) ? fileHash(p) : null;
  const snapshot = hashIf(reqPath);
  const plan = existsSync(planPath) ? currentPlanHash(ctx) : null;
  let hj = null;
  try { hj = existsSync(hjPath) ? readJson(hjPath) : null; } catch { hj = null; }
  const recAbs = hj ? join(ctx.root, hj.readinessRecord.path) : null;
  const record = recAbs ? hashIf(recAbs) : null;
  const refs = [
    { path: `${hd}/requirements.md`, sha256: snapshot },
    { path: "plan.md", sha256: plan },
    ...(hj ? [{ path: hj.readinessRecord.path, sha256: record }] : []),
  ];
  try {
    if (!loadProfile(ctx).profile) return { refs, stale: "the repository profile is missing" };
    const ledger = ctx.ledger();
    if (validateLedger(ledger).length || ledger.questions.some((q) => q.blocking && q.status === "open")) {
      return { refs, stale: "the question ledger is invalid or has an open blocking question" };
    }
  } catch (e) {
    return { refs, stale: e.message };
  }
  if (!snapshot || snapshot !== r.pins.requirements) return { refs, stale: "the requirements snapshot changed after planning" };
  if (!hj || !record || record !== hj.readinessRecord.sha256) return { refs, stale: "the readiness record changed after the snapshot was frozen" };
  if (!plan || plan !== r.pins.plan) return { refs, stale: "the plan changed after planning" };
  return { refs: refs.filter((x) => x.sha256), stale: null };
}

export function freezeLightApproval(ctx, file) {
  const r = ctx.run;
  const hd = ctx.handoffDirName();
  const rel = `${hd}/handoff.json`;
  const h = readJson(join(ctx.dir, rel));
  const approval = { path: file, sha256: fileHash(join(ctx.dir, file)) };
  if (h.requirements?.path !== `${hd}/requirements.md` || h.requirements.sha256 !== r.pins.requirements) {
    throw reject("snapshot-tampered", `${rel} does not describe the light-route requirements`);
  }
  r.lightRoute.status = "approved";
  if (h.approval?.path === approval.path && h.approval.sha256 === approval.sha256) return;
  ctx.writeJson(rel, { ...h, approval, frozenAt: nowIso() }, "requirements-handoff");
  ctx.event("LIGHT_ROUTE", { status: "approved", approval: file });
}
