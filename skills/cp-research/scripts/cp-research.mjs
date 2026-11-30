#!/usr/bin/env node
// cp-research helper. Four subcommands, all run from the repository's primary checkout:
//
//   inspect  --id <id>                       READ-ONLY. Where the attempt stands (the route, the recorded research questions, a draft on disk,
//                                            the base commit, why the runner returned the last draft) and what to do next.
//   ask      --id <id> --text … --recommended … [--blocking true|false] [--owner …]
//                                            Append one question to discovery/questions.json (save before asking). Defaults: owner cp-research,
//                                            blocking false: a research question is a code question, not a decision someone must make first.
//   check    --id <id>                       READ-ONLY. The runner's own research gate (I2a), with the gate's own context.
//   handoff  --id <id> --status completed|needs-input|blocked --summary …
//            [--blocker code=detail]… [--untrusted "source=>text"]… [--repair]
//                                            Write handoffs/research-a<n>.json with computed hashes, pre-validated with the runner's validators.
//
// It reuses the vendored runner (.cp/harness/lib) so its verdicts match `cp gate <id> research`. It never changes run.json or events.jsonl, never
// records an answer or an approval, never edits source code, the plan or the ticket, never writes research.md itself (the model does), and never runs
// a runner command. Prints one JSON object. Exit codes: 0 ok · 3 stop/refused · 4 check failed · 2 usage.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SKILL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LEDGER = "discovery/questions.json";
const RESEARCH = "research.md";

function parseArgs(argv) {
  const o = { _: [] };
  const multi = new Set(["blocker", "untrusted"]);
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
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return null;
  }
}

const args = parseArgs(process.argv.slice(2));
const sub = args._[0];
if (!["inspect", "ask", "check", "handoff"].includes(sub)) usage("usage: cp-research.mjs <inspect|ask|check|handoff> --id <change-id> …");
const id = typeof args.id === "string" ? args.id : null;
if (!id) usage(`usage: cp-research.mjs ${sub} --id <change-id> …`);

// ---------------------------------------------------------------- repository, runner, run

const cwd = process.cwd();
const top = (git(cwd, ["rev-parse", "--show-toplevel"]) || "").trim();
if (!top) stop("not-a-repo", `${cwd} is not inside a git repository`, "cd into the target repository's primary checkout");
const gitDir = (git(cwd, ["rev-parse", "--path-format=absolute", "--git-dir"]) || "").trim();
const commonDir = (git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]) || "").trim();
if (gitDir !== commonDir) stop("not-primary", `${top} is a linked worktree; the run folder lives in the primary checkout`, `cd ${resolve(commonDir, "..")}`);
const root = top;
if (!existsSync(join(root, ".cp/harness/bin/cp.mjs"))) stop("runner-missing", ".cp/harness/ not found", `node "<harness source>/install.mjs" ${root}`);

const lib = (p) => import(pathToFileURL(join(root, ".cp/harness/lib", p)).href);
const util = await lib("util.mjs");
const state = await lib("state.mjs");
const validators = await lib("validators.mjs");
const stepsMod = await lib("commands/steps.mjs");
let researchCmd = null, researchLib = null;
try {
  researchCmd = await lib("commands/research.mjs");
  researchLib = await lib("research.mjs");
} catch { /* the runner predates the research gate */ }
if (!researchCmd || !(researchCmd.RESEARCH_ROUTE_REV >= 8.1) || !stepsMod.STEPS?.research?.m1) {
  stop("runner-too-old", "the vendored runner does not have the research step", `node "<harness source>/install.mjs" ${root} --force`);
}
if (!util.KEBAB.test(id)) stop("bad-id", `change ID "${id}" is not kebab-case`, "use the change ID from cp-new");
const ctx = new state.RunCtx(root, id);
if (!ctx.exists()) stop("no-run", `context/changes/${id}/run.json does not exist`, `cp-new ${id} …`);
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
const attempt = ctx.openAttempt();
const rsAttempt = attempt && attempt.kind === "skill" && attempt.skill === "cp-research" ? attempt : null;
const handoffFile = rsAttempt ? `handoffs/${rsAttempt.step}-a${rsAttempt.number}.json` : null;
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

// ---------------------------------------------------------------- facts

const baseSha = () => run.repository.baseSha;
/** The research gate's own source resolver: the file and line must exist at the run's base commit. */
function resolveRepo(path, line) {
  const body = git(root, ["show", `${baseSha()}:${path}`]);
  if (body === null) return `${path} does not exist at the base commit ${String(baseSha()).slice(0, 7)}`;
  const n = body.split("\n").length - (body.endsWith("\n") ? 1 : 0);
  return line > n ? `${path} has ${n} line(s) at the base commit; line ${line} does not exist` : null;
}

function lastGateErrors() {
  const e = evs();
  for (let i = e.length - 1; i >= 0; i--) if (e[i].type === "GUARD_RESULT" && e[i].gate === "I2a" && e[i].code === "research-invalid") return e[i].reasons || [];
  return [];
}

function approvalFacts() {
  const a = researchCmd.latestResearchApproval(ctx);
  return a ? { file: a.file, decision: a.decision, approver: a.approver, at: a.at, questions: a.questions || [], note: a.note ?? null } : null;
}

function priorHandoffs() {
  const d = join(ctx.dir, "handoffs");
  if (!existsSync(d)) return [];
  return readdirSync(d).filter((f) => /^research-a\d+\.json$/.test(f)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0])).map((f) => {
    try {
      const h = JSON.parse(readFileSync(join(d, f), "utf8"));
      return { file: `handoffs/${f}`, status: h.status, summary: h.summary, blockers: h.blockers, questions: h.questions };
    } catch {
      return { file: `handoffs/${f}`, status: "unreadable" };
    }
  });
}

// ---------------------------------------------------------------- check

/** The gate's own validation (I2a) with the gate's own context, plus the skill's lints. */
function check() {
  const errors = [];
  const warnings = [];
  const rp = abs(RESEARCH);
  if (!existsSync(rp)) return { ok: false, errors: [`${RESEARCH} does not exist`], warnings };
  const questions = researchCmd.researchRequired(ctx);
  const text = readFileSync(rp, "utf8");
  const v = researchLib.validateResearch(text, { changeId: id, baseSha: baseSha(), questions, resolveRepo });
  errors.push(...v.errors.map((e) => `gate: ${e}`));
  const route = rsAttempt?.details?.route || "direct";
  if (route === "approved") {
    const a = approvalFacts();
    if (!a || a.decision !== "approved") errors.push("gate: no research approval record");
  }
  for (const e of researchCmd.researchHandoffErrors(ctx, { status: "completed", outputs: [{ path: RESEARCH }], questions: [], blockers: [], proposal: null })) errors.push(`gate: ${e}`);
  // Lints: an answer that cites only one line of a large claim is weak; a negative finding needs the searched scope.
  for (const e of v.parsed.entries) {
    const ans = e.answer.join(" ");
    if (e.status === "answered" && /\b(no|not|never|nothing|none)\b.{0,40}\b(exist|exists|found|used|called|implemented)\b/i.test(ans) && !/\b(searched|grep|scope|inspected)\b/i.test(ans)) {
      warnings.push(`${e.id}: a negative finding should name what was searched ("searched src/** for …"); a search miss alone is not proof of absence`);
    }
    if (e.status === "answered" && ans.length > 1200) warnings.push(`${e.id}: the answer is ${ans.length} characters; findings are easier to plan from when short and anchored`);
  }
  return { ok: errors.length === 0, errors, warnings, researchSha256: util.fileHash(rp), answered: v.answered, open: v.open, sources: v.sources.length };
}

// ---------------------------------------------------------------- inspect

function attemptInfo() {
  return { id: rsAttempt.id, number: rsAttempt.number, step: rsAttempt.step, handoffFile, handoffRepairs: rsAttempt.handoffRepairs || 0, route: rsAttempt.details?.route ?? null, questions: rsAttempt.details?.questions ?? [] };
}

function inspect() {
  const base = { changeId: id, run: { stage: run.stage, status: run.status, blocker: run.blocker }, source: { kind: run.source.kind, ref: run.source.ref, title: run.title } };
  if (disabled) stop("disabled", "the kill switch is on", "a human runs cp enable", base);
  if (run.stage !== "research") stop("wrong-stage", `cp-research runs in stage research; the run is in ${run.stage}`, `cp status ${id} (the operator starts research from planning with cp start ${id} research, or approves cp-plan's proposal)`, base);
  if (!rsAttempt) {
    const other = attempt ? ` (open attempt ${attempt.id} belongs to ${attempt.skill || attempt.kind})` : "";
    stop("no-attempt", `no open cp-research attempt${other}`, attempt ? `cp gate ${id} … or cp resume ${id}` : `cp start ${id} research`, base);
  }
  if (existsSync(abs(handoffFile))) {
    const errFile = handoffFile.replace(/\.json$/, ".errors.json");
    if (existsSync(abs(errFile)) && rsAttempt.handoffRepairs === 1) {
      return out({ ...base, case: "handoff-repair", action: "repair-handoff", attempt: attemptInfo(), errors: JSON.parse(readFileSync(abs(errFile), "utf8")).errors, detail: `fix only ${handoffFile} with: cp-research.mjs handoff … --repair` });
    }
    stop("handoff-written", `${handoffFile} already exists for this attempt`, `cp gate ${id} research`, base);
  }
  const l = readLedger();
  const hd = ctx.handoffDirName();
  const questions = l.ok ? researchCmd.researchQuestions(ctx) : [];
  const draftOnDisk = existsSync(abs(RESEARCH));
  const facts = {
    ...base, attempt: attemptInfo(),
    baseline: { baseSha: baseSha(), note: "read the code with `git show <baseSha>:<path>` or from the run worktree; cite path:line as it is at this commit" },
    worktree: { path: run.worktree?.path ?? null, note: "read-only: cp-research never edits source code, plan.md or the ticket" },
    questions: l.ok ? questions.map((q) => ({ ...q, recommendedAnswer: l.ledger.questions.find((x) => x.id === q.id)?.recommendedAnswer ?? null })) : [],
    approval: approvalFacts(),
    snapshot: { dir: hd, requirements: existsSync(abs(`${hd}/requirements.md`)) ? `${hd}/requirements.md` : null, plan: existsSync(abs("plan.md")) ? "plan.md (context only; never edit)" : null },
    research: { path: RESEARCH, exists: draftOnDisk, sha256: hashOf(RESEARCH), pinned: run.pins.research ?? null },
    ledger: l.ok ? {
      valid: true,
      openBlocking: l.ledger.questions.filter((q) => q.status === "open" && q.blocking).map((q) => q.id),
      firstOpenBlocking: l.ledger.questions.find((q) => q.status === "open" && q.blocking) || null,
      resolved: l.ledger.questions.filter((q) => q.status === "resolved").map(({ id: qid, text, answer, answeredBy }) => ({ id: qid, text, answer, answeredBy })),
      nextId: nextQuestionId(l.ledger),
    } : { valid: false, errors: l.errors },
    lastGateErrors: lastGateErrors(),
    priorHandoffs: priorHandoffs(),
  };
  if (!l.ok) return out({ ...facts, case: "ledger-invalid", action: "stop", detail: l.errors.join("; "), clearedBy: "repair discovery/questions.json by hand, then cp resume --clear" }, 3);
  if (facts.ledger.openBlocking.length) return out({ ...facts, case: "ready", action: "resume-question", detail: `a blocking ledger question is open (an earlier attempt or session saved it): start at ledger.firstOpenBlocking (${facts.ledger.openBlocking[0]}); never re-ask ledger.resolved` });
  if (!questions.length) return out({ ...facts, case: "ready", action: "ask-questions", detail: "no research question is recorded. On the direct route the operator's request names them: save each with `ask` (owner cp-research, one question per call). When nobody named a question, write a blocked handoff no-research-question." });
  const action = draftOnDisk ? "revise-draft" : "research";
  return out({ ...facts, case: "ready", action, detail: action === "revise-draft" ? "a research.md that an earlier attempt left on disk (the runner returned it, or the session ended): read it and lastGateErrors, then repair it in place" : "answer every question in questions[] from the code at the base commit; write research.md (references/research-format.md)" });
}

// ---------------------------------------------------------------- ask

function ask() {
  if (disabled) stop("disabled", "the kill switch is on", "a human runs cp enable");
  if (!rsAttempt) stop("no-attempt", "no open cp-research attempt; questions are appended only inside an attempt", `cp start ${id} research`);
  const text = typeof args.text === "string" ? args.text.trim() : "";
  const recommended = typeof args.recommended === "string" ? args.recommended.trim() : "";
  if (!text || !recommended) usage('usage: ask --id <id> --text "<question>" --recommended "<your working hypothesis>" [--blocking true|false] [--owner <who answers>]');
  if (args.blocking !== undefined && !["true", "false"].includes(String(args.blocking))) usage(`--blocking must be exactly true or false (got "${args.blocking}")`);
  const blocking = args.blocking !== undefined && String(args.blocking) === "true";
  const owner = typeof args.owner === "string" ? args.owner : blocking ? "approver" : "cp-research";
  const lr = readLedger();
  if (!lr.ok) stop("ledger-invalid", lr.errors.join("; "), "repair discovery/questions.json by hand");
  const l = lr.ledger;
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
  out({ case: "appended", question: q, answerCommand: blocking ? answerCommand(q.id) : null, note: blocking ? "a blocking question waits for a human answer" : "a research question is answered in research.md, not by cp answer" });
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
  if (!rsAttempt) stop("no-attempt", "no open cp-research attempt", `cp start ${id} research`);
  const status = args.status;
  if (!["completed", "needs-input", "blocked"].includes(status)) usage("--status completed|needs-input|blocked");
  const summary = typeof args.summary === "string" ? args.summary.trim() : "";
  if (!summary) usage("--summary is required");
  const repair = args.repair === true;
  if (existsSync(abs(handoffFile)) && !(repair && rsAttempt.handoffRepairs === 1)) stop("handoff-written", `${handoffFile} already exists; one handoff per attempt`, `cp gate ${id} research`);
  if (repair && rsAttempt.handoffRepairs !== 1) stop("no-repair-pending", "the runner has not opened a handoff repair pass", `cp gate ${id} research`);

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
  if (status === "needs-input" && blockers.length) usage("needs-input takes no --blocker");
  if (status === "blocked" && !blockers.length) usage("blocked needs at least one --blocker code=detail");
  if (status === "completed" && openBlocking.length) stop("questions-open", `blocking question(s) ${openBlocking.join(", ")} are open`, "use --status needs-input, or wait for cp answer");
  if (status === "needs-input" && !openBlocking.length) stop("no-open-question", "needs-input requires an open blocking question in the ledger", "append one with ask --blocking true, or use --status completed");
  for (const b of blockers) if (!researchCmd.RESEARCH_BLOCKERS.includes(b.code)) usage(`blocker code "${b.code}" is not one of: ${researchCmd.RESEARCH_BLOCKERS.join(", ")}`);

  let checkResult = null;
  if (status === "completed") {
    checkResult = check();
    if (!checkResult.ok) out({ case: "check-failed", action: "fix-research", ...checkResult }, 4);
  }

  const hd = ctx.handoffDirName();
  const inputs = [];
  const push = (arr, rel) => { const h = hashOf(rel); if (h && !arr.some((x) => x.path === rel)) arr.push({ path: rel, sha256: h }); };
  if (hashOf(`${hd}/requirements.md`) === run.pins.requirements) push(inputs, `${hd}/requirements.md`);
  push(inputs, LEDGER);
  const outputs = [];
  if (status === "completed") push(outputs, RESEARCH);
  push(outputs, LEDGER);

  const h = {
    schemaVersion: 1, changeId: id, step: rsAttempt.step, attempt: rsAttempt.number,
    skill: "cp-research", skillHash: skillHash(),
    inputs, outputs, status,
    summary: status === "completed" ? `${summary} [counted from research.md: ${checkResult.answered.length} answered, ${checkResult.open.length} open, ${checkResult.sources} sources]` : summary,
    blockers: status === "blocked" ? blockers : [],
    questions: status === "completed" ? [] : openBlocking,
    untrustedInstructions: untrusted,
  };
  const p = run.pins, pinned = {};
  if (p.requirements) pinned[`${hd}/requirements.md`] = p.requirements;
  if (p.prd) { pinned[`${hd}/prd.md`] = p.prd; pinned["context/foundation/prd.md"] = p.prd; }
  if (p.roadmap) pinned[`${hd}/roadmap.md`] = p.roadmap;
  const errors = validators.validateHandoff(h, {
    run, attempt: rsAttempt, expectedSkill: "cp-research",
    ledgerIds: new Set(l.questions.map((q) => q.id)),
    revisionOf: (rel) => hashOf(rel), pinned, requiredInputs: [],
  });
  if (!errors.length) errors.push(...researchCmd.researchHandoffErrors(ctx, h));
  if (errors.length) out({ case: "handoff-invalid", action: "stop", errors, handoff: h }, 4);
  util.atomicWriteJson(abs(handoffFile), h);
  out({
    case: "written", file: handoffFile, handoff: h,
    operatorRunsNext: `node .cp/harness/bin/cp.mjs gate ${id} research`,
    runnerWillRoute: status === "completed"
      ? `I2a: ${checkResult.answered.length} answered, ${checkResult.open.length} open; research.md is pinned and the run returns to planning: cp start ${id} plan (the plan cites research_sha256)`
      : status === "needs-input" ? `wait question-open; first open blocking question ${openBlocking[0]}` : `block ${blockers[0].code}`,
  });
}

// ---------------------------------------------------------------- dispatch

if (sub === "inspect") inspect();
else if (sub === "ask") ask();
else if (sub === "check") {
  if (run.stage !== "research") stop("wrong-stage", `run is in ${run.stage}`, `cp status ${id}`);
  const r = check();
  out({ case: r.ok ? "pass" : "fail", ...r }, r.ok ? 0 : 4);
} else handoff();
