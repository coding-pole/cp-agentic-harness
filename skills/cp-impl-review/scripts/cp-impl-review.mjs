#!/usr/bin/env node
// cp-impl-review helper. Three subcommands, all run from the repository's primary checkout:
//
//   inspect  --id <id>        READ-ONLY. Where the review attempt stands, the exact PR head under review
//                             (head SHA, code tree hash, base), the diff base..head without the change
//                             folder, the plan's files and steps, runner evidence for this code tree (local
//                             check, CI, checkpoints, targeted checks, QA), earlier implementation reviews
//                             and their findings, human decisions recorded through the runner, and the
//                             mechanical checks (M1–M9) the reviewer must turn into findings.
//   check    --id <id>        READ-ONLY. Validates the drafted report against the runner's parser (G3),
//                             the I8 freshness bindings, and the skill's report rules
//                             (references/report-format.md).
//   handoff  --id <id> --status completed|blocked --summary … [--blocker code=detail]…
//            [--untrusted "source=>text"]… [--repair]
//                             Writes handoffs/impl-review-a<n>.json with computed hashes, pre-validated
//                             with the runner's own handoff validator.
//
// It reuses the vendored runner (.cp/harness/lib) so its verdicts match `cp gate <id> impl-review` and
// `cp ready <id>`. It never changes run.json, events.jsonl, plan.md, the ledger, the PR, or the worktree,
// and never runs a runner command. Prints one JSON object.
// Exit codes: 0 ok · 3 stop/refused · 4 check failed · 2 usage.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SKILL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKILL = "cp-impl-review";
const PLAN = "plan.md";
const LEDGER = "questions.json";
const PUBLICATION = "evidence/publication.json";
const LESSONS = "context/foundation/lessons.md";
const SURFACES = "context/foundation/contract-surfaces.md";
const PROFILE = ".cp/repository-profile.yaml";
const INSTRUCTION_FILES = ["CLAUDE.md", "AGENTS.md", ".claude/CLAUDE.md", ".github/copilot-instructions.md", "CONTRIBUTING.md", "CODING_STANDARDS.md", "BACKWARD_COMPATIBILITY.md"];
const DIMENSIONS = ["Spec Conformance", "Plan Adherence", "Scope Discipline", "Safety & Quality", "Architecture", "Standards & Patterns", "Success Criteria"];
const DIM_VERDICTS = ["PASS", "WARNING", "FAIL"];
const VERDICTS = ["APPROVED", "NEEDS ATTENTION", "REJECTED"];
const IMPACTS = ["LOW", "MEDIUM", "HIGH"];
const REVIEWER_DECISIONS = ["PENDING", "ACCEPTED", "DISMISSED"];
const PRIOR_STATUSES = ["resolved", "persists", "accepted", "dismissed", "withdrawn"];
const REQUIRED_SECTIONS = ["Verdicts", "Evidence", "Mechanical Checks", "Prior Findings", "Findings"];
const MAX_FINDINGS = 10;
const VALUE_FLAGS = new Set(["id", "status", "summary", "blocker", "untrusted"]);

// ---------------------------------------------------------------- args and output

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { o._.push(a); continue; }
    const [k, inline] = a.slice(2).split(/=(.*)/s);
    const takesValue = VALUE_FLAGS.has(k);
    const v = inline !== undefined ? inline : argv[i + 1] !== undefined && (takesValue || !argv[i + 1].startsWith("--")) ? argv[++i] : true;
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
const sha7 = (s) => String(s || "").slice(0, 7);

function git(cwd, args) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 }).trim();
  } catch {
    return null;
  }
}

const args = parseArgs(process.argv.slice(2));
const sub = args._[0];
if (!["inspect", "check", "handoff"].includes(sub)) usage("usage: cp-impl-review.mjs <inspect|check|handoff> --id <change-id> …");
const id = typeof args.id === "string" ? args.id.replace(/^@/, "").replace(/\/+$/, "").split("/").pop() : null;
if (!id) usage(`usage: cp-impl-review.mjs ${sub} --id <change-id> …`);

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
const G = await lib("git.mjs");
const common = await lib("commands/common.mjs");
const prCmd = await lib("commands/pr.mjs");
const feedbackLib = existsSync(join(root, ".cp/harness/lib/feedback.mjs")) ? await lib("feedback.mjs") : null;

if (!util.KEBAB.test(id)) stop("bad-id", `change ID "${id}" is not kebab-case`, "use the change ID of the run you were given");
const ctx = new state.RunCtx(root, id);
if (!ctx.exists()) stop("no-run", `context/changes/${id}/run.json does not exist`, "start the run from a ready ticket first");
try {
  ctx.load();
} catch (e) {
  stop("run-unreadable", e.message, "inspect run.json; only the runner writes it");
}
const run = ctx.run;
if (!feedbackLib && existsSync(join(root, "context/changes", id, "feedback"))) {
  stop("runner-too-old", "this run has feedback items but the vendored runner has no lib/feedback.mjs", `node "<harness source>/install.mjs" ${root} --force`);
}
const ks = state.killSwitch(root);
const disabled = Boolean(ks && (ks.global || (ks.changes && ks.changes[id])));

const abs = (rel) => ctx.abs(rel);
const read = (rel) => readFileSync(abs(rel), "utf8");
const readJsonRel = (rel) => { try { return JSON.parse(read(rel)); } catch { return null; } };
/** The runner's revision of a change-folder path (README decision 7; plan.md uses the normalized hash, G2). */
const hashOf = (rel) => {
  if (!existsSync(abs(rel))) return null;
  return rel === PLAN ? markdown.planRevisionHash(read(rel)) : util.fileHash(abs(rel));
};
const attempt = ctx.openAttempt();
const reviewAttempt = attempt && attempt.kind === "skill" && attempt.skill === SKILL ? attempt : null;
const handoffFile = reviewAttempt ? `handoffs/${reviewAttempt.step}-a${reviewAttempt.number}.json` : null;
const hd = ctx.handoffDirName();
const wtPath = run.worktree?.path || null;
const wtExists = Boolean(wtPath && existsSync(wtPath));
const head = run.pr?.headSha || null;
const reportRel = head ? `reviews/impl-review-${sha7(head)}.md` : null;
const prefix = `context/changes/${id}/`;

/** Code tree hash of a revision (§3.1): the tree listing without this change's folder. */
function treeOf(rev) {
  if (!wtExists || !rev) return null;
  try { return G.codeTreeHash(wtPath, rev, id); } catch { return null; }
}

// ---------------------------------------------------------------- facts

function snapshotFacts() {
  const reqRel = `${hd}/requirements.md`;
  const hjRel = `${hd}/handoff.json`;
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
  return {
    dir: hd,
    handoffJson: existsSync(abs(hjRel)) ? hjRel : null,
    requirements: { path: reqRel, pinned: run.pins.requirements, current: hashOf(reqRel), matches: Boolean(run.pins.requirements) && hashOf(reqRel) === run.pins.requirements },
    prd: existsSync(abs(`${hd}/prd.md`)) ? `${hd}/prd.md` : null,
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
    requiredChecks: pr.ci?.provider === "none" ? [] : pr.ci?.required_checks ?? [],
    paths: pr.paths ?? null, protectedPaths: pr.protected_paths ?? [],
    profile: v.profile,
  };
}

function worktreeFacts() {
  const headNow = wtExists ? git(wtPath, ["rev-parse", "HEAD"]) : null;
  const dirty = wtExists ? (git(wtPath, ["status", "--porcelain"]) || "").split("\n").filter(Boolean) : [];
  return {
    path: wtPath, exists: wtExists, branch: run.worktree?.branch ?? null, head: headNow,
    atPrHead: Boolean(head) && headNow === head, clean: dirty.length === 0, dirty: dirty.slice(0, 20),
    instructions: wtExists ? INSTRUCTION_FILES.filter((f) => existsSync(join(wtPath, f))) : [],
  };
}

/** Where the change's own diff starts: the base commit the runner last merged into the branch (cp sync), else the frozen base. */
const diffBase = () => run.repository.syncedBaseSha || run.repository.baseSha;

/** Changed paths from the diff base to head without this change's folder (the runner's mirror). */
function diffFacts() {
  const base = diffBase();
  if (!wtExists || !base || !head) return { range: null, files: [], commits: [] };
  const ns = git(wtPath, ["diff", "--name-status", "--no-renames", base, head]) || "";
  const stat = git(wtPath, ["diff", "--numstat", "--no-renames", base, head]) || "";
  const counts = new Map(stat.split("\n").filter(Boolean).map((l) => { const [a, d, ...p] = l.split("\t"); return [p.join("\t"), { added: a, deleted: d }]; }));
  const files = ns.split("\n").filter(Boolean).map((l) => {
    const [status, ...rest] = l.split("\t");
    const path = rest.join("\t");
    return { status, path, ...(counts.get(path) || {}) };
  }).filter((f) => !f.path.startsWith(prefix));
  const log = git(wtPath, ["log", "--format=%H%x09%s", `${base}..${head}`]) || "";
  const commits = log.split("\n").filter(Boolean).map((l) => {
    const [sha, ...s] = l.split("\t");
    const tr = G.trailers(wtPath, sha);
    return { sha: sha7(sha), subject: s.join("\t"), step: tr["CP-Step"] || null, context: tr["CP-Context"] ? true : false };
  });
  return { range: `${sha7(base)}..${sha7(head)}`, files, commits };
}

function planFiles(planText) {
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

function planFacts() {
  const text = read(PLAN);
  const title = (markdown.parseFrontmatter(text).body.match(/^# (.+)$/m) || [])[1]?.trim() || id;
  const prog = markdown.parseProgress(text).phases;
  const phases = markdown.parsePlanPhases(text);
  let steps = [];
  try { steps = common.planSteps(ctx).map((s) => ({ id: s.id, name: s.name, checkpoint: s.checkpoint ? sha7(s.checkpoint.commitSha) : null })); } catch { /* reported by M3 */ }
  return {
    path: PLAN, sha256: run.pins.plan, title,
    phases: prog.map((p) => ({ n: p.n, id: p.id, name: p.name, skill: phases.find((x) => x.id === p.id)?.skill ?? null })),
    steps, files: planFiles(text),
    acceptance: markdown.parseAcceptanceMapping(text).rows.map((r) => ({ ac: r.ac, step: r.step, type: r.type, detail: r.detail })),
  };
}

function evidenceFiles(re) {
  const d = abs("evidence");
  return existsSync(d) ? readdirSync(d).filter((f) => re.test(f)).sort() : [];
}

/** Targeted-check evidence written by cp-implement, per step and attempt. */
function targetedEvidence() {
  const d = abs("evidence/targeted");
  if (!existsSync(d)) return [];
  return readdirSync(d).filter((f) => /^[PR]\d+-a\d+\.json$/.test(f)).map((f) => ({ path: `evidence/targeted/${f}`, data: readJsonRel(`evidence/targeted/${f}`) }))
    .filter((x) => x.data).sort((a, b) => a.data.step.localeCompare(b.data.step, undefined, { numeric: true }) || a.data.attempt - b.data.attempt);
}

function evidenceFacts(tree) {
  // Like the runner's readinessGaps: any passing record for this code tree and profile counts; otherwise show the latest.
  const byTime = (a, b) => String(a.finishedAt || "").localeCompare(String(b.finishedAt || ""));
  const forTree = evidenceFiles(/^local-check-[0-9a-f]{7}\.json$/).map((f) => ({ path: `evidence/${f}`, ...readJsonRel(`evidence/${f}`) }))
    .filter((x) => x.codeTreeHash === tree && x.profileHash === run.repository.profileHash).sort(byTime);
  const passing = forTree.filter((x) => x.result === "passed");
  const local = passing.length ? passing : forTree;
  const ciRel = head ? `evidence/ci-${sha7(head)}.json` : null;
  const ciRaw = ciRel && existsSync(abs(ciRel)) ? readJsonRel(ciRel) : null;
  const ci = ciRaw && ciRaw.headSha === head ? ciRaw : null;
  // QA as the runner recorded it: reports accepted at I8 and manual results from
  // cp qa --manual, for this code tree, after the last invalidation. Files nobody gated don't count.
  const qaEvents = prCmd.acceptedQaEvents(ctx).filter((e) => e.tree === tree);
  const qa = [...new Map(qaEvents.filter((e) => !e.manual && e.report).map((e) => [e.report, e])).values()].map((e) => {
    const intact = existsSync(abs(e.report)) && (!e.sha256 || hashOf(e.report) === e.sha256);
    const rep = intact ? readJsonRel(e.report) : null;
    return { path: e.report, headSha: sha7(e.headSha), result: e.result, intact, criteria: (rep?.criteria || []).map((c) => `${c.ac} ${c.result}`) };
  });
  const manual = qaEvents.filter((e) => e.manual).map((e) => `${e.ac} ${e.result}`);
  const targeted = targetedEvidence().map((t) => {
    const last = t.data.rounds[t.data.rounds.length - 1] || null;
    return {
      path: t.path, step: t.data.step, attempt: t.data.attempt, mode: t.data.mode, rounds: t.data.rounds.length,
      last: last ? last.results.map((r) => ({ row: r.row, command: r.command, source: r.source, result: r.result })) : [],
      breakChecks: (t.data.breakChecks || []).map((b) => ({ file: b.file, test: b.test, wentRed: b.wentRed })),
    };
  });
  return {
    publication: existsSync(abs(PUBLICATION)) ? PUBLICATION : null,
    localCheck: local.length ? { path: local[local.length - 1].path, result: local[local.length - 1].result, commit: sha7(local[local.length - 1].commitSha), command: local[local.length - 1].resolvedCommand } : null,
    ci: ci ? { path: ciRel, result: ci.result, missing: ci.missing, checks: (ci.checks || []).map((c) => `${c.name} ${c.status}/${c.conclusion}`) } : { path: null, result: "not collected" },
    qa, manual, targeted,
    budgets: run.budgets,
    repairs: ctx.events().filter((e) => e.type === "BUDGET_CONSUMED").map((e) => ({ counter: e.counter, reason: e.reason })),
  };
}

// ---------------------------------------------------------------- earlier reviews

/** Implementation reports the runner accepted at I8 (GUARD_RESULT, runner-written), in order. */
function acceptedReviews() {
  const seen = new Map();
  for (const e of ctx.events()) {
    if (e.type === "GUARD_RESULT" && e.gate === "I8-review" && e.report) seen.set(e.report, { report: e.report, result: e.result, tree: e.tree, at: e.at, blocking: e.blocking || [] });
  }
  return [...seen.values()].filter((r) => existsSync(abs(r.report))).map((r) => ({ ...r, text: read(r.report) }));
}

function fNum(fid) {
  return Number(String(fid).replace(/^F/, ""));
}

function roundFacts() {
  const accepted = acceptedReviews();
  const own = accepted.find((r) => r.report === reportRel) || null;
  const prior = accepted.filter((r) => r.report !== reportRel);
  return { report: reportRel, rewritesDraft: Boolean(reportRel && existsSync(abs(reportRel)) && !own), ownAccepted: own, prior };
}

function priorFindings(prior) {
  const latest = new Map();
  for (const r of prior) for (const blk of findingBlocks(r.text)) latest.set(blk.id, { ...blk, report: r.report });
  const list = [...latest.values()].sort((a, b) => fNum(a.id) - fNum(b.id));
  const maxId = Math.max(0, ...prior.flatMap((r) => findingBlocks(r.text).map((b) => fNum(b.id))));
  const last = prior[prior.length - 1] || null;
  return { list, maxId, lastPath: last?.report ?? null, mustAccount: last ? findingBlocks(last.text).map((b) => b.id) : [] };
}

/**
 * Human decisions recorded through the runner that name a finding ID, made after the first implementation
 * review was accepted. Earlier records (for example "accept F2" in a plan approval) refer to plan-review IDs.
 */
function humanDecisions(prior) {
  const since = prior.length ? prior[0].at : null;
  if (!since) return [];
  const outp = [];
  const ids = (s) => [...new Set((String(s || "").match(/\bF\d+\b/g) || []))];
  // Only records the runner wrote count: a hand-written approval file or ledger answer has no matching event.
  const evs = ctx.events();
  const recordedApprovals = new Set(evs.filter((e) => e.type === "APPROVAL_RECORDED").map((e) => `${e.file}|${e.decision}`));
  const recordedAnswers = new Set(evs.filter((e) => e.type === "ANSWER_RECORDED").map((e) => e.question));
  for (const a of ctx.approvals()) {
    if (!a.note || !a.at || a.at < since) continue;
    if (a.decision !== "approved" || !recordedApprovals.has(`${a.file}|approved`)) continue;
    const f = ids(a.note);
    if (f.length) outp.push({ source: a.file, kind: "approval-note", subject: a.subject, decision: a.decision, at: a.at, findings: f, text: a.note });
  }
  for (const q of ctx.ledger().questions) {
    if (q.status !== "resolved" || !q.resolvedAt || q.resolvedAt < since || !recordedAnswers.has(q.id)) continue;
    const f = ids(`${q.text} ${q.answer}`);
    if (f.length) outp.push({ source: `${LEDGER}#${q.id}`, kind: "ledger-answer", at: q.resolvedAt, findings: f, text: `${q.text} → ${q.answer}` });
  }
  return outp;
}

function attemptInfo() {
  return { id: reviewAttempt.id, number: reviewAttempt.number, step: reviewAttempt.step, headAtStart: reviewAttempt.details?.headSha ?? null, handoffFile, handoffRepairs: reviewAttempt.handoffRepairs || 0 };
}

// ---------------------------------------------------------------- mechanical checks (M1–M9)

/** The newest attempt of each step: older attempts describe code that a later attempt replaced. */
function newestAttempts(targeted) {
  const m = new Map();
  for (const t of targeted) if (!m.has(t.step) || m.get(t.step).attempt < t.attempt) m.set(t.step, t);
  return [...m.values()];
}

function mechanicalChecks(tree, diff, ev, prof) {
  const res = [];
  const add = (mid, name, status, details = []) => res.push({ id: mid, name, status, details });
  const text = read(PLAN);
  const w = run.worktree;

  let m1 = [];
  try {
    if (!w.verifiedSha) m1.push("no verified candidate recorded (cp verify never passed)");
    else {
      if (tree !== w.verifiedTree) m1.push(`head ${sha7(head)} code tree ${short(tree)} is not the verified tree ${short(w.verifiedTree)}`);
      if (!common.onlyContextSince(ctx, w.verifiedSha, head)) m1.push(`commits after the verified ${sha7(w.verifiedSha)} are not all CP-Context commits on the change folder (G4)`);
    }
  } catch (e) { m1.push(e.message); }
  add("M1", "PR head is the locally verified candidate", m1.length ? "fail" : "pass", m1.length ? m1 : [`verified ${sha7(w.verifiedSha)}, head ${sha7(head)}`]);

  add("M2", "A passing local check binds to this code tree", ev.localCheck && ev.localCheck.result === "passed" ? "pass" : "fail",
    ev.localCheck ? [`${ev.localCheck.path}: ${ev.localCheck.result} at ${ev.localCheck.commit}`] : [`no local check record for code tree ${short(tree)} and the pinned profile`]);

  const m3 = [];
  if (markdown.planRevisionHash(text) !== run.pins.plan) m3.push("plan.md changed since approval");
  let steps = [];
  try { steps = common.planSteps(ctx); } catch (e) { m3.push(e.message); }
  for (const s of steps) if (!s.checkpoint) m3.push(`${s.id} has no checkpoint bound to the approved plan hash`);
  if (run.repair) m3.push(`repair ${run.repair.step} is still open`);
  add("M3", "Every plan step is checkpointed against the approved plan", m3.length ? "fail" : "pass", m3.length ? m3 : steps.map((s) => `${s.id} ${sha7(s.checkpoint.commitSha)}`));

  const m4 = [];
  try {
    const sc = common.classifyScope(ctx, prof.profile || {}, diff.files.map((f) => ({ path: f.path, status: f.status })), text);
    for (const c of sc.classified) if (c.cls !== "allowed") m4.push(`${c.path}: ${c.cls} (${c.why})`);
  } catch (e) { m4.push(e.message); }
  add("M4", "Every changed path is inside the approved scope", m4.length ? "fail" : "pass", m4);

  const changed = new Set(diff.files.map((f) => f.path));
  const pf = planFiles(text);
  const missing = pf.filter((f) => !changed.has(f.path)).map((f) => `${f.phase}: ${f.path} is named in the plan but unchanged in ${diff.range}`);
  add("M5", "Every planned File path changed", missing.length ? "advisory" : "pass", missing);

  const named = new Set(pf.map((f) => f.path));
  const extra = diff.files.filter((f) => !named.has(f.path)).map((f) => `${f.path} (${f.status}) is not a **File** of any phase`);
  add("M6", "Changed paths the plan does not name", extra.length ? "advisory" : "pass", extra);

  const m7 = [];
  for (const t of newestAttempts(ev.targeted)) for (const r of t.last) if (r.source === "agent") m7.push(`${t.step} a${t.attempt}: ${r.row ? `row ${r.row}` : "extra"} ran agent-chosen \`${r.command}\` (${r.result})`);
  add("M7", "Agent-chosen check commands prove their rows", m7.length ? "advisory" : "pass", m7);

  const m8 = [];
  for (const row of markdown.parseAcceptanceMapping(text).rows.filter((r) => r.type === "automated")) {
    const runs = newestAttempts(ev.targeted).filter((t) => t.step === row.step || /^R\d+$/.test(t.step)).flatMap((t) => t.last);
    const hit = runs.find((r) => r.result === "passed" && row.detail && r.command.replace(/`/g, "").includes(row.detail));
    if (!hit) m8.push(`${row.ac}: "${row.detail}" has no passing targeted run in ${row.step}'s evidence`);
  }
  add("M8", "Automated acceptance criteria ran and passed in their step", m8.length ? "fail" : "pass", m8);

  const src = prof.paths?.source || [], tests = prof.paths?.tests || [];
  const srcChanged = diff.files.filter((f) => util.matchesAny(f.path, src) && !util.matchesAny(f.path, tests));
  const testChanged = diff.files.filter((f) => util.matchesAny(f.path, tests));
  const m9 = srcChanged.length && !testChanged.length ? [`${srcChanged.length} source file(s) changed and no file under ${tests.join(", ") || "(profile paths.tests unset)"}`] : [];
  add("M9", "Behavior changes come with tests", !tests.length ? "skipped" : m9.length ? "advisory" : "pass", !tests.length ? ["the profile declares no paths.tests"] : m9);
  return res;
}

// ---------------------------------------------------------------- report parsing (skill rules beyond G3)

/** `### F<n> — title` blocks with all their `- **Key**: value` fields (first line only). */
function findingBlocks(text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const outp = [];
  let cur = null;
  for (const l of lines) {
    const h = l.match(/^### (F\d+)\b(.*)$/);
    if (h) {
      const t = h[2].match(/^\s+[—–-]\s+(\S.*)$/);
      cur = { id: h[1], title: t ? t[1].trim() : "", fields: {} };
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

function sectionOfBlock(body, fid) {
  const lines = body.split("\n");
  const s = lines.findIndex((l) => new RegExp(`^### ${fid}\\b`).test(l));
  if (s < 0) return "";
  const e = lines.slice(s + 1).findIndex((l) => /^#{1,3} /.test(l));
  return lines.slice(s, e < 0 ? undefined : s + 1 + e).join("\n");
}

function check() {
  const errors = [];
  const warnings = [];
  const rf = roundFacts();
  const rel = rf.report;
  if (!rel) return { ok: false, report: null, errors: ["run.json records no PR head; nothing to review"], warnings };
  if (!existsSync(abs(rel))) return { ok: false, report: rel, errors: [`${rel} does not exist; write the report for head ${sha7(head)} there`], warnings };
  const text = read(rel);
  const tree = treeOf(head);
  const prof = profileFacts();
  const diff = diffFacts();
  const ev = evidenceFacts(tree);

  // 1 · The runner's own parser and the bindings cp gate impl-review and cp ready check (G3, §5 I8, §7.3).
  const rep = markdown.parseReview(text, "impl");
  errors.push(...rep.errors.map((e) => `runner parser: ${e}`));
  const h = rep.header;
  if (h["code tree"] !== tree) errors.push(`header "Code tree" must be ${tree} (the code tree of head ${sha7(head)}; the runner rejects any other as stale-review)`);
  const plan = planFacts();
  const expectHeader = {
    plan: `context/changes/${id}/${PLAN}`,
    "plan sha256": run.pins.plan,
    head,
    base: run.repository.baseSha,
    snapshot: run.pins.requirements,
    pr: `#${run.pr.number}`,
    scope: "Full plan",
    "reviewed phases": plan.phases.map((p) => p.n).join(", "),
    "previous review": rf.prior.length ? rf.prior[rf.prior.length - 1].report : "none",
    attempt: reviewAttempt ? reviewAttempt.id : null,
  };
  for (const [k, v] of Object.entries(expectHeader)) {
    if (v === null) continue;
    if (!h[k]) errors.push(`header "- **${k.replace(/\b\w/g, (c) => c.toUpperCase())}**:" is missing`);
    else if (h[k] !== v) errors.push(`header "${k}" is "${h[k]}", expected "${v}"`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(h.date || "")) errors.push('header "Date" must be YYYY-MM-DD');
  if (hashOf(PLAN) !== run.pins.plan) errors.push(`plan.md changed since approval (pinned ${short(run.pins.plan)}); a reviewer never edits the plan`);

  // 2 · Sections.
  const body = text.replace(/\r\n?/g, "\n");
  const secs = markdown.sections(body);
  const titles = secs.map((s) => s.title);
  for (const s of REQUIRED_SECTIONS) if (!titles.includes(s)) errors.push(`missing ## ${s} section`);
  const sec = (t) => secs.find((s) => s.title === t)?.text || "";

  // 3 · Findings: fields, vocabulary, IDs.
  const blocks = findingBlocks(body);
  if (blocks.length > MAX_FINDINGS) errors.push(`${blocks.length} findings; cap is ${MAX_FINDINGS} (consolidate related findings)`);
  const findingsStart = body.split("\n").findIndex((l) => /^## Findings\s*$/.test(l));
  body.split("\n").forEach((l, i) => { if (/^### F\d+/.test(l) && (findingsStart < 0 || i < findingsStart)) errors.push(`${l.slice(4, 12).trim()}: finding headings belong under ## Findings only`); });
  const pf = priorFindings(rf.prior);
  const hdx = humanDecisions(rf.prior);
  const priorIds = new Set(pf.list.map((f) => f.id));
  const acIds = new Set(snapshotFacts().acs.map((a) => a.id));
  const order = { CRITICAL: 0, WARNING: 1, OBSERVATION: 2 };
  let lastOrder = -1;
  for (const b of blocks) {
    const f = b.fields;
    if (!b.title) errors.push(`${b.id}: the heading needs "### ${b.id} — <title>"`);
    if (!b.severity) errors.push(`${b.id}: Severity must be CRITICAL, WARNING, or OBSERVATION`);
    else {
      if (order[b.severity] < lastOrder) errors.push(`${b.id}: findings are sorted CRITICAL → WARNING → OBSERVATION`);
      lastOrder = Math.max(lastOrder, order[b.severity]);
    }
    const imp = (f.impact || "").match(/LOW|MEDIUM|HIGH/);
    if (!imp || !IMPACTS.includes(imp[0])) errors.push(`${b.id}: Impact must be LOW, MEDIUM, or HIGH with its meaning`);
    const dim = (f.dimension || "").trim();
    if (!DIMENSIONS.includes(dim)) errors.push(`${b.id}: Dimension must be one of ${DIMENSIONS.join(", ")}`);
    if (!f.location) errors.push(`${b.id}: Location is missing (path:line at head ${sha7(head)}, or N/A for a missing item)`);
    if (!f.detail) errors.push(`${b.id}: Detail is missing`);
    if (!f.fix && !f["fix a"]) errors.push(`${b.id}: needs "- **Fix**:" or "- **Fix A ⭐ Recommended**:" / "- **Fix B**:"`);
    if (f["fix a"] !== undefined && f["fix b"] === undefined) errors.push(`${b.id}: Fix A without Fix B; use a single "- **Fix**:"`);
    if (f["fix a"] !== undefined && !/- \*\*Fix A ⭐ Recommended\*\*:/.test(sectionOfBlock(body, b.id))) errors.push(`${b.id}: with two fixes, mark Fix A "⭐ Recommended"`);
    if (dim === "Spec Conformance") {
      const ac = (f.ac || "").match(/AC-\d+/g) || [];
      if (!ac.length) errors.push(`${b.id}: a Spec Conformance finding names the snapshot criterion it concerns ("- **AC**: AC-n", quoting the line in Detail)`);
      for (const a of ac) if (!acIds.has(a)) errors.push(`${b.id}: ${a} is not an acceptance criterion of the frozen snapshot`);
    }
    if (dim === "Standards & Patterns") {
      const std = (f.standard || "").trim();
      if (!std) errors.push(`${b.id}: a Standards & Patterns finding cites its source ("- **Standard**: <file> — <rule>" or "- **Standard**: baseline smell — <name>")`);
      else if (/^baseline\b/i.test(std) && b.severity && b.severity !== "OBSERVATION") errors.push(`${b.id}: a baseline smell is a judgement call and is always OBSERVATION; cite a documented repository standard to raise it higher`);
    }
    {
      const route = (f["fix route"] || "").trim().replace(/`/g, "").toLowerCase();
      const blockingNow = b.severity === "CRITICAL" || (b.severity === "WARNING" && b.decision === "PENDING");
      if (route && !["code", "amendment", "doc-change"].includes(route)) errors.push(`${b.id}: Fix route must be code, amendment or doc-change, got "${route}"`);
      else if (!route && blockingNow) errors.push(`${b.id}: a blocking finding needs "- **Fix route**: code | amendment | doc-change" (amendment only when the code follows the plan and the plan is wrong; doc-change when a release, architecture, NFR or ADR section is what is wrong)`);
    }
    if (!REVIEWER_DECISIONS.includes(b.decision)) errors.push(`${b.id}: Decision must be PENDING, or ACCEPTED/DISMISSED with a recorded human decision (a reviewer never writes FIXED or SKIPPED)`);
    if (f["carried from"] !== undefined) {
      const cm = f["carried from"].match(/^(\S+)\s+(F\d+)$/);
      const named = cm ? rf.prior.find((r) => r.report === cm[1]) : null;
      if (!cm || cm[2] !== b.id || !priorIds.has(b.id) || !named || !findingBlocks(named.text).some((x) => x.id === b.id)) errors.push(`${b.id}: "Carried from" must be "reviews/impl-review-<sha7>.md ${b.id}" naming an earlier accepted review that raised ${b.id}`);
    } else if (priorIds.has(b.id)) errors.push(`${b.id} was raised in an earlier review; mark it "- **Carried from**: <earlier report> ${b.id}" or use a new ID`);
    else if (fNum(b.id) <= pf.maxId) errors.push(`${b.id}: new findings take IDs above F${pf.maxId} (IDs are never reused)`);
    if (b.decision === "ACCEPTED" || b.decision === "DISMISSED") {
      if (b.severity === "CRITICAL") errors.push(`${b.id}: a CRITICAL finding always blocks (§4); it can't be ${b.decision}`);
      if (f["carried from"] === undefined) errors.push(`${b.id}: only a carried finding can carry a human decision`);
      else if (pf.list.find((x) => x.id === b.id)?.severity === "CRITICAL") errors.push(`${b.id}: it was CRITICAL in the earlier review, so a human decision can't clear it; fix it (resolved) or keep it PENDING`);
      const srcRef = (f["decided by"] || "").split(/\s+/)[0];
      if (!hdx.find((d) => d.source === srcRef && d.findings.includes(b.id))) errors.push(`${b.id}: ${b.decision} needs "- **Decided by**: <approvals/…json | questions.json#Q-n>" naming a human decision recorded after the first implementation review that mentions ${b.id}`);
    }
    b.checks = f.check ? f.check.match(/M\d+/g) || [] : [];
  }
  const ids = blocks.map((b) => b.id);
  if (new Set(ids).size !== ids.length) errors.push("duplicate finding IDs");

  // 4 · Mechanical failures must each be a CRITICAL finding that cites the check.
  const mech = mechanicalChecks(tree, diff, ev, prof);
  for (const m of mech.filter((x) => x.status === "fail")) {
    if (!blocks.some((b) => b.severity === "CRITICAL" && b.checks.includes(m.id))) errors.push(`mechanical check ${m.id} (${m.name}) failed; raise a CRITICAL finding with "- **Check**: ${m.id}"`);
  }
  const mechSec = sec("Mechanical Checks");
  for (const m of mech) if (!new RegExp(`\\b${m.id}\\b`).test(mechSec)) errors.push(`## Mechanical Checks must list ${m.id} with its status (${m.status})`);

  // 5 · Prior findings: every finding of the previous accepted review is accounted for exactly once.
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
      if (!priorIds.has(pid)) errors.push(`## Prior Findings ${pid} was not raised in an earlier review`);
      if (st === "persists" && !blocks.some((b) => b.id === pid)) errors.push(`## Prior Findings ${pid} persists, so ### ${pid} must appear under ## Findings with "Carried from"`);
      if (["resolved", "withdrawn"].includes(st) && blocks.some((b) => b.id === pid)) errors.push(`## Prior Findings ${pid} is ${st} but is raised again under ## Findings`);
      const priorSev = pf.list.find((f) => f.id === pid)?.severity;
      if ((st === "accepted" || st === "dismissed") && priorSev === "CRITICAL") errors.push(`## Prior Findings ${pid} was CRITICAL; a CRITICAL finding can't be ${st} (§4). Mark it resolved, persists, or withdrawn`);
      if ((st === "accepted" || st === "dismissed") && !hdx.some((d) => d.findings.includes(pid))) errors.push(`## Prior Findings ${pid} is ${st}, but no human decision recorded through the runner after the first implementation review mentions ${pid}`);
      if (st === "resolved" && !(r[3] || "").trim()) errors.push(`## Prior Findings ${pid}: resolved needs evidence (path:line at head ${sha7(head)}, or the repair commit)`);
    }
    for (const pid of pf.mustAccount) if (!seen.has(pid)) errors.push(`## Prior Findings must account for ${pid} from ${pf.lastPath}`);
    for (const b of blocks) if (b.fields["carried from"] !== undefined && !["persists", "accepted", "dismissed"].includes(seen.get(b.id)?.status)) errors.push(`${b.id} is carried; list it in ## Prior Findings as persists, accepted, or dismissed`);
  } else if (priorRows.some((r) => /^F\d+$/.test((r[0] || "").replace(/[*`]/g, "")))) errors.push('## Prior Findings must say "None — first implementation review." when no earlier review was accepted');

  // 5b · Feedback items (§6.1): every item the runner recorded for this PR is verified or persists, exactly once.
  if (feedbackLib) {
    const acct = feedbackLib.accountReport(ctx, text, tree);
    errors.push(...acct.errors);
    for (const row of acct.rows.filter((x) => x.status === "persists")) {
      const raised = blocks.some((b) => b.severity && b.severity !== "OBSERVATION" && new RegExp(`\\b${row.id}\\b`).test(sectionOfBlock(body, b.id)));
      if (!raised) errors.push(`## Feedback Items ${row.id} persists, so a WARNING (or CRITICAL) finding under ## Findings must name ${row.id} in its text`);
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
  const verdict = (h.verdict || "").toUpperCase().trim();
  if (!VERDICTS.includes(verdict)) errors.push('header "Verdict" must be APPROVED, NEEDS ATTENTION, or REJECTED');
  else {
    const want = n.CRITICAL ? "REJECTED" : blocking.length ? "NEEDS ATTENTION" : "APPROVED";
    if (verdict !== want) errors.push(`Verdict must be ${want}: APPROVED exactly when nothing blocks, REJECTED when any CRITICAL finding exists, NEEDS ATTENTION otherwise (a pending WARNING routes a review repair in this harness)`);
  }
  const dims = new Map();
  for (const r of tableRows(sec("Verdicts"))) if (DIMENSIONS.includes(r[0])) dims.set(r[0], (r[1] || "").toUpperCase().replace(/[^A-Z]/g, ""));
  for (const d of DIMENSIONS) {
    if (!dims.has(d)) { errors.push(`## Verdicts is missing the "${d}" row`); continue; }
    const dv = dims.get(d);
    if (!DIM_VERDICTS.includes(dv)) { errors.push(`## Verdicts "${d}" must be PASS, WARNING, or FAIL`); continue; }
    const inDim = blocks.filter((b) => (b.fields.dimension || "").trim() === d);
    if (inDim.some((b) => b.severity === "CRITICAL") && dv !== "FAIL") errors.push(`"${d}" has a CRITICAL finding, so its verdict is FAIL`);
    if (inDim.some((b) => b.severity === "WARNING") && dv === "PASS") errors.push(`"${d}" has a WARNING finding, so it can't be PASS`);
    if (dv !== "PASS" && !inDim.some((b) => b.severity === "CRITICAL" || b.severity === "WARNING")) errors.push(`"${d}" is ${dv} but has no CRITICAL or WARNING finding`);
  }

  // 7 · Evidence section, and the reviewer left the worktree alone.
  const evSec = sec("Evidence");
  if (!/Diff:\s*\d+ files?/i.test(evSec)) errors.push('## Evidence needs the line "Diff: <n> files, <base7>..<head7>; plan files <a>/<b> changed"');
  if (!/CI at review:/i.test(evSec)) errors.push('## Evidence needs the line "CI at review: <passed | pending | failed | not-passing | not collected>" (informational; the runner gates CI)');
  if (!new RegExp(sha7(head)).test(evSec)) errors.push(`## Evidence must name the reviewed head ${sha7(head)}`);
  const wf = worktreeFacts();
  if (wf.exists && !wf.clean) errors.push(`the run worktree has changes (${wf.dirty.slice(0, 3).join(", ")}); a reviewer is read-only`);
  if (wf.exists && !wf.atPrHead) errors.push(`the run worktree is at ${sha7(wf.head)}, not the PR head ${sha7(head)}; a reviewer never checks out`);
  if (/\bTBD\b/.test(body)) warnings.push("the report contains TBD");
  if (diff.files.length && !blocks.length && n.CRITICAL === 0) warnings.push("no findings at all; make sure the three review passes actually ran (an empty report is fine only when the code is genuinely clean)");

  return { ok: errors.length === 0, report: rel, errors, warnings, blocking, verdict: VERDICTS.includes(verdict) ? verdict : null, counts: n, reportSha256: util.fileHash(abs(rel)) };
}

// ---------------------------------------------------------------- inspect

function inspect() {
  const base = { changeId: id, run: { stage: run.stage, status: run.status, blocker: run.blocker } };
  if (disabled) stop("disabled", "the kill switch is on", "a human runs cp enable", base);
  if (run.stage !== "pr-checks") stop("wrong-stage", `cp-impl-review runs in stage pr-checks; the run is in ${run.stage}`, `run the runner's next action (cp status ${id})`, base);
  if (!reviewAttempt) {
    const other = attempt ? ` (open attempt ${attempt.id} belongs to ${attempt.skill || attempt.kind})` : "";
    stop("no-attempt", `no open cp-impl-review attempt${other}`, attempt ? `cp gate ${id} … or cp resume ${id}` : `cp start ${id} impl-review`, base);
  }
  if (existsSync(abs(handoffFile))) {
    const errFile = handoffFile.replace(/\.json$/, ".errors.json");
    if (existsSync(abs(errFile)) && reviewAttempt.handoffRepairs > 0) {
      return out({ ...base, case: "handoff-repair", action: "repair-handoff", attempt: attemptInfo(), errors: JSON.parse(readFileSync(abs(errFile), "utf8")).errors, detail: `fix only ${handoffFile} with: cp-impl-review.mjs handoff … --repair` });
    }
    stop("handoff-written", `${handoffFile} already exists for this attempt`, `cp gate ${id} impl-review (if the gate rejected the report: cp resume ${id} --abandon, then cp start ${id} impl-review)`, base);
  }
  if (!head || !run.pr?.number) stop("no-pr", "run.json records no published PR head", `cp publish ${id}`, base);
  if (reviewAttempt.details?.headSha && reviewAttempt.details.headSha !== head) stop("head-moved", `the PR head moved from ${sha7(reviewAttempt.details.headSha)} to ${sha7(head)} after cp start`, `cp resume ${id} --abandon, then cp start ${id} impl-review`, base);
  if (!run.pins.plan || !existsSync(abs(PLAN))) stop("plan-missing", "plan.md or its pin is missing", `cp status ${id}`, base);
  if (hashOf(PLAN) !== run.pins.plan) stop("plan-changed", `plan.md changed after approval: pinned ${short(run.pins.plan)}, now ${short(hashOf(PLAN))}`, `restore plan.md to the approved revision (cp hash ${id} plan.md must print ${run.pins.plan}), then run /cp-impl-review ${id} again`, base);
  const s = snapshotFacts();
  if (!s.handoffJson || !s.requirements.current) stop("snapshot-missing", `${hd}/handoff.json or requirements.md is missing`, `restore the frozen ${hd}/ folder, then run /cp-impl-review ${id} again (the attempt stays open)`, base);
  if (!s.requirements.matches) stop("snapshot-tampered", `${hd}/requirements.md no longer matches the frozen hash ${short(s.requirements.pinned)}`, `restore ${hd}/requirements.md byte-for-byte, then run /cp-impl-review ${id} again`, base);
  const ledgerErrs = validators.validateLedger(ctx.ledger());
  if (ledgerErrs.length) stop("ledger-invalid", ledgerErrs.join("; "), "repair questions.json by hand", base);

  const prof = profileFacts();
  const wf = worktreeFacts();
  const blockedEarly = (code, detail, clearedBy) => out({ ...base, attempt: attemptInfo(), case: code, action: "blocked-handoff", blocker: { code, detail }, clearedBy }, 3);
  if (!prof.exists || !prof.matchesPin) blockedEarly("profile-drift", `${PROFILE} ${prof.exists ? "changed since entry" : "is missing"}`, `restore the pinned profile, then cp resume ${id} --clear`);
  if (!wf.exists) blockedEarly("worktree-missing", `the run worktree ${wtPath} is missing; the review reads the code at the PR head there`, `recreate the worktree at ${sha7(head)}, then cp resume ${id} --clear and cp start ${id} impl-review`);
  if (!wf.clean || !wf.atPrHead) blockedEarly("worktree-not-at-head", `the worktree is at ${sha7(wf.head)} with ${wf.dirty.length} changed path(s); the review needs it clean at the PR head ${sha7(head)}`, `restore the worktree to ${head}, then cp resume ${id} --clear and cp start ${id} impl-review`);

  const tree = treeOf(head);
  const rf = roundFacts();
  const passedSameTree = rf.prior.find((r) => r.tree === tree && r.result === "pass");
  if (passedSameTree || rf.ownAccepted) {
    const r = passedSameTree || rf.ownAccepted;
    stop("already-reviewed", `${r.report} already reviewed code tree ${short(tree)} and the runner accepted it (${r.result}); a context-only commit does not change the code (AS-24)`, `cp resume ${id} --abandon; then cp ready ${id}`, base);
  }
  const pf = priorFindings(rf.prior);
  const diff = diffFacts();
  const ev = evidenceFacts(tree);
  const plan = planFacts();
  const facts = {
    ...base,
    attempt: attemptInfo(),
    head: { sha: head, sha7: sha7(head), codeTree: tree, verifiedSha: run.worktree.verifiedSha, verifiedTree: run.worktree.verifiedTree },
    base: { branch: run.repository.baseBranch, sha: run.repository.baseSha, diffFrom: diffBase() },
    pr: { number: run.pr.number, url: run.pr.url ?? null },
    snapshot: { dir: s.dir, requirements: s.requirements.path, sha256: run.pins.requirements, prd: s.prd, handoffJson: s.handoffJson, acs: s.acs, exclusions: s.exclusions },
    plan,
    diff: { ...diff, planFilesChanged: `${plan.files.filter((f) => diff.files.some((d) => d.path === f.path)).length}/${plan.files.length}` },
    evidence: ev,
    review: {
      report: rf.report, rewritesDraft: rf.rewritesDraft,
      previous: rf.prior.map((r) => ({ path: r.report, result: r.result, blocking: r.blocking, tree: r.tree })),
      priorFindings: pf.list.map(({ id: fid, title, severity, decision, report }) => ({ id: fid, title, severity, decision, report })),
      mustAccountFor: pf.mustAccount, nextNewId: `F${pf.maxId + 1}`,
      // Feedback items (cp revise) to account for in ## Feedback Items: fixed, persisting, or verified under another tree.
      feedback: feedbackLib ? feedbackLib.allItems(ctx).filter((it) => feedbackLib.needsAccounting(it, tree)).map(({ id: fid, title, detail, location, status, revision, step, commit }) => ({ id: fid, title, detail, location: location ?? null, status, revision, step: step ?? null, commit: commit ?? null })) : [],
      droppedFeedback: feedbackLib ? feedbackLib.allItems(ctx).filter((it) => it.status === "dropped").map((it) => it.id) : [],
    },
    humanDecisions: humanDecisions(rf.prior),
    worktree: wf,
    profile: (({ profile, ...rest }) => rest)(prof),
    lessons: existsSync(join(root, LESSONS)) ? LESSONS : null,
    contractSurfaces: existsSync(join(root, SURFACES)) ? SURFACES : null,
    mechanical: mechanicalChecks(tree, diff, ev, prof),
  };
  return out({ ...facts, case: "ready", action: rf.prior.length ? "re-review" : "review" });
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
  if (!reviewAttempt) stop("no-attempt", "no open cp-impl-review attempt", `cp start ${id} impl-review`);
  const status = args.status;
  if (!["completed", "blocked"].includes(status)) usage("--status completed|blocked (a reviewer asks no questions; needs-input is not used)");
  const summary = typeof args.summary === "string" ? args.summary.trim() : "";
  if (!summary) usage("--summary is required");
  const repair = args.repair === true;
  if (existsSync(abs(handoffFile)) && !(repair && reviewAttempt.handoffRepairs > 0)) stop("handoff-written", `${handoffFile} already exists; one handoff per attempt`, `cp gate ${id} impl-review`);
  if (repair && reviewAttempt.handoffRepairs <= 0) stop("no-repair-pending", "the runner has not opened a handoff repair pass", `cp gate ${id} impl-review`);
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
  if (hashOf(PLAN) !== run.pins.plan) stop("plan-changed", "plan.md no longer matches the approved revision; no valid handoff can cite it", `restore plan.md (cp hash ${id} plan.md must print ${run.pins.plan})`);

  let checkResult = null;
  if (status === "completed") {
    checkResult = check();
    if (!checkResult.ok) out({ case: "check-failed", action: "fix-report", ...checkResult }, 4);
  }

  const inputs = [];
  const push = (arr, rel) => { const hh = hashOf(rel); if (hh && !arr.some((x) => x.path === rel)) arr.push({ path: rel, sha256: hh }); };
  push(inputs, PLAN);
  if (hashOf(`${hd}/requirements.md`) === run.pins.requirements) push(inputs, `${hd}/requirements.md`);
  push(inputs, `${hd}/handoff.json`);
  push(inputs, PUBLICATION);
  const tree = treeOf(head);
  const ev = evidenceFacts(tree);
  if (ev.localCheck) push(inputs, ev.localCheck.path);
  if (ev.ci.path) push(inputs, ev.ci.path);
  for (const step of (() => { try { return common.planSteps(ctx); } catch { return []; } })()) push(inputs, `evidence/checkpoints/${step.id}.json`);
  for (const t of ev.targeted) push(inputs, t.path);
  const rf = roundFacts();
  for (const r of rf.prior) push(inputs, r.report);
  push(inputs, LEDGER);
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
    revisionOf: (rel) => hashOf(rel), pinned, requiredInputs: [PLAN, `${hd}/requirements.md`],
  });
  if (errors.length) out({ case: "handoff-invalid", action: "stop", errors, handoff: h }, 4);
  util.atomicWriteJson(abs(handoffFile), h);
  const rb = run.budgets.reviewRepairs;
  const expect = status === "completed"
    ? (checkResult.blocking.length
      ? (rb.used < rb.max ? `I8 return → review repair R${run.repairCount + 1} (fix-review) for ${checkResult.blocking.join(", ")}; reviewRepairs ${rb.used + 1}/${rb.max}` : `blocked budget-exhausted (reviewRepairs ${rb.used}/${rb.max}); only a human budget-override continues`)
      : "I8 pass → no blocking finding; cp ready once CI is green and QA/manual evidence exists")
    : `block ${blockers[0].code}`;
  out({ case: "written", file: handoffFile, handoff: h, report: status === "completed" ? rf.report : null, verdict: checkResult?.verdict ?? null, blocking: checkResult?.blocking ?? null, operatorRunsNext: `node .cp/harness/bin/cp.mjs gate ${id} impl-review`, expect });
}

// ---------------------------------------------------------------- dispatch

if (sub === "inspect") inspect();
else if (sub === "check") {
  if (run.stage !== "pr-checks") stop("wrong-stage", `check validates a report drafted in stage pr-checks; the run is in ${run.stage}`, `cp status ${id}`);
  const r = check();
  out({ case: r.ok ? "pass" : "fail", ...r }, r.ok ? 0 : 4);
} else handoff();
