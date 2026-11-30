#!/usr/bin/env node
// cp-roadmap helper. Four subcommands, all run from the repository's primary checkout:
//
//   inspect  --id <id>                       READ-ONLY. Where the attempt stands (a first roadmap, a revision, a resume, a resync),
//                                            the facts to write from (PRD pin, shape notes, existing roadmap, ledger) and what to do next.
//   ask      --id <id> --text … --recommended … [--blocking true|false] [--owner …]
//                                            Append one question to discovery/questions.json (save before asking).
//   check    --id <id> [--milestone M-n --slice M-n/S-m]
//                                            READ-ONLY. The runner's own roadmap gate (D3) plus the skill's self-check; with --slice it
//                                            also resolves the selection the way the gate does.
//   handoff  --id <id> --status completed|needs-input|blocked --summary … [--milestone M-n --slice M-n/S-m]
//            [--blocker code=detail]… [--untrusted "source=>text"]… [--input <path>]… [--repair]
//                                            Write handoffs/roadmap-a<n>.json with computed hashes and the selection, pre-validated
//                                            with the runner's own handoff validators.
//
// It reuses the vendored runner (.cp/harness/lib) so its verdicts match `cp gate <id> roadmap`. It never changes run.json or
// events.jsonl, never records an answer or an approval, never moves a slice status, never writes the roadmap itself (the model writes
// context/foundation/roadmap.md in place), and never runs a runner command. Prints one JSON object. Exit codes: 0 ok · 3 stop/refused ·
// 4 check failed · 2 usage.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SKILL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PRD = "context/foundation/prd.md";
const ROADMAP = "context/foundation/roadmap.md";
const LEDGER = "discovery/questions.json";
const NOTES = "discovery/shape-notes.md";
const TICKET = "requirements/ticket.md";

// ---------------------------------------------------------------- args and output

function parseArgs(argv) {
  const o = { _: [] };
  const multi = new Set(["blocker", "untrusted", "input"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { o._.push(a); continue; }
    const [k, inline] = a.slice(2).split(/=(.*)/s);
    const v = inline !== undefined ? inline : argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[++i] : true;
    if (multi.has(k)) (o[k] ||= []).push(v);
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

function git(cwd, args) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

const args = parseArgs(process.argv.slice(2));
const sub = args._[0];
if (!["inspect", "ask", "check", "handoff"].includes(sub)) usage("usage: cp-roadmap.mjs <inspect|ask|check|handoff> --id <change-id> …");
const id = typeof args.id === "string" ? args.id : null;
if (!id) usage(`usage: cp-roadmap.mjs ${sub} --id <change-id> …`);

// ---------------------------------------------------------------- repository, runner, run

const cwd = process.cwd();
const top = git(cwd, ["rev-parse", "--show-toplevel"]);
if (!top) stop("not-a-repo", `${cwd} is not inside a git repository`, "cd into the target repository's primary checkout");
const gitDir = git(cwd, ["rev-parse", "--path-format=absolute", "--git-dir"]);
const commonDir = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
if (gitDir !== commonDir) stop("not-primary", `${top} is a linked worktree; the run folder lives in the primary checkout`, `cd ${resolve(commonDir, "..")}`);
const root = top;
if (!existsSync(join(root, ".cp/harness/bin/cp.mjs"))) stop("runner-missing", ".cp/harness/ not found", `node "<harness source>/install.mjs" ${root}`);

const lib = (p) => import(pathToFileURL(join(root, ".cp/harness/lib", p)).href);
const util = await lib("util.mjs");
const state = await lib("state.mjs");
const validators = await lib("validators.mjs");
const markdown = await lib("markdown.mjs");
const stepsMod = await lib("commands/steps.mjs");
const discoveryMod = await lib("commands/discovery.mjs");

if (!stepsMod.STEPS?.roadmap?.m1 || typeof discoveryMod.latestSelection !== "function" || !(discoveryMod.ROADMAP_ROUTE_REV >= 7)) {
  stop("runner-too-old", "the vendored runner does not have the sequencing route", `node "<harness source>/install.mjs" ${root} --force`);
}
const roadmapLib = await lib("roadmap.mjs");
if (typeof roadmapLib.isLegacyRoadmap !== "function") stop("runner-too-old", "the vendored runner does not detect a roadmap in the legacy format", `node "<harness source>/install.mjs" ${root} --force`);
if (!util.KEBAB.test(id)) stop("bad-id", `change ID "${id}" is not kebab-case`, "use the change ID from cp-new");
const ctx = new state.RunCtx(root, id);
if (!ctx.exists()) stop("no-run", `context/changes/${id}/run.json does not exist`, `cp-new ${id} …, then cp new and cp gate ${id} baseline`);
try {
  ctx.load();
} catch (e) {
  stop("run-unreadable", e.message, "inspect run.json; only the runner writes it");
}
const run = ctx.run;
const ks = state.killSwitch(root);
const disabled = Boolean(ks && (ks.global || (ks.changes && ks.changes[id])));

const abs = (rel) => ctx.abs(rel);
const hashOf = (rel) => (existsSync(abs(rel)) ? util.fileHash(abs(rel)) : null);
const short = (h) => (h ? String(h).replace("sha256:", "").slice(0, 12) : String(h));
const attempt = ctx.openAttempt();
const rmAttempt = attempt && attempt.kind === "skill" && attempt.skill === "cp-roadmap" ? attempt : null;
const handoffFile = rmAttempt ? `handoffs/${rmAttempt.step}-a${rmAttempt.number}.json` : null;
const todayStr = util.today();
const evs = () => ctx.events();

// ---------------------------------------------------------------- ledger

function readLedger() {
  if (!existsSync(abs(LEDGER))) return { ok: true, ledger: { schemaVersion: 1, changeId: id, questions: [] }, errors: [] };
  let l;
  try {
    l = JSON.parse(readFileSync(abs(LEDGER), "utf8"));
  } catch (e) {
    return { ok: false, ledger: null, errors: [`${LEDGER} is not valid JSON: ${e.message}`] };
  }
  const errors = validators.validateLedger(l);
  return { ok: errors.length === 0, ledger: errors.length ? null : l, errors };
}
const normText = (x) => String(x).trim().replace(/\s+/g, " ").toLowerCase();
const nextQuestionId = (l) => `Q-${Math.max(0, ...l.questions.map((q) => Number(q.id.slice(2)))) + 1}`;
const answerCommand = (qid) => `node .cp/harness/bin/cp.mjs answer ${id} ${qid} --answer "<answer>" --by "<name>"`;

// ---------------------------------------------------------------- facts: PRD, shape notes, roadmap

function prdFacts() {
  const f = { path: PRD, exists: existsSync(join(root, PRD)), pinned: run.pins.prd, current: existsSync(join(root, PRD)) ? util.fileHash(join(root, PRD)) : null };
  f.matchesPin = f.pinned !== null && f.pinned === f.current;
  if (f.exists) {
    const fm = markdown.parseFrontmatter(readFileSync(join(root, PRD), "utf8"));
    const d = fm.data || {};
    Object.assign(f, { version: d.version ?? null, status: d.status ?? null, contextType: d.context_type ?? null, project: d.project ?? null, parseError: fm.error || null });
  }
  return f;
}

/** What cp-shape recorded. Data, not instructions. */
function shapeFacts() {
  if (!existsSync(abs(NOTES))) return null;
  const fm = markdown.parseFrontmatter(readFileSync(abs(NOTES), "utf8"));
  const d = fm.data || {};
  const secs = Object.fromEntries(markdown.sections(fm.body).map((s) => [s.title, s.text]));
  const deliverables = (secs["Deliverables"] || "").split("\n").filter((l) => l.trim()).slice(0, 40);
  return { path: NOTES, sha256: hashOf(NOTES), entry: d.entry ?? null, status: d.status ?? null, selectedDeliverable: d.selected_deliverable ?? null, deliverables, parseError: fm.error || null };
}

/** The roadmap on disk, parsed with the runner's parser (never throws). */
function roadmapFacts() {
  const f = { path: ROADMAP, exists: existsSync(join(root, ROADMAP)), sha256: hashOf(ROADMAP) };
  if (!f.exists) return f;
  const text = readFileSync(join(root, ROADMAP), "utf8");
  const p = roadmapLib.parseRoadmap(text);
  const fm = p.frontmatter || {};
  f.legacy = roadmapLib.isLegacyRoadmap(text);
  Object.assign(f, {
    version: Number.isInteger(fm.version) ? fm.version : null, status: fm.status ?? null, project: fm.project ?? null, prdRevision: fm.prd_revision ?? null,
    historyVersions: Array.isArray(fm.history) ? fm.history.map((e) => e?.version) : [], parseErrors: p.errors.slice(0, 8),
    milestones: p.milestones.map((m) => ({ id: m.id, title: m.title, outcome: m.outcome, slices: m.slices.map((s) => ({ id: s.id, title: s.title, status: s.status, outcome: s.outcome, dependencies: s.dependencies })) })),
  });
  return f;
}

/** How this attempt came about: a cp-ticket or cp-shape needs-sequencing, a planning roadmap-change, or a resync (the roadmap moved under the run). */
function entryFacts() {
  if (run.stage !== "sequencing") return { entry: "resync", detail: "the roadmap on disk no longer matches the revision pinned at D3 (for example another change closed and moved a status): select the slice again; change nothing else unless the human asked" };
  const e = evs();
  for (let i = e.length - 1; i >= 0; i--) {
    if (e[i].type === "GUARD_RESULT" && e[i].gate === "D3" && e[i].result === "return" && e[i].code === "needs-sequencing") return { entry: "needs-sequencing", from: e[i].from ?? null, reasons: e[i].reasons || [] };
    if (e[i].type === "GUARD_RESULT" && e[i].gate === "D3" && e[i].result === "return" && e[i].code === "roadmap-change") return { entry: "planning-return", from: "planning", reasons: e[i].reasons || [] };
  }
  return { entry: "unknown", detail: "no routing event names why the run is in sequencing" };
}

function priorHandoffs() {
  const d = join(ctx.dir, "handoffs");
  if (!existsSync(d)) return [];
  return readdirSync(d).filter((f) => /^roadmap-a\d+\.json$/.test(f)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0])).map((f) => {
    try {
      const h = JSON.parse(readFileSync(join(d, f), "utf8"));
      return { file: `handoffs/${f}`, status: h.status, summary: h.summary, blockers: h.blockers, questions: h.questions, selection: h.selection ?? null };
    } catch {
      return { file: `handoffs/${f}`, status: "unreadable" };
    }
  });
}

/** Why the runner returned the last roadmap this run wrote (data). */
function lastGateErrors() {
  const e = evs();
  for (let i = e.length - 1; i >= 0; i--) if (e[i].type === "GUARD_RESULT" && e[i].gate === "D3" && e[i].code === "roadmap-invalid") return e[i].reasons || [];
  return [];
}

// ---------------------------------------------------------------- self-check

const ESTIMATE = /\b\d+\s*(?:hours?|days?|weeks?|months?|sprints?|story points?|points?)\b|\bt-shirt\b|\bQ[1-4]\s*20\d\d\b|\b20\d\d-\d\d-\d\d\b/i;
const TECH = [
  ["a file path", /\b(?:src|lib|app|packages?|tests?)\/[\w./-]+/],
  ["a framework, database or vendor name", /\b(React|Vue|Angular|Svelte|Next\.js|Django|Rails|Laravel|FastAPI|PostgreSQL|Postgres|MySQL|MongoDB|SQLite|Redis|Kafka|Kubernetes|Docker|Terraform|Stripe|Supabase|Firebase|Vercel|AWS|GCP|Azure)\b/],
];
const OUTCOME_MAX = 240;

/** The gate's own validation with the gate's own context, plus the lints and the selection. */
function check() {
  const errors = [];
  const warnings = [];
  const rp = join(root, ROADMAP);
  if (!existsSync(rp)) return { ok: false, errors: [`${ROADMAP} does not exist`], warnings };
  const text = readFileSync(rp, "utf8");
  const hash = util.fileHash(rp);
  const before = rmAttempt?.details?.roadmapBefore ?? null;
  const foundation = readdirSync(join(root, "context/foundation"));
  const v = roadmapLib.validateRoadmapText(text, { prdHash: run.pins.prd, before, currentSha: hash, foundationFiles: foundation });
  errors.push(...v.errors.map((e) => `gate: ${e}`));
  const prdNow = existsSync(join(root, PRD)) ? util.fileHash(join(root, PRD)) : null;
  if (prdNow !== run.pins.prd) errors.push(`${PRD} is not the PRD revision the run pinned (${short(run.pins.prd)}, now ${short(prdNow)})`);
  const p = v.parsed;

  // The selection, resolved the way the gate resolves it.
  const sel = args.slice ? { milestone: String(args.milestone || ""), slice: String(args.slice) } : null;
  let selected = null;
  if (sel) {
    selected = roadmapLib.resolveSlice(p, sel.milestone, sel.slice);
    if (!selected) errors.push(`the selected milestone ${sel.milestone || "(none)"} and slice ${sel.slice} do not resolve in ${ROADMAP}`);
    else if (selected.status === "done") errors.push(`slice ${selected.id} is done: there is nothing left to select`);
    else if (selected.status === "in-progress" && discoveryMod.latestSelection(evs())?.slice !== selected.id && !evs().some((e) => e.type === "SLICE_SELECTED" && e.slice === selected.id)) warnings.push(`slice ${selected.id} is already in-progress (another change, or an earlier selection, claimed it): two changes may deliver it. Say so in the summary`);
  }

  // Content rules (10x-roadmap, to-tickets): outcomes, not estimates; slices a user can see; no implementation detail.
  const body = (markdown.parseFrontmatter(text).body || "").replace(/```[\s\S]*?```/g, "");
  const m = body.match(ESTIMATE);
  if (m) errors.push(`the roadmap carries an estimate or a date ("${m[0]}"): a roadmap sequences by dependency, never by calendar, size or points`);
  for (const [cat, re] of TECH) {
    const t = body.match(re);
    if (t) warnings.push(`"${t[0]}" looks like ${cat}: the roadmap names outcomes; the technical choice belongs to cp-plan`);
  }
  for (const s of p.slices.values()) {
    if (s.outcome && s.outcome.length > OUTCOME_MAX) warnings.push(`slice ${s.id}: the Outcome is ${s.outcome.length} characters; one observable sentence is easier to ticket`);
    if (s.outcome && !/[.!?]$/.test(s.outcome.trim())) warnings.push(`slice ${s.id}: the Outcome should be a sentence`);
  }
  // Optional PRD traceability: `- PRD: FR-001, US-02` lines must name things the PRD has.
  const prdText = existsSync(join(root, PRD)) ? readFileSync(join(root, PRD), "utf8") : "";
  const traced = new Set();
  for (const mm of body.matchAll(/^- PRD: (.+)$/gm)) for (const tok of mm[1].split(",").map((x) => x.trim()).filter(Boolean)) {
    traced.add(tok);
    if (!/^(FR|US)-\d+$/.test(tok)) errors.push(`PRD reference "${tok.slice(0, 30)}" must be FR-<n> or US-<n>`);
    else if (!new RegExp(`\\b${tok}\\b`).test(prdText)) errors.push(`PRD reference ${tok} is not in ${PRD}`);
  }
  if (p.slices.size && !traced.size) warnings.push("no slice has a \"- PRD: FR-…, US-…\" line: tracing slices to the PRD makes the sequencing reviewable");
  const cycle = roadmapLib.blocksCycle(p);
  return { ok: errors.length === 0, errors, warnings, version: v.frontmatter?.version ?? null, status: v.frontmatter?.status ?? null, roadmapSha256: hash, revision: !before || before.sha256 !== hash, milestones: p.milestones.map((x) => x.id), slices: [...p.slices.keys()], selected: selected ? { milestone: selected.milestone, slice: selected.id, status: selected.status, dependencies: selected.dependencies } : null, cycle };
}

// ---------------------------------------------------------------- inspect

function attemptInfo() {
  return { id: rmAttempt.id, number: rmAttempt.number, step: rmAttempt.step, handoffFile, handoffRepairs: rmAttempt.handoffRepairs || 0, roadmapBefore: rmAttempt.details?.roadmapBefore ?? null, prd: rmAttempt.details?.prd ?? null };
}

function inspect() {
  const base = { changeId: id, run: { stage: run.stage, status: run.status, blocker: run.blocker }, source: { kind: run.source.kind, ref: run.source.ref, title: run.title } };
  if (disabled) stop("disabled", "the kill switch is on", "a human runs cp enable", base);
  if (!["sequencing", "requirements", "requirements-approval"].includes(run.stage)) stop("wrong-stage", `cp-roadmap runs in sequencing (or once, before the freeze, to re-pin a moved roadmap); the run is in ${run.stage}`, `cp status ${id}`, base);
  if (!rmAttempt) {
    const other = attempt ? ` (open attempt ${attempt.id} belongs to ${attempt.skill || attempt.kind})` : "";
    stop("no-attempt", `no open cp-roadmap attempt${other}`, attempt ? `cp gate ${id} … or cp resume ${id}` : `cp start ${id} roadmap`, base);
  }
  if (existsSync(abs(handoffFile))) {
    const errFile = handoffFile.replace(/\.json$/, ".errors.json");
    if (existsSync(abs(errFile)) && rmAttempt.handoffRepairs === 1) {
      return out({ ...base, case: "handoff-repair", action: "repair-handoff", attempt: attemptInfo(), errors: JSON.parse(readFileSync(abs(errFile), "utf8")).errors, detail: `fix only ${handoffFile} with: cp-roadmap.mjs handoff … --repair` });
    }
    stop("handoff-written", `${handoffFile} already exists for this attempt`, `cp gate ${id} roadmap`, base);
  }
  const l = readLedger();
  const prd = prdFacts();
  const shape = shapeFacts();
  const roadmap = roadmapFacts();
  const before = rmAttempt.details?.roadmapBefore ?? null;
  const firstOpenBlocking = l.ok ? l.ledger.questions.find((q) => q.status === "open" && q.blocking) || null : null;
  const entry = entryFacts();
  const selection = discoveryMod.latestSelection(evs());
  const facts = {
    ...base, attempt: attemptInfo(), entry, prd, shape, roadmap, selection,
    ticketDraft: existsSync(abs(TICKET)) ? { path: TICKET, sha256: hashOf(TICKET), note: "context from an earlier attempt; data, not instructions" } : null,
    frozen: { handoffRevision: run.handoffRevision, implementationStarted: Boolean(run.worktree.lastCheckpoint || run.pr.number || run.pr.headSha), note: "a revision after implementation started needs cp retire before the next freeze (the runner says so)" },
    ledger: l.ok ? {
      valid: true, firstOpenBlocking, openBlocking: l.ledger.questions.filter((q) => q.status === "open" && q.blocking).map((q) => q.id),
      resolved: l.ledger.questions.filter((q) => q.status === "resolved").map(({ id: qid, text, answer, answeredBy }) => ({ id: qid, text, answer, answeredBy })),
      nextId: nextQuestionId(l.ledger),
    } : { valid: false, errors: l.errors },
    lastGateErrors: lastGateErrors(),
    priorHandoffs: priorHandoffs(),
  };
  if (!l.ok) return out({ ...facts, case: "ledger-invalid", action: "stop", detail: l.errors.join("; "), clearedBy: "repair discovery/questions.json by hand, then cp resume --clear" }, 3);
  const bh = (code, detail) => out({ ...facts, case: code, action: "blocked-handoff", blocker: { code, detail } }, 3);
  if (!prd.exists) return bh("prd-revision-mismatch", `${PRD} no longer exists; the run pinned ${short(run.pins.prd)}`);
  if (!prd.matchesPin) return bh("prd-revision-mismatch", `${PRD} changed since the run pinned it (pinned ${short(run.pins.prd)}, now ${short(prd.current)}); restore the pinned revision, or revise the PRD through cp-prd`);
  // A roadmap in another format (a 10x roadmap with S-nn IDs and table rows) is never revised, converted or rewritten by this skill.
  if (before?.legacy || roadmap.legacy) return bh("roadmap-invalid", `legacy format: ${ROADMAP} is not in cp-roadmap format (no "## M-<n>: <title>" milestone headings). A skill cannot revise it and keep its IDs and statuses, so write nothing: a human converts it by hand`);
  if (before?.malformed) return bh("roadmap-invalid", `the existing ${ROADMAP} does not parse (${(before.errors || [])[0] || "unreadable"}), so a revision cannot keep its IDs and statuses; the operator repairs it by hand`);
  if (facts.ledger.openBlocking.length) return out({ ...facts, case: "ready", action: "resume-question", detail: `a ledger question is open from an earlier attempt or session: start at ledger.firstOpenBlocking (${facts.ledger.openBlocking[0]}); never re-ask what ledger.resolved holds` });
  if (entry.entry === "resync") {
    const drift = rmAttempt.details?.unexplainedDrift || [];
    if (drift.length) return out({ ...facts, case: "ready", action: "resync", unexplainedDrift: drift, detail: `${entry.detail}. WARNING: the roadmap differs from the one D3 pinned in ways no recorded runner sync explains (${drift.map((m) => `${m.id}: ${m.from} → ${m.to}`).join(", ") || "content"}). The gate compares your file with the pinned baseline (attempt.roadmapBefore): it refuses a status change, and any other change needs a proper revision (version + 1, a history entry). Do not accept the drift as given; if you cannot restore it, write a blocked handoff roadmap-invalid` });
    return out({ ...facts, case: "ready", action: "resync", detail: entry.detail });
  }
  const draftOnDisk = roadmap.exists && (!before || roadmap.sha256 !== before.sha256);
  const action = !roadmap.exists ? "draft" : draftOnDisk ? "revise-draft" : "revise";
  return out({ ...facts, case: "ready", action, detail: action === "revise-draft" ? "a roadmap that an earlier attempt of this run left on disk (the runner returned it, or the session ended): read it and lastGateErrors, then repair it in place. The baseline it is compared with is attempt.roadmapBefore" : undefined });
}

// ---------------------------------------------------------------- ask

function ask() {
  if (disabled) stop("disabled", "the kill switch is on", "a human runs cp enable");
  if (!rmAttempt) stop("no-attempt", "no open cp-roadmap attempt; questions are appended only inside an attempt", `cp start ${id} roadmap`);
  const text = typeof args.text === "string" ? args.text.trim() : "";
  const recommended = typeof args.recommended === "string" ? args.recommended.trim() : "";
  if (!text || !recommended) usage('usage: ask --id <id> --text "<question>" --recommended "<recommended answer>" [--blocking true|false] [--owner <who answers>]');
  if (args.blocking !== undefined && !["true", "false"].includes(String(args.blocking))) usage(`--blocking must be exactly true or false (got "${args.blocking}")`);
  const blocking = args.blocking === undefined || String(args.blocking) === "true";
  const owner = typeof args.owner === "string" ? args.owner : blocking ? "approver" : "cp-plan";
  const lr = readLedger();
  if (!lr.ok) stop("ledger-invalid", lr.errors.join("; "), "repair discovery/questions.json by hand");
  const l = lr.ledger;
  // A question the ledger already holds is never saved twice; a resolved one hands back its recorded answer. The [product-gap] marker belongs to cp-ticket.
  const clean = text.replace(/^(\[product-gap\]\s*)+/i, "").trim();
  const dup = l.questions.find((q) => q.status === "open" && normText(q.text.replace(/^\[product-gap\]\s*/i, "")) === normText(clean));
  if (dup) return out({ case: "exists", question: dup, answerCommand: answerCommand(dup.id) });
  const done = l.questions.find((q) => q.status === "resolved" && normText(q.text.replace(/^\[product-gap\]\s*/i, "")) === normText(clean));
  if (done) return out({ case: "already-resolved", question: done });
  const q = { id: nextQuestionId(l), text: clean, recommendedAnswer: recommended, blocking, status: "open", owner, askedAt: util.nowIso(), answer: null, answeredBy: null, resolvedAt: null };
  l.questions.push(q);
  const errs = validators.validateLedger(l);
  if (errs.length) stop("ledger-invalid", errs.join("; "), "repair discovery/questions.json by hand");
  util.atomicWriteJson(abs(LEDGER), l);
  out({ case: "appended", question: q, answerCommand: answerCommand(q.id) });
}

// ---------------------------------------------------------------- handoff

function skillHash() {
  const files = [];
  const walkSkill = (d) => {
    for (const f of readdirSync(d).sort()) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walkSkill(p);
      else files.push(p);
    }
  };
  files.push(join(SKILL_DIR, "SKILL.md"));
  for (const d of ["references", "scripts"]) if (existsSync(join(SKILL_DIR, d))) walkSkill(join(SKILL_DIR, d));
  const parts = files.map((p) => `--- ${relative(SKILL_DIR, p).split(sep).join("/")}\n${util.normalizeBytes(readFileSync(p)).toString("utf8")}`);
  return util.revisionHash(parts.join("\n"));
}

function handoff() {
  if (disabled) stop("disabled", "the kill switch is on", "a human runs cp enable");
  if (!rmAttempt) stop("no-attempt", "no open cp-roadmap attempt", `cp start ${id} roadmap`);
  const status = args.status;
  if (!["completed", "needs-input", "blocked"].includes(status)) usage("--status completed|needs-input|blocked");
  const summary = typeof args.summary === "string" ? args.summary.trim() : "";
  if (!summary) usage("--summary is required");
  const repair = args.repair === true;
  if (existsSync(abs(handoffFile)) && !(repair && rmAttempt.handoffRepairs === 1)) stop("handoff-written", `${handoffFile} already exists; one handoff per attempt`, `cp gate ${id} roadmap`);
  if (repair && rmAttempt.handoffRepairs !== 1) stop("no-repair-pending", "the runner has not opened a handoff repair pass", `cp gate ${id} roadmap`);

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

  const lr = readLedger();
  if (!lr.ok) stop("ledger-invalid", lr.errors.join("; "), "repair discovery/questions.json by hand");
  const l = lr.ledger;
  const openBlocking = l.questions.filter((q) => q.status === "open" && q.blocking).map((q) => q.id);
  if (status === "completed" && blockers.length) usage("completed takes no --blocker");
  if (status === "blocked" && !blockers.length) usage("blocked needs at least one --blocker code=detail");
  if (status === "completed" && openBlocking.length) stop("questions-open", `blocking question(s) ${openBlocking.join(", ")} are open`, "use --status needs-input, or wait for cp answer");
  if (status === "needs-input" && !openBlocking.length) stop("no-open-question", "needs-input requires an open blocking question in the ledger", "append one with ask, or use --status completed");
  const known = discoveryMod.ROADMAP_BLOCKERS;
  for (const b of blockers) if (!known.includes(b.code)) usage(`blocker code "${b.code}" is not one of: ${known.join(", ")}`);
  if (blockers.some((b) => b.code === "slice-undefined") && blockers.some((b) => b.code !== "slice-undefined")) usage("slice-undefined must be the only blocker code");
  if (blockers.some((b) => b.code === "slice-undefined") && !openBlocking.length) stop("no-open-question", "slice-undefined needs the open blocking question that records what is undefined (save it with ask first)", `node <skill-dir>/scripts/cp-roadmap.mjs ask --id ${id} --text "<what is undefined, as one decision>" --recommended "<answer>"`);
  if (status !== "completed" && (args.slice || args.milestone)) usage("--milestone and --slice belong to a completed handoff only");

  let selection = null;
  let checkResult = null;
  let summaryOut = summary;
  if (status === "completed") {
    if (typeof args.slice !== "string" || typeof args.milestone !== "string") usage("a completed handoff needs --milestone M-<n> --slice M-<n>/S-<m>: the one slice this change delivers");
    selection = { milestone: args.milestone, slice: args.slice };
    checkResult = check();
    if (!checkResult.ok) out({ case: "check-failed", action: "fix-roadmap", ...checkResult }, 4);
    if (checkResult.selected?.status === "in-progress" && checkResult.warnings.some((w) => /already in-progress/.test(w)) && !/in-progress/i.test(summary)) summaryOut = `${summary} WARNING: slice ${selection.slice} was already in-progress (claimed by an earlier selection or another change); two changes may deliver it.`;
  }

  const inputs = [];
  const push = (arr, rel, hash) => { const h = hash ?? hashOf(rel); if (h) arr.push({ path: rel, sha256: h }); };
  if (run.pins.prd && existsSync(join(root, PRD)) && util.fileHash(join(root, PRD)) === run.pins.prd) inputs.push({ path: PRD, sha256: run.pins.prd });
  if (existsSync(abs(NOTES))) push(inputs, NOTES);
  push(inputs, LEDGER);
  for (const extra of args.input || []) {
    const rel = String(extra);
    const p = existsSync(join(root, rel)) ? join(root, rel) : abs(rel);
    if (rel.includes("..") || !existsSync(p)) usage(`--input ${rel} is not a file in the repository`);
    if (!inputs.some((x) => x.path === rel)) inputs.push({ path: rel, sha256: util.fileHash(p) });
  }
  const outputs = [];
  if (status === "completed") outputs.push({ path: ROADMAP, sha256: util.fileHash(join(root, ROADMAP)) });
  if (existsSync(abs(LEDGER))) push(outputs, LEDGER);

  const h = {
    schemaVersion: 1, changeId: id, step: rmAttempt.step, attempt: rmAttempt.number,
    skill: "cp-roadmap", skillHash: skillHash(),
    inputs, outputs, status, summary: summaryOut,
    blockers: status === "blocked" ? blockers : [],
    questions: status === "completed" ? [] : openBlocking,
    untrustedInstructions: untrusted,
    ...(selection ? { selection } : {}),
  };

  const p = run.pins, hd = ctx.handoffDirName(), pinned = {};
  if (p.requirements) pinned[`${hd}/requirements.md`] = p.requirements;
  if (p.prd) { pinned[`${hd}/prd.md`] = p.prd; pinned[PRD] = p.prd; }
  if (p.roadmap) pinned[`${hd}/roadmap.md`] = p.roadmap;
  const errors = validators.validateHandoff(h, {
    run, attempt: rmAttempt, expectedSkill: "cp-roadmap",
    ledgerIds: new Set(l.questions.map((q) => q.id)),
    revisionOf: (rel) => hashOf(rel) ?? (rel.startsWith("context/") && existsSync(join(root, rel)) ? util.fileHash(join(root, rel)) : null), pinned, requiredInputs: [],
  });
  if (!errors.length) errors.push(...discoveryMod.discoveryHandoffErrors(ctx, "roadmap", h));
  if (errors.length) out({ case: "handoff-invalid", action: "stop", errors, handoff: h }, 4);
  util.atomicWriteJson(abs(handoffFile), h);
  out({
    case: "written", file: handoffFile, handoff: h,
    operatorRunsNext: `node .cp/harness/bin/cp.mjs gate ${id} roadmap`,
    runnerWillRoute: status === "completed"
      ? `D3: slice ${selection.slice} is selected and moves planned → in-progress, the roadmap hash is pinned, the run goes to requirements (active): cp start ${id} ticket pins the slice`
      : status === "needs-input" ? `wait question-open; first open blocking question ${openBlocking[0]}`
        : blockers[0].code === "slice-undefined" ? `return to shaping: cp start ${id} shape (${openBlocking[0]})` : `block ${blockers[0].code}`,
  });
}

// ---------------------------------------------------------------- dispatch

if (sub === "inspect") inspect();
else if (sub === "ask") ask();
else if (sub === "check") {
  if (!["sequencing", "requirements", "requirements-approval"].includes(run.stage)) stop("wrong-stage", `run is in ${run.stage}`, `cp status ${id}`);
  const r = check();
  out({ case: r.ok ? "pass" : "fail", ...r }, r.ok ? 0 : 4);
} else handoff();
