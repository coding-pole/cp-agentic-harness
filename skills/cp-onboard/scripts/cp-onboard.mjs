#!/usr/bin/env node
// cp-onboard helper. Subcommands, all run from the repository's primary checkout:
//
//   inspect       --id <id>   READ-ONLY. Where the attempt stands, the repository's facts (manifests, scripts, lockfiles, test files, workflows,
//                             remote, branch), the profile on disk and the runner's verdict on it, the questions, the greenfield bootstrap record.
//   ask           --id <id> --text … --recommended … [--blocking true|false]
//                             Append one question to discovery/questions.json (save before asking). Default: blocking, owner approver.
//   run-commands  --id <id> [--only <name>] [--target <test file>] [--timeout <s>]
//                             Run every command the profile on disk proposes once (bootstrap, full_check, lint, build, targeted_test, qa_start),
//                             write onboarding/logs/*.log and onboarding/commands.json. A failing command is a recorded gap, not an error.
//   check         --id <id>   READ-ONLY. The runner's own onboard handoff validation on a synthetic completed handoff.
//   handoff       --id <id> --status completed|needs-input|blocked --summary …
//                 [--blocker code=detail]… [--untrusted "source=>text"]… [--repair]
//                             Write handoffs/onboard-a<n>.json with computed hashes, pre-validated with the runner's validators.
//
// It reuses the vendored runner (.cp/harness/lib) so its verdicts match `cp gate <id> onboard`. The MODEL writes .cp/repository-profile.yaml and
// onboarding/report.md; this script writes onboarding/commands.json and logs, discovery/questions.json (append) and the handoff. It never edits the
// checkout, never commits or pushes, never records an answer or approval, never runs a runner command. Prints one JSON object.
// Exit codes: 0 ok · 3 stop/refused · 4 check failed · 2 usage.
const SKILL = "cp-onboard", STEP = "onboard", STEP_ALIAS = "onboard";
const SUBCOMMANDS = ["inspect", "ask", "run-commands", "check", "handoff"];

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative, resolve, sep } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SKILL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LEDGER = "discovery/questions.json";

function parseArgs(argv) {
  const o = { _: [] };
  const multi = new Set(["blocker", "untrusted", "hint"]);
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
if (!SUBCOMMANDS.includes(sub)) usage(`usage: ${SKILL}.mjs <${SUBCOMMANDS.join("|")}> --id <change-id> …`);
const id = typeof args.id === "string" ? args.id : null;
if (!id) usage(`usage: ${SKILL}.mjs ${sub} --id <change-id> …`);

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
let ob = null;
try { ob = await lib("commands/onboard.mjs"); } catch { /* the runner predates the onboarding route */ }
if (!ob || !(ob.ONBOARD_ROUTE_REV >= 10)) {
  stop("runner-too-old", "the vendored runner does not have the onboarding and greenfield route", `node "<harness source>/install.mjs" ${root} --force`);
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
const rootHash = (rel) => (existsSync(join(root, rel)) ? util.fileHash(join(root, rel)) : null);
const attempt = ctx.openAttempt();
const myAttempt = attempt && attempt.kind === "skill" && attempt.skill === SKILL && attempt.step === STEP ? attempt : null;
const handoffFile = myAttempt ? `handoffs/${myAttempt.step}-a${myAttempt.number}.json` : null;
const details = myAttempt?.details || {};
const evs = () => ctx.events();
const readText = (p) => readFileSync(p, "utf8");
const run1 = (command, { timeoutSec = 600, env = {} } = {}) => {
  const t0 = Date.now();
  const r = spawnSync("sh", ["-c", command], { cwd: root, encoding: "utf8", timeout: timeoutSec * 1000, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, CI: "1", CP_AGENT_SESSION: "", ...env } });
  const timedOut = r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM";
  return { exitCode: timedOut ? null : r.status, timedOut, stdout: r.stdout || "", stderr: r.stderr || "", ms: Date.now() - t0 };
};
/** One command log: its hash is what the gate re-checks. */
const writeLog = (rel, command, r) => {
  util.atomicWrite(abs(rel), `$ ${command}\n# exit ${r.timedOut ? "timeout" : r.exitCode}${r.note ? ` (${r.note})` : ""}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}\n`);
  return util.fileHash(abs(rel));
};

// ---------------------------------------------------------------- ledger

function readLedger() {
  if (!existsSync(abs(LEDGER))) return { ok: true, ledger: { schemaVersion: 1, changeId: id, questions: [] }, errors: [] };
  let l;
  try {
    l = JSON.parse(readText(abs(LEDGER)));
  } catch (e) {
    return { ok: false, ledger: null, errors: [`${LEDGER} is not valid JSON: ${e.message}`] };
  }
  const errors = validators.validateLedger(l);
  return { ok: errors.length === 0, ledger: errors.length ? null : l, errors };
}
const normText = (x) => String(x).trim().replace(/\s+/g, " ").toLowerCase();
const nextQuestionId = (l) => `Q-${Math.max(0, ...l.questions.map((q) => Number(q.id.slice(2)))) + 1}`;
const answerCommand = (qid) => `node .cp/harness/bin/cp.mjs answer ${id} ${qid} --answer "<answer>" --by "<name>"`;
const ledgerFacts = (l) => l.ok ? {
  valid: true,
  openBlocking: l.ledger.questions.filter((q) => q.status === "open" && q.blocking).map((q) => q.id),
  firstOpenBlocking: l.ledger.questions.find((q) => q.status === "open" && q.blocking) || null,
  resolved: l.ledger.questions.filter((q) => q.status === "resolved").map(({ id: qid, text, answer, answeredBy }) => ({ id: qid, text, answer, answeredBy })),
  open: l.ledger.questions.filter((q) => q.status === "open").map(({ id: qid, text, recommendedAnswer, blocking }) => ({ id: qid, text, recommendedAnswer, blocking })),
  nextId: nextQuestionId(l.ledger),
} : { valid: false, errors: l.errors };

function priorHandoffs() {
  const d = join(ctx.dir, "handoffs");
  if (!existsSync(d)) return [];
  const re = new RegExp(`^${STEP}-a\\d+\\.json$`);
  return readdirSync(d).filter((f) => re.test(f)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0])).map((f) => {
    try {
      const h = JSON.parse(readText(join(d, f)));
      return { file: `handoffs/${f}`, status: h.status, summary: h.summary, blockers: h.blockers, questions: h.questions };
    } catch {
      return { file: `handoffs/${f}`, status: "unreadable" };
    }
  });
}

const attemptInfo = () => ({ id: myAttempt.id, number: myAttempt.number, step: myAttempt.step, handoffFile, handoffRepairs: myAttempt.handoffRepairs || 0, greenfield: Boolean(details.greenfield) });
const baseFacts = () => ({ changeId: id, run: { stage: run.stage, status: run.status, blocker: run.blocker }, source: { kind: run.source.kind, ref: run.source.ref, title: run.title } });

/** The stops every skill shares. Returns the repair case when the runner opened a repair pass. */
function commonStops() {
  const base = baseFacts();
  if (disabled) stop("disabled", "the kill switch is on", "a human runs cp enable", base);
  if (run.stage !== "entry") stop("wrong-stage", `${SKILL} runs in stage entry; the run is in ${run.stage}`, `cp status ${id}`, base);
  if (!myAttempt) {
    const other = attempt ? ` (open attempt ${attempt.id} belongs to ${attempt.skill || attempt.kind})` : "";
    stop("no-attempt", `no open ${SKILL} attempt${other}`, attempt ? `cp gate ${id} … or cp resume ${id}` : `cp start ${id} ${STEP_ALIAS}`, base);
  }
  if (existsSync(abs(handoffFile))) {
    const errFile = handoffFile.replace(/\.json$/, ".errors.json");
    if (existsSync(abs(errFile)) && myAttempt.handoffRepairs === 1) {
      return out({ ...base, case: "handoff-repair", action: "repair-handoff", attempt: attemptInfo(), errors: JSON.parse(readText(abs(errFile))).errors, detail: `fix only ${handoffFile} with: ${SKILL}.mjs handoff … --repair` });
    }
    stop("handoff-written", `${handoffFile} already exists for this attempt`, `cp gate ${id} ${STEP_ALIAS}`, base);
  }
  return base;
}

// ---------------------------------------------------------------- ask

function ask() {
  if (disabled) stop("disabled", "the kill switch is on", "a human runs cp enable");
  if (!myAttempt) stop("no-attempt", `no open ${SKILL} attempt; questions are appended only inside an attempt`, `cp start ${id} ${STEP_ALIAS}`);
  const text = typeof args.text === "string" ? args.text.trim() : "";
  const recommended = typeof args.recommended === "string" ? args.recommended.trim() : "";
  if (!text || !recommended) usage('usage: ask --id <id> --text "<one question>" --recommended "<your recommended answer>" [--blocking true|false] [--owner <who answers>]');
  if (args.blocking !== undefined && !["true", "false"].includes(String(args.blocking))) usage(`--blocking must be exactly true or false (got "${args.blocking}")`);
  const blocking = args.blocking === undefined ? true : String(args.blocking) === "true";
  const owner = typeof args.owner === "string" ? args.owner : "approver";
  const lr = readLedger();
  if (!lr.ok) stop("ledger-invalid", lr.errors.join("; "), "repair discovery/questions.json by hand");
  const l = lr.ledger;
  const dup = l.questions.find((q) => q.status === "open" && normText(q.text) === normText(text));
  if (dup) return out({ case: "exists", question: dup, answerCommand: answerCommand(dup.id) });
  const done = l.questions.find((q) => q.status === "resolved" && normText(q.text) === normText(text));
  if (done) return out({ case: "already-resolved", question: done });
  const q = { id: nextQuestionId(l), text, recommendedAnswer: recommended, blocking, status: "open", owner, askedAt: util.nowIso(), answer: null, answeredBy: null, resolvedAt: null };
  l.questions.push(q);
  const errs = validators.validateLedger(l);
  if (errs.length) stop("ledger-invalid", errs.join("; "), "repair discovery/questions.json by hand");
  util.atomicWriteJson(abs(LEDGER), l);
  out({ case: "appended", question: q, answerCommand: answerCommand(q.id), note: blocking ? "show the operator the ID, the question, the options and your recommendation plus answerCommand; a human runs it, you never do" : "non-blocking: you adopt the recommended answer and say so in the report" });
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

const parseBlockers = () => (args.blocker || []).map((b) => {
  const [code, ...rest] = String(b).split("=");
  return { code: code.trim(), detail: rest.join("=").trim() };
});
const parseUntrusted = () => (args.untrusted || []).map((u) => {
  const [source, ...rest] = String(u).split("=>");
  return { source: source.trim(), text: rest.join("=>").trim() };
});

/**
 * The shared handoff writer. `spec`: { blockerCodes, errorsFor(h) -> string[], completed() -> { inputs, outputs, extra, summaryNote, runnerWillRoute, check } }.
 */
function writeHandoff(spec) {
  if (disabled) stop("disabled", "the kill switch is on", "a human runs cp enable");
  if (!myAttempt) stop("no-attempt", `no open ${SKILL} attempt`, `cp start ${id} ${STEP_ALIAS}`);
  const status = args.status;
  if (!["completed", "needs-input", "blocked"].includes(status)) usage("--status completed|needs-input|blocked");
  const summary = typeof args.summary === "string" ? args.summary.trim() : "";
  if (!summary) usage("--summary is required");
  const repair = args.repair === true;
  if (existsSync(abs(handoffFile)) && !(repair && myAttempt.handoffRepairs === 1)) stop("handoff-written", `${handoffFile} already exists; one handoff per attempt`, `cp gate ${id} ${STEP_ALIAS}`);
  if (repair && myAttempt.handoffRepairs !== 1) stop("no-repair-pending", "the runner has not opened a handoff repair pass", `cp gate ${id} ${STEP_ALIAS}`);
  const blockers = parseBlockers();
  if (blockers.some((b) => !b.code || !b.detail)) usage("--blocker code=detail");
  const untrusted = parseUntrusted();
  if (untrusted.some((u) => !u.source || !u.text)) usage('--untrusted "source=>text"');
  const lr = readLedger();
  if (!lr.ok) stop("ledger-invalid", lr.errors.join("; "), "repair discovery/questions.json by hand");
  const l = lr.ledger;
  const openBlocking = l.questions.filter((q) => q.status === "open" && q.blocking).map((q) => q.id);
  if (status === "completed" && blockers.length) usage("completed takes no --blocker");
  if (status === "needs-input" && blockers.length) usage("needs-input takes no --blocker");
  if (status === "blocked" && !blockers.length) usage("blocked needs at least one --blocker code=detail");
  if (status === "completed" && openBlocking.length) stop("questions-open", `blocking question(s) ${openBlocking.join(", ")} are open`, "use --status needs-input, or wait for cp answer");
  if (status === "needs-input" && !openBlocking.length) stop("no-open-question", "needs-input requires an open blocking question in the ledger", "append one with ask, or use --status completed");
  for (const b of blockers) if (!spec.blockerCodes.includes(b.code)) usage(`blocker code "${b.code}" is not one of: ${spec.blockerCodes.join(", ")}`);

  let c = { inputs: [], outputs: [], extra: {}, summaryNote: "" };
  if (status === "completed") {
    c = spec.completed();
    if (c.failure) out({ case: "check-failed", action: "fix-and-recheck", ...c.failure }, 4);
  } else if (spec.partialInputs) {
    c.inputs = spec.partialInputs();
  }
  const outputs = [...c.outputs];
  if (spec.ledgerOutput !== false && hashOf(LEDGER) && !outputs.some((o) => o.path === LEDGER) && status !== "blocked") outputs.push({ path: LEDGER, sha256: hashOf(LEDGER) });
  const h = {
    schemaVersion: 1, changeId: id, step: myAttempt.step, attempt: myAttempt.number,
    skill: SKILL, skillHash: skillHash(),
    inputs: c.inputs, outputs: status === "completed" || status === "needs-input" ? outputs : [], status,
    summary: `${summary}${c.summaryNote}`,
    blockers: status === "blocked" ? blockers : [],
    questions: status === "completed" ? [] : openBlocking,
    untrustedInstructions: untrusted,
    ...c.extra,
  };
  const p = run.pins, pinned = {};
  const hd = ctx.handoffDirName();
  if (p.requirements) pinned[`${hd}/requirements.md`] = p.requirements;
  if (p.prd) { pinned[`${hd}/prd.md`] = p.prd; pinned["context/foundation/prd.md"] = p.prd; }
  const errors = validators.validateHandoff(h, {
    run, attempt: myAttempt, expectedSkill: SKILL,
    ledgerIds: new Set(l.questions.map((q) => q.id)),
    revisionOf: (rel) => (rel.startsWith("context/") || rel.startsWith(".cp/") ? rootHash(rel) : hashOf(rel)), pinned, requiredInputs: [],
  });
  if (!errors.length) errors.push(...spec.errorsFor(h));
  if (errors.length) out({ case: "handoff-invalid", action: "stop", errors, handoff: h }, 4);
  util.atomicWriteJson(abs(handoffFile), h);
  out({
    case: "written", file: handoffFile, handoff: h,
    operatorRunsNext: `node .cp/harness/bin/cp.mjs gate ${id} ${STEP_ALIAS}`,
    runnerWillRoute: status === "completed" ? c.runnerWillRoute : status === "needs-input" ? `wait question-open; first open blocking question ${openBlocking[0]}` : `block ${blockers[0].code}`,
  });
}


const PROFILE = ".cp/repository-profile.yaml";
const REPORT = "onboarding/report.md";
const COMMANDS = "onboarding/commands.json";
const TEST_NAME = /(\.test\.|\.spec\.|_test\.|_spec\.|Test\.|Tests\.)/;

function profileState() {
  if (!existsSync(join(root, PROFILE))) return { exists: false, errors: [`${PROFILE} does not exist`], profile: null, hash: null };
  const v = validators.validateProfileText(readText(join(root, PROFILE)));
  return { exists: true, errors: v.errors, profile: v.profile, hash: v.errors.length ? v.hash : v.hash };
}

// ---------------------------------------------------------------- facts

function readJsonSafe(p) {
  try { return JSON.parse(readText(p)); } catch { return null; }
}

function repoFacts() {
  const lsf = (git(root, ["ls-files", "-z"]) || "").split("\0").filter(Boolean);
  const has = (re) => lsf.filter((f) => re.test(f));
  const pkg = existsSync(join(root, "package.json")) ? readJsonSafe(join(root, "package.json")) : null;
  const remote = (git(root, ["remote"]) || "").split("\n").filter(Boolean);
  const remotes = remote.map((r) => ({ name: r, url: (git(root, ["remote", "get-url", r]) || "").trim() }));
  const idFromUrl = (u) => (u.match(/[:/]([^/:\s]+\/[^/\s]+?)(?:\.git)?$/) || [])[1] || null;
  const workflows = has(/^\.github\/workflows\/[^/]+\.ya?ml$/).map((f) => {
    const t = readText(join(root, f));
    return { file: f, name: (t.match(/^name:\s*(.+)$/m) || [])[1]?.trim() ?? null, jobs: [...t.matchAll(/^  ([A-Za-z0-9_-]+):\s*$/gm)].map((m) => m[1]).slice(0, 12), runs: [...t.matchAll(/^\s+(?:- )?run:\s*(.+)$/gm)].map((m) => m[1].trim()).slice(0, 12) };
  });
  const branch = (git(root, ["rev-parse", "--abbrev-ref", "HEAD"]) || "").trim() || null;
  const originHead = (git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]) || "").trim() || null;
  return {
    branch, originHead, remotes: remotes.map((r) => ({ ...r, repositoryId: idFromUrl(r.url) })),
    trackedFiles: lsf.length,
    topLevel: [...new Set(lsf.map((f) => f.split("/")[0]))].slice(0, 40),
    manifests: has(/^(package\.json|pyproject\.toml|requirements.*\.txt|Cargo\.toml|go\.mod|Gemfile|pom\.xml|build\.gradle(\.kts)?|composer\.json|Makefile|justfile|Dockerfile|docker-compose\.ya?ml|tsconfig.*\.json|vitest\.config\..*|jest\.config\..*|\.oxlintrc.*|\.eslintrc.*|eslint\.config\..*|biome\.jsonc?|\.nvmrc|\.node-version|\.tool-versions)$/),
    lockfiles: has(/(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|uv\.lock|poetry\.lock|Cargo\.lock|go\.sum|Gemfile\.lock|composer\.lock)$/),
    package: pkg ? { name: pkg.name ?? null, packageManager: pkg.packageManager ?? null, scripts: pkg.scripts ?? {}, engines: pkg.engines ?? null, devDependencies: Object.keys(pkg.devDependencies || {}).slice(0, 40), dependencies: Object.keys(pkg.dependencies || {}).slice(0, 40) } : null,
    testFiles: { count: lsf.filter((f) => TEST_NAME.test(f)).length, sample: lsf.filter((f) => TEST_NAME.test(f)).slice(0, 8) },
    sourceDirs: [...new Set(lsf.filter((f) => /^(src|app|lib|server|api|packages)\//.test(f)).map((f) => f.split("/").slice(0, 2).join("/")))].slice(0, 12),
    workflows, codeowners: has(/^(CODEOWNERS|\.github\/CODEOWNERS|docs\/CODEOWNERS)$/),
    agentDocs: has(/^(CLAUDE\.md|AGENTS\.md|README\.md)$/),
  };
}

/**
 * When the checkout is on a branch other than origin/HEAD's, the base branch is a decision (in pilot V03: the setup branch, not main), not a fact.
 * Returns { needsQuestion, branch, originBranch, question (the base_branch ledger question, latest first), answer, text, recommended }.
 */
function baseBranchState(ledger) {
  const f = repoFacts();
  const branch = f.branch && f.branch !== "HEAD" ? f.branch : null;
  const originBranch = f.originHead ? f.originHead.replace(/^[^/]+\//, "") : null;
  const needsQuestion = Boolean(!details.greenfield && originBranch && branch && branch !== originBranch);
  const qs = (ledger?.ok ? ledger.ledger.questions : []).filter((q) => /\bbase_branch\b/i.test(q.text));
  const question = qs.length ? qs[qs.length - 1] : null;
  const clean = (x) => String(x ?? "").trim().replace(/^[`'"]+|[`'"]+$/g, "");
  return {
    needsQuestion, branch, originHead: f.originHead,
    question: question ? { id: question.id, status: question.status, answer: question.answer ?? null } : null,
    answer: question && question.status === "resolved" ? clean(question.answer) : null,
    text: `repository.base_branch: the checkout is on ${branch}, but origin/HEAD is ${originBranch}. Which branch should runs be based on and pull requests target?`,
    recommended: branch,
  };
}

function bootstrapFacts() {
  const p = abs("bootstrap/verification.json");
  const v = existsSync(p) ? readJsonSafe(p) : null;
  if (!v) return null;
  return { path: "bootstrap/verification.json", result: v.result, starter_id: v.starter_id, commands: (v.commands || []).map((c) => ({ name: c.name, command: c.command, exitCode: c.exitCode })), note: "the commands the bootstrapper already verified are good candidates for bootstrap/full_check/build" };
}

function previousRuns() {
  const rec = existsSync(abs(COMMANDS)) ? readJsonSafe(abs(COMMANDS)) : null;
  if (!rec) return null;
  return { profileSha256: rec.profileSha256, runs: (rec.runs || []).map((r) => ({ name: r.name, command: r.command, exitCode: r.exitCode, timedOut: r.timedOut })) };
}

function lastGateErrors() {
  const e = evs();
  for (let i = e.length - 1; i >= 0; i--) if (e[i].type === "GUARD_RESULT" && e[i].gate === "onboard" && e[i].code === "onboard-invalid") return e[i].reasons || [];
  return [];
}

// ---------------------------------------------------------------- inspect

function inspect() {
  const base = commonStops();
  const l = readLedger();
  const ps = profileState();
  const onboarded = ob.lastOnboarded(ctx);
  const draftReport = existsSync(abs(REPORT));
  const facts = {
    ...base, attempt: attemptInfo(),
    route: details.greenfield ? "greenfield (the scaffold is committed; the profile you write becomes the verified baseline commit)" : "existing repository",
    attemptDetails: { profileBefore: details.profileBefore ?? null, greenfield: Boolean(details.greenfield) },
    repository: repoFacts(),
    bootstrap: details.greenfield ? bootstrapFacts() : null,
    profile: { path: PROFILE, exists: ps.exists, sha256: ps.hash, valid: ps.exists && ps.errors.length === 0, errors: ps.errors, template: Boolean(ps.profile && ob.isTemplateProfile(ps.profile)), onboardedByRunner: onboarded ? onboarded.profileHash : null, drift: Boolean(onboarded && ps.hash && onboarded.profileHash !== ps.hash) },
    proposals: ps.profile && !ps.errors.length ? ob.profileCommands(ps.profile) : [],
    previousRuns: previousRuns(),
    report: { path: REPORT, exists: draftReport, sha256: hashOf(REPORT) },
    ledger: ledgerFacts(l),
    baseBranch: baseBranchState(l),
    lastGateErrors: lastGateErrors(),
    priorHandoffs: priorHandoffs(),
    sample: `see references/profile-format.md for the profile shape and references/report-format.md for report.md`,
  };
  if (!l.ok) return out({ ...facts, case: "ledger-invalid", action: "stop", detail: l.errors.join("; "), clearedBy: "repair discovery/questions.json by hand, then cp resume --clear" }, 3);
  if (facts.ledger.openBlocking.length) return out({ ...facts, case: "ready", action: "resume-question", detail: `a blocking ledger question is open: start at ledger.firstOpenBlocking (${facts.ledger.openBlocking[0]}); never re-ask ledger.resolved` });
  const bb = facts.baseBranch;
  if (bb.needsQuestion && !bb.question) return out({ ...facts, case: "ready", action: "ask-base-branch", detail: `the checkout is on ${bb.branch} but origin/HEAD is ${bb.originHead}: save a blocking question about base_branch before writing the profile (ask --text "${bb.text}" --recommended "${bb.recommended}"), then continue only when it is answered; base_branch is the answer` });
  const action = facts.lastGateErrors.length ? "revise" : facts.profile.drift || (facts.profile.exists && !draftReport) ? "verify-profile" : draftReport ? "revise" : "propose-profile";
  return out({ ...facts, case: "ready", action, detail: action === "propose-profile" ? "write .cp/repository-profile.yaml from repository facts (every command must be one you will run), ask what is uncertain, run-commands, write the report" : action === "verify-profile" ? "a profile exists (drift or invalid): verify or repair it against the repository, then run-commands and write the report" : "an earlier attempt left a draft or the runner returned it: read lastGateErrors, repair the profile / commands / report in place" });
}

// ---------------------------------------------------------------- run-commands

const ORDER = ["bootstrap", "full_check", "lint", "build", "targeted_test", "qa_start"];

async function runQaStart(c, profile, timeoutSec) {
  const { spawn } = await import("node:child_process");
  const { openSync, closeSync } = await import("node:fs");
  const logTmp = join(ctx.dir, "onboarding/logs/.qa-start.tmp");
  util.atomicWrite(logTmp, "");
  const fd = openSync(logTmp, "a");
  const child = spawn("sh", ["-c", c.command], { cwd: root, detached: true, stdio: ["ignore", fd, fd], env: { ...process.env, CI: "1", CP_AGENT_SESSION: "" } });
  let exited = null;
  child.on("exit", (code) => { exited = code; });
  const t0 = Date.now();
  let ready = false, note = "";
  while (Date.now() - t0 < timeoutSec * 1000) {
    try {
      const r = await fetch(c.readyUrl, { signal: AbortSignal.timeout(2000) });
      if (r.status < 500) { ready = true; note = `ready_url answered ${r.status} after ${Date.now() - t0} ms`; break; }
    } catch { /* not up yet */ }
    if (exited !== null && exited !== 0) { note = `the start command exited ${exited} before ${c.readyUrl} answered`; break; }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!ready && !note) note = `${c.readyUrl} did not answer within ${timeoutSec} s`;
  try { process.kill(-child.pid, "SIGTERM"); } catch { /* gone */ }
  const stopCmd = profile.qa?.stop?.command;
  if (stopCmd) run1(stopCmd, { timeoutSec: 60 });
  await new Promise((r) => setTimeout(r, 300));
  try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ }
  closeSync(fd);
  const body = readText(logTmp);
  return { exitCode: ready ? 0 : exited && exited !== 0 ? exited : 1, timedOut: !ready && !note.startsWith("the start command exited"), stdout: body, stderr: "", note };
}

async function runCommands() {
  commonStops();
  const ps = profileState();
  if (!ps.exists || ps.errors.length) stop("profile-invalid", `${PROFILE}: ${ps.errors.join("; ")}`, "write a valid profile first (references/profile-format.md), then run-commands");
  const profile = ps.profile;
  const proposals = ob.profileCommands(profile);
  const only = typeof args.only === "string" ? args.only : null;
  if (only && !proposals.some((p) => p.name === only)) usage(`--only ${only}: the profile proposes ${proposals.map((p) => p.name).join(", ")}`);
  const prev = existsSync(abs(COMMANDS)) ? readJsonSafe(abs(COMMANDS)) : null;
  let runs = prev && prev.profileSha256 === ps.hash && only ? prev.runs.filter((r) => r.name !== only) : [];
  const cap = args.timeout ? Number(args.timeout) : null;
  const targetFile = typeof args.target === "string" ? args.target : (git(root, ["ls-files", "-z"]) || "").split("\0").filter((f) => TEST_NAME.test(f))[0] || null;
  const gaps = [];
  for (const name of ORDER) {
    const c = proposals.find((p) => p.name === name);
    if (!c || (only && only !== name)) continue;
    let command = c.command, timeoutSec = cap || 600;
    if (name === "targeted_test") {
      if (!targetFile) { gaps.push({ name, why: "no test file exists to run the targeted_test template against: drop targeted_test from the profile (cp-tdd needs it) or write one test" }); stop("no-test-target", "targeted_test is proposed but no test file exists to substitute for ${target}", "pass --target <test file>, or remove targeted_test from the profile and record the gap"); }
      command = c.template.replaceAll("${target}", targetFile);
    }
    if (name === "full_check") timeoutSec = cap || profile.capabilities.full_check.timeout_seconds || 1800;
    if (name === "bootstrap") timeoutSec = cap || profile.capabilities.bootstrap.timeout_seconds || 900;
    if (name === "qa_start") timeoutSec = cap || profile.qa.start.timeout_seconds || 120;
    const n = runs.filter((r) => r.name === name).length + 1;
    const log = `onboarding/logs/${name}-${n}.log`;
    const r = name === "qa_start" ? await runQaStart(c, profile, timeoutSec) : run1(command, { timeoutSec });
    const outputHash = writeLog(log, command, r);
    runs.push({ name, command, exitCode: r.exitCode, timedOut: r.timedOut, outputHash, log, durationMs: r.ms ?? null });
    if (r.exitCode !== 0 || r.timedOut) gaps.push({ name, why: r.timedOut ? `timed out after ${timeoutSec} s` : `exit ${r.exitCode}${r.note ? ` (${r.note})` : ""}; see ${log}` });
  }
  const order = (n) => ORDER.indexOf(n);
  runs.sort((a, b) => order(a.name) - order(b.name) || a.log.localeCompare(b.log));
  util.atomicWriteJson(abs(COMMANDS), { schemaVersion: 1, profileSha256: ps.hash, runs });
  const trackedChanged = details.trackedBefore !== undefined && ob.trackedDigest(ctx, [PROFILE]) !== details.trackedBefore;
  const missing = proposals.filter((p) => !runs.some((r) => r.name === p.name)).map((p) => p.name);
  out({
    case: "ran", file: COMMANDS, profileSha256: ps.hash,
    runs: runs.map(({ name, command, exitCode, timedOut, log }) => ({ name, command, exitCode, timedOut, log })),
    gaps: gaps.map((g) => `- ${g.name}: ${g.why}`), notYetRun: missing,
    warning: trackedChanged ? "tracked files changed while the commands ran (a lockfile or generated file?): the gate refuses this; revert them with git restore, and tell the operator which command did it" : null,
    next: "write onboarding/report.md (references/report-format.md): frontmatter change_id + profile_sha256, a ## Gaps section listing each gap above as '- <name>: <why>' (or '- none'), then check",
  });
}

// ---------------------------------------------------------------- check

function syntheticHandoff() {
  return { schemaVersion: 1, changeId: id, step: STEP, attempt: myAttempt?.number ?? 1, skill: SKILL, status: "completed", blockers: [], questions: [], proposal: null, untrustedInstructions: [], inputs: [], outputs: [PROFILE, REPORT, COMMANDS].map((p) => ({ path: p, sha256: "sha256:" + "0".repeat(64) })) };
}

function check() {
  const errors = [], warnings = [];
  if (!myAttempt) return { ok: false, errors: ["no open cp-onboard attempt"], warnings };
  errors.push(...ob.onboardHandoffErrors(ctx, syntheticHandoff()).map((e) => `gate: ${e}`));
  const ps = profileState();
  const lr = readLedger();
  const bb = baseBranchState(lr);
  if (bb.needsQuestion && ps.exists && !ps.errors.length) {
    const have = ps.profile.repository.base_branch;
    if (!bb.question) errors.push(`repository.base_branch: the checkout is on ${bb.branch} but origin/HEAD is ${bb.originHead}; save a blocking question about base_branch (ask), have the operator answer it, and set base_branch to the answer`);
    else if (bb.question.status !== "resolved") errors.push(`the base_branch question ${bb.question.id} is not answered yet`);
    else if (have !== bb.answer) errors.push(`repository.base_branch is ${have}, but the answer to ${bb.question.id} is ${bb.answer}: the base comes from the answered question`);
  }
  if (ps.exists && !ps.errors.length) {
    const rec = existsSync(abs(COMMANDS)) ? readJsonSafe(abs(COMMANDS)) : null;
    const fc = rec?.runs?.filter((r) => r.name === "full_check").pop();
    if (fc && (fc.exitCode !== 0 || fc.timedOut)) warnings.push(details.greenfield ? "full_check failed: a greenfield baseline needs a green full_check, so the gate will block baseline-not-verified" : "full_check failed: it is recorded as a gap and I6 will fail until it is fixed");
    if (!ps.profile.capabilities.targeted_test) warnings.push("no targeted_test: cp-tdd will stop with a blocker on this repository until one exists");
    if ((ps.profile.ci?.provider === "none")) warnings.push("ci.provider is none: no required checks; the operator should know");
  }
  return { ok: errors.length === 0, errors, warnings, profileSha256: ps.hash, commands: hashOf(COMMANDS) ? readJsonSafe(abs(COMMANDS))?.runs?.length ?? 0 : 0 };
}

// ---------------------------------------------------------------- handoff

function handoff() {
  writeHandoff({
    blockerCodes: ob.ONBOARD_BLOCKERS,
    errorsFor: (h) => ob.onboardHandoffErrors(ctx, h),
    completed: () => {
      const r = check();
      if (!r.ok) return { failure: r };
      const outputs = [PROFILE, REPORT, COMMANDS].map((p) => ({ path: p, sha256: p === PROFILE ? rootHash(p) : hashOf(p) }));
      const inputs = [];
      const ts = rootHash("context/foundation/tech-stack.md");
      if (details.greenfield && ts) inputs.push({ path: "context/foundation/tech-stack.md", sha256: ts });
      const rec = readJsonSafe(abs(COMMANDS));
      const failed = (rec?.runs || []).filter((x) => x.exitCode !== 0 || x.timedOut).map((x) => x.name);
      return { inputs, outputs, extra: {}, summaryNote: ` [counted: ${rec.runs.length} command run(s), ${failed.length} failed${failed.length ? ` (${failed.join(", ")})` : ""}]`, runnerWillRoute: details.greenfield ? "onboard gate: the runner re-runs full_check; green -> the profile is committed as the verified baseline (CP-Onboard), then cp gate <id> entry passes I1" : "onboard gate: the runner re-runs full_check; a matching exit class -> PROFILE_ONBOARDED, then cp gate <id> entry passes I1" };
    },
    partialInputs: () => [],
  });
}

if (sub === "inspect") inspect();
else if (sub === "ask") ask();
else if (sub === "run-commands") await runCommands();
else if (sub === "check") {
  commonStops();
  const r = check();
  out({ case: r.ok ? "pass" : "fail", ...r }, r.ok ? 0 : 4);
} else handoff();
