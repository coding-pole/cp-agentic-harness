#!/usr/bin/env node
// cp-plan helper. Four subcommands, all run from the repository's primary checkout:
//
//   inspect  --id <id>                       Where the planning attempt stands and what to do next.
//                                            Read-only, with one exception: when plan.md is a revision that
//                                            already passed I2, it keeps a verbatim copy in
//                                            plan-history/plan-r<k>.md (idempotent) before anything edits it.
//   ask      --id <id> --text … --recommended … [--blocking true|false] [--owner …]
//                                            Append one question to questions.json (save before asking).
//   check    --id <id>                       READ-ONLY. The runner's I2 plan validation plus the skill's self-check.
//            In amend mode (cp start <id> plan --amend) inspect adds `amendment` (the deferred items and the answers to their
//            questions) and action `amend`; check adds the runner's amendment eligibility checks; handoff also lists
//            amendments/A<n>.json, .md and .requirements.md.
//   handoff  --id <id> --status completed|needs-input|blocked --summary …
//            [--proposal research] [--blocker code=detail]… [--untrusted "source=>text"]… [--repair]
//                                            Write handoffs/plan-a<n>.json with computed hashes, pre-validated
//                                            with the runner's own handoff validator.
//
// It reuses the vendored runner (.cp/harness/lib) so its verdicts match `cp gate <id> plan`. It never
// changes run.json or events.jsonl, never records an answer, never edits the worktree, and never runs a
// runner command. Prints one JSON object. Exit codes: 0 ok · 3 stop/refused · 4 check failed · 2 usage.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SKILL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LEDGER = "questions.json";
const PLAN = "plan.md";
const BRIEF = "plan-brief.md";
const HISTORY = "plan-history";
const RESEARCH = "research.md";
const LESSONS = "context/foundation/lessons.md";
const PROFILE = ".cp/repository-profile.yaml";
const INSTRUCTION_FILES = ["CLAUDE.md", "AGENTS.md", ".claude/CLAUDE.md", ".github/copilot-instructions.md", "CONTRIBUTING.md"];
const PLAN_SECTIONS = ["Overview", "Current State Analysis", "Desired End State", "What We're NOT Doing", "Implementation Approach", "Technical Assumptions", "Rollout and Rollback", "Scope", "Acceptance Mapping", "Testing Strategy", "References", "Progress"];
const BRIEF_SECTIONS = ["What & Why", "Starting Point", "Desired End State", "Key Decisions Made", "Scope", "Phases at a Glance", "Open Risks & Assumptions", "Success Criteria (Summary)"];
const ROUTED_BLOCKERS = { "product-gap": "intake", "product-decision": "intake" };

// ---------------------------------------------------------------- args and output

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { o._.push(a); continue; }
    const [k, inline] = a.slice(2).split(/=(.*)/s);
    const v = inline !== undefined ? inline : argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[++i] : true;
    if (k === "blocker" || k === "untrusted") (o[k] ||= []).push(v);
    else o[k] = v;
  }
  return o;
}

function out(obj, code = 0) {
  process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
  process.exit(code);
}
const stop = (caseName, detail, clearedBy, extra = {}) => out({ case: caseName, action: "stop", detail, clearedBy, ...extra }, 3);
const usage = (msg) => out({ case: "usage", detail: msg }, 2);
const short = (h) => (h ? String(h).replace("sha256:", "").slice(0, 12) : String(h));

function git(cwd, args) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

const args = parseArgs(process.argv.slice(2));
const sub = args._[0];
if (!["inspect", "ask", "check", "handoff"].includes(sub)) usage("usage: cp-plan.mjs <inspect|ask|check|handoff> --id <change-id> …");
const id = typeof args.id === "string" ? args.id : null;
if (!id) usage(`usage: cp-plan.mjs ${sub} --id <change-id> …`);

// ---------------------------------------------------------------- repository, runner, run

const cwd = process.cwd();
const top = git(cwd, ["rev-parse", "--show-toplevel"]);
if (!top) stop("not-a-repo", `${cwd} is not inside a git repository`, "cd into the target repository's primary checkout");
const gitDir = git(cwd, ["rev-parse", "--path-format=absolute", "--git-dir"]);
const commonDir = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
if (gitDir !== commonDir) stop("not-primary", `${top} is a linked worktree (probably the run worktree); the run folder lives in the primary checkout`, `cd ${resolve(commonDir, "..")}`);
const root = top;
if (!existsSync(join(root, ".cp/harness/bin/cp.mjs"))) stop("runner-missing", ".cp/harness/ not found", `node "<harness source>/install.mjs" ${root}`);

const lib = (p) => import(pathToFileURL(join(root, ".cp/harness/lib", p)).href);
const util = await lib("util.mjs");
const state = await lib("state.mjs");
const validators = await lib("validators.mjs");
const { profileMatchesPin } = await lib("profile-pin.mjs");
const markdown = await lib("markdown.mjs");

if (!util.KEBAB.test(id)) stop("bad-id", `change ID "${id}" is not kebab-case`, "use the change ID of the run you were given");
const ctx = new state.RunCtx(root, id);
if (!ctx.exists()) stop("no-run", `context/changes/${id}/run.json does not exist`, "start the run from a ready ticket first");
try {
  ctx.load();
} catch (e) {
  stop("run-unreadable", e.message, "inspect run.json; only the runner writes it");
}
const run = ctx.run;
const ks = state.killSwitch(root);
const disabled = Boolean(ks && (ks.global || (ks.changes && ks.changes[id])));

const abs = (rel) => ctx.abs(rel);
const read = (rel) => readFileSync(abs(rel), "utf8");
/** The runner's revision of a change-folder path (README decision 7; plan.md uses the normalized hash). */
const hashOf = (rel) => {
  if (!existsSync(abs(rel))) return null;
  return rel === PLAN ? markdown.planRevisionHash(read(rel)) : util.fileHash(abs(rel));
};
const attempt = ctx.openAttempt();
const planAttempt = attempt && attempt.kind === "skill" && attempt.skill === "cp-plan" ? attempt : null;
const handoffFile = planAttempt ? `handoffs/${planAttempt.step}-a${planAttempt.number}.json` : null;
const hd = ctx.handoffDirName();
// Amend mode (D-10 phase 2): the runner started this attempt with cp start <id> plan --amend.
const amendMode = Boolean(planAttempt?.details?.amend && run.amendment);
const amend = amendMode ? await lib("commands/amend.mjs") : null;
const intakeLib = await lib("commands/intake.mjs");
const docsLib = await lib("docs.mjs");
const feedbackLib = amendMode ? await lib("feedback.mjs") : null;

// ---------------------------------------------------------------- shared facts

function snapshotFacts() {
  const reqRel = `${hd}/requirements.md`;
  const hjRel = `${hd}/handoff.json`;
  let hj = null;
  try { hj = JSON.parse(read(hjRel)); } catch { /* reported below */ }
  const reqText = existsSync(abs(reqRel)) ? read(reqRel) : null;
  const t = reqText ? markdown.parseTicket(reqText) : null;
  const acs = [];
  if (t) {
    for (const line of (t.sections["acceptance criteria"] || "").split("\n")) {
      const m = line.match(markdown.AC_LINE);
      if (m) acs.push({ id: m[1], ui: /\(UI\)|verify:\s*ui-qa/i.test(line), text: line.replace(/^\s*[-*#]+\s*/, "").replace(/\*\*/g, "").trim() });
    }
  }
  // The documents the snapshot froze (contracts-v2 §6.2): the run pins each by path; the frozen copy sits under <handoff>/docs/.
  const docs = Object.entries(run.pins.docs || {}).map(([path, pinned]) => {
    const frozen = `${hd}/docs/${path.replace(/^context\//, "")}`;
    return { path, frozen, pinned, current: hashOf(frozen), matches: hashOf(frozen) === pinned };
  });
  const nfrDoc = docs.find((d) => d.path === docsLib.DOC_PATHS.nfr);
  const nfrs = [];
  if (nfrDoc && existsSync(abs(nfrDoc.frozen))) {
    for (const m of read(nfrDoc.frozen).matchAll(/^### (NFR-\d+)[^\n]*\n((?:(?!###? ).*\n?)*)/gm)) {
      const field = (k) => (m[2].match(new RegExp(`^${k}:\\s*(.*)$`, "m")) || [])[1]?.trim() ?? null;
      nfrs.push({ id: m[1], category: field("Category"), target: field("Target"), scope: field("Scope") });
    }
  }
  let ticketChanged = false;
  try { ticketChanged = Boolean(run.pins.requirements) && intakeLib.ticketChangedSinceFreeze(ctx); } catch { ticketChanged = false; }
  return {
    dir: hd,
    handoffJson: hj ? { path: hjRel, sha256: util.fileHash(abs(hjRel)), frozenAt: hj.frozenAt } : null,
    requirements: { path: reqRel, pinned: run.pins.requirements, current: hashOf(reqRel), matches: Boolean(run.pins.requirements) && hashOf(reqRel) === run.pins.requirements },
    ticket: run.source?.ref ?? null,
    docs,
    nfrs,
    acs,
    ticketEditedSinceApproval: ticketChanged,
  };
}

function profileFacts() {
  const p = join(root, PROFILE);
  if (!existsSync(p)) return { exists: false };
  const v = validators.validateProfileText(readFileSync(p, "utf8"));
  const pr = v.profile || {};
  return {
    exists: true, sha256: v.hash, pinned: run.repository.profileHash, matchesPin: profileMatchesPin(root, run, v), errors: v.errors,
    fullCheck: pr.capabilities?.full_check?.command ?? null,
    targetedTest: Boolean(pr.capabilities?.targeted_test), targetedTestTemplate: pr.capabilities?.targeted_test?.command_template ?? null,
    build: pr.capabilities?.build?.command ?? null,
    qa: Boolean(pr.qa), paths: pr.paths ?? null, protectedPaths: pr.protected_paths ?? [],
    profile: v.profile,
  };
}

function baselineFacts() {
  const wt = run.worktree?.path || null;
  const exists = Boolean(wt && existsSync(wt));
  const headSha = exists ? git(wt, ["rev-parse", "HEAD"]) : null;
  const dirty = exists ? (git(wt, ["status", "--porcelain"]) || "").split("\n").filter(Boolean) : [];
  const checkpoints = existsSync(abs("evidence/checkpoints")) ? readdirSync(abs("evidence/checkpoints")).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, "")) : [];
  const expectedHead = run.worktree?.lastCheckpoint || run.repository.baseSha;
  return {
    baseBranch: run.repository.baseBranch, baseSha: run.repository.baseSha,
    worktree: wt, exists, headSha, atExpectedHead: headSha === expectedHead, expectedHead,
    clean: dirty.length === 0, dirty: dirty.slice(0, 20),
    implementationStarted: Boolean(run.worktree?.lastCheckpoint) || checkpoints.length > 0, checkpoints,
    instructions: exists ? INSTRUCTION_FILES.filter((f) => existsSync(join(wt, f))) : [],
  };
}

function ledgerFacts() {
  const l = ctx.ledger();
  const errs = validators.validateLedger(l);
  const frozenAt = snapshotFacts().handoffJson?.frozenAt || null;
  const brief = ({ id: qid, text, recommendedAnswer, blocking, owner, status, answer, askedAt }) => ({ id: qid, text, recommendedAnswer, blocking, owner, status, answer, askedAt });
  return {
    valid: errs.length === 0, errors: errs,
    firstOpenBlocking: l.questions.find((q) => q.status === "open" && q.blocking) || null,
    openBlocking: l.questions.filter((q) => q.status === "open" && q.blocking).map((q) => q.id),
    openForPlanning: l.questions.filter((q) => q.status === "open" && !q.blocking && ["cp-plan", "cp-research"].includes(q.owner)).map(brief),
    resolved: l.questions.filter((q) => q.status === "resolved").map(brief),
    askedDuringPlanning: frozenAt ? l.questions.filter((q) => q.askedAt > frozenAt).map((q) => q.id) : [],
    nextId: `Q-${Math.max(0, ...l.questions.map((q) => Number(q.id.slice(2)))) + 1}`,
  };
}

/** Plan hashes that passed the I2 gate, oldest first (events.jsonl, runner-written). */
function gatedPlanHashes() {
  const seen = [];
  for (const e of ctx.events()) if (e.type === "GUARD_RESULT" && e.gate === "I2" && e.result === "pass" && e.plan && !seen.includes(e.plan)) seen.push(e.plan);
  return seen;
}

function lastI2Return() {
  const ev = ctx.events().filter((e) => e.type === "GUARD_RESULT" && e.gate === "I2");
  const last = ev[ev.length - 1];
  return last && last.result === "return" ? { reasons: last.reasons || [], at: last.at || null } : null;
}

function historyFiles() {
  const d = abs(HISTORY);
  if (!existsSync(d)) return [];
  return readdirSync(d).filter((f) => /^plan-r\d+\.md$/.test(f))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))
    .map((f) => {
      const rel = `${HISTORY}/${f}`;
      return { path: rel, revision: Number(f.match(/\d+/)[0]), planHash: markdown.planRevisionHash(read(rel)) };
    });
}

/** What cp-plan needs in amend mode: the deferred items with the human's answers, the files to write, and the last rejection. */
function amendFacts() {
  const A = run.amendment;
  const ledger = ctx.ledger();
  const items = feedbackLib.allItems(ctx).filter((i) => A.items.includes(i.id)).map((i) => {
    const q = i.questionId ? ledger.questions.find((x) => x.id === i.questionId) : null;
    return { id: i.id, title: i.title, detail: i.detail, location: i.location ?? null, cites: i.cites ?? null, status: i.status, question: q ? { id: q.id, status: q.status, answer: q.answer } : null };
  });
  const rej = ctx.approvals().filter((a) => a.subject === "amendment" && a.decision === "rejected").pop();
  const rel = (ext) => amend.amendRel(A.n, ext);
  const decl = amend.readDeclaration(ctx, A.n);
  return {
    n: A.n, status: A.status, items, rejections: A.rejections || 0,
    basePlan: A.basePlan, baseRequirements: A.baseRequirements,
    files: { basePlan: rel("base-plan.md"), json: rel("json"), md: rel("md"), requirements: rel("requirements.md") },
    existing: { json: Boolean(decl.decl), md: existsSync(abs(rel("md"))), requirements: existsSync(abs(rel("requirements.md"))) },
    lastRejection: rej ? { file: rej.file, note: rej.note, at: rej.at } : null,
    template: { schemaVersion: 1, changeId: id, amendment: A.n, items: A.items, basePlan: A.basePlan, baseRequirements: A.baseRequirements, summary: "<one line>", rules: [{ item: A.items[0], location: "## Overview", old: "<quoted from the current plan>", new: "<the new rule>" }], acs: [], affectedPhases: [], newPhases: [], scope: { added: [] }, requirements: null },
  };
}

function planRevisionOf(text) {
  const fm = markdown.parseFrontmatter(text).data || {};
  return Number.isInteger(fm.plan_revision) ? fm.plan_revision : null;
}

function planFacts() {
  const gated = gatedPlanHashes();
  const history = historyFiles();
  const exists = existsSync(abs(PLAN));
  const hash = exists ? hashOf(PLAN) : null;
  const revision = exists ? planRevisionOf(read(PLAN)) : null;
  const isGated = Boolean(hash) && gated.includes(hash);
  const maxHist = Math.max(0, ...history.map((h) => h.revision));
  const nextRevision = !exists ? Math.max(1, gated.length + 1, maxHist + 1)
    : isGated ? Math.max((revision || 0) + 1, gated.length + 1, maxHist + 1)
      : Math.max(revision || 1, gated.length + 1, maxHist + 1);
  return { exists, sha256: hash, revision, gatedHashes: gated, isGated, pinned: run.pins.plan, history, nextRevision, briefExists: existsSync(abs(BRIEF)) };
}

/** Keep the gated plan revision verbatim before it is edited (idempotent, skill-owned output). */
function keepGatedRevision() {
  if (!existsSync(abs(PLAN))) return null;
  const text = read(PLAN);
  const hash = markdown.planRevisionHash(text);
  if (!gatedPlanHashes().includes(hash)) return null;
  const have = historyFiles().find((h) => h.planHash === hash);
  if (have) return { path: have.path, created: false };
  const rev = planRevisionOf(text) || gatedPlanHashes().indexOf(hash) + 1;
  let rel = `${HISTORY}/plan-r${rev}.md`;
  if (existsSync(abs(rel))) rel = `${HISTORY}/plan-r${Math.max(...historyFiles().map((h) => h.revision)) + 1}.md`;
  util.mkdirp(abs(HISTORY));
  util.atomicWrite(abs(rel), readFileSync(abs(PLAN)));
  return { path: rel, created: true };
}

function reviewFacts() {
  const d = abs("reviews");
  if (!existsSync(d)) return null;
  const files = readdirSync(d).filter((f) => /^plan-review-r\d+\.md$/.test(f)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
  if (!files.length) return null;
  const rel = `reviews/${files[files.length - 1]}`;
  const rep = markdown.parseReview(read(rel), "plan");
  return {
    path: rel, sha256: util.fileHash(abs(rel)), reviewedPlan: rep.header["plan sha256"] || null, verdict: rep.header.verdict || null,
    findings: rep.findings, blocking: rep.blocking.map((f) => f.id), parseErrors: rep.errors,
  };
}

function lastPlanRejection() {
  const rej = ctx.approvals().filter((a) => a.subject === "plan" && a.decision === "rejected").pop();
  return rej ? { file: rej.file, note: rej.note, at: rej.at } : null;
}

function researchFacts() {
  const decisions = ctx.approvals().filter((a) => a.subject === "research");
  const last = decisions[decisions.length - 1] || null;
  return {
    exists: existsSync(abs(RESEARCH)), sha256: hashOf(RESEARCH),
    lastDecision: last ? { decision: last.decision, at: last.at, note: last.note } : null,
    declined: last?.decision === "rejected",
  };
}

function priorHandoffs() {
  const d = abs("handoffs");
  if (!existsSync(d)) return [];
  return readdirSync(d).filter((f) => /^plan-a\d+\.json$/.test(f)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0])).map((f) => {
    try {
      const h = JSON.parse(readFileSync(join(d, f), "utf8"));
      return { file: `handoffs/${f}`, status: h.status, proposal: h.proposal ?? null, summary: h.summary, blockers: h.blockers, questions: h.questions };
    } catch {
      return { file: `handoffs/${f}`, status: "unreadable" };
    }
  });
}

function attemptInfo() {
  return { id: planAttempt.id, number: planAttempt.number, step: planAttempt.step, handoffFile, handoffRepairs: planAttempt.handoffRepairs || 0 };
}

// ---------------------------------------------------------------- check

/** How many of the snapshot's acceptance criteria the plan's mapping table covers, by verification type. */
function acMappingCount(acIds, rows) {
  const mapped = acIds.filter((a) => rows.some((r) => r.ac === a));
  const by = { automated: 0, "ui-qa": 0, manual: 0 };
  for (const a of mapped) { const t = rows.find((r) => r.ac === a).type; if (t in by) by[t]++; }
  return { total: acIds.length, mapped: mapped.length, byType: by };
}

function sectionTitles(body) {
  return markdown.sections(body).map((s) => s.title.trim());
}

function fileEntries(planText) {
  const outp = [];
  for (const ph of markdown.sections(markdown.parseFrontmatter(planText).body)) {
    const m = ph.title.match(/^(?:Phase|Faza) (\d+):/);
    if (!m) continue;
    for (const line of ph.text.split("\n")) {
      const f = line.match(/^\*\*File\*\*:\s*`([^`]+)`/);
      if (f) outp.push({ phase: `P${m[1]}`, path: f[1].trim() });
    }
  }
  return outp;
}

function stability(current, previousText) {
  const errors = [];
  const prev = markdown.parseProgress(previousText);
  const cur = markdown.parseProgress(current);
  const prevPhases = markdown.parsePlanPhases(previousText);
  const curPhases = markdown.parsePlanPhases(current);
  const maxPrev = Math.max(0, ...prev.phases.map((p) => p.n));
  for (const c of cur.phases) {
    const p = prev.phases.find((x) => x.n === c.n);
    if (!p) {
      if (c.n <= maxPrev) errors.push(`Phase ${c.n} reuses a retired step number; new steps start at P${maxPrev + 1}`);
      continue;
    }
    const pn = prevPhases.find((x) => x.n === c.n)?.name ?? p.name;
    const cn = curPhases.find((x) => x.n === c.n)?.name ?? c.name;
    if (pn !== cn) errors.push(`P${c.n} was "${pn}" in the previous revision; keep the name or retire the number`);
    if (p.name !== c.name) errors.push(`Progress "### Phase ${c.n}: ${c.name}" was "${p.name}"; Progress headings keep their names`);
    const maxIdx = Math.max(0, ...p.rows.map((r) => r.idx));
    for (const r of c.rows) {
      const old = p.rows.find((x) => x.idx === r.idx);
      if (old && old.title !== r.title) errors.push(`row ${r.id} was "${old.title}"; row titles never change (add a note in the phase block instead)`);
      if (!old && r.idx <= maxIdx) errors.push(`row ${r.id} reuses a retired index; new rows in P${c.n} start at ${c.n}.${maxIdx + 1}`);
    }
  }
  return errors;
}

function check() {
  const errors = [];
  const warnings = [];
  const snap = snapshotFacts();
  const prof = profileFacts();
  if (!existsSync(abs(PLAN))) return { ok: false, errors: [`${PLAN} does not exist`], warnings };
  const text = read(PLAN);
  if (!snap.requirements.matches) errors.push(`${snap.requirements.path} does not match the frozen requirements pin`);
  if (snap.ticketEditedSinceApproval) errors.push("the ticket changed after its snapshot was frozen; the plan gate returns the run to intake until the change is approved (AS-06)");
  if (prof.exists && !prof.matchesPin) errors.push(`${PROFILE} changed since entry (pinned ${short(prof.pinned)}, now ${short(prof.sha256)})`);

  // 1 · The runner's own I2 gate, with the context cp gate <id> plan passes (steps.mjs routePlan; amend.mjs in amend mode).
  let v;
  if (amendMode) {
    // The amendment declaration, eligibility (a refusal means the full replanning route) and the normal plan validation against
    // the amended requirements. These are the checks `cp gate <id> plan` runs for an amend attempt.
    const ac = amend.amendmentChecks(ctx);
    v = { hash: ac.planHash, errors: [] };
    errors.push(...ac.soft.map((e) => (e.startsWith("I2: ") ? e : `amendment: ${e}`)));
    errors.push(...ac.hard.map((e) => `refused, the full replanning route applies: ${e}`));
  } else {
    v = validators.validatePlan(text, {
      requirementsHash: run.pins.requirements, baseSha: run.repository.baseSha,
      researchHash: hashOf(RESEARCH), acs: snap.acs.map((a) => a.id), profile: prof.profile,
      // The runner's I2 gate also checks the ticket and the document pins (contracts-v2 §6.2), with the same context as `cp gate <id> plan`.
      ticket: run.source.ref, docs: run.pins.docs || {},
    });
    errors.push(...v.errors.map((e) => `I2: ${e}`));
  }

  const fm = markdown.parseFrontmatter(text);
  const data = fm.data || {};
  const body = fm.body;
  const phases = markdown.parsePlanPhases(text);
  const progress = markdown.parseProgress(text);

  // 2 · NFRs: the plan cites each NFR of the frozen NFR document, or says it does not apply (contracts-v2 §6.2).
  for (const n of snap.nfrs) if (!new RegExp(`\\b${n.id}\\b`).test(text)) warnings.push(`${n.id} (${n.category ?? "no category"}) is neither cited nor ruled out in plan.md: cite it where it constrains a step, or say it does not apply`);

  const knownNfr = new Set(snap.nfrs.map((n) => n.id));
  for (const id of new Set(text.match(/\bNFR-\d+\b/g) || [])) if (!knownNfr.has(id)) warnings.push(`${id} is cited in plan.md but is not in the frozen NFR document: fix the ID or drop the citation`);

  // 3 · Plan revision and step-ID stability against the previous gated revision.
  const pf = planFacts();
  if (!pf.isGated && Number.isInteger(data.plan_revision) && data.plan_revision < pf.nextRevision) {
    errors.push(`plan_revision must be ${pf.nextRevision}: ${pf.gatedHashes.length} earlier revision(s) passed I2`);
  }
  const lastGated = pf.gatedHashes[pf.gatedHashes.length - 1];
  if (lastGated && !pf.isGated) {
    const prev = pf.history.filter((h) => pf.gatedHashes.includes(h.planHash)).pop();
    if (!prev) errors.push(`the previous gated revision ${short(lastGated)} is not kept in ${HISTORY}/; step-ID stability cannot be checked (restore it as plan.md and run inspect, which keeps it)`);
    else errors.push(...stability(text, read(prev.path)).map((e) => `stability vs ${prev.path}: ${e}`));
  }

  // 4 · Steps: checks per phase, pending Progress.
  for (const d of phases) if (d.criteria.automated.length === 0) errors.push(`P${d.n} has no Automated Verification bullet; every step needs a runnable check`);
  const doneCheckpoints = amendMode ? baselineFacts().checkpoints : [];
  for (const p of progress.phases) for (const r of p.rows) if ((r.done || r.sha) && !doneCheckpoints.includes(p.id)) errors.push(`Progress row ${r.id} must be pending with no SHA; only implementing skills flip rows and only the runner appends SHAs`);
  for (const d of phases) if (d.skill === "tdd" && !d.criteria.automated.some((c) => /`[^`]+`/.test(c))) warnings.push(`P${d.n} is tdd but no Automated bullet names a command`);

  // 5 · Acceptance mapping beyond the I2 shape check.
  const map = markdown.parseAcceptanceMapping(text).rows;
  for (const ac of snap.acs) {
    const row = map.find((r) => r.ac === ac.id);
    if (!row) continue;
    const ph = phases.find((p) => p.id === row.step);
    if (ac.ui && row.type !== "ui-qa") errors.push(`${ac.id} is marked (UI) in the snapshot; map it to ui-qa`);
    if (!ac.ui && row.type === "ui-qa") warnings.push(`${ac.id} is not marked (UI) but is mapped to ui-qa`);
    if (!ph) continue;
    if (row.type === "automated" && row.detail && !ph.criteria.automated.some((c) => c.replace(/`/g, "").includes(row.detail))) {
      errors.push(`${ac.id}: the command "${row.detail}" is not in an Automated Verification bullet of ${row.step}`);
    }
    if (row.type === "manual" && !ph.criteria.manual.some((c) => new RegExp(`\\b${ac.id}\\b`).test(c))) {
      errors.push(`${ac.id}: ${row.step} needs a Manual Verification bullet that names ${ac.id}`);
    }
    if (row.type === "ui-qa" && !/states?\s*:/i.test(row.detail || "")) errors.push(`${ac.id}: the ui-qa row must list the expected states ("states: …")`);
  }

  // 6 · Scope covers every file the phases name.
  const sc = markdown.parseScopeBlock(text).scope || {};
  const protectedGlobs = [...(prof.protectedPaths || []), "context/changes/**"];
  for (const f of fileEntries(text)) {
    if (util.matchesAny(f.path, protectedGlobs)) errors.push(`${f.phase} names ${f.path}, a protected path; the scope gate blocks it`);
    else if (util.matchesAny(f.path, sc.prohibited || [])) errors.push(`${f.phase} names ${f.path}, which the plan's scope prohibits`);
    else if (!util.matchesAny(f.path, [...(sc.allowed || []), ...(sc.requires_approval || [])])) errors.push(`${f.phase} names ${f.path}, which no allowed or requires_approval glob covers`);
  }

  // 7 · Questions: none open in the final plan, every planning question cited.
  const lf = ledgerFacts();
  if (/\bTBD\b/.test(body)) errors.push("plan.md contains TBD; resolve it, ask it, or record it as an assumption");
  const planAndBrief = text + "\n" + (existsSync(abs(BRIEF)) ? read(BRIEF) : "");
  for (const q of lf.openForPlanning) if (!new RegExp(`\\b${q.id}\\b`).test(text)) errors.push(`open question ${q.id} (owner ${q.owner}) is not addressed in plan.md; cite it with the answer the plan adopts`);
  for (const qid of lf.askedDuringPlanning) {
    const q = lf.resolved.find((x) => x.id === qid);
    if (q && !new RegExp(`\\b${qid}\\b`).test(planAndBrief)) errors.push(`${qid} was answered during planning but neither plan.md nor the brief cites it`);
  }

  // 8 · Required sections and references.
  const titles = sectionTitles(body);
  for (const s of PLAN_SECTIONS) if (!titles.includes(s)) errors.push(`plan.md is missing ## ${s}`);
  if (!phases.length) errors.push("plan.md has no ## Phase N: block");
  const refs = markdown.findSection(body, "References")?.text || "";
  if (!refs.includes(`${hd}/requirements.md`)) errors.push(`## References must cite the frozen ${hd}/requirements.md`);
  if (!existsSync(abs(BRIEF))) errors.push(`${BRIEF} does not exist`);
  else {
    const b = read(BRIEF);
    if (!/^> Full plan:/m.test(b)) errors.push(`${BRIEF} needs the "> Full plan:" line`);
    const bt = sectionTitles(b);
    for (const s of BRIEF_SECTIONS) if (!bt.includes(s)) errors.push(`${BRIEF} is missing ## ${s}`);
  }

  // 9 · Planning is read-only on code.
  const bl = baselineFacts();
  if (!bl.exists) errors.push(`the run worktree ${bl.worktree} is missing`);
  else if (!bl.implementationStarted && (!bl.clean || !bl.atExpectedHead)) errors.push(`the worktree must stay clean at the base commit during planning (head ${String(bl.headSha).slice(0, 7)}, ${bl.dirty.length} changed path(s))`);
  else if (bl.implementationStarted && !bl.clean) warnings.push("the worktree has uncommitted changes from an earlier step; the replan must account for them");

  return {
    ok: errors.length === 0, errors, warnings,
    planSha256: v.hash, planRevision: data.plan_revision ?? null,
    steps: phases.map((d) => ({ id: d.id, name: d.name, skill: d.skill, automated: d.criteria.automated.length, manual: d.criteria.manual.length })),
    mapping: map.map((r) => ({ ac: r.ac, step: r.step, type: r.type })),
    // The AC count the handoff reports is counted from plan.md here, never typed by the model.
    acMapping: acMappingCount(snap.acs.map((a) => a.id), map),
    scope: sc,
  };
}

// ---------------------------------------------------------------- inspect

function inspect() {
  const base = { changeId: id, run: { stage: run.stage, status: run.status, blocker: run.blocker }, lightRoute: run.lightRoute?.status === "full" ? null : run.lightRoute ?? null };
  if (disabled) stop("disabled", "the kill switch is on", "a human runs cp enable", base);
  if (run.stage !== "planning") stop("wrong-stage", `cp-plan runs in stage planning; the run is in ${run.stage}`, `run the runner's next action (cp status ${id})`, base);
  if (!planAttempt) {
    const other = attempt ? ` (open attempt ${attempt.id} belongs to ${attempt.skill || attempt.kind})` : "";
    stop("no-attempt", `no open cp-plan attempt${other}`, attempt ? `cp gate ${id} … or cp resume ${id}` : `cp start ${id} plan`, base);
  }
  if (existsSync(abs(handoffFile))) {
    const errFile = handoffFile.replace(/\.json$/, ".errors.json");
    if (existsSync(abs(errFile)) && planAttempt.handoffRepairs > 0) {
      return out({ ...base, case: "handoff-repair", action: "repair-handoff", attempt: attemptInfo(), errors: JSON.parse(readFileSync(abs(errFile), "utf8")).errors, detail: `fix only ${handoffFile} with: cp-plan.mjs handoff … --repair` });
    }
    stop("handoff-written", `${handoffFile} already exists for this attempt`, `cp gate ${id} plan`, base);
  }
  const l = ledgerFacts();
  if (!l.valid) stop("ledger-invalid", l.errors.join("; "), "repair questions.json by hand, then cp resume --clear", base);
  const facts = {
    ...base,
    attempt: attemptInfo(),
    snapshot: snapshotFacts(),
    baseline: baselineFacts(),
    profile: (({ profile, ...rest }) => rest)(profileFacts()),
    research: researchFacts(),
    ledger: l,
    plan: planFacts(),
    review: reviewFacts(),
    lastRejection: lastPlanRejection(),
    lastGateReturn: lastI2Return(),
    lessons: existsSync(join(root, LESSONS)) ? LESSONS : null,
    priorHandoffs: priorHandoffs(),
  };
  const blocked = (code, detail, clearedBy) => out({ ...facts, case: code, action: "blocked-handoff", blocker: { code, detail }, clearedBy }, 3);
  const s = facts.snapshot, b = facts.baseline, p = facts.profile;
  // A damaged snapshot can't be cited at its pin, so no valid handoff exists: stop and let the operator restore it.
  if (!s.handoffJson || !s.requirements.current) stop("snapshot-missing", `${hd}/handoff.json or requirements.md is missing`, `restore the frozen ${hd}/ folder from the primary checkout's history, then run /cp-plan ${id} again (the attempt stays open)`, facts);
  if (!s.requirements.matches) stop("snapshot-tampered", `${hd}/requirements.md no longer matches the frozen hash ${short(s.requirements.pinned)}`, `restore ${hd}/requirements.md byte-for-byte, then run /cp-plan ${id} again (the attempt stays open)`, facts);
  if (s.ticketEditedSinceApproval) blocked("stale-requirements", "the ticket changed after its snapshot was frozen; the plan gate returns the run to intake (AS-06)", `restore the ticket, or let the user approve the new revision: cp resume ${id} --clear, then cp advance; then cp start ${id} plan`);
  if (!p.exists || !p.matchesPin) blocked("profile-drift", `${PROFILE} ${p.exists ? `changed since entry (pinned ${short(p.pinned)}, now ${short(p.sha256)})` : "is missing"}`, `restore the pinned profile, then cp resume ${id} --clear; otherwise close and restart the run`);
  if (!b.exists) blocked("worktree-missing", `the run worktree ${b.worktree} is missing`, "recreate it at the base commit or close the run");
  if (!b.implementationStarted && (!b.clean || !b.atExpectedHead)) blocked("worktree-not-at-base", `the worktree is at ${String(b.headSha).slice(0, 7)} with ${b.dirty.length} changed path(s); planning needs it clean at the base commit ${String(b.baseSha).slice(0, 7)}`, `restore the worktree to ${b.baseSha}, then cp resume ${id} --clear and cp start ${id} plan`);
  // Before anything edits a plan that passed I2, keep it so check can hold step IDs stable.
  const kept = keepGatedRevision();
  if (kept) facts.plan = { ...planFacts(), kept };
  const mode = l.firstOpenBlocking ? "resume-question" : amendMode ? "amend" : facts.plan.exists || facts.priorHandoffs.length ? "revise" : "draft";
  if (amendMode) facts.amendment = amendFacts();
  return out({ ...facts, case: "ready", action: mode });
}

// ---------------------------------------------------------------- ask

function ask() {
  if (disabled) stop("disabled", "the kill switch is on", "a human runs cp enable");
  if (!planAttempt) stop("no-attempt", "no open cp-plan attempt; questions are appended only inside an attempt", `cp start ${id} plan`);
  const text = typeof args.text === "string" ? args.text.trim() : "";
  const recommended = typeof args.recommended === "string" ? args.recommended.trim() : "";
  if (!text || !recommended) usage('usage: ask --id <id> --text "<question>" --recommended "<recommended answer>" [--blocking true|false] [--owner approver|cp-research|cp-plan]');
  const blocking = args.blocking === undefined || args.blocking === true || String(args.blocking) === "true";
  const owner = typeof args.owner === "string" ? args.owner : blocking ? "approver" : "cp-plan";
  const l = ctx.ledger();
  const dup = l.questions.find((q) => q.status === "open" && q.text === text);
  if (dup) return out({ case: "exists", question: dup });
  const n = Math.max(0, ...l.questions.map((q) => Number(q.id.slice(2)))) + 1;
  const q = { id: `Q-${n}`, text, recommendedAnswer: recommended, blocking, status: "open", owner, askedAt: util.nowIso(), answer: null, resolvedAt: null };
  l.questions.push(q);
  const errs = validators.validateLedger(l);
  if (errs.length) stop("ledger-invalid", errs.join("; "), "repair questions.json by hand");
  util.atomicWriteJson(abs(LEDGER), l);
  out({ case: "appended", question: q, answerCommand: blocking ? `node .cp/harness/bin/cp.mjs answer ${id} ${q.id} --answer "<answer>"` : null });
}

// ---------------------------------------------------------------- handoff

function skillHash() {
  const files = [];
  const walk = (d) => {
    for (const f of readdirSync(d).sort()) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  };
  files.push(join(SKILL_DIR, "SKILL.md"));
  for (const d of ["references", "scripts"]) if (existsSync(join(SKILL_DIR, d))) walk(join(SKILL_DIR, d));
  const parts = files.map((p) => `--- ${relative(SKILL_DIR, p).split(sep).join("/")}\n${util.normalizeBytes(readFileSync(p)).toString("utf8")}`);
  return util.revisionHash(parts.join("\n"));
}

function handoff() {
  if (disabled) stop("disabled", "the kill switch is on", "a human runs cp enable");
  if (!planAttempt) stop("no-attempt", "no open cp-plan attempt", `cp start ${id} plan`);
  const status = args.status;
  if (!["completed", "needs-input", "blocked"].includes(status)) usage("--status completed|needs-input|blocked");
  const summary = typeof args.summary === "string" ? args.summary.trim() : "";
  if (!summary) usage("--summary is required");
  const proposal = args.proposal === undefined ? null : String(args.proposal);
  if (proposal !== null && proposal !== "research") usage("--proposal research is the only proposal");
  if (proposal && status !== "needs-input") usage("--proposal research goes with --status needs-input");
  const repair = args.repair === true;
  if (existsSync(abs(handoffFile)) && !(repair && planAttempt.handoffRepairs > 0)) {
    stop("handoff-written", `${handoffFile} already exists; one handoff per attempt`, `cp gate ${id} plan`);
  }
  if (repair && planAttempt.handoffRepairs <= 0) stop("no-repair-pending", "the runner has not opened a handoff repair pass", `cp gate ${id} plan`);

  const blockers = (args.blocker || []).map((b) => {
    const [code, ...rest] = String(b).split("=");
    return { code: code.trim(), detail: rest.join("=").trim() };
  });
  if (blockers.some((b) => !b.code || !b.detail)) usage("--blocker code=detail");
  const untrusted = (args.untrusted || []).map((u) => {
    const [source, ...rest] = String(u).split("=>");
    return { source: source.trim(), text: rest.join("=>").trim() };
  });
  if (untrusted.some((u) => !u.source || !u.text)) usage('--untrusted "source=>text"');

  const l = ctx.ledger();
  const openBlocking = l.questions.filter((q) => q.status === "open" && q.blocking).map((q) => q.id);
  const researchQs = l.questions.filter((q) => q.status === "open" && q.owner === "cp-research").map((q) => q.id);
  if (status === "completed" && blockers.length) usage("completed takes no --blocker");
  if (status === "needs-input" && blockers.length) usage("needs-input takes no --blocker (the runner routes it by its questions)");
  if (status === "blocked" && !blockers.length) usage("blocked needs at least one --blocker code=detail");
  if (status === "completed" && openBlocking.length) stop("questions-open", `blocking question(s) ${openBlocking.join(", ")} are open`, "use --status needs-input, or wait for cp answer");
  if (status === "needs-input" && proposal && !researchQs.length) stop("no-research-question", "a research proposal needs open questions with owner cp-research in the ledger", "append them with ask --blocking false --owner cp-research");
  if (status === "needs-input" && !proposal && !openBlocking.length) stop("no-open-question", "needs-input requires an open blocking question in the ledger", "append one with ask, or use --status completed");
  const routed = blockers.find((b) => ROUTED_BLOCKERS[b.code]);
  if (status === "blocked" && routed && !openBlocking.length) {
    stop("no-open-question", `${routed.code} returns the run to ${ROUTED_BLOCKERS[routed.code]}, which resumes from the ledger; record the decision as a blocking question first`, "ask --id … --text … --recommended … (blocking, owner approver)");
  }

  let checkResult = null;
  let summaryOut = summary;
  if (status === "completed") {
    checkResult = check();
    if (!checkResult.ok) out({ case: "check-failed", action: "fix-plan", ...checkResult }, 4);
    // A count typed into the summary that disagrees with the plan is refused; the computed count is appended to the summary.
    const c = checkResult.acMapping;
    const bad = (m) => stop("summary-count-mismatch", `the summary says "${m}", but plan.md maps ${c.mapped}/${c.total} (automated ${c.byType.automated}, ui-qa ${c.byType["ui-qa"]}, manual ${c.byType.manual})`, "drop the hand count from --summary; the handoff adds the count it computes from plan.md");
    for (const m of summary.matchAll(/\b(\d+)\s*(?:\/|of)\s*(\d+)\b(?=[^.]{0,40}\b(?:AC|ACs|acceptance|criteria|mapped|mapping)\b|\s*(?:AC|ACs)\b)/gi)) {
      if (Number(m[1]) !== c.mapped || Number(m[2]) !== c.total) bad(m[0]);
    }
    for (const m of summary.matchAll(/\b(?:AC\s+mapping|mapping|mapped)\W{0,3}(\d+)\s*(?:\/|of)\s*(\d+)\b/gi)) if (Number(m[1]) !== c.mapped || Number(m[2]) !== c.total) bad(m[0]);
    for (const m of summary.matchAll(/\b(\d+)\s*(automated|ui-qa|manual)\b(?!\s+(?:checks?|tests?|verification|commands?|steps?|bullets?|criteria|phases?))/gi)) if (Number(m[1]) !== c.byType[m[2].toLowerCase()]) bad(m[0]);
    for (const m of summary.matchAll(/\ball\s+(\d+)\s+ACs?\b/gi)) if (Number(m[1]) !== c.total || c.mapped !== c.total) bad(m[0]);
    summaryOut = `${summary} [AC mapping counted from plan.md: ${c.mapped}/${c.total} mapped; automated ${c.byType.automated}, ui-qa ${c.byType["ui-qa"]}, manual ${c.byType.manual}]`;
  }

  // Inputs: what the plan was based on. Paths follow README decision 7.
  const inputs = [];
  const push = (arr, rel) => { const h = hashOf(rel); if (h && !arr.some((x) => x.path === rel)) arr.push({ path: rel, sha256: h }); };
  // The frozen snapshot is listed only at its pinned revision; a changed one is reported as a blocker instead.
  if (hashOf(`${hd}/requirements.md`) === run.pins.requirements) push(inputs, `${hd}/requirements.md`);
  for (const d of snapshotFacts().docs) if (d.matches) push(inputs, d.frozen);
  push(inputs, `${hd}/handoff.json`);
  push(inputs, RESEARCH);
  push(inputs, LEDGER);
  const rv = reviewFacts();
  if (rv) push(inputs, rv.path);
  if (amendMode) push(inputs, amend.amendRel(run.amendment.n, "base-plan.md"));
  for (const h of historyFiles()) push(inputs, h.path);
  push(inputs, LESSONS);

  const outputs = [];
  if (status === "completed") {
    push(outputs, PLAN);
    push(outputs, BRIEF);
  }
  for (const h of historyFiles()) push(outputs, h.path);
  push(outputs, LEDGER);
  if (amendMode && status === "completed") for (const ext of ["json", "md", "requirements.md"]) push(outputs, amend.amendRel(run.amendment.n, ext));

  const questions = status === "completed" ? [] : proposal ? researchQs : openBlocking;
  const h = {
    schemaVersion: 1, changeId: id, step: planAttempt.step, attempt: planAttempt.number,
    skill: "cp-plan", skillHash: skillHash(),
    inputs, outputs, status, summary: summaryOut,
    blockers: status === "blocked" ? blockers : [],
    questions,
    ...(proposal ? { proposal } : {}),
    untrustedInstructions: untrusted,
  };

  // Pre-validate exactly as cp gate does (steps.mjs cmdGateSkill → validateHandoff).
  const p = run.pins, pinned = {};
  if (p.requirements) pinned[`${hd}/requirements.md`] = p.requirements;
  if (p.plan) pinned[PLAN] = amend ? amend.pendingPlanHash(ctx) : p.plan;
  const errors = validators.validateHandoff(h, {
    run, attempt: planAttempt, expectedSkill: "cp-plan",
    ledgerIds: new Set(l.questions.map((q) => q.id)),
    revisionOf: (rel) => hashOf(rel), pinned, requiredInputs: [`${hd}/requirements.md`],
  });
  if (errors.length) out({ case: "handoff-invalid", action: "stop", errors, handoff: h }, 4);
  util.atomicWriteJson(abs(handoffFile), h);
  const expect = status === "completed" ? (amendMode ? "I2 amend pass → the amendment approval (cp decision), or a fresh plan-review first when the profile sets amendments.review: fresh" : "I2 pass → plan-review (run cp-plan-review in a fresh session)")
    : proposal ? "wait research-proposed (approver decides)"
      : status === "needs-input" ? "wait question-open (answer with cp answer)"
        : routed ? `return to ${ROUTED_BLOCKERS[routed.code]}` : `block ${blockers[0].code}`;
  out({ case: "written", file: handoffFile, handoff: h, planSha256: checkResult?.planSha256 ?? null, operatorRunsNext: `node .cp/harness/bin/cp.mjs gate ${id} plan`, expect });
}

// ---------------------------------------------------------------- dispatch

if (sub === "inspect") inspect();
else if (sub === "ask") ask();
else if (sub === "check") {
  if (!["planning", "plan-review", "plan-approval"].includes(run.stage)) stop("wrong-stage", `run is in ${run.stage}`, `cp status ${id}`);
  const r = check();
  out({ case: r.ok ? "pass" : "fail", ...r }, r.ok ? 0 : 4);
} else handoff();
