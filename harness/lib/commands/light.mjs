// The light route drafts against a provisional requirements snapshot, then records one human decision.
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { CpError, atomicWrite, fileHash, nowIso, readJson, readText, reject } from "../util.mjs";
import { parseTicket } from "../markdown.mjs";
import { validateLedger } from "../validators.mjs";
import { currentPlanHash, loadProfile, result } from "./common.mjs";
import { clearAmendmentFor } from "./amend.mjs";

const TICKET = "requirements/ticket.md";
const CAPTURE = "discovery/source.md";
const KINDS = ["tweak", "rename", "ui", "test"];

export function onLightRoute(ctx) {
  return ["candidate", "approved"].includes(ctx.run.lightRoute?.status);
}

export function cmdLight(ctx, { kind, reason }) {
  const r = ctx.run;
  if (r.stage !== "baseline" || r.lightRoute || ctx.openAttempt() || r.pins.prd || !["ticket", "spec"].includes(r.source.kind)) {
    throw reject("out-of-order", "a light-route candidate can only be opened at the initial baseline for a ticket or spec");
  }
  if (!KINDS.includes(kind) || typeof reason !== "string" || !reason.trim()) {
    throw new CpError("usage", "usage", 'cp light <id> --kind tweak|rename|ui|test --reason "<why the scope and verification are clear>"');
  }
  const source = specPath(ctx);
  if (source && existsSync(source) && !r.source.revision) r.source.revision = fileHash(source);
  r.lightRoute = { status: "candidate", kind, reason: reason.trim() };
  ctx.event("LIGHT_ROUTE", { ...r.lightRoute });
  ctx.setState({ stage: "requirements", status: "active", currentStep: null }, "drafting a light-route candidate");
  return result("light", "pass", { code: "light-candidate", reasons: [r.lightRoute.reason], next: `cp start ${ctx.id} ticket` });
}

export function fallBackToFull(ctx, reason) {
  const r = ctx.run;
  r.lightRoute.status = "full";
  r.repair = null;
  clearAmendmentFor(ctx, "AMENDMENT_REFUSED", { why: `full route required: ${reason}` });
  Object.assign(r.pins, { requirements: null, plan: null, planReview: null });
  ctx.event("LIGHT_ROUTE", { status: "full", reason });
  ctx.event("INVALIDATED", { what: ["requirements", "plan", "plan-approval"], why: reason });
  ctx.setState({ stage: "baseline", status: "active", currentStep: null }, reason);
  return result("light", "return", { code: "full-route-required", reasons: [reason], next: `cp gate ${ctx.id} baseline` });
}

function specPath(ctx) {
  if (ctx.run.source.kind !== "spec") return null;
  const path = resolve(ctx.root, ctx.run.source.ref);
  const rel = relative(ctx.root, path);
  return rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith("../") ? path : null;
}

function sourceRef(ctx, revision) {
  const capture = join(ctx.dir, CAPTURE);
  if (existsSync(capture) && fileHash(capture) === revision) return { path: CAPTURE, sha256: revision };
  const path = specPath(ctx);
  if (path && existsSync(path) && fileHash(path) === revision) return { path: relative(ctx.root, path), sha256: revision };
  return null;
}

export function lightTicketFallback(ctx, ticket, handoff) {
  const r = ctx.run;
  if (handoff.status !== "completed" || ctx.ledger().questions.some((q) => q.blocking && q.status === "open")) {
    return handoff.blockers[0]?.detail || "the ticket needs discovery or a blocking decision";
  }
  if (ticket.roadmap_revision || ticket.milestone || ticket.slice || ticket.adrs?.length || ticket.dependencies?.some((d) => d.kind === "blocks")) {
    return "the ticket requires roadmap, architecture or dependency decisions";
  }
  if (ticket.source_ref !== r.source.ref || !ticket.source_revision) {
    return "the ticket must identify its recorded source revision";
  }
  // For a ticket, cp-ticket captures the tracker text. A spec may cite its repository file directly.
  if (!sourceRef(ctx, ticket.source_revision)) return "the ticket's source revision is unavailable";
  const source = specPath(ctx);
  if (r.source.kind === "spec" && (!source || !existsSync(source) || (r.source.revision && fileHash(source) !== r.source.revision))) {
    return "the spec is unavailable or changed after the run was opened";
  }
  return null;
}

export function prepareLightRequirements(ctx, text, sha256, dependencies) {
  const r = ctx.run;
  const revision = r.handoffRevision + 1;
  const dir = revision === 1 ? "handoff" : `handoff-r${revision}`;
  const requirements = { path: `${dir}/requirements.md`, sha256 };
  const path = join(ctx.dir, requirements.path);
  if (existsSync(path) && fileHash(path) !== sha256) {
    throw reject("reconcile-ambiguous", `${requirements.path} has different bytes than the current ticket`);
  }
  const handoffPath = join(ctx.dir, dir, "handoff.json");
  if (existsSync(handoffPath)) {
    const prior = readJson(handoffPath);
    if (prior.requirements?.sha256 !== sha256 || prior.approval !== null) {
      throw reject("reconcile-ambiguous", `${dir}/handoff.json does not describe this provisional ticket`);
    }
  } else {
    atomicWrite(path, text);
    ctx.writeJson(`${dir}/handoff.json`, {
      schemaVersion: 1, changeId: ctx.id, revision, dir, requirements,
      prd: null, roadmap: null, approval: null, milestone: null, slice: null,
      dependencies, adrs: [], frozenAt: nowIso(),
    }, "requirements-handoff");
  }
  r.handoffRevision = revision;
  r.pins.requirements = sha256;
  ctx.event("LIGHT_ROUTE", { status: "prepared", requirements });
  ctx.setState({ stage: "entry", status: "active", currentStep: null }, "light-route requirements ready for planning");
  return result("D4", "pass", { evidence: [requirements], next: `cp gate ${ctx.id} entry` });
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
  const ticketPath = join(ctx.dir, TICKET);
  const draftPath = join(ctx.dir, hd, "requirements.md");
  const planPath = join(ctx.dir, "plan.md");
  const hashIf = (p) => existsSync(p) ? fileHash(p) : null;
  const ticket = hashIf(ticketPath);
  const draft = hashIf(draftPath);
  const plan = existsSync(planPath) ? currentPlanHash(ctx) : null;
  const refs = [
    { path: TICKET, sha256: ticket },
    { path: `${hd}/requirements.md`, sha256: draft },
    { path: "plan.md", sha256: plan },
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
  if (!ticket || ticket !== draft || ticket !== r.pins.requirements) return { refs, stale: "the requirements changed after planning" };
  if (!plan || plan !== r.pins.plan) return { refs, stale: "the plan changed after planning" };
  const source = specPath(ctx);
  if (r.source.kind === "spec" && (!source || !hashIf(source) || (r.source.revision && hashIf(source) !== r.source.revision))) {
    return { refs, stale: "the source spec changed" };
  }
  const sourceRevision = parseTicket(readText(ticketPath)).frontmatter?.source_revision;
  const pinnedSource = sourceRef(ctx, sourceRevision);
  if (!pinnedSource) return { refs, stale: "the source revision changed after the ticket was drafted" };
  return { refs: [...refs, pinnedSource], stale: null };
}

export function freezeLightApproval(ctx, file) {
  const r = ctx.run;
  const hd = ctx.handoffDirName();
  const rel = `${hd}/handoff.json`;
  const h = readJson(join(ctx.dir, rel));
  const approval = { path: file, sha256: fileHash(join(ctx.dir, file)) };
  if (h.prd !== null || h.roadmap !== null || h.requirements?.path !== `${hd}/requirements.md` || h.requirements.sha256 !== r.pins.requirements) {
    throw reject("snapshot-tampered", `${rel} does not describe the light-route requirements`);
  }
  r.lightRoute.status = "approved";
  if (h.approval?.path === approval.path && h.approval.sha256 === approval.sha256) return;
  ctx.writeJson(rel, { ...h, approval, frozenAt: nowIso() }, "requirements-handoff");
  ctx.event("FROZEN", { dir: hd, requirements: r.pins.requirements, prd: null, roadmap: null, approval: file });
  ctx.event("LIGHT_ROUTE", { status: "approved", approval: file });
}
