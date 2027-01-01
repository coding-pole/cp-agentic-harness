#!/usr/bin/env node
// cp-plan-review helper. Three subcommands, all run from the repository's primary checkout:
//
//   inspect  --id <id>        READ-ONLY. Where the review attempt stands, the exact plan revision under
//                             review, the report path for this round, prior rounds and their findings,
//                             human decisions recorded through the runner, and the mechanical checks
//                             (M1–M11) the reviewer must turn into findings, and the parsed ui-qa states
//                             per AC the reviewer compares with each AC's intent.
//   check    --id <id>        READ-ONLY. Validates the drafted report against the runner's parser (G3)
//                             and the skill's report rules (references/report-format.md).
//   handoff  --id <id> --status completed|blocked --summary … [--blocker code=detail]…
//            [--untrusted "source=>text"]… [--repair]
//                             Writes handoffs/plan-review-a<n>.json with computed hashes, pre-validated
//                             with the runner's own handoff validator.
//
// It reuses the vendored runner (.cp/harness/lib) so its verdicts match `cp gate <id> plan-review` and
// `cp approve <id> plan`. It never changes run.json, events.jsonl, plan.md, the ledger, or the worktree,
// and never runs a runner command. Prints one JSON object.
// Exit codes: 0 ok · 3 stop/refused · 4 check failed · 2 usage.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SKILL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKILL = "cp-plan-review";
const PLAN = "plan.md";
const BRIEF = "plan-brief.md";
const HISTORY = "plan-history";
const RESEARCH = "research.md";
const LEDGER = "questions.json";
const LESSONS = "context/foundation/lessons.md";
const SURFACES = "context/foundation/contract-surfaces.md";
const PROFILE = ".cp/repository-profile.yaml";
const INSTRUCTION_FILES = ["CLAUDE.md", "AGENTS.md", ".claude/CLAUDE.md", ".github/copilot-instructions.md", "CONTRIBUTING.md"];
const DIMENSIONS = ["End-State Alignment", "Lean Execution", "Architectural Fitness", "Blind Spots", "Plan Completeness"];
const DIM_VERDICTS = ["PASS", "WARNING", "FAIL"];
const VERDICTS = ["SOUND", "REVISE", "RETHINK"];
const IMPACTS = ["LOW", "MEDIUM", "HIGH"];
const REVIEWER_DECISIONS = ["PENDING", "ACCEPTED", "DISMISSED"];
const PRIOR_STATUSES = ["resolved", "persists", "accepted", "dismissed", "withdrawn"];
const REQUIRED_SECTIONS = ["Verdicts", "Grounding", "Mechanical Checks", "Prior Findings", "Findings"];
const MAX_FINDINGS = 10;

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
if (!["inspect", "check", "handoff"].includes(sub)) usage("usage: cp-plan-review.mjs <inspect|check|handoff> --id <change-id> …");
const id = typeof args.id === "string" ? args.id.replace(/^@/, "").replace(/\/+$/, "").split("/").pop() : null;
if (!id) usage(`usage: cp-plan-review.mjs ${sub} --id <change-id> …`);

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
const docsLib = await lib("docs.mjs");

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
/** The runner's revision of a change-folder path (README decision 7; plan.md uses the normalized hash, G2). */
const hashOf = (rel) => {
  if (!existsSync(abs(rel))) return null;
  return rel === PLAN ? markdown.planRevisionHash(read(rel)) : util.fileHash(abs(rel));
};
const attempt = ctx.openAttempt();
const reviewAttempt = attempt && attempt.kind === "skill" && attempt.skill === SKILL ? attempt : null;
const handoffFile = reviewAttempt ? `handoffs/${reviewAttempt.step}-a${reviewAttempt.number}.json` : null;
const hd = ctx.handoffDirName();

// ---------------------------------------------------------------- facts

function snapshotFacts() {
  const reqRel = `${hd}/requirements.md`;
  const hjRel = `${hd}/handoff.json`;
  let hj = null;
  try { hj = JSON.parse(read(hjRel)); } catch { /* reported by the caller */ }
  const reqText = existsSync(abs(reqRel)) ? read(reqRel) : null;
  const t = reqText ? markdown.parseTicket(reqText) : null;
  const acs = [];
  const exclusions = [];
  if (t) {
    for (const line of (t.sections["acceptance criteria"] || "").split("\n")) {
      const m = line.match(markdown.AC_LINE);
      if (m) acs.push({ id: m[1], ui: /\(UI\)|verify:\s*ui-qa/i.test(line), text: line.replace(/^\s*[-*#]+\s*/, "").replace(/\*\*/g, "").trim() });
    }
    for (const line of (t.sections.exclusions || "").split("\n")) {
      const m = line.match(/^\s*[-*]\s+(.+)$/);
      if (m && !/^none\.?$/i.test(m[1].trim())) exclusions.push(m[1].trim());
    }
  }
  // The documents the snapshot froze (contracts-v2 §6.2) and the NFRs among them.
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
  return {
    dir: hd,
    handoffJson: hj ? { path: hjRel, sha256: util.fileHash(abs(hjRel)) } : null,
    requirements: { path: reqRel, pinned: run.pins.requirements, current: hashOf(reqRel), matches: Boolean(run.pins.requirements) && hashOf(reqRel) === run.pins.requirements },
    ticket: run.source?.ref ?? null,
    docs,
    nfrs,
    acs,
    exclusions,
  };
}

function profileFacts() {
  const p = join(root, PROFILE);
  if (!existsSync(p)) return { exists: false, profile: null };
  const v = validators.validateProfileText(readFileSync(p, "utf8"));
  const pr = v.profile || {};
  return {
    exists: true, sha256: v.hash, pinned: run.repository.profileHash, matchesPin: profileMatchesPin(root, run, v),
    fullCheck: pr.capabilities?.full_check?.command ?? null,
    targetedTest: Boolean(pr.capabilities?.targeted_test),
    qa: Boolean(pr.qa), paths: pr.paths ?? null, protectedPaths: pr.protected_paths ?? [],
    profile: v.profile,
  };
}

function baselineFacts() {
  const wt = run.worktree?.path || null;
  const exists = Boolean(wt && existsSync(wt));
  const headSha = exists ? git(wt, ["rev-parse", "HEAD"]) : null;
  const dirty = exists ? (git(wt, ["status", "--porcelain"]) || "").split("\n").filter(Boolean) : [];
  const expectedHead = run.worktree?.lastCheckpoint || run.repository.baseSha;
  return {
    baseBranch: run.repository.baseBranch, baseSha: run.repository.baseSha,
    worktree: wt, exists, headSha, expectedHead, atExpectedHead: headSha === expectedHead,
    clean: dirty.length === 0, dirty: dirty.slice(0, 20),
    implementationStarted: Boolean(run.worktree?.lastCheckpoint),
    instructions: exists ? INSTRUCTION_FILES.filter((f) => existsSync(join(wt, f))) : [],
  };
}

function reviewFiles() {
  const d = abs("reviews");
  if (!existsSync(d)) return [];
  return readdirSync(d).filter((f) => /^plan-review-r\d+\.md$/.test(f))
    .map((f) => ({ file: f, round: Number(f.match(/\d+/)[0]) }))
    .sort((a, b) => a.round - b.round)
    .map(({ file, round }) => {
      const rel = `reviews/${file}`;
      const text = read(rel);
      const rep = markdown.parseReview(text, "plan");
      return { path: rel, round, text, sha256: util.fileHash(abs(rel)), reviewedPlan: rep.header["plan sha256"] || null, verdict: rep.header.verdict || null, rep };
    });
}

/** Report paths the runner accepted at I3 (events.jsonl, runner-written). */
function gatedReports() {
  return new Set(ctx.events().filter((e) => e.type === "GUARD_RESULT" && e.gate === "I3" && e.result === "pass" && e.report).map((e) => e.report));
}

/**
 * The report this attempt writes. A round counts only once the runner accepted its report at I3. The latest
 * report is this round's unfinished draft, rewritten in place, when the runner never accepted it (an
 * interrupted or abandoned attempt, or a report the gate rejected). Otherwise the next round number is used,
 * so an accepted report is never overwritten, even when a revision comes back with the same plan hash.
 * Prior rounds are the accepted reports only.
 */
function roundFacts() {
  const files = reviewFiles();
  const gated = gatedReports();
  const last = files[files.length - 1] || null;
  const ownDraft = Boolean(last && !gated.has(last.path));
  const round = ownDraft ? last.round : (last ? last.round + 1 : 1);
  const prior = files.filter((f) => f.round < round && gated.has(f.path));
  return { round, report: `reviews/plan-review-r${round}.md`, rewritesDraft: ownDraft, prior };
}

function fNum(fid) {
  return Number(String(fid).replace(/^F/, ""));
}

/** Findings of earlier rounds, the latest occurrence of each F-ID, with full text kept for the reviewer. */
function priorFindings(prior) {
  const latest = new Map();
  for (const r of prior) {
    for (const blk of findingBlocks(r.text)) latest.set(blk.id, { ...blk, round: r.round, report: r.path });
  }
  const list = [...latest.values()].sort((a, b) => fNum(a.id) - fNum(b.id));
  const maxId = Math.max(0, ...prior.flatMap((r) => findingBlocks(r.text).map((b) => fNum(b.id))));
  const lastRound = prior[prior.length - 1] || null;
  const open = lastRound ? findingBlocks(lastRound.text) : [];
  return { list, maxId, lastRoundPath: lastRound?.path ?? null, mustAccount: open.map((b) => b.id) };
}

/** Human decisions recorded through the runner that name a finding ID (approval notes, cp answer). */
function humanDecisions() {
  const outp = [];
  const ids = (s) => [...new Set((String(s || "").match(/\bF\d+\b/g) || []))];
  for (const a of ctx.approvals()) {
    if (a.subject !== "plan" || !a.note) continue;
    const f = ids(a.note);
    if (f.length) outp.push({ source: a.file, kind: "approval-note", decision: a.decision, at: a.at, findings: f, text: a.note });
  }
  for (const q of ctx.ledger().questions) {
    if (q.status !== "resolved") continue;
    const f = ids(`${q.text} ${q.answer}`);
    if (f.length) outp.push({ source: `${LEDGER}#${q.id}`, kind: "ledger-answer", at: q.resolvedAt, findings: f, text: `${q.text} → ${q.answer}` });
  }
  return outp;
}

function attemptInfo() {
  return { id: reviewAttempt.id, number: reviewAttempt.number, step: reviewAttempt.step, handoffFile, handoffRepairs: reviewAttempt.handoffRepairs || 0 };
}

// ---------------------------------------------------------------- mechanical checks (M1–M11)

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

function stabilityErrors(current, previousText) {
  const errors = [];
  const prev = markdown.parseProgress(previousText);
  const cur = markdown.parseProgress(current);
  const maxPrev = Math.max(0, ...prev.phases.map((p) => p.n));
  for (const c of cur.phases) {
    const p = prev.phases.find((x) => x.n === c.n);
    if (!p) {
      if (c.n <= maxPrev) errors.push(`P${c.n} reuses a retired step number`);
      continue;
    }
    if (p.name !== c.name) errors.push(`P${c.n} was "${p.name}", now "${c.name}"`);
    const maxIdx = Math.max(0, ...p.rows.map((r) => r.idx));
    for (const r of c.rows) {
      const old = p.rows.find((x) => x.idx === r.idx);
      if (old && old.title !== r.title) errors.push(`row ${r.id} was "${old.title}", now "${r.title}"`);
      if (!old && r.idx <= maxIdx) errors.push(`row ${r.id} reuses a retired index`);
    }
  }
  return errors;
}

/** The previous plan revision that a review round looked at, when cp-plan kept it in plan-history/. */
function previousReviewedPlan(prior) {
  const d = abs(HISTORY);
  if (!prior.length || !existsSync(d)) return null;
  const reviewed = new Set(prior.map((r) => r.reviewedPlan).filter(Boolean));
  const kept = readdirSync(d).filter((f) => /^plan-r\d+\.md$/.test(f))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))
    .map((f) => ({ path: `${HISTORY}/${f}`, hash: markdown.planRevisionHash(read(`${HISTORY}/${f}`)) }))
    .filter((h) => reviewed.has(h.hash) && h.hash !== run.pins.plan);
  return kept.pop() || null;
}

/**
 * The states each ui-qa row parses to, with the runner's own parser: the same list I2
 * printed and cp-qa will demand one tagged step for. The reviewer compares it with the AC's intent.
 */
function qaStatesFacts() {
  if (!existsSync(abs(PLAN))) return [];
  const text = read(PLAN);
  return markdown.parseAcceptanceMapping(text).rows.filter((r) => r.type === "ui-qa").map((r) => {
    const q = r.detail ? markdown.parseQaStates(r.detail) : { states: [], errors: ["no screen, route, or states"] };
    return { ac: r.ac, step: r.step, detail: r.detail, states: q.states, errors: q.errors, cell: q.errors.length ? "does not parse" : `[${q.states.join(", ")}]` };
  });
}

function mechanicalChecks(prior) {
  const res = [];
  const add = (mid, name, status, details = []) => res.push({ id: mid, name, status, details });
  if (!existsSync(abs(PLAN))) {
    add("M1", "Runner I2 plan validation", "fail", [`${PLAN} does not exist`]);
    return res;
  }
  const text = read(PLAN);
  const snap = snapshotFacts();
  const prof = profileFacts();
  const v = validators.validatePlan(text, {
    requirementsHash: run.pins.requirements, baseSha: run.repository.baseSha,
    researchHash: hashOf(RESEARCH), acs: snap.acs.map((a) => a.id), profile: prof.profile,
  });
  add("M1", "Runner I2 plan validation", v.errors.length ? "fail" : "pass", v.errors);

  const phases = markdown.parsePlanPhases(text);
  const map = markdown.parseAcceptanceMapping(text).rows;
  const m2 = [], m3 = [], m4 = [];
  for (const ac of snap.acs) {
    const row = map.find((r) => r.ac === ac.id);
    if (!row) continue;
    const ph = phases.find((p) => p.id === row.step);
    if (ac.ui && row.type !== "ui-qa") m2.push(`${ac.id} is (UI) in the snapshot but mapped to ${row.type}`);
    if (row.type === "ui-qa" && !/states?\s*:/i.test(row.detail || "")) m2.push(`${ac.id}: the ui-qa row lists no expected states`);
    if (!ph) continue;
    if (row.type === "automated" && row.detail && !ph.criteria.automated.some((c) => c.replace(/`/g, "").includes(row.detail))) m3.push(`${ac.id}: "${row.detail}" is not an Automated Verification bullet of ${row.step}`);
    if (row.type === "manual" && !ph.criteria.manual.some((c) => new RegExp(`\\b${ac.id}\\b`).test(c))) m4.push(`${ac.id}: ${row.step} has no Manual Verification bullet naming it`);
  }
  add("M2", "(UI) criteria map to ui-qa with states", m2.length ? "fail" : "pass", m2);
  add("M3", "Automated mappings run in their step", m3.length ? "fail" : "pass", m3);
  add("M4", "Manual mappings named in their step", m4.length ? "fail" : "pass", m4);

  const sc = markdown.parseScopeBlock(text).scope || {};
  const protectedGlobs = [...(prof.protectedPaths || []), "context/changes/**"];
  const m5 = [];
  for (const f of fileEntries(text)) {
    if (util.matchesAny(f.path, protectedGlobs)) m5.push(`${f.phase}: ${f.path} is protected`);
    else if (util.matchesAny(f.path, sc.prohibited || [])) m5.push(`${f.phase}: ${f.path} is prohibited by the plan's scope`);
    else if (!util.matchesAny(f.path, [...(sc.allowed || []), ...(sc.requires_approval || [])])) m5.push(`${f.phase}: ${f.path} is outside allowed and requires_approval`);
  }
  add("M5", "Every File path is inside scope", m5.length ? "fail" : "pass", m5);

  const prevPlan = previousReviewedPlan(prior);
  if (!prior.length) add("M6", "Step IDs stable against the previous reviewed revision", "skipped", ["first review round"]);
  else if (!prevPlan) add("M6", "Step IDs stable against the previous reviewed revision", "skipped", ["the previously reviewed revision is not kept in plan-history/; compare by reading the previous report's locations"]);
  else {
    const e = stabilityErrors(text, read(prevPlan.path));
    add("M6", "Step IDs stable against the previous reviewed revision", e.length ? "fail" : "pass", e.length ? e.map((x) => `vs ${prevPlan.path}: ${x}`) : [`vs ${prevPlan.path}`]);
  }

  const data = markdown.parseFrontmatter(text).data || {};
  const m7 = [];
  if (data.ticket !== run.source.ref) m7.push(`ticket is ${JSON.stringify(data.ticket ?? null)}, the run's ticket is ${JSON.stringify(run.source.ref)}`);
  const wantDocs = run.pins.docs || {}, haveDocs = data.docs || {};
  for (const k of new Set([...Object.keys(wantDocs), ...Object.keys(haveDocs)])) if (wantDocs[k] !== haveDocs[k]) m7.push(`docs[${k}] is ${JSON.stringify(haveDocs[k] ?? null)}, the frozen pin is ${JSON.stringify(wantDocs[k] ?? null)}`);
  add("M7", "Ticket and document pins match the frozen snapshot", m7.length ? "fail" : "pass", m7);

  const m8 = [];
  for (const d of phases) if (d.criteria.automated.length === 0) m8.push(`P${d.n} has no Automated Verification bullet`);
  for (const p of markdown.parseProgress(text).phases) for (const r of p.rows) if (r.done || r.sha) m8.push(`Progress row ${r.id} is not pending`);
  add("M8", "Every step has a runnable check and pending Progress", m8.length ? "fail" : "pass", m8);

  add("M9", "plan-brief.md exists", existsSync(abs(BRIEF)) ? "pass" : "fail", existsSync(abs(BRIEF)) ? [] : [`${BRIEF} is missing`]);

  const notDoing = (markdown.findSection(markdown.parseFrontmatter(text).body, "What We're NOT Doing")?.text || "").toLowerCase();
  const norm = (s) => s.toLowerCase().replace(/[`*_]/g, "").replace(/\s+/g, " ").trim();
  const missingEx = snap.exclusions.filter((e) => !norm(notDoing).includes(norm(e).slice(0, 40)));
  add("M10", "Snapshot exclusions carried into What We're NOT Doing", missingEx.length ? "advisory" : "pass", missingEx.map((e) => `not found verbatim: "${e}"`));

  const base = run.repository.baseSha;
  const newPaths = [];
  for (const f of fileEntries(text)) if (base && git(root, ["cat-file", "-e", `${base}:${f.path}`]) === null) newPaths.push(`${f.phase}: ${f.path} does not exist at base ${base.slice(0, 7)} (new file, or a wrong path?)`);
  add("M11", "File paths exist at the base commit", newPaths.length ? "advisory" : "pass", newPaths);

  const uncited = snap.nfrs.filter((n) => !new RegExp(`\\b${n.id}\\b`).test(text));
  const known = new Set(snap.nfrs.map((n) => n.id));
  const unknown = [...new Set(text.match(/\bNFR-\d+\b/g) || [])].filter((id) => !known.has(id));
  const m12 = [...uncited.map((n) => `${n.id} (${n.category ?? "no category"}, scope ${n.scope ?? "unstated"}) is neither cited nor ruled out`), ...unknown.map((id) => `${id} is cited in the plan but is not in the frozen NFR document`)];
  add("M12", "Each NFR is cited in the plan or ruled out, and each cited NFR exists", m12.length ? "advisory" : "pass", m12);
  return res;
}

// ---------------------------------------------------------------- report parsing (skill rules beyond G3)

/** `### F<n> — title` blocks with all their `- **Key**: value` fields (first line only). */
function findingBlocks(text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const outp = [];
  let cur = null;
  for (const l of lines) {
    const h = l.match(/^### (F\d+)\b\s*(?:[—–-]\s*(.*))?$/);
    if (h) {
      cur = { id: h[1], title: (h[2] || "").trim(), fields: {} };
      outp.push(cur);
      continue;
    }
    if (/^#{1,3} /.test(l)) { cur = null; continue; }
    if (!cur) continue;
    const m = l.match(/^- \*\*(.+?)\*\*:\s*(.*)$/);
    if (m) {
      const key = m[1].trim().toLowerCase().replace(/\s*⭐.*$/, "");
      if (!(key in cur.fields)) cur.fields[key] = m[2].trim();
    }
  }
  for (const b of outp) {
    const sv = (b.fields.severity || "").match(/CRITICAL|WARNING|OBSERVATION/);
    b.severity = sv ? sv[0] : null;
    const dc = (b.fields.decision || "").match(/^([A-Za-z_-]+)/);
    b.decision = dc ? dc[1].toUpperCase() : null;
  }
  return outp;
}

function tableRows(sectionText) {
  const ls = (sectionText || "").split("\n").filter((l) => /^\s*\|/.test(l));
  return ls.slice(2).map((l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
}

function check() {
  const errors = [];
  const warnings = [];
  const rf = roundFacts();
  const rel = rf.report;
  if (!existsSync(abs(rel))) return { ok: false, report: rel, errors: [`${rel} does not exist; write this round's report there`], warnings };
  const text = read(rel);

  // 1 · The runner's own parser and the bindings cp gate and cp approve check (G3, §5 I3/I4).
  const rep = markdown.parseReview(text, "plan");
  errors.push(...rep.errors.map((e) => `runner parser: ${e}`));
  const curPlan = hashOf(PLAN);
  if (curPlan !== run.pins.plan) errors.push(`plan.md changed since the plan gate (pinned ${short(run.pins.plan)}, now ${short(curPlan)}); a reviewer never edits the plan`);
  if (rep.header["plan sha256"] !== run.pins.plan) errors.push(`header "Plan sha256" must be ${run.pins.plan} (the runner rejects any other hash as stale)`);
  const h = rep.header;
  const expectHeader = {
    plan: `context/changes/${id}/${PLAN}`,
    "review round": `r${rf.round}`,
    "requirements sha256": run.pins.requirements,
    base: run.repository.baseSha,
    "previous review": rf.prior.length ? rf.prior[rf.prior.length - 1].path : "none",
    attempt: reviewAttempt ? reviewAttempt.id : null,
    mode: "Deep",
  };
  for (const [k, v] of Object.entries(expectHeader)) {
    if (v === null) continue;
    if (!h[k]) errors.push(`header "- **${k.replace(/\b\w/g, (c) => c.toUpperCase())}**:" is missing`);
    else if (h[k] !== v) errors.push(`header "${k}" is "${h[k]}", expected "${v}"`);
  }
  const fm = existsSync(abs(PLAN)) ? markdown.parseFrontmatter(read(PLAN)).data || {} : {};
  if (fm.plan_revision !== undefined && h["plan revision"] !== String(fm.plan_revision)) errors.push(`header "Plan revision" must be ${fm.plan_revision} (plan.md frontmatter)`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(h.date || "")) errors.push('header "Date" must be YYYY-MM-DD');

  // 2 · Sections.
  const body = text.replace(/\r\n?/g, "\n");
  const secs = markdown.sections(body);
  const titles = secs.map((s) => s.title);
  for (const s of REQUIRED_SECTIONS) if (!titles.includes(s)) errors.push(`missing ## ${s} section`);
  const sec = (t) => secs.find((s) => s.title === t)?.text || "";

  // 3 · Findings: fields, vocabulary, IDs.
  const blocks = findingBlocks(body);
  if (blocks.length > MAX_FINDINGS) errors.push(`${blocks.length} findings; cap is ${MAX_FINDINGS} (consolidate related findings)`);
  const findingsSecStart = body.split("\n").findIndex((l) => /^## Findings\s*$/.test(l));
  body.split("\n").forEach((l, i) => { if (/^### F\d+/.test(l) && (findingsSecStart < 0 || i < findingsSecStart)) errors.push(`${l.slice(4, 12).trim()}: finding headings belong under ## Findings only`); });
  const pf = priorFindings(rf.prior);
  const hd2 = humanDecisions();
  const priorIds = new Set(pf.list.map((f) => f.id));
  for (const b of blocks) {
    const f = b.fields;
    if (!b.title) errors.push(`${b.id}: the heading needs "### ${b.id} — <title>"`);
    if (!b.severity) errors.push(`${b.id}: Severity must be CRITICAL, WARNING, or OBSERVATION`);
    const imp = (f.impact || "").match(/LOW|MEDIUM|HIGH/);
    if (!imp || !IMPACTS.includes(imp[0])) errors.push(`${b.id}: Impact must be LOW, MEDIUM, or HIGH with its meaning`);
    if (!DIMENSIONS.includes((f.dimension || "").trim())) errors.push(`${b.id}: Dimension must be one of ${DIMENSIONS.join(", ")}`);
    if (!f.location) errors.push(`${b.id}: Location is missing`);
    if (!f.detail) errors.push(`${b.id}: Detail is missing`);
    if (!f.fix && !f["fix a"]) errors.push(`${b.id}: needs "- **Fix**:" or "- **Fix A ⭐ Recommended**:" / "- **Fix B**:"`);
    if (f["fix a"] !== undefined && f["fix b"] === undefined) errors.push(`${b.id}: Fix A without Fix B; use a single "- **Fix**:"`);
    if (f["fix a"] !== undefined && !/- \*\*Fix A ⭐ Recommended\*\*:/.test(sectionOfBlock(body, b.id))) errors.push(`${b.id}: with two fixes, mark Fix A "⭐ Recommended"`);
    if (!REVIEWER_DECISIONS.includes(b.decision)) errors.push(`${b.id}: Decision must be PENDING, or ACCEPTED/DISMISSED with a recorded human decision (a reviewer never writes FIXED or SKIPPED)`);
    if (f["carried from"] !== undefined) {
      const cm = f["carried from"].match(/^r(\d+)\s+(F\d+)$/);
      if (!cm || cm[2] !== b.id || !priorIds.has(b.id)) errors.push(`${b.id}: "Carried from" must be "r<k> ${b.id}" naming an earlier round that raised ${b.id}`);
    } else if (priorIds.has(b.id)) errors.push(`${b.id} was raised in an earlier round; mark it "- **Carried from**: r<k> ${b.id}" or use a new ID`);
    else if (fNum(b.id) <= pf.maxId) errors.push(`${b.id}: new findings take IDs above F${pf.maxId} (IDs are never reused)`);
    if (b.decision === "ACCEPTED" || b.decision === "DISMISSED") {
      if (b.severity === "CRITICAL") errors.push(`${b.id}: a CRITICAL finding always blocks (§4); it can't be ${b.decision}. Re-judge it: raise it again as PENDING or account for it as resolved`);
      if (f["carried from"] === undefined) errors.push(`${b.id}: only a carried finding can carry a human decision`);
      const src = (f["decided by"] || "").split(/\s+/)[0];
      const hit = hd2.find((d) => d.source === src && d.findings.includes(b.id));
      if (!hit) errors.push(`${b.id}: ${b.decision} needs "- **Decided by**: <approvals/…json | questions.json#Q-n>" naming a human decision that mentions ${b.id}`);
    }
    const chk = f.check ? f.check.match(/M\d+/g) || [] : [];
    b.checks = chk;
  }
  const ids = blocks.map((b) => b.id);
  if (new Set(ids).size !== ids.length) errors.push("duplicate finding IDs");

  // 4 · Mechanical failures must each be a CRITICAL finding that cites the check.
  const mech = mechanicalChecks(rf.prior);
  for (const m of mech.filter((x) => x.status === "fail")) {
    if (!blocks.some((b) => b.severity === "CRITICAL" && b.checks.includes(m.id))) errors.push(`mechanical check ${m.id} (${m.name}) failed; raise a CRITICAL finding with "- **Check**: ${m.id}"`);
  }
  const mechSec = sec("Mechanical Checks");
  for (const m of mech) if (!new RegExp(`\\b${m.id}\\b`).test(mechSec)) errors.push(`## Mechanical Checks must list ${m.id} with its status (${m.status})`);

  // 5 · Prior findings: every open finding of the previous round is accounted for exactly once.
  const priorRows = tableRows(sec("Prior Findings"));
  if (rf.prior.length) {
    const seen = new Map();
    for (const r of priorRows) {
      const pid = (r[0] || "").replace(/[*`]/g, "");
      if (!/^F\d+$/.test(pid)) continue;
      const st = (r[2] || "").toLowerCase().split(/[\s(]/)[0];
      if (seen.has(pid)) errors.push(`## Prior Findings lists ${pid} twice`);
      seen.set(pid, { status: st, evidence: r[3] || "" });
      if (!PRIOR_STATUSES.includes(st)) errors.push(`## Prior Findings ${pid}: status must be one of ${PRIOR_STATUSES.join(", ")}`);
      if (!priorIds.has(pid)) errors.push(`## Prior Findings ${pid} was not raised in an earlier round`);
      if (st === "persists" && !blocks.some((b) => b.id === pid)) errors.push(`## Prior Findings ${pid} persists, so ### ${pid} must appear under ## Findings with "Carried from"`);
      if (["resolved", "withdrawn"].includes(st) && blocks.some((b) => b.id === pid)) errors.push(`## Prior Findings ${pid} is ${st} but is raised again under ## Findings`);
      if ((st === "accepted" || st === "dismissed") && !hd2.some((d) => d.findings.includes(pid))) errors.push(`## Prior Findings ${pid} is ${st}, but no human decision recorded through the runner mentions ${pid}`);
      if (st === "resolved" && !(r[3] || "").trim()) errors.push(`## Prior Findings ${pid}: resolved needs evidence (the plan location that fixes it)`);
    }
    for (const pid of pf.mustAccount) if (!seen.has(pid)) errors.push(`## Prior Findings must account for ${pid} from ${pf.lastRoundPath}`);
    for (const b of blocks) if (b.fields["carried from"] !== undefined && seen.get(b.id)?.status !== "persists" && !["accepted", "dismissed"].includes(seen.get(b.id)?.status)) errors.push(`${b.id} is carried; list it in ## Prior Findings as persists, accepted, or dismissed`);
  } else if (priorRows.some((r) => /^F\d+$/.test((r[0] || "").replace(/[*`]/g, "")))) errors.push("## Prior Findings must say \"None — first review round.\" in round r1");

  // 5b · UI QA States: every ui-qa row with exactly the states the runner's parser gives, and a judgment.
  const qa = qaStatesFacts();
  if (qa.length) {
    if (!titles.includes("UI QA States")) errors.push("missing ## UI QA States section (the plan has ui-qa rows; list each AC with its parsed states)");
    else {
      const qRows = new Map(tableRows(sec("UI QA States")).map((r) => [(r[0] || "").replace(/[*`]/g, ""), r]));
      for (const q of qa) {
        const r = qRows.get(q.ac);
        if (!r) { errors.push(`## UI QA States must list ${q.ac} with ${q.cell}`); continue; }
        if ((r[1] || "").replace(/`/g, "").trim() !== q.cell) errors.push(`## UI QA States ${q.ac}: parsed states are ${q.cell}, the report says "${r[1] || ""}"`);
        const m = (r[2] || "").trim().match(/^(yes|no)\b/i);
        if (!m) errors.push(`## UI QA States ${q.ac}: "Matches the AC" must start with yes or no`);
        else if (m[1].toLowerCase() === "no" && !blocks.some((b) => new RegExp(`\\b${q.ac}\\b`).test(b.fields.ac || ""))) errors.push(`## UI QA States ${q.ac} does not match the AC; raise a finding with "- **AC**: ${q.ac}"`);
      }
    }
  }

  // 6 · Counts, blocking list, verdicts.
  const n = { CRITICAL: 0, WARNING: 0, OBSERVATION: 0 };
  for (const b of blocks) if (b.severity) n[b.severity]++;
  const cm = (h.findings || "").match(/(\d+)\s+critical\s+(\d+)\s+warnings?\s+(\d+)\s+observations?/i);
  if (!cm) errors.push('header "Findings" must read "<n> critical <n> warnings <n> observations"');
  else if (Number(cm[1]) !== n.CRITICAL || Number(cm[2]) !== n.WARNING || Number(cm[3]) !== n.OBSERVATION) errors.push(`header "Findings" says ${cm[1]}/${cm[2]}/${cm[3]}, the report has ${n.CRITICAL} critical ${n.WARNING} warnings ${n.OBSERVATION} observations`);
  const blocking = rep.blocking.map((f) => f.id);
  const blkHeader = (h.blocking || "").trim();
  const listed = /^none$/i.test(blkHeader) ? [] : (blkHeader.match(/F\d+/g) || []);
  if (!h.blocking) errors.push('header "Blocking" is missing ("none" or the F-IDs)');
  else if (listed.slice().sort().join(",") !== blocking.slice().sort().join(",")) errors.push(`header "Blocking" must be ${blocking.length ? blocking.join(", ") : "none"} (CRITICAL, or WARNING with Decision PENDING — §4)`);
  const verdict = (h.verdict || "").toUpperCase();
  if (!VERDICTS.includes(verdict)) errors.push('header "Verdict" must be SOUND, REVISE, or RETHINK');
  const dimRows = tableRows(sec("Verdicts"));
  const dims = new Map();
  for (const r of dimRows) if (DIMENSIONS.includes(r[0])) dims.set(r[0], (r[1] || "").toUpperCase().replace(/[^A-Z]/g, ""));
  for (const d of DIMENSIONS) {
    if (!dims.has(d)) { errors.push(`## Verdicts is missing the "${d}" row`); continue; }
    const dv = dims.get(d);
    if (!DIM_VERDICTS.includes(dv)) { errors.push(`## Verdicts "${d}" must be PASS, WARNING, or FAIL`); continue; }
    const inDim = blocks.filter((b) => (b.fields.dimension || "").trim() === d);
    if (inDim.some((b) => b.severity === "CRITICAL") && dv !== "FAIL") errors.push(`"${d}" has a CRITICAL finding, so its verdict is FAIL`);
    if (inDim.some((b) => b.severity === "WARNING") && dv === "PASS") errors.push(`"${d}" has a WARNING finding, so it can't be PASS`);
    if (dv !== "PASS" && !inDim.some((b) => b.severity === "CRITICAL" || b.severity === "WARNING")) errors.push(`"${d}" is ${dv} but has no CRITICAL or WARNING finding`);
  }
  const fails = [...dims.values()].filter((v) => v === "FAIL").length;
  if (verdict === "SOUND" && blocking.length) errors.push(`Verdict SOUND with blocking findings ${blocking.join(", ")}; a pending WARNING blocks approval in this harness, so SOUND means no blocking finding`);
  if (verdict !== "SOUND" && VERDICTS.includes(verdict) && !blocking.length) errors.push(`Verdict ${verdict} with no blocking finding; use SOUND, or raise the blocking finding`);
  if (verdict === "RETHINK" && fails < 2 && n.CRITICAL < 2) warnings.push("RETHINK usually means at least two FAIL dimensions or a wrong approach; say why in the Grounding section");
  if (fails >= 2 && verdict !== "RETHINK") warnings.push(`${fails} dimensions FAIL; consider RETHINK`);

  // 7 · Grounding line, and the reviewer left the worktree alone.
  if (!/\d+\/\d+ paths/.test(sec("Grounding"))) errors.push('## Grounding needs the line "Grounding: <a>/<b> paths ✓, <c>/<d> symbols ✓, brief↔plan ✓|✗"');
  const b = baselineFacts();
  if (b.exists && !b.clean) errors.push(`the run worktree has changes (${b.dirty.slice(0, 3).join(", ")}); a reviewer is read-only`);
  if (/\bTBD\b/.test(body)) warnings.push("the report contains TBD");

  return { ok: errors.length === 0, report: rel, round: rf.round, errors, warnings, blocking, verdict: VERDICTS.includes(verdict) ? verdict : null, counts: n, reportSha256: util.fileHash(abs(rel)) };
}

function sectionOfBlock(body, fid) {
  const lines = body.split("\n");
  const s = lines.findIndex((l) => new RegExp(`^### ${fid}\\b`).test(l));
  if (s < 0) return "";
  const e = lines.slice(s + 1).findIndex((l) => /^#{1,3} /.test(l));
  return lines.slice(s, e < 0 ? undefined : s + 1 + e).join("\n");
}

// ---------------------------------------------------------------- inspect

function inspect() {
  const base = { changeId: id, run: { stage: run.stage, status: run.status, blocker: run.blocker } };
  if (disabled) stop("disabled", "the kill switch is on", "a human runs cp enable", base);
  if (run.stage !== "plan-review") stop("wrong-stage", `cp-plan-review runs in stage plan-review; the run is in ${run.stage}`, `run the runner's next action (cp status ${id})`, base);
  if (!reviewAttempt) {
    const other = attempt ? ` (open attempt ${attempt.id} belongs to ${attempt.skill || attempt.kind})` : "";
    stop("no-attempt", `no open cp-plan-review attempt${other}`, attempt ? `cp gate ${id} … or cp resume ${id}` : `cp start ${id} plan-review`, base);
  }
  if (existsSync(abs(handoffFile))) {
    const errFile = handoffFile.replace(/\.json$/, ".errors.json");
    if (existsSync(abs(errFile)) && reviewAttempt.handoffRepairs > 0) {
      return out({ ...base, case: "handoff-repair", action: "repair-handoff", attempt: attemptInfo(), errors: JSON.parse(readFileSync(abs(errFile), "utf8")).errors, detail: `fix only ${handoffFile} with: cp-plan-review.mjs handoff … --repair` });
    }
    stop("handoff-written", `${handoffFile} already exists for this attempt`, `cp gate ${id} plan-review`, base);
  }
  if (!run.pins.plan) stop("no-plan-pin", "run.json pins no plan revision", `cp status ${id}`, base);
  if (!existsSync(abs(PLAN))) stop("plan-missing", `${PLAN} is missing`, `restore plan.md at the pinned revision ${short(run.pins.plan)}, then run /cp-plan-review ${id} again (the attempt stays open)`, base);
  const curPlan = hashOf(PLAN);
  if (curPlan !== run.pins.plan) {
    stop("plan-changed", `plan.md changed after the plan gate: pinned ${short(run.pins.plan)}, now ${short(curPlan)}. The review must cover the exact gated revision (§5 I3).`,
      `restore plan.md to the gated revision (cp hash ${id} plan.md must print ${run.pins.plan}), then run /cp-plan-review ${id} again in the same attempt. If the edit is intended, the M1 runner has no plan-review → planning route for it: cp resume ${id} --abandon and report it to the operator.`, base);
  }
  const s = snapshotFacts();
  if (!s.handoffJson || !s.requirements.current) stop("snapshot-missing", `${hd}/handoff.json or requirements.md is missing`, `restore the frozen ${hd}/ folder, then run /cp-plan-review ${id} again (the attempt stays open)`, base);
  if (!s.requirements.matches) stop("snapshot-tampered", `${hd}/requirements.md no longer matches the frozen hash ${short(s.requirements.pinned)}`, `restore ${hd}/requirements.md byte-for-byte, then run /cp-plan-review ${id} again`, base);
  const ledgerErrs = validators.validateLedger(ctx.ledger());
  if (ledgerErrs.length) stop("ledger-invalid", ledgerErrs.join("; "), "repair questions.json by hand", base);
  const rf = roundFacts();
  const pf = priorFindings(rf.prior);
  const facts = {
    ...base,
    attempt: attemptInfo(),
    plan: {
      path: PLAN, sha256: run.pins.plan, revision: markdown.parseFrontmatter(read(PLAN)).data?.plan_revision ?? null,
      brief: existsSync(abs(BRIEF)) ? BRIEF : null, research: existsSync(abs(RESEARCH)) ? RESEARCH : null,
    },
    review: {
      round: rf.round, report: rf.report, rewritesDraft: rf.rewritesDraft,
      previous: rf.prior.map((r) => ({ path: r.path, round: r.round, reviewedPlan: r.reviewedPlan, verdict: r.verdict, blocking: r.rep.blocking.map((f) => f.id) })),
      priorFindings: pf.list.map(({ id: fid, title, severity, decision, round, report }) => ({ id: fid, title, severity, decision, round, report })),
      mustAccountFor: pf.mustAccount, nextNewId: `F${pf.maxId + 1}`,
    },
    humanDecisions: humanDecisions(),
    snapshot: { dir: s.dir, requirements: s.requirements.path, ticket: s.ticket, docs: s.docs.map((d) => ({ path: d.path, frozen: d.frozen })), nfrs: s.nfrs, acs: s.acs, exclusions: s.exclusions },
    baseline: baselineFacts(),
    profile: (({ profile, ...rest }) => rest)(profileFacts()),
    lessons: existsSync(join(root, LESSONS)) ? LESSONS : null,
    contractSurfaces: existsSync(join(root, SURFACES)) ? SURFACES : null,
    mechanical: mechanicalChecks(rf.prior),
    qaStates: qaStatesFacts(),
    planHandoff: lastPlanHandoff(),
  };
  const b = facts.baseline;
  const blocked = (code, detail, clearedBy) => out({ ...facts, case: code, action: "blocked-handoff", blocker: { code, detail }, clearedBy }, 3);
  if (!facts.profile.exists || !facts.profile.matchesPin) blocked("profile-drift", `${PROFILE} ${facts.profile.exists ? "changed since entry" : "is missing"}`, `restore the pinned profile, then cp resume ${id} --clear`);
  if (!b.exists) blocked("worktree-missing", `the run worktree ${b.worktree} is missing; the review reads code at the base commit there`, "recreate the worktree at the base commit, then cp resume --clear and cp start plan-review");
  if (!b.clean || !b.atExpectedHead) blocked("worktree-not-at-base", `the worktree is at ${String(b.headSha).slice(0, 7)} with ${b.dirty.length} changed path(s); the review needs it clean at ${String(b.expectedHead).slice(0, 7)}`, `restore the worktree to ${b.expectedHead}, then cp resume ${id} --clear and cp start ${id} plan-review`);
  return out({ ...facts, case: "ready", action: rf.prior.length ? "re-review" : "review" });
}

/** The cp-plan handoff that produced the gated plan: its summary names assumptions to check. */
function lastPlanHandoff() {
  const d = abs("handoffs");
  if (!existsSync(d)) return null;
  const f = readdirSync(d).filter((x) => /^plan-a\d+\.json$/.test(x)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0])).pop();
  if (!f) return null;
  try {
    const h = JSON.parse(readFileSync(join(d, f), "utf8"));
    return { file: `handoffs/${f}`, status: h.status, summary: h.summary };
  } catch {
    return { file: `handoffs/${f}`, status: "unreadable" };
  }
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
  if (!reviewAttempt) stop("no-attempt", "no open cp-plan-review attempt", `cp start ${id} plan-review`);
  const status = args.status;
  if (!["completed", "blocked"].includes(status)) usage("--status completed|blocked (a reviewer asks no questions; needs-input is not used)");
  const summary = typeof args.summary === "string" ? args.summary.trim() : "";
  if (!summary) usage("--summary is required");
  const repair = args.repair === true;
  if (existsSync(abs(handoffFile)) && !(repair && reviewAttempt.handoffRepairs > 0)) stop("handoff-written", `${handoffFile} already exists; one handoff per attempt`, `cp gate ${id} plan-review`);
  if (repair && reviewAttempt.handoffRepairs <= 0) stop("no-repair-pending", "the runner has not opened a handoff repair pass", `cp gate ${id} plan-review`);
  const blockers = (args.blocker || []).map((b) => {
    const [code, ...rest] = String(b).split("=");
    return { code: code.trim(), detail: rest.join("=").trim() };
  });
  if (blockers.some((b) => !b.code || !b.detail)) usage("--blocker code=detail");
  if (status === "completed" && blockers.length) usage("completed takes no --blocker");
  if (status === "blocked" && !blockers.length) usage("blocked needs at least one --blocker code=detail");
  const untrusted = (args.untrusted || []).map((u) => {
    const [source, ...rest] = String(u).split("=>");
    return { source: source.trim(), text: rest.join("=>").trim() };
  });
  if (untrusted.some((u) => !u.source || !u.text)) usage('--untrusted "source=>text"');
  if (hashOf(PLAN) !== run.pins.plan) stop("plan-changed", "plan.md no longer matches the pinned revision; no valid handoff can cite it", `restore plan.md (cp hash ${id} plan.md must print ${run.pins.plan})`);

  let checkResult = null;
  if (status === "completed") {
    checkResult = check();
    if (!checkResult.ok) out({ case: "check-failed", action: "fix-report", ...checkResult }, 4);
  }

  const inputs = [];
  const push = (arr, rel) => { const h = hashOf(rel); if (h && !arr.some((x) => x.path === rel)) arr.push({ path: rel, sha256: h }); };
  push(inputs, PLAN);
  push(inputs, BRIEF);
  if (hashOf(`${hd}/requirements.md`) === run.pins.requirements) push(inputs, `${hd}/requirements.md`);
  for (const d of snapshotFacts().docs) if (d.matches) push(inputs, d.frozen);
  push(inputs, `${hd}/handoff.json`);
  push(inputs, RESEARCH);
  push(inputs, LEDGER);
  const rf = roundFacts();
  for (const r of rf.prior) push(inputs, r.path);
  push(inputs, LESSONS);
  push(inputs, SURFACES);

  const outputs = [];
  if (status === "completed") push(outputs, rf.report);

  const h = {
    schemaVersion: 1, changeId: id, step: reviewAttempt.step, attempt: reviewAttempt.number,
    skill: SKILL, skillHash: skillHash(),
    inputs, outputs, status, summary,
    blockers: status === "blocked" ? blockers : [],
    questions: [],
    untrustedInstructions: untrusted,
  };
  const p = run.pins, pinned = {};
  if (p.requirements) pinned[`${hd}/requirements.md`] = p.requirements;
  if (p.plan) pinned[PLAN] = p.plan;
  const errors = validators.validateHandoff(h, {
    run, attempt: reviewAttempt, expectedSkill: SKILL,
    ledgerIds: new Set(ctx.ledger().questions.map((q) => q.id)),
    revisionOf: (rel) => hashOf(rel), pinned, requiredInputs: [PLAN],
  });
  if (errors.length) out({ case: "handoff-invalid", action: "stop", errors, handoff: h }, 4);
  util.atomicWriteJson(abs(handoffFile), h);
  const expect = status === "completed"
    ? (checkResult.blocking.length ? `I3 pass → plan-approval (waiting); blocking ${checkResult.blocking.join(", ")} → the approver rejects and cp-plan revises` : "I3 pass → plan-approval (waiting); no blocking finding → the approver may approve")
    : `block ${blockers[0].code}`;
  out({ case: "written", file: handoffFile, handoff: h, report: status === "completed" ? rf.report : null, verdict: checkResult?.verdict ?? null, blocking: checkResult?.blocking ?? null, operatorRunsNext: `node .cp/harness/bin/cp.mjs gate ${id} plan-review`, expect });
}

// ---------------------------------------------------------------- dispatch

if (sub === "inspect") inspect();
else if (sub === "check") {
  if (run.stage !== "plan-review") stop("wrong-stage", `check validates a report drafted in stage plan-review; the run is in ${run.stage}`, `cp status ${id}`);
  const r = check();
  out({ case: r.ok ? "pass" : "fail", ...r }, r.ok ? 0 : 4);
} else handoff();
