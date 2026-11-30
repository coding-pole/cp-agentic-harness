#!/usr/bin/env node
// cp-bootstrapper helper. Subcommands, all run from the repository's primary checkout:
//
//   inspect   --id <id>   READ-ONLY. Where the attempt stands: tech-stack.md against the revision the stack gate recorded, the registry card, the
//                         resolved scaffold command and strategy, whether the working tree is populated, the progress recorded so far.
//   ask       --id <id> --text … --recommended … [--blocking true|false]
//                         Append one question to discovery/questions.json (a custom starter's command needs a human's yes before it runs).
//   scaffold  --id <id> [--command "<cmd>"]
//                         Generate in an attempt-owned stage, validate output, and integrate it into the checkout.
//                         Record marker checks and process output in the bootstrap verification artifacts.
//   verify    --id <id> --name <name> --command "<cmd>" [--timeout <s>] [--audit]
//                         Run one verification command (install, build, test, …), log it under bootstrap/logs/, record it, make sure the dependency
//                         directories are git-ignored, and rewrite bootstrap/verification.{json,md}. --audit records an informational audit only.
//   check     --id <id>   READ-ONLY. The runner's own bootstrapper handoff validation on a synthetic completed handoff.
//   handoff   --id <id> --status completed|needs-input|blocked --summary … [--blocker code=detail]… [--untrusted "source=>text"]… [--repair]
//                         Write handoffs/bootstrapper-a<n>.json (changedFiles computed from the working tree) with computed hashes.
//
// It reuses the vendored runner (.cp/harness/lib) so its verdicts match `cp gate <id> bootstrap`. It never edits context/ or .cp/, never commits (the
// runner commits the scaffold at the gate), never pushes, and runs no runner command. Prints one JSON object. Exit codes: 0 ok · 3 stop · 4 failed · 2 usage.
const SKILL = "cp-bootstrapper", STEP = "bootstrapper", STEP_ALIAS = "bootstrap";
const SUBCOMMANDS = ["inspect", "ask", "scaffold", "verify", "check", "handoff"];

import { stageRecipe, integrateStage } from "./scaffold-stage.mjs";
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


import * as fsx from "node:fs";
const mdlib = await lib("markdown.mjs");
const TECH_STACK = "context/foundation/tech-stack.md";
const VJSON = "bootstrap/verification.json", VMD = "bootstrap/verification.md", SCAFFOLD_DIR = ".bootstrap-scaffold";
const REGISTRY = JSON.parse(readFileSync(join(SKILL_DIR, "references/starter-registry.json"), "utf8"));
if (REGISTRY.schemaVersion !== 2) throw new Error("Unsupported starter registry schema");
const CUSTOM_Q = /^approve running the scaffold command for the custom starter/i;
const readJsonSafe = (p) => { try { return JSON.parse(readText(p)); } catch { return null; } };

function stackState() {
  const p = join(root, TECH_STACK);
  if (!existsSync(p)) return { exists: false, errors: [`${TECH_STACK} does not exist`] };
  const text = readText(p);
  const v = ob.validateTechStack(text, { prdSha: run.pins.prd });
  const sha = util.fileHash(p);
  const fm = mdlib.parseFrontmatter(text);
  return { exists: true, sha256: sha, gated: details.techStackSha ?? null, atGatedRevision: Boolean(details.techStackSha) && sha === details.techStackSha, errors: v.errors, data: fm.error ? null : fm.data };
}

function resolveScaffold(st) {
  const d = st.data || {};
  const card = Object.hasOwn(REGISTRY.starters, d.starter_id) ? REGISTRY.starters[d.starter_id] : null;
  const eligible = ["pilot-verified", "staging-verified"].includes(card?.scaffold.confidence.level);
  const custom = d.starter_id === "custom" || (card && !eligible && d.hints?.path_taken === "custom");
  const scaffold = custom
    ? { strategy: "directory-argument", expected_output: { root: SCAFFOLD_DIR, required: [] } }
    : card?.scaffold;
  const pm = d.package_manager ?? card?.toolchain?.package_manager ?? null;
  const appName = d.project_name;
  const command = custom ? args.command : scaffold?.recipe?.steps.map(
    ({ executable, argv }) => [executable, ...argv.map((arg) => arg.replaceAll("{projectDir}", "<stage>/" + appName).replaceAll("{appName}", appName))].join(" ")
  ).join(" && ");
  return { custom, card, scaffold, strategy: scaffold?.strategy, pm, appName, eligible, command };
}

const integrated = (scaffold) => scaffold?.exitCode === 0 && scaffold.integrated !== false;

function progress() {
  const v = readJsonSafe(abs(VJSON));
  if (!v) return null;
  return { result: v.result, scaffold: v.scaffold, commands: (v.commands || []).map((c) => ({ name: c.name, command: c.command, exitCode: c.exitCode })), audit: v.audit ? { status: "unknown", ...v.audit } : null };
}

function customApproval() {
  const lr = readLedger();
  if (!lr.ok) return { asked: false };
  const q = lr.ledger.questions.filter((x) => CUSTOM_Q.test(x.text)).pop();
  if (!q) return { asked: false };
  return { asked: true, id: q.id, status: q.status, text: q.text, answer: q.answer, approved: q.status === "resolved" && /^\s*(y|yes|approve|approved|ok)\b/i.test(q.answer || "") };
}

/** Why the scaffold cannot start (a blocker code the handoff may carry), or null. */
function preconditions(st, rs) {
  if (!st.exists) return { code: "stack-invalid", detail: `${TECH_STACK} does not exist` };
  if (st.errors.length) return { code: "stack-invalid", detail: st.errors.join("; ") };
  if (!st.atGatedRevision) return { code: "stack-invalid", detail: `${TECH_STACK} is not the revision the stack gate recorded` };
  if (!rs.custom && !rs.card) return { code: "registry-drift", detail: `starter_id ${st.data.starter_id} is not in references/starter-registry.json` };
  const prog = progress();
  const own = prog && prog.scaffold && integrated(prog.scaffold) && prog.scaffold.techStackSha256 === st.sha256;
  const legacyFailure = prog?.result === "failed" && prog.scaffold?.integrated === undefined && !integrated(prog.scaffold);
  if (!own && !legacyFailure) {
    const files = ob.scaffoldFiles(root);
    if (ob.codeFiles(root).length || files.length) return { code: "populated-cwd", detail: `the repository is not empty (${ob.codeFiles(root).length} tracked code file(s), ${files.length} uncommitted: ${[...ob.codeFiles(root), ...files].slice(0, 6).join(", ")}); the greenfield scaffold needs an empty tree` };
  }
  return null;
}

function lastGateErrors() {
  const e = evs();
  for (let i = e.length - 1; i >= 0; i--) if (e[i].type === "GUARD_RESULT" && e[i].gate === "bootstrap" && e[i].result !== "pass") return e[i].reasons || [];
  return [];
}

function auditOptions(rs) {
  return (rs.card?.audit_profiles ?? []).map((id) => {
    const definition = REGISTRY.audit_profiles[id];
    const inputs = definition.inputs.map((group) => group.split("|").find((path) => {
      const info = fsx.lstatSync(join(root, path), { throwIfNoEntry: false });
      return info?.isFile() && fsx.realpathSync(join(root, path)) === join(root, path);
    }));
    const applies = definition.toolchain === "any" || definition.toolchain === rs.pm;
    return { id, command: definition.argv.join(" "), definition, inputs: inputs.filter(Boolean), ready: applies && inputs.every(Boolean) };
  });
}

function auditResult(option, command, run) {
  const profileId = option?.id ?? null;
  const inputs = option?.inputs ?? [];
  let status = run ? "unknown" : "skipped";
  let scanned = false;
  let reason = run ? "No tested interpreter matched the command and its inputs." : "Required dependency inputs or matching toolchain are missing.";
  if (run && (run.timedOut || run.exitCode === null)) {
    status = "error";
    reason = "The audit process did not complete.";
  } else if (run && option?.definition.interpreter === "npm-json") {
    try {
      const report = JSON.parse(run.stdout);
      const count = report.metadata?.vulnerabilities?.total;
      const packages = report.metadata?.dependencies?.total;
      if (report.error) {
        status = "error";
        reason = "npm did not complete the audit.";
      } else if (Number.isSafeInteger(count) && count >= 0 && Number.isSafeInteger(packages) && packages >= 0) {
        status = count > 0 ? "findings" : run.exitCode !== 0 ? "error" : packages > 0 ? "clean" : "no-packages";
        scanned = status === "findings" || status === "clean";
        reason = "Interpreted npm audit metadata.";
      }
    } catch { /* unknown report shape */ }
  }
  const executable = option?.definition.argv[0];
  const version = executable && run ? spawnSync(executable, ["--version"], { cwd: root, encoding: "utf8", timeout: 5000 }) : null;
  return { profileId, toolVersion: version?.status === 0 ? version.stdout.trim() : null, inputs,
    coverage: { scanned, scope: option?.definition.coverage ?? null }, status, reason, command,
    exitCode: run?.exitCode ?? null, summary: run ? (run.stdout + run.stderr).trim().replace(/\s+/g, " ").slice(0, 300) : reason };
}

function inspect() {
  const base = commonStops();
  const l = readLedger();
  const st = stackState();
  const rs = st.data ? resolveScaffold(st) : { custom: false, card: null, strategy: null, command: null, pm: null };
  const pre = preconditions(st, rs);
  const prog = progress();
  const pkg = existsSync(join(root, "package.json")) ? readJsonSafe(join(root, "package.json")) : null;
  const audits = auditOptions(rs);
  const facts = {
    ...base, attempt: attemptInfo(),
    techStack: { path: TECH_STACK, exists: st.exists, sha256: st.sha256 ?? null, gatedSha256: st.gated ?? null, atGatedRevision: st.atGatedRevision ?? false, errors: st.errors, starter_id: st.data?.starter_id ?? null, project_name: st.data?.project_name ?? null, package_manager: st.data?.package_manager ?? null, hints: st.data?.hints ?? null, custom_starter: st.data?.custom_starter ?? null },
    scaffold: { strategy: rs.strategy, command: rs.command, card: rs.card ? { name: rs.card.name, docs_url: rs.card.docs_url, gotchas: rs.card.gotchas, bootstrapper_confidence: rs.card.scaffold.confidence.level === "pilot-verified" ? "verified" : rs.eligible ? "first-class" : "best-effort", confidence: rs.card.scaffold.confidence } : null, auditCommand: audits.find((a) => a.ready)?.command ?? null, auditProfiles: audits, customApproval: rs.custom ? customApproval() : null },
    tree: { codeFiles: ob.codeFiles(root).length, uncommitted: ob.scaffoldFiles(root).slice(0, 20), stage: prog?.scaffold?.stage ?? null, stale: existsSync(join(root, SCAFFOLD_DIR)) },
    progress: prog, packageScripts: pkg?.scripts ?? null,
    ledger: ledgerFacts(l), lastGateErrors: lastGateErrors(), priorHandoffs: priorHandoffs(),
  };
  if (!l.ok) return out({ ...facts, case: "ledger-invalid", action: "stop", detail: l.errors.join("; "), clearedBy: "repair discovery/questions.json by hand, then cp resume --clear" }, 3);
  if (pre) return out({ ...facts, case: "ready", action: "blocked", blocker: pre, detail: `write the blocked handoff ${pre.code}: ${pre.detail}` });
  if (facts.ledger.openBlocking.length) return out({ ...facts, case: "ready", action: "resume-question", detail: `a blocking question is open: ${facts.ledger.openBlocking[0]}; never re-ask ledger.resolved` });
  if (integrated(prog?.scaffold)) return out({ ...facts, case: "ready", action: prog.result === "verified" ? "finish" : "verify", detail: prog.result === "verified" ? "the scaffold is verified: run check, then handoff --status completed" : "the scaffold ran (an earlier session): continue with verify commands; do not scaffold again" });
  if (prog?.scaffold?.integrated === false && prog.scaffold.attempt === myAttempt?.id) {
    return out({ ...facts, case: "ready", action: "blocked", blocker: {
      code: "scaffold-failed", detail: "Inspect the recorded staging path, marker checks and log.",
    } });
  }
  if (!rs.custom && !rs.eligible) return out({ ...facts, case: "ready", action: "blocked", blocker: {
    code: "scaffold-failed", detail: "The card has no eligible automatic recipe. Return to stack selection for an eligible starter or record the named choice and its evidence through the approved custom route.",
  } });
  return out({ ...facts, case: "ready", action: "scaffold", detail: rs.custom ? "custom starter: resolve the official generator from the card or custom_starter.docs_url, ask the approval question (references/refusal-protocol.md), then scaffold --command" : "run `scaffold`, then `verify` (install, build, test where they exist)" });
}

// ---------------------------------------------------------------- scaffold

const REFRESH_NOTE = "bootstrap/verification.md is rewritten from verification.json by every scaffold and verify run";

function writeRecord(v, st) {
  const failed = v.commands.filter((c) => c.exitCode !== 0);
  v.result = integrated(v.scaffold) && v.commands.length > 0 && failed.length === 0 ? "verified" : !integrated(v.scaffold) ? "failed" : failed.length ? "failed" : "scaffolded";
  util.atomicWriteJson(abs(VJSON), v);
  const d = st.data || {}, h = d.hints || {};
  const rows = v.commands.map((c) => `| ${c.name} | \`${c.command.replace(/\|/g, "\\|")}\` | ${c.exitCode} | ${c.log} |`).join("\n") || "| (none yet) | | | |";
  const md = `---
change_id: ${id}
starter_id: ${v.starter_id}
result: ${v.result}
tech_stack_sha256: ${v.techStackSha256}
---

# Bootstrap verification

## Hand-off

- Starter: ${v.starter_id}${d.custom_starter ? ` (${d.custom_starter.name}, ${d.custom_starter.docs_url})` : ""}
- Project name: ${d.project_name ?? "?"}
- Package manager: ${d.package_manager ?? "(none)"}
- Bootstrapper confidence: ${h.bootstrapper_confidence ?? "?"} · path taken: ${h.path_taken ?? "?"}

## Scaffold

- Command: \`${v.scaffold.command}\` (strategy ${v.scaffold.strategy}), exit ${v.scaffold.exitCode}
- Files placed: ${v.scaffold.moved ?? 0}; dropped (context/, .cp/, .git): ${v.scaffold.dropped ?? 0}; conflict siblings: ${(v.scaffold.siblings || []).length ? v.scaffold.siblings.join(", ") : "none"}
- Log: bootstrap/logs/scaffold.log

## Verification commands

| Name | Command | Exit | Log |
| --- | --- | --- | --- |
${rows}

## Audit

${v.audit ? `\`${v.audit.command}\` exit ${v.audit.exitCode} (informational, never blocking): ${v.audit.status ?? "unknown"} · ${v.audit.summary}` : "not run"}

## Hints recorded but not acted on

- deployment_target: ${h.deployment_target ?? "-"} · ci_provider: ${h.ci_provider ?? "-"} · ci_default_flow: ${h.ci_default_flow ?? "-"} · team_size: ${h.team_size ?? "-"}
- quality_override: ${h.quality_override ?? false}${h.bootstrapper_confidence === "best-effort" ? " · best-effort scaffolding: expect manual steps" : ""}
- feature flags: ${Object.entries(h).filter(([k, x]) => k.startsWith("has_") && x === true).map(([k]) => k).join(", ") || "none"}

## Next steps

The runner commits the scaffold at the bootstrap gate; cp-onboard then proposes the repository profile from these commands. ${REFRESH_NOTE}.
`;
  util.atomicWrite(abs(VMD), md);
  return v;
}

function scaffold() {
  commonStops();
  const st = stackState();
  const rs = st.data ? resolveScaffold(st) : { custom: false, card: null };
  const pre = preconditions(st, rs);
  if (pre) stop(pre.code, pre.detail, "write the blocked handoff with this code");
  const prog = progress();
  if (integrated(prog?.scaffold)) stop("already-scaffolded", "an earlier session scaffolded this attempt", "continue with verify; do not scaffold again");
  if (prog?.scaffold?.integrated === false && prog.scaffold.attempt === myAttempt?.id) {
    stop("scaffold-failed", "This attempt already recorded a scaffold failure", "Write its blocked handoff.");
  }
  let custom;
  if (rs.custom) {
    const a = customApproval();
    if (typeof args.command !== "string") usage('custom scaffolding needs --command, --manifest and --marker');
    if (!a.approved || a.text !== `Approve running the scaffold command for the custom starter: ${args.command} (output: ${args.manifest}, ${args.marker})`) {
      stop("custom-needs-approval", "The operator must approve this exact command and its two output markers.", "Record the command and markers in the approval question.");
    }
    if (typeof args.manifest !== "string" || typeof args.marker !== "string" || args.manifest === args.marker) {
      usage("custom scaffolding needs distinct --manifest and --marker paths relative to the project");
    }
    rs.scaffold.expected_output.required = [args.manifest, args.marker].map((path) => ({ path, type: "file" }));
    custom = args.command.replaceAll("{name}", SCAFFOLD_DIR);
  } else {
    const recipe = rs.scaffold?.recipe;
    if (!rs.eligible || !recipe) stop("scaffold-failed", "No eligible recipe for this starter", "Re-select the stack or use the approved custom route.");
    if (!new RegExp(rs.scaffold.app_name.pattern).test(rs.appName) || !recipe.toolchain.packageManagers.includes(rs.pm)) {
      stop("stack-invalid", "Project name or package manager does not match the pinned recipe", "Return to stack selection.");
    }
    const tools = recipe.toolchain;
    const npmVersion = spawnSync("npm", ["--version"], { cwd: root, encoding: "utf8" });
    if (Number(process.versions.node.split(".")[0]) !== tools.nodeMajor ||
      npmVersion.status !== 0 || Number(npmVersion.stdout.trim().split(".")[0]) !== tools.npmMajor) {
      stop("scaffold-failed", `Recipe requires Node ${tools.nodeMajor} and npm ${tools.npmMajor}`, "Use the recipe's toolchain and retry.");
    }
  }
  const timeoutSec = args.timeout ? Number(args.timeout) : 900;
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) usage("--timeout must be a positive number of seconds");
  let stage;
  let r;
  let merged;
  try {
    r = stageRecipe({ root, scaffold: rs.scaffold, appName: rs.appName, custom, timeoutSec, onStage: (path) => { stage = path; } });
    if (r.exitCode === 0 && !r.error) {
      merged = integrateStage(r.project, root, rs.scaffold.expected_output.required.map(({ path }) => path.replaceAll("{appName}", rs.appName)));
    }
  } catch (error) {
    r ??= { exitCode: null, stdout: "", stderr: "", markers: [] };
    r.error = error.message;
  }
  if (r.error) r.stderr += `\n${r.error}\n`;
  const log = "bootstrap/logs/scaffold.log";
  const logHash = writeLog(log, rs.command, r);
  const rec = { schemaVersion: 1, techStackSha256: st.sha256, starter_id: st.data.starter_id, result: "failed",
    scaffold: { command: rs.command, exitCode: r.exitCode, strategy: rs.strategy, techStackSha256: st.sha256, log, outputHash: logHash,
      stage, attempt: myAttempt?.id, integrated: Boolean(merged), markers: r.markers }, commands: [] };
  if (!merged) {
    writeRecord(rec, st);
    out({ case: "scaffold-failed", action: "blocked", exitCode: r.exitCode, timedOut: r.timedOut, stage, log,
      detail: r.error ?? `Generator failed with exit ${r.exitCode}. Inspect the recorded stage and log.` }, 4);
  }
  rec.scaffold.moved = merged.moved.length;
  rec.scaffold.siblings = merged.siblings;
  rec.scaffold.dropped = merged.dropped.length;
  const generatedInstructions = /(?:^|\/)(?:AGENTS\.md|CLAUDE\.md|\.agents|\.claude|\.github\/workflows|\.cursor)(?:\/|$)/i;
  rec.scaffold.reviewPaths = [...merged.moved, ...merged.siblings].filter((path) => generatedInstructions.test(path.replace(/\.scaffold$/, "")));
  writeRecord(rec, st);
  fsx.rmSync(stage, { recursive: true, force: true });
  out({ case: "scaffolded", strategy: rs.strategy, command: rs.command, placed: merged.moved.length, siblings: merged.siblings,
    dropped: merged.dropped.length, reviewPaths: rec.scaffold.reviewPaths, files: ob.scaffoldFiles(root).length, log, next: "Run verification for install, build and any available tests." });
}

// ---------------------------------------------------------------- verify

const IGNORE_DIRS = ["node_modules/", ".venv/", "venv/", "__pycache__/", "target/", "vendor/bundle/", "dist/", ".next/", ".astro/", ".turbo/"];
function ensureIgnores() {
  const junk = new Set(ob.scaffoldFiles(root).map((f) => f.split("/")[0] + "/").filter((d) => IGNORE_DIRS.includes(d)));
  junk.delete(`${SCAFFOLD_DIR}/`);
  const deep = new Set(ob.scaffoldFiles(root).filter((f) => /(^|\/)(node_modules|__pycache__)\//.test(f)).map((f) => /(^|\/)node_modules\//.test(f) ? "node_modules/" : "__pycache__/"));
  const need = [...new Set([...junk, ...deep])];
  if (!need.length) return [];
  const gi = join(root, ".gitignore");
  const have = existsSync(gi) ? readText(gi).split("\n").map((x) => x.trim()) : [];
  const add = need.filter((d) => !have.includes(d) && !have.includes(d.replace(/\/$/, "")) && !have.includes(`/${d}`));
  if (add.length) fsx.appendFileSync(gi, `${existsSync(gi) && !readText(gi).endsWith("\n") ? "\n" : ""}# added by cp-bootstrapper (dependency output)\n${add.join("\n")}\n`);
  return add;
}

function verify() {
  commonStops();
  const st = stackState();
  const rs = st.data ? resolveScaffold(st) : { custom: false, card: null };
  const pre = preconditions(st, rs);
  if (pre) stop(pre.code, pre.detail, "write the blocked handoff with this code");
  const v = readJsonSafe(abs(VJSON));
  if (!v || !integrated(v.scaffold)) stop("not-scaffolded", "run scaffold first (and have it exit 0)", "cp-bootstrapper.mjs scaffold --id <id>");
  const name = typeof args.name === "string" ? args.name : null;
  const options = args.audit === true ? auditOptions(rs) : [];
  const profile = typeof args.profile === "string" ? options.find((a) => a.id === args.profile) : null;
  if (args.profile !== undefined && !profile) usage("--profile must refer to an audit profile on the selected starter");
  const command = profile?.command ?? (typeof args.command === "string" ? args.command : null);
  if (!name || !/^[a-z][a-z0-9_-]*$/.test(name)) usage("--name <lowercase name such as install, build, test>");
  if (!command) usage('--command "<one verification command>"');
  const timeoutSec = args.timeout ? Number(args.timeout) : 900;
  const option = profile ?? options.find((a) => a.ready && a.command === command);
  const log = `bootstrap/logs/${args.audit === true ? "audit-" : ""}${name}.log`;
  const r = profile && !profile.ready ? null : run1(command, { timeoutSec });
  if (args.audit === true) {
    v.audit = auditResult(option, command, r);
    v.audit.log = log;
    v.audit.outputHash = writeLog(log, command, r ?? { exitCode: null, stdout: "", stderr: v.audit.reason });
    writeRecord(v, st);
    out({ case: "audit-recorded", exitCode: v.audit.exitCode, status: v.audit.status, note: "informational only" });
  }
  const outputHash = writeLog(log, command, r);
  v.commands = v.commands.filter((c) => c.name !== name);
  v.commands.push({ name, command, exitCode: r.timedOut ? null : r.exitCode, outputHash, log });
  const added = ensureIgnores();
  if (added.length) v.gitignoreAdded = [...new Set([...(v.gitignoreAdded || []), ...added])];
  writeRecord(v, st);
  if (r.exitCode !== 0) out({ case: "verification-failed", action: "blocked", name, exitCode: r.timedOut ? "timeout" : r.exitCode, log, tail: (r.stdout + r.stderr).slice(-800), detail: "a failed verification command cannot complete: fix the cause you can name (never edit context/ or .cp/), or write the blocked handoff verification-failed" }, 4);
  out({ case: "verified-step", name, exitCode: 0, log, gitignoreAdded: added, result: v.result, scaffoldFiles: ob.scaffoldFiles(root).length });
}

// ---------------------------------------------------------------- check / handoff

function syntheticHandoff() {
  const d = details;
  return { schemaVersion: 1, changeId: id, step: STEP, attempt: myAttempt?.number ?? 1, skill: SKILL, status: "completed", blockers: [], questions: [], proposal: null, untrustedInstructions: [], inputs: [{ path: TECH_STACK, sha256: d.techStackSha }], outputs: [VMD, VJSON].map((p) => ({ path: p, sha256: hashOf(p) })), changedFiles: ob.scaffoldFiles(root) };
}

function check() {
  const errors = [], warnings = [];
  if (!myAttempt) return { ok: false, errors: ["no open cp-bootstrapper attempt"], warnings };
  const v = readJsonSafe(abs(VJSON));
  if (!v) return { ok: false, errors: [`${VJSON} does not exist: run scaffold and verify`], warnings };
  if (v.result !== "verified") errors.push(`verification result is "${v.result}"${v.commands?.length ? "" : " (no verification command was run: verify install and build/test)"}`);
  errors.push(...ob.bootstrapperHandoffErrors(ctx, syntheticHandoff()).filter((e) => !(v.result !== "verified" && /\.result is "/.test(e))).map((e) => `gate: ${e}`));
  const st = stackState();
  if (st.data?.hints?.bootstrapper_confidence === "best-effort") warnings.push("best-effort scaffold: say what needed manual steps in the report");
  return { ok: errors.length === 0, errors, warnings, files: ob.scaffoldFiles(root).length, commands: (v.commands || []).map((c) => `${c.name}:${c.exitCode}`) };
}

function handoff() {
  writeHandoff({
    blockerCodes: ob.BOOTSTRAP_BLOCKERS, ledgerOutput: false,
    errorsFor: (h) => ob.bootstrapperHandoffErrors(ctx, h),
    completed: () => {
      const r = check();
      if (!r.ok) return { failure: r };
      const files = ob.scaffoldFiles(root);
      return { inputs: [{ path: TECH_STACK, sha256: details.techStackSha }], outputs: [VMD, VJSON].map((p) => ({ path: p, sha256: hashOf(p) })), extra: { changedFiles: files }, summaryNote: ` [counted: ${files.length} scaffold file(s), ${r.commands.length} verification command(s): ${r.commands.join(", ")}]`, runnerWillRoute: "bootstrap gate: changedFiles equal the working tree's difference, context/ and .cp/ unchanged -> the runner commits the scaffold (CP-Bootstrap); next cp start <id> onboard" };
    },
    partialInputs: () => (details.techStackSha ? [{ path: TECH_STACK, sha256: details.techStackSha }] : []),
  });
}

if (sub === "inspect") inspect();
else if (sub === "ask") ask();
else if (sub === "scaffold") scaffold();
else if (sub === "verify") verify();
else if (sub === "check") {
  commonStops();
  const r = check();
  out({ case: r.ok ? "pass" : "fail", ...r }, r.ok ? 0 : 4);
} else handoff();
