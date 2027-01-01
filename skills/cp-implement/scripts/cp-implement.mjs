#!/usr/bin/env node
// cp-implement helper. Subcommands, all run from the repository's primary checkout:
//
//   inspect  --id <id>                       Where the implementation attempt stands and what to do next.
//                                            Read-only, except that it restores a deliberate-break file left
//                                            behind by an interrupted session (it never leaves broken code).
//   check    --id <id> [--row N.i=<cmd>]… [--command <cmd>]… [--timeout <s>]
//                                            Run the step's targeted checks in the run worktree, save the
//                                            evidence (evidence/targeted/<step>-a<n>.json + .log), and set the
//                                            step's #### Automated Progress rows to the result. The only way
//                                            rows get flipped.
//   break    begin|end --id <id> --file <worktree path> [--test <cmd>]
//                                            Deliberate-break check: begin saves the file outside the tree,
//                                            end runs the test, restores the file byte for byte, and records
//                                            whether the test went red.
//   ask      --id <id> --text … --recommended …
//                                            Append one blocking question to questions.json.
//   handoff  --id <id> --status completed|blocked|needs-input --summary … [--blocker code=detail]…
//            [--untrusted "source=>text"]… [--feedback "FB1.1=fixed|deferred|out-of-scope=detail[=cites]"]… [--repair]
//                                            Write handoffs/<step>-a<n>.json with computed hashes and the
//                                            actual diff, pre-validated with the runner's own validator.
//
// It reuses the vendored runner (.cp/harness/lib) so its verdicts match `cp gate <id> implement`. It never
// changes run.json or events.jsonl, never stages for a commit, never commits, never records an answer, and
// never runs a runner command. Prints one JSON object. Exit codes: 0 ok · 3 stop/refused · 4 check failed · 2 usage.
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname, relative, resolve, sep, isAbsolute } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SKILL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKILL = "cp-implement";
const LEDGER = "questions.json";
const PLAN = "plan.md";
const LESSONS = "context/foundation/lessons.md";
const PROFILE = ".cp/repository-profile.yaml";
const INSTRUCTION_FILES = ["CLAUDE.md", "AGENTS.md", ".claude/CLAUDE.md", ".github/copilot-instructions.md", "CONTRIBUTING.md"];
const MAX_FAILED_ROUNDS = 3; // upstream: fix a failing gate at most twice; the third failure stops
const REPEATABLE = new Set(["row", "command", "blocker", "untrusted", "feedback", "doc-change"]);

// ---------------------------------------------------------------- args and output

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { o._.push(a); continue; }
    const eq = a.indexOf("=");
    const k = eq > 2 && !REPEATABLE.has(a.slice(2)) ? a.slice(2, eq) : a.slice(2);
    const inline = eq > 2 && !REPEATABLE.has(a.slice(2)) ? a.slice(eq + 1) : undefined;
    const v = inline !== undefined ? inline : argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[++i] : true;
    if (REPEATABLE.has(k)) (o[k] ||= []).push(v);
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
if (!["inspect", "check", "break", "ask", "handoff"].includes(sub)) usage("usage: cp-implement.mjs <inspect|check|break|ask|handoff> --id <change-id> …");
const id = typeof args.id === "string" ? args.id : null;
if (!id) usage(`usage: cp-implement.mjs ${sub} --id <change-id> …`);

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
if (!feedbackLib && (run.repair?.kind === "feedback" || (args.feedback || []).length)) {
  stop("runner-too-old", "this run has a feedback repair but the vendored runner has no lib/feedback.mjs", `node "<harness source>/install.mjs" ${root} --force`);
}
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
const implAttempt = attempt && attempt.kind === "skill" && attempt.skill === SKILL ? attempt : null;
const step = implAttempt?.step ?? null;
const isPlanStep = Boolean(step && /^P\d+$/.test(step));
const handoffFile = implAttempt ? `handoffs/${step}-a${implAttempt.number}.json` : null;
const evidenceRel = implAttempt ? `evidence/targeted/${step}-a${implAttempt.number}.json` : null;
const hd = ctx.handoffDirName();
const wt = run.worktree?.path || null;
const breakDir = join(commonDir, "cp", "break", id);

// ---------------------------------------------------------------- facts

function worktreeFacts() {
  if (!wt || !existsSync(wt)) return { path: wt, exists: false };
  const head = G.headSha(wt);
  const parent = implAttempt?.details?.parent || null;
  return { path: wt, exists: true, head, parent, headIsParent: parent ? head === parent : null };
}

/** The actual diff exactly as cp gate computes it (git add -A; diff --cached vs the parent), then unstaged. */
function actualDiff(parent) {
  const changes = G.stagedChanges(wt, parent);
  G.unstageAll(wt);
  return changes;
}

/** A fingerprint of the whole worktree content (tracked + untracked), as the runner's repair baseline does. */
function treeFingerprint() {
  G.git(wt, ["add", "-A"]);
  const tree = G.git(wt, ["write-tree"]);
  G.unstageAll(wt);
  return tree;
}

function profileFacts() {
  const p = join(root, PROFILE);
  if (!existsSync(p)) return { exists: false };
  const v = validators.validateProfileText(readFileSync(p, "utf8"));
  const caps = v.profile?.capabilities || {};
  return {
    exists: true, sha256: v.hash, pinned: run.repository.profileHash, matchesPin: profileMatchesPin(root, run, v),
    profile: v.profile, fullCheck: caps.full_check?.command || null, targetedTest: caps.targeted_test?.command_template || null, bootstrap: caps.bootstrap?.command || null,
    protectedPaths: v.profile?.protected_paths || [],
  };
}

function planFacts() {
  if (!existsSync(abs(PLAN))) return { exists: false };
  const text = read(PLAN);
  const hash = markdown.planRevisionHash(text);
  return { exists: true, text, sha256: hash, pinned: run.pins.plan, matchesPin: hash === run.pins.plan };
}

/** First backtick span of a criterion: the command the plan names for it. */
const commandIn = (title) => {
  const m = String(title).match(/`([^`]+)`/);
  return m ? m[1].trim() : null;
};

function stepFacts(text) {
  if (!isPlanStep) return null;
  const n = Number(step.slice(1));
  const phase = markdown.parsePlanPhases(text).find((p) => p.n === n) || null;
  const prog = markdown.parseProgress(text).phases.find((p) => p.n === n) || null;
  const rows = (prog?.rows || []).map((r) => ({ id: r.id, kind: r.kind, done: r.done, title: r.title, command: r.kind === "automated" ? commandIn(r.title) : null }));
  const mapping = markdown.parseAcceptanceMapping(text).rows.filter((r) => r.step === step);
  const later = markdown.parseProgress(text).phases.filter((p) => p.n > n).map((p) => `P${p.n}`);
  return { id: step, n, name: phase?.name || prog?.name || null, skill: phase?.skill || null, rows, acceptance: mapping, isLast: later.length === 0 };
}

function snapshotAcs() {
  const rel = `${hd}/requirements.md`;
  if (!existsSync(abs(rel))) return { path: rel, exists: false, acs: [] };
  const t = markdown.parseTicket(read(rel));
  return { path: rel, exists: true, matchesPin: util.fileHash(abs(rel)) === run.pins.requirements, acs: t.acs };
}

/** Is the first token of a command runnable in the worktree (upstream preflight)? */
function preflight(command) {
  const tokens = command.trim().split(/\s+/).filter((t) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t));
  const bin = tokens[0];
  if (!bin) return { command, runnable: false, why: "empty command" };
  const pm = ["npm", "pnpm", "yarn", "bun"];
  if (pm.includes(bin)) {
    const pj = join(wt, "package.json");
    let script = null;
    if (tokens[1] === "run" || tokens[1] === "run-script") script = tokens[2];
    else if (["test", "t"].includes(tokens[1])) script = "test";
    else if (bin !== "npm" && tokens[1] && !tokens[1].startsWith("-") && !["exec", "dlx", "x"].includes(tokens[1])) script = tokens[1];
    if (script) {
      let scripts = {};
      try { scripts = JSON.parse(readFileSync(pj, "utf8")).scripts || {}; } catch { /* none */ }
      if (!Object.prototype.hasOwnProperty.call(scripts, script)) return { command, runnable: false, why: `package.json has no "${script}" script` };
    }
  }
  if (bin.startsWith("./") || bin.startsWith("../")) return { command, runnable: existsSync(join(wt, bin)), why: existsSync(join(wt, bin)) ? null : `${bin} not found in the worktree` };
  const r = spawnSync("sh", ["-c", `command -v ${JSON.stringify(bin)}`], { cwd: wt, encoding: "utf8" });
  return { command, runnable: r.status === 0, why: r.status === 0 ? null : `${bin} is not on PATH` };
}

function ledgerFacts() {
  const l = ctx.ledger();
  const openBlocking = l.questions.filter((q) => q.status === "open" && q.blocking).map((q) => ({ id: q.id, text: q.text, owner: q.owner }));
  const resolved = l.questions.filter((q) => q.status === "resolved").map((q) => ({ id: q.id, text: q.text, answer: q.answer }));
  return { openBlocking, resolved };
}

function repairFacts() {
  const r = run.repair;
  if (!r || !implAttempt || r.step !== step) return null;
  const evidence = (r.evidence || []).map((rel) => {
    const e = { path: rel, exists: existsSync(abs(rel)) };
    if (!e.exists) return e;
    if (/^reviews\/impl-review-[0-9a-f]{7}\.md$/.test(rel)) {
      const rep = markdown.parseReview(read(rel), "impl");
      e.blockingFindings = rep.blocking.map((f) => ({ id: f.id, title: f.title, severity: f.severity, decision: f.decision }));
    } else if (/qa\/[0-9a-f]{7}\/report\.json$/.test(rel)) {
      try { e.failedCriteria = JSON.parse(read(rel)).criteria.filter((c) => c.result !== "pass").map((c) => ({ ac: c.ac, result: c.result, reason: c.reason })); } catch { /* unreadable */ }
    } else if (/^feedback\/rev-\d+\.json$/.test(rel)) {
      try {
        const rec = JSON.parse(read(rel));
        e.revision = rec.revision;
        e.items = rec.items.map(({ id: iid, title, detail, location, status }) => ({ id: iid, title, detail, location: location ?? null, status }));
      } catch { /* unreadable */ }
    } else if (/\.json$/.test(rel)) {
      try { const j = JSON.parse(read(rel)); e.summary = { result: j.result ?? null, exitCode: j.exitCode ?? null, command: j.resolvedCommand ?? null, failed: j.failed ?? j.checks?.filter?.((c) => c.conclusion && c.conclusion !== "success").map((c) => c.name) ?? null }; } catch { /* unreadable */ }
    }
    return e;
  });
  const items = r.kind === "feedback" ? (evidence.find((e) => e.items)?.items || []).filter((it) => it.status === "open") : undefined;
  return { kind: r.kind, mode: r.mode, n: r.n, reason: r.reason, evidence, ...(items ? { revision: r.revision, items } : {}) };
}

function priorAttempts() {
  const d = abs("handoffs");
  if (!step || !existsSync(d)) return [];
  const evs = ctx.events();
  return readdirSync(d).filter((f) => new RegExp(`^${step}-a\\d+\\.json$`).test(f)).sort((a, b) => Number(a.match(/-a(\d+)/)[1]) - Number(b.match(/-a(\d+)/)[1])).map((f) => {
    let h = null;
    try { h = JSON.parse(readFileSync(join(d, f), "utf8")); } catch { /* invalid */ }
    const n = Number(f.match(/-a(\d+)/)[1]);
    const fin = evs.filter((e) => e.type === "ATTEMPT_FINISHED" && new RegExp(`-${step}-a${n}$`).test(e.attempt)).map((e) => e.outcome);
    const errFile = join(d, f.replace(/\.json$/, ".errors.json"));
    return {
      file: `handoffs/${f}`, status: h?.status ?? "invalid", summary: h?.summary ?? null, blockers: h?.blockers ?? [],
      gateOutcomes: fin, gateErrors: existsSync(errFile) ? JSON.parse(readFileSync(errFile, "utf8")).errors : [],
    };
  }).filter((p) => !(implAttempt && p.file === handoffFile));
}

function evidence() {
  if (!evidenceRel || !existsSync(abs(evidenceRel))) {
    return { schemaVersion: 1, changeId: id, step, attempt: implAttempt?.number ?? null, mode: implAttempt?.mode ?? null, parentSha: implAttempt?.details?.parent ?? null, rounds: [], breakChecks: [] };
  }
  return JSON.parse(read(evidenceRel));
}

function saveEvidence(ev) {
  mkdirSync(dirname(abs(evidenceRel)), { recursive: true });
  util.atomicWriteJson(abs(evidenceRel), ev);
}

// ---------------------------------------------------------------- deliberate-break bookkeeping (outside the tree)

const breakRecord = () => {
  if (!existsSync(breakDir)) return null;
  const f = readdirSync(breakDir).find((x) => x.endsWith(".json"));
  return f ? { file: join(breakDir, f), ...JSON.parse(readFileSync(join(breakDir, f), "utf8")) } : null;
};

function restoreBreak(rec) {
  const target = join(rec.worktree, rec.path);
  writeFileSync(target, Buffer.from(rec.contentB64, "base64"));
  const ok = util.sha256Hex(readFileSync(target)) === rec.sha256;
  if (ok) rmSync(rec.file, { force: true });
  return ok;
}

// ---------------------------------------------------------------- gates shared by the subcommands

function attemptGuard({ allowHandoffWritten = false } = {}) {
  if (disabled) stop("disabled", "the kill switch is on; a human has taken over", "a human runs cp enable");
  if (run.stage !== "implementing") stop("wrong-stage", `run is in stage ${run.stage}; cp-implement runs in implementing`, `cp status ${id}`);
  if (!attempt) stop("no-attempt", "no open attempt", `cp start ${id} implement`);
  if (attempt.kind === "skill" && attempt.skill === "cp-tdd") stop("wrong-skill", `the open attempt ${attempt.id} is for cp-tdd (the plan declares Skill: tdd for ${attempt.step})`, "run cp-tdd for this step");
  if (!implAttempt) stop("no-attempt", `the open attempt ${attempt.id} is not a cp-implement attempt`, `cp gate ${id} … or cp resume ${id}`);
  if (!allowHandoffWritten && existsSync(abs(handoffFile)) && implAttempt.handoffRepairs <= 0) {
    stop("handoff-written", `${handoffFile} already exists; one handoff per attempt`, `node .cp/harness/bin/cp.mjs gate ${id} implement`);
  }
  if (!wt || !existsSync(wt)) stop("worktree-missing", `the run worktree ${wt || "(none)"} is missing`, "the operator recreates it or closes the run");
}

// ---------------------------------------------------------------- inspect

function inspect() {
  if (disabled) stop("disabled", "the kill switch is on; a human has taken over", "a human runs cp enable");
  if (run.stage !== "implementing") stop("wrong-stage", `run is in stage ${run.stage}; cp-implement runs in implementing`, `cp status ${id}`);
  if (!attempt) stop("no-attempt", "no open attempt; the operator starts one", `node .cp/harness/bin/cp.mjs start ${id} implement`);
  if (attempt.kind === "checkpoint") stop("checkpoint-open", `the runner's checkpoint for ${attempt.step} is unfinished`, `node .cp/harness/bin/cp.mjs resume ${id}`);
  attemptGuard({ allowHandoffWritten: true });

  // Restore a deliberate break left by an interrupted session before anything else looks at the tree.
  let restoredBreak = null;
  const br = breakRecord();
  if (br) restoredBreak = { path: br.path, restored: restoreBreak(br) };
  if (restoredBreak && !restoredBreak.restored) stop("break-restore-failed", `could not restore ${restoredBreak.path} after an interrupted deliberate-break check`, `restore it by hand from ${br.file}`);

  if (implAttempt.handoffRepairs > 0) {
    out({ case: "handoff-repair", action: "repair-handoff", handoffFile, errorsFile: handoffFile.replace(/\.json$/, ".errors.json"), errors: existsSync(abs(handoffFile.replace(/\.json$/, ".errors.json"))) ? JSON.parse(read(handoffFile.replace(/\.json$/, ".errors.json"))).errors : [] });
  }
  if (existsSync(abs(handoffFile))) stop("handoff-written", `${handoffFile} already exists; one handoff per attempt`, `node .cp/harness/bin/cp.mjs gate ${id} implement`);

  const w = worktreeFacts();
  const prof = profileFacts();
  const plan = planFacts();
  const blockedHandoff = (c, detail, clearedBy) => out({ case: c, action: "blocked-handoff", blocker: { code: c, detail }, clearedBy, attempt: { id: implAttempt.id, step, number: implAttempt.number, mode: implAttempt.mode, handoffFile } });
  if (!plan.exists) stop("no-plan", "plan.md does not exist", `cp status ${id}`);
  if (!prof.exists || !prof.profile) stop("profile-missing", `${PROFILE} is missing or unreadable`, "restore the profile the run was entered with");
  if (!plan.matchesPin) stop("plan-changed", `plan.md (${short(plan.sha256)}) is not the approved revision ${short(plan.pinned)}; only Progress rows may change during implementation`, "restore plan.md to the approved text, or the operator replans (cp-plan → review → approval)");
  if (prof.exists && !prof.matchesPin) blockedHandoff("profile-drift", `${PROFILE} changed since entry (pinned ${short(prof.pinned)}, now ${short(prof.sha256)})`, "restore the profile, or close and restart the run");
  if (!w.headIsParent) blockedHandoff("worktree-moved", `worktree HEAD ${String(w.head).slice(0, 7)} is not the attempt's parent ${String(w.parent).slice(0, 7)}; something committed in the worktree`, "the operator inspects the worktree; skills never commit (§1)");

  const text = plan.text;
  const sf = stepFacts(text);
  const repair = repairFacts();
  const diff = actualDiff(w.parent);
  const scope = common.classifyScope(ctx, prof.profile, diff, text);
  const prior = priorAttempts();
  const ev = evidence();
  const cmds = isPlanStep ? sf.rows.filter((r) => r.kind === "automated" && r.command).map((r) => r.command) : [prof.fullCheck].filter(Boolean);
  const pre = [...new Set(cmds)].map(preflight);
  const lf = ledgerFacts();
  const instructions = INSTRUCTION_FILES.filter((f) => existsSync(join(wt, f)));
  const startedWork = diff.length > 0 || (sf && sf.rows.some((r) => r.done)) || prior.length > 0 || ev.rounds.length > 0;

  let action;
  if (repair) action = "repair";
  else if (startedWork || implAttempt.mode === "resume") action = "resume";
  else action = "implement";

  out({
    case: "ready", action,
    attempt: { id: implAttempt.id, step, number: implAttempt.number, mode: implAttempt.mode, handoffFile, evidenceFile: evidenceRel },
    step: sf, repair,
    snapshot: snapshotAcs(),
    plan: { path: `context/changes/${id}/${PLAN}`, sha256: plan.sha256, matchesPin: true },
    worktree: { path: w.path, parent: w.parent, head: w.head, diff: scope.classified, scopeResult: scope.result },
    profile: { fullCheck: prof.fullCheck, targetedTest: prof.targetedTest, bootstrap: prof.bootstrap, protectedPaths: prof.protectedPaths },
    preflight: pre, unrunnable: pre.filter((p) => !p.runnable),
    rowsWithoutCommand: sf ? sf.rows.filter((r) => r.kind === "automated" && !r.command).map((r) => r.id) : [],
    priorAttempts: prior,
    checks: { rounds: ev.rounds.length, last: ev.rounds[ev.rounds.length - 1] || null, breakChecks: ev.breakChecks },
    ledger: lf,
    lessons: existsSync(join(root, LESSONS)) ? LESSONS : null,
    instructions,
    budgets: run.budgets,
    restoredBreak,
  });
}

// ---------------------------------------------------------------- check

function setRows(text, results) {
  let inProgress = false;
  const n = Number(step.slice(1));
  return text.split("\n").map((l) => {
    if (/^## Progress\s*$/.test(l)) inProgress = true;
    else if (/^## /.test(l)) inProgress = false;
    if (!inProgress) return l;
    const m = l.match(/^- \[( |x)\] (\d+)\.(\d+) (.+?)(?: — ([0-9a-f]{7,40}))?$/);
    if (!m || Number(m[2]) !== n) return l;
    const r = results.get(`${m[2]}.${m[3]}`);
    if (r === undefined || m[5]) return l; // never touch a row the runner already stamped
    return `- [${r ? "x" : " "}] ${m[2]}.${m[3]} ${m[4]}`;
  }).join("\n");
}

function check() {
  attemptGuard();
  if (breakRecord()) stop("break-pending", "a deliberate-break check is open; finish it with break end first", `cp-implement.mjs break end --id ${id} --file <path> --test "<cmd>"`);
  const plan = planFacts();
  if (!plan.matchesPin) stop("plan-changed", "plan.md is not the approved revision", "restore plan.md to the approved text");
  const prof = profileFacts();
  const timeout = Number(args.timeout) > 0 ? Number(args.timeout) : 900;
  const overrides = new Map((args.row || []).map((r) => {
    const s = String(r);
    const i = s.indexOf("=");
    if (i < 1) usage("--row N.i=<command>");
    return [s.slice(0, i).trim(), s.slice(i + 1).trim()];
  }));
  const extra = (args.command || []).map(String).filter(Boolean);

  const plan2 = [];
  if (isPlanStep) {
    const sf = stepFacts(plan.text);
    for (const id2 of overrides.keys()) if (!sf.rows.some((r) => r.id === id2 && r.kind === "automated")) usage(`--row ${id2}: not an Automated row of ${step}`);
    for (const r of sf.rows.filter((x) => x.kind === "automated")) {
      const command = overrides.get(r.id) || r.command;
      if (command) plan2.push({ row: r.id, command, source: overrides.has(r.id) ? "agent" : "plan" });
    }
    for (const c of extra) plan2.push({ row: null, command: c, source: "agent" });
  } else {
    const cmds = extra.length ? extra : [prof.fullCheck].filter(Boolean);
    for (const c of cmds) plan2.push({ row: null, command: c, source: extra.length ? "agent" : "profile full_check" });
  }
  if (!plan2.length) usage("nothing to run: no Automated row names a command; pass --row N.i=<command>");

  const ev = evidence();
  const k = ev.rounds.length + 1;
  const logRel = `evidence/targeted/${step}-a${implAttempt.number}-r${k}.log`;
  const before = new Set(actualDiff(implAttempt.details.parent).map((c) => c.path));
  let log = "";
  const results = [];
  for (const p of plan2) {
    const t0 = Date.now();
    const r = spawnSync("sh", ["-c", p.command], { cwd: wt, encoding: "utf8", timeout: timeout * 1000, maxBuffer: 64 * 1024 * 1024 });
    const timedOut = r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM";
    const passed = r.status === 0 && !timedOut;
    log += `$ ${p.command}${p.row ? `   # row ${p.row}` : ""}\n# exit ${r.status}${timedOut ? " (timed out)" : ""}\n--- stdout\n${r.stdout || ""}\n--- stderr\n${r.stderr || ""}\n\n`;
    results.push({ ...p, exitCode: r.status, timedOut, durationMs: Date.now() - t0, result: passed ? "passed" : "failed", output: tail(`${r.stdout || ""}${r.stderr || ""}`) });
  }
  mkdirSync(dirname(abs(logRel)), { recursive: true });
  util.atomicWrite(abs(logRel), log);
  const afterDiff = actualDiff(implAttempt.details.parent);
  const createdByChecks = afterDiff.map((c) => c.path).filter((p) => !before.has(p));
  const fingerprint = treeFingerprint();
  ev.rounds.push({
    round: k, at: util.nowIso(), worktreeTree: fingerprint, log: logRel, createdByChecks,
    results: results.map(({ output, ...r }) => r),
  });
  saveEvidence(ev);

  // Rows mirror their latest result. Only this script flips rows (§2: "Progress row flips").
  let flipped = [];
  if (isPlanStep) {
    const byRow = new Map();
    for (const r of results) if (r.row) byRow.set(r.row, (byRow.get(r.row) ?? true) && r.result === "passed");
    const text = read(PLAN);
    const next = setRows(text, byRow);
    if (markdown.planRevisionHash(next) !== run.pins.plan) stop("runner-bug", "flipping rows changed the normalized plan hash", "report this; plan.md was not written");
    if (next !== text) util.atomicWrite(abs(PLAN), next);
    flipped = [...byRow].map(([row, ok]) => ({ row, done: ok }));
  }

  const failedRounds = {};
  for (const rd of ev.rounds) for (const r of rd.results) if (r.result === "failed") { const key = r.row || r.command; failedRounds[key] = (failedRounds[key] || 0) + 1; }
  const exhausted = Object.entries(failedRounds).filter(([, n]) => n >= MAX_FAILED_ROUNDS).map(([key]) => key);
  const failed = results.filter((r) => r.result === "failed");
  const sfNow = isPlanStep ? stepFacts(read(PLAN)) : null;
  const pendingAutomated = sfNow ? sfNow.rows.filter((r) => r.kind === "automated" && !r.done).map((r) => r.id) : [];
  const allPass = failed.length === 0 && pendingAutomated.length === 0;
  out({
    case: allPass ? "pass" : "fail",
    action: allPass ? (createdByChecks.length ? "clean-generated-files" : "handoff") : exhausted.length ? "stop-checks-failing" : "fix-and-recheck",
    round: k, evidence: evidenceRel, log: logRel,
    results: results.map((r) => ({ row: r.row, command: r.command, source: r.source, result: r.result, exitCode: r.exitCode, timedOut: r.timedOut, output: r.result === "failed" ? r.output : undefined })),
    rows: flipped, pendingAutomated, createdByChecks,
    failedRounds, exhausted, maxFailedRounds: MAX_FAILED_ROUNDS,
  }, allPass ? 0 : 4);
}

function tail(s, n = 3000) {
  return s.length > n ? `…${s.slice(-n)}` : s;
}

// ---------------------------------------------------------------- break begin|end

function breakCheck() {
  attemptGuard();
  const phase = args._[1];
  if (!["begin", "end"].includes(phase)) usage("break begin|end --id <id> --file <worktree-relative path> [--test <cmd>]");
  const file = typeof args.file === "string" ? args.file : null;
  if (!file || isAbsolute(file) || file.split(/[\\/]/).includes("..")) usage("--file is a path relative to the worktree root");
  const target = join(wt, file);
  const pending = breakRecord();
  if (phase === "begin") {
    if (pending) stop("break-pending", `a deliberate break of ${pending.path} is already open`, "finish it with break end");
    if (!existsSync(target)) usage(`${file} does not exist in the worktree`);
    if (file.startsWith(`context/changes/`)) usage("the change folder is runner-owned");
    const buf = readFileSync(target);
    mkdirSync(breakDir, { recursive: true });
    const rec = { attempt: implAttempt.id, worktree: wt, path: file, sha256: util.sha256Hex(buf), contentB64: buf.toString("base64"), at: util.nowIso() };
    writeFileSync(join(breakDir, `${implAttempt.id}.json`), JSON.stringify(rec));
    out({ case: "saved", path: file, next: `edit ${file} to invert or weaken the protected behavior, then: break end --id ${id} --file ${file} --test "<scoped test command>"` });
  }
  if (!pending || pending.path !== file) stop("no-break", `no open deliberate break for ${file}`, "break begin first");
  const test = typeof args.test === "string" ? args.test : null;
  if (!test) {
    const ok = restoreBreak(pending);
    usage(`--test <cmd> is required; ${file} was restored (${ok ? "verified" : "NOT verified"}) and the check was not recorded`);
  }
  const changed = util.sha256Hex(readFileSync(target)) !== pending.sha256;
  let r = null;
  if (changed) r = spawnSync("sh", ["-c", test], { cwd: wt, encoding: "utf8", timeout: 600 * 1000, maxBuffer: 64 * 1024 * 1024 });
  const restored = restoreBreak(pending); // unconditional
  if (!restored) stop("break-restore-failed", `could not restore ${file}`, `restore it from ${pending.file}`);
  const wentRed = changed && r.status !== 0;
  const ev = evidence();
  ev.breakChecks.push({ at: util.nowIso(), file, test, brokeFile: changed, exitCode: r ? r.status : null, wentRed, restored });
  saveEvidence(ev);
  out({
    case: !changed ? "not-broken" : wentRed ? "pass" : "fail",
    detail: !changed ? `${file} was not modified between begin and end; nothing was tested` : wentRed ? "the test went red on broken code; the file is restored" : "the test stayed green on broken code: its assertion protects nothing. Strengthen the test, never the production code.",
    restored, output: r && !wentRed ? tail(`${r.stdout || ""}${r.stderr || ""}`) : undefined,
  }, changed && wentRed ? 0 : 4);
}

// ---------------------------------------------------------------- ask

function ask() {
  attemptGuard();
  const text = typeof args.text === "string" ? args.text.trim() : "";
  const recommended = typeof args.recommended === "string" ? args.recommended.trim() : "";
  if (!text || !recommended) usage('usage: ask --id <id> --text "<question>" --recommended "<recommended answer and why>"');
  const l = ctx.ledger();
  const dup = l.questions.find((q) => q.status === "open" && q.text === text);
  if (dup) out({ case: "exists", question: dup });
  const n = Math.max(0, ...l.questions.map((q) => Number(q.id.slice(2)))) + 1;
  const q = { id: `Q-${n}`, text, recommendedAnswer: recommended, blocking: true, status: "open", owner: "approver", askedAt: util.nowIso(), answer: null, resolvedAt: null };
  l.questions.push(q);
  const errs = validators.validateLedger(l);
  if (errs.length) stop("ledger-invalid", errs.join("; "), "repair questions.json by hand");
  util.atomicWriteJson(abs(LEDGER), l);
  out({ case: "appended", question: q, answerCommand: `node .cp/harness/bin/cp.mjs answer ${id} ${q.id} --answer "<answer>"` });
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
  const repair = args.repair === true;
  attemptGuard({ allowHandoffWritten: repair });
  if (repair && implAttempt.handoffRepairs <= 0) stop("no-repair-pending", "the runner has not opened a handoff repair pass", `cp gate ${id} implement`);
  const status = args.status;
  const docChanges = (args["doc-change"] || []).map((x) => {
    const m = String(x).match(/^D[1-9][0-9]{0,5}$/);
    if (!m) usage("--doc-change D<n> (a proposal written with the runner's document change command)");
    const rel = `doc-changes/${m[0]}.md`;
    if (!existsSync(abs(rel))) usage(`${rel} does not exist: propose the change first`);
    const fm = markdown.parseFrontmatter(read(rel)).data || {};
    return { target: fm.target, section: fm.section, patchPath: fm.patch, reason: fm.reason, level: fm.level };
  });
  if (!["completed", "blocked", "needs-input"].includes(status)) usage("--status completed|blocked|needs-input (needs-input only with --doc-change D<n>; a blocking question uses blocked with question-open)");
  if (status === "needs-input" && !docChanges.length) usage("needs-input needs --doc-change D<n>: a step stops for the user only to decide a document change");
  if (docChanges.length && status !== "needs-input") usage("--doc-change goes with --status needs-input");
  const summary = typeof args.summary === "string" ? args.summary.trim() : "";
  if (!summary) usage("--summary is required");
  const blockers = (args.blocker || []).map((b) => {
    const s = String(b);
    const i = s.indexOf("=");
    return { code: i > 0 ? s.slice(0, i).trim() : "", detail: i > 0 ? s.slice(i + 1).trim() : "" };
  });
  if (blockers.some((b) => !b.code || !b.detail)) usage("--blocker code=detail");
  const untrusted = (args.untrusted || []).map((u) => {
    const [source, ...rest] = String(u).split("=>");
    return { source: source.trim(), text: rest.join("=>").trim() };
  });
  if (untrusted.some((u) => !u.source || !u.text)) usage('--untrusted "source=>text"');
  const feedback = (args.feedback || []).map((f) => {
    const [item, outcome, detail, ...rest] = String(f).split("=");
    return { item: (item || "").trim(), outcome: (outcome || "").trim(), detail: (detail || "").trim(), cites: rest.join("=").trim() };
  });
  if (feedback.some((f) => !/^FB\d+\.\d+$/.test(f.item) || !["fixed", "deferred", "out-of-scope"].includes(f.outcome) || !f.detail)) usage('--feedback "FB1.1=fixed|deferred|out-of-scope=<detail>[=<cites>]"');
  const feedbackRepair = run.repair && run.repair.step === step && run.repair.kind === "feedback" ? run.repair : null;
  if (status === "completed" && blockers.length) usage("completed takes no --blocker");
  if (status === "blocked" && !blockers.length) usage("blocked needs at least one --blocker code=detail");
  if (breakRecord()) stop("break-pending", "a deliberate-break check is open; finish it with break end first", "break end");

  const plan = planFacts();
  const l = ctx.ledger();
  const openBlocking = l.questions.filter((q) => q.status === "open" && q.blocking).map((q) => q.id);
  if (status === "blocked" && blockers[0].code === "question-open" && !openBlocking.length) stop("no-open-question", "question-open needs an open blocking question in the ledger", "append it with ask first");

  const parent = implAttempt.details.parent;
  const w = worktreeFacts();
  const diff = w.headIsParent ? actualDiff(parent) : [];
  const ev = evidence();
  const last = ev.rounds[ev.rounds.length - 1] || null;

  // A fix-feedback attempt whose items are all deferred or out-of-scope changes nothing: no check round, no diff.
  const noFix = Boolean(feedbackRepair) && feedback.length > 0 && !feedback.some((f) => f.outcome === "fixed");
  if (status === "completed") {
    const problems = [];
    if (!plan.matchesPin) problems.push("plan.md is not the approved revision");
    if (!w.headIsParent) problems.push(`worktree HEAD moved from the attempt's parent ${String(parent).slice(0, 7)}; skills never commit`);
    if (openBlocking.length) problems.push(`blocking question(s) ${openBlocking.join(", ")} are open`);
    if (noFix) { if (diff.length) problems.push("every item is deferred or out-of-scope, so the diff must be empty; revert your changes"); }
    else if (!last) problems.push("no check round recorded in this attempt; run check");
    else {
      if (last.results.some((r) => r.result !== "passed")) problems.push(`the last check round (r${last.round}) has failures`);
      if (treeFingerprint() !== last.worktreeTree) problems.push(`the worktree changed after check round r${last.round}; run check again so the evidence matches the code`);
    }
    if (feedbackRepair) {
      const open = (feedbackLib ? feedbackLib.allItems(ctx) : []).filter((it) => it.revision === feedbackRepair.revision && it.status === "open").map((it) => it.id);
      const missing = open.filter((x) => !feedback.some((f) => f.item === x));
      if (missing.length) problems.push(`--feedback must report ${missing.join(", ")} (fixed, deferred or out-of-scope)`);
      for (const f of feedback) if (f.outcome === "deferred" && !f.cites) problems.push(`${f.item}: deferred needs the quoted plan line or AC it contradicts (--feedback "${f.item}=deferred=<detail>=<cites>")`);
      if (!noFix && !diff.length) problems.push("an item is reported fixed but the worktree has no change");
    }
    if (isPlanStep) {
      const sf = stepFacts(read(PLAN));
      const pending = sf.rows.filter((r) => r.kind === "automated" && !r.done).map((r) => r.id);
      if (pending.length) problems.push(`Automated rows not flipped: ${pending.join(", ")}`);
      const covered = new Set((last?.results || []).filter((r) => r.row).map((r) => r.row));
      const uncovered = sf.rows.filter((r) => r.kind === "automated" && !covered.has(r.id)).map((r) => r.id);
      if (last && uncovered.length) problems.push(`rows not run in the last round: ${uncovered.join(", ")}`);
    }
    if (diff.some((c) => c.path.startsWith("context/changes/"))) problems.push("the worktree change folder was edited; it is runner-owned (AS-25)");
    const scope = common.classifyScope(ctx, profileFacts().profile, diff, plan.text);
    const prohibited = scope.classified.filter((c) => c.cls === "prohibited");
    if (prohibited.length) problems.push(`prohibited paths in the diff: ${prohibited.map((c) => `${c.path} (${c.why})`).join(", ")}; revert them`);
    if (problems.length) out({ case: "not-ready", action: "fix", problems }, 4);
  }

  const inputs = [];
  const outputs = [];
  const push = (arr, rel) => { const h = hashOf(rel); if (h && !arr.some((x) => x.path === rel)) arr.push({ path: rel, sha256: h }); };
  push(inputs, PLAN);
  if (hashOf(`${hd}/requirements.md`) === run.pins.requirements) push(inputs, `${hd}/requirements.md`);
  for (const rel of run.repair && run.repair.step === step ? run.repair.evidence || [] : []) push(inputs, rel);
  push(inputs, LEDGER);
  push(inputs, LESSONS);
  if (status === "completed") push(outputs, PLAN);
  push(outputs, evidenceRel);
  if (l.questions.some((q) => q.askedAt && q.askedAt >= implAttempt.startedAt)) push(outputs, LEDGER);

  const h = {
    schemaVersion: 1, changeId: id, step, attempt: implAttempt.number,
    skill: SKILL, skillHash: skillHash(), mode: implAttempt.mode || "initial",
    inputs, outputs, status, summary,
    blockers: status === "blocked" ? blockers : [],
    questions: status === "blocked" && blockers[0].code === "question-open" ? openBlocking : [],
    untrustedInstructions: untrusted,
    ...(docChanges.length ? { docChanges } : {}),
    changedFiles: diff.map((c) => c.path),
    ...(feedback.length ? { feedbackOutcomes: feedback.map((f) => ({ item: f.item, outcome: f.outcome, ...(f.cites ? { cites: f.cites } : {}), detail: f.detail })) } : {}),
    targetedChecksReportedByAgent: noFix ? [] : (last?.results || []).map((r) => ({
      capability: "repository.run_targeted_test", row: r.row, target: r.command, source: r.source,
      exitCode: r.exitCode, reportedOutcome: r.result, round: last.round, log: last.log,
    })),
  };

  const p = run.pins, pinned = {};
  if (p.requirements) pinned[`${hd}/requirements.md`] = p.requirements;
  if (p.plan) pinned[PLAN] = p.plan;
  const errors = validators.validateHandoff(h, {
    run, attempt: implAttempt, expectedSkill: SKILL,
    ledgerIds: new Set(l.questions.map((q) => q.id)),
    revisionOf: (rel) => hashOf(rel), pinned, requiredInputs: [PLAN],
    actualDiff: status === "completed" ? diff.map((c) => c.path) : undefined,
  });
  if (errors.length) out({ case: "handoff-invalid", action: "stop", errors, handoff: h }, 4);
  util.atomicWriteJson(abs(handoffFile), h);

  let expect;
  if (status === "blocked") expect = blockers[0].code === "needs-replan" ? "return to planning (cp-plan, then a fresh review and approval)" : `block ${blockers[0].code}`;
  else {
    const scope = common.classifyScope(ctx, profileFacts().profile, diff, plan.text);
    const next = isPlanStep ? stepFacts(read(PLAN)) : null;
    if (scope.result === "wait") expect = `wait scope-extension-required for ${scope.classified.filter((c) => c.cls !== "allowed").map((c) => c.path).join(", ")} (an approver decides)`;
    else expect = !isPlanStep ? "checkpoint commit → verifying (cp verify)" : next.isLast ? "checkpoint commit → verifying (cp verify)" : "checkpoint commit → implementing, next step";
  }
  out({ case: "written", file: handoffFile, handoff: h, operatorRunsNext: `node .cp/harness/bin/cp.mjs gate ${id} implement`, expect });
}

// ---------------------------------------------------------------- dispatch

if (sub === "inspect") inspect();
else if (sub === "check") check();
else if (sub === "break") breakCheck();
else if (sub === "ask") ask();
else handoff();
