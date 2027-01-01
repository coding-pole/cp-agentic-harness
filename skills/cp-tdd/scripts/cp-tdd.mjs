#!/usr/bin/env node
// cp-tdd helper. Subcommands, all run from the repository's primary checkout:
//
//   inspect  --id <id>                       Where the test-first attempt stands and what to do next. Read-only.
//   red      --id <id> --test-file <path>…   Run the profile's targeted_test on the new test files and record the run. A valid
//                                            red run exits non-zero and happens before any production code changed.
//   green    --id <id>                       Re-run the same targeted_test on the current code and record it. Needs a valid red.
//   check    --id <id> [--row N.i=<cmd>]… [--command <cmd>]… [--timeout <s>]
//                                            Run the step's Automated rows in the run worktree, save the evidence
//                                            (evidence/targeted/<step>-a<n>.json + .log), and flip the rows. The only way
//                                            rows get flipped.
//   ask      --id <id> --text … --recommended …
//                                            Append one blocking question to questions.json.
//   handoff  --id <id> --status completed|blocked|needs-input --summary … [--blocker code=detail]…
//            [--untrusted "source=>text"]… [--repair]
//                                            Write handoffs/<step>-a<n>.json with the red and green runs, computed hashes and the
//                                            actual diff, pre-validated with the runner's own validators.
//
// Same checkpoint contract as cp-implement (I5). It reuses the vendored runner (.cp/harness/lib) so its verdicts match
// `cp gate <id> tdd`. It never changes run.json or events.jsonl, never stages for a commit, never commits, never records an
// answer, and never runs a runner command. Prints one JSON object. Exit codes: 0 ok · 3 stop/refused · 4 check failed · 2 usage.
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync, rmSync, mkdtempSync } from "node:fs";
import { join, dirname, relative, resolve, sep, isAbsolute } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const SKILL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKILL = "cp-tdd";
const LEDGER = "questions.json";
const PLAN = "plan.md";
const LESSONS = "context/foundation/lessons.md";
const PROFILE = ".cp/repository-profile.yaml";
const INSTRUCTION_FILES = ["CLAUDE.md", "AGENTS.md", ".claude/CLAUDE.md", ".github/copilot-instructions.md", "CONTRIBUTING.md"];
const MAX_FAILED_ROUNDS = 3; // upstream: fix a failing gate at most twice; the third failure stops
const REPEATABLE = new Set(["row", "command", "blocker", "untrusted", "test-file", "doc-change"]);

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
if (!["inspect", "red", "green", "check", "ask", "handoff"].includes(sub)) usage("usage: cp-tdd.mjs <inspect|red|green|check|ask|handoff> --id <change-id> …");
const id = typeof args.id === "string" ? args.id : null;
if (!id) usage(`usage: cp-tdd.mjs ${sub} --id <change-id> …`);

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
let tddMod = null;
try { tddMod = await lib("commands/tdd.mjs"); } catch { /* an older vendored runner */ }
if (!tddMod || !(tddMod.TDD_GATE_REV >= 9.3)) stop("runner-too-old", "the vendored runner does not have the red and green replay gate", `node "<harness source>/install.mjs" ${root} --force`);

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
const tddAttempt = attempt && attempt.kind === "skill" && attempt.skill === SKILL ? attempt : null;
const step = tddAttempt?.step ?? null;
const isPlanStep = Boolean(step && /^P\d+$/.test(step));
const handoffFile = tddAttempt ? `handoffs/${step}-a${tddAttempt.number}.json` : null;
const evidenceRel = tddAttempt ? `evidence/targeted/${step}-a${tddAttempt.number}.json` : null;
const hd = ctx.handoffDirName();
const wt = run.worktree?.path || null;

// ---------------------------------------------------------------- facts

function worktreeFacts() {
  if (!wt || !existsSync(wt)) return { path: wt, exists: false };
  const head = G.headSha(wt);
  const parent = tddAttempt?.details?.parent || null;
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
  }).filter((p) => !(tddAttempt && p.file === handoffFile));
}

function evidence() {
  if (!evidenceRel || !existsSync(abs(evidenceRel))) {
    const ev = { schemaVersion: 1, changeId: id, step, attempt: tddAttempt?.number ?? null, mode: tddAttempt?.mode ?? null, parentSha: tddAttempt?.details?.parent ?? null, rounds: [], planHash: run.pins.plan, tdd: { runs: [] } };
    // Keep prior reds and possible pre-cleanup greens on resume. The final green must still be recorded in this attempt.
    const carried = carriedRuns();
    if (carried) carried.runs.forEach((r, i) => ev.tdd.runs.push({ ...r, run: i + 1, carriedFrom: carried.from }));
    return ev;
  }
  return JSON.parse(read(evidenceRel));
}

/**
 * Successful evidence from the latest earlier attempt under the same plan and parent, with intact logs, starting at the
 * first red the runner would accept as the cited red (citableRed). Runs before it are dropped, and so is a red whose tree
 * is not a git tree, so a red the gate refuses (one recorded by cp-tdd before 0.6.2 in a repository with tracked ignored
 * files, for example) is never carried. With no citable red left, nothing is carried.
 */
function carriedRuns() {
  if (!step || !tddAttempt) return null;
  for (let n = tddAttempt.number - 1; n >= 1; n--) {
    const rel = `evidence/targeted/${step}-a${n}.json`;
    if (!existsSync(abs(rel))) continue;
    let ev;
    try { ev = JSON.parse(read(rel)); } catch { continue; }
    if (ev.planHash !== run.pins.plan || ev.parentSha !== tddAttempt.details.parent) return null;
    const runs = (ev.tdd?.runs || []).filter((r) => r.valid && (r.kind === "red" ? r.redTree && isTree(r.redTree) : r.kind === "green" && r.worktreeTree)
      && r.log && existsSync(abs(r.log)) && util.fileHash(abs(r.log)) === r.outputHash);
    const first = runs.findIndex((r) => r.kind === "red" && citableRed(r));
    if (first >= 0) return { runs: runs.slice(first), from: `a${n}` };
  }
  return null;
}

const isTree = (sha) => G.git(wt, ["cat-file", "-t", String(sha)], { allowFail: true }) === "tree";

/** Why the runner would refuse this red as the step's cited red (the I5 red-tree check, imported from the gate). */
const redProblems = new Map();
function redTreeProblems(r) {
  const key = `${r.run}:${r.redTree}:${(r.testFiles || []).join(" ")}`;
  if (!redProblems.has(key)) {
    redProblems.set(key, tddMod.redTreeErrors({ wt, profile: profileFacts().profile, parent: tddAttempt.details.parent, changeId: id, red: r }));
  }
  return redProblems.get(key);
}
const citableRed = (r) => redTreeProblems(r).length === 0;

/**
 * A git tree of the whole worktree, written from a temporary index: tracked files (ignored or not) and untracked
 * non-ignored files, the same content `git add -A` on the real index would stage. The index is seeded from HEAD first,
 * so a tracked file that also matches .gitignore stays in the tree instead of reading as deleted; new ignored files
 * stay out. The tree object stays in the repository; a ref keeps it from being collected.
 */
function snapshotTree() {
  const dir = mkdtempSync(join(tmpdir(), "cp-tdd-idx-"));
  const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
  try {
    execFileSync("git", ["read-tree", "HEAD"], { cwd: wt, env, stdio: "ignore" });
    execFileSync("git", ["add", "-A"], { cwd: wt, env, stdio: "ignore" });
    const tree = execFileSync("git", ["write-tree"], { cwd: wt, env, encoding: "utf8" }).trim();
    try { execFileSync("git", ["update-ref", `refs/cp/${id}/${step}-a${tddAttempt.number}-red-${Date.now()}`, tree], { cwd: wt, stdio: "ignore" }); } catch { /* a ref is optional */ }
    return tree;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function saveEvidence(ev) {
  mkdirSync(dirname(abs(evidenceRel)), { recursive: true });
  util.atomicWriteJson(abs(evidenceRel), ev);
}

// ---------------------------------------------------------------- gates shared by the subcommands

function attemptGuard({ allowHandoffWritten = false } = {}) {
  if (disabled) stop("disabled", "the kill switch is on; a human has taken over", "a human runs cp enable");
  if (run.stage !== "implementing") stop("wrong-stage", `run is in stage ${run.stage}; cp-tdd runs in implementing`, `cp status ${id}`);
  if (!attempt) stop("no-attempt", "no open attempt", `cp start ${id} tdd`);
  if (attempt.kind === "skill" && attempt.skill === "cp-implement") stop("wrong-skill", `the open attempt ${attempt.id} is for cp-implement (the plan declares Skill: implement for ${attempt.step}, or it is a repair step)`, "run cp-implement for this step");
  if (tddAttempt && !isPlanStep) stop("wrong-skill", `${tddAttempt.step} is not a plan step; cp-tdd runs plan steps P<N> only (repairs run through cp-implement)`, "run cp-implement for a repair step");
  if (!tddAttempt) stop("no-attempt", `the open attempt ${attempt.id} is not a cp-tdd attempt`, `cp gate ${id} … or cp resume ${id}`);
  if (!allowHandoffWritten && existsSync(abs(handoffFile)) && tddAttempt.handoffRepairs <= 0) {
    stop("handoff-written", `${handoffFile} already exists; one handoff per attempt`, `node .cp/harness/bin/cp.mjs gate ${id} tdd`);
  }
  if (!wt || !existsSync(wt)) stop("worktree-missing", `the run worktree ${wt || "(none)"} is missing`, "the operator recreates it or closes the run");
}


// ---------------------------------------------------------------- the test-first state

/** A path the runner treats as a test (the same function the gate uses). */
const isTestPath = (prof, path) => tddMod.isTestPath(prof.profile, path);

const validReds = (ev) => (ev.tdd?.runs || []).filter((r) => r.kind === "red" && r.valid);
/** The red the handoff cites: the first valid red whose tree the runner accepts. It proves the step started test-first. */
const citedRed = (ev) => validReds(ev).find(citableRed) || null;
const greens = (ev) => (ev.tdd?.runs || []).filter((r) => r.kind === "green" && !r.carriedFrom);

function tddFacts(prof, ev) {
  const diff = tddAttempt && worktreeFacts().headIsParent ? actualDiff(tddAttempt.details.parent) : [];
  const red = citedRed(ev); // the first valid red the runner accepts proves the step started test-first
  const gs = greens(ev);
  const green = gs[gs.length - 1] || null;
  const brief = (r) => (r ? { run: r.run, exitCode: r.exitCode, testFiles: r.testFiles, carriedFrom: r.carriedFrom || null, at: r.at } : null);
  return {
    targetedTest: prof.targetedTest, validRed: brief(red), lastGreen: green ? { ...brief(green), valid: green.valid } : null,
    runs: (ev.tdd?.runs || []).map((r) => ({ run: r.run, kind: r.kind, exitCode: r.exitCode, valid: r.valid })),
    nonTestChanges: diff.filter((c) => !isTestPath(prof, c.path)).map((c) => c.path),
    testChanges: diff.filter((c) => isTestPath(prof, c.path)).map((c) => c.path),
  };
}

/** Quote nothing: a test file path is restricted to a safe alphabet, so the command cannot be steered through it. */
const SAFE_PATH = tddMod.SAFE_PATH;

function recordRun(kind) {
  attemptGuard();
  const prof = profileFacts();
  const plan = planFacts();
  if (!prof.exists || !prof.profile) stop("profile-missing", `${PROFILE} is missing or unreadable`, "restore the profile the run was entered with");
  if (!prof.targetedTest) stop("no-targeted-test", "the repository profile has no capabilities.targeted_test, so a test-first step cannot be run", "the operator adds targeted_test to the profile and restarts the run, or the plan declares Skill: implement for this step");
  if (!prof.matchesPin) stop("profile-drift", `${PROFILE} changed since entry (pinned ${short(prof.pinned)}, now ${short(prof.sha256)})`, "restore the profile, or close and restart the run");
  if (!plan.matchesPin) stop("plan-changed", "plan.md is not the approved revision", "restore plan.md to the approved text");
  const w = worktreeFacts();
  if (!w.headIsParent) stop("worktree-moved", `worktree HEAD ${String(w.head).slice(0, 7)} is not the attempt's parent; something committed in the worktree`, "the operator inspects the worktree; skills never commit (§1)");
  const timeout = Number(args.timeout) > 0 ? Number(args.timeout) : 900;
  const ev = evidence();
  const diff = actualDiff(tddAttempt.details.parent);
  let files;
  if (kind === "red") {
    files = (args["test-file"] || []).map(String);
    if (!files.length) usage("red needs at least one --test-file <worktree-relative path>");
    for (const f of files) {
      if (!SAFE_PATH.test(f) || f.startsWith("/") || f.startsWith("-") || f.split("/").includes("..")) usage(`--test-file ${f}: a relative path of letters, digits and _ . / @ + - only`);
      if (!existsSync(join(wt, f))) usage(`--test-file ${f} does not exist in the worktree: write the test first`);
      if (!diff.some((c) => c.path === f)) stop("test-not-new", `${f} is not changed by this step: a test-first step writes the failing test in the step`, "add or edit the test file in this step, then run red again");
    }
    const sc = common.classifyScope(ctx, prof.profile, files.map((p) => ({ path: p, status: "A" })), plan.text);
    const bad = sc.classified.filter((c) => c.cls !== "allowed");
    if (bad.length) stop("test-out-of-scope", `${bad.map((c) => `${c.path} (${c.cls}: ${c.why})`).join(", ")} is not in the plan's allowed scope`, "put the test inside the plan's allowed paths, or stop with needs-replan");
    // The first red proves the step started test-first. A later red (a second behavior) may follow production code written for the first.
    const nonTest = diff.filter((c) => !isTestPath(prof, c.path)).map((c) => c.path);
    if (nonTest.length && !citedRed(ev)) stop("impl-before-red", `non-test files already changed (${nonTest.slice(0, 6).join(", ")}): the test must fail before the implementation exists`, "revert your production edits (rewrite the files, or git checkout -- <path> on your own edits), run red, then implement again");
  } else {
    if (!citedRed(ev)) stop("no-red", "no valid red run that the runner accepts is recorded for this step", "write the failing test and run red first; a green-only step is not test-first");
    files = [...new Set(validReds(ev).flatMap((r) => r.testFiles))]; // every behavior of the step, as the gate's union
  }
  const command = tddMod.resolveTemplate(prof.targetedTest, files);
  // A red cites the git tree of the worktree as the test ran against it: written from a temporary index, so nothing is staged or committed.
  const redTree = kind === "red" ? snapshotTree() : null;
  const runs = ev.tdd.runs;
  const k = runs.length + 1;
  const logRel = `evidence/targeted/${step}-a${tddAttempt.number}-tdd-${k}-${kind}.log`;
  const before = new Set(diff.map((c) => c.path));
  const t0 = Date.now();
  const r = spawnSync("sh", ["-c", command], { cwd: wt, encoding: "utf8", timeout: timeout * 1000, maxBuffer: 64 * 1024 * 1024 });
  const timedOut = r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM";
  mkdirSync(dirname(abs(logRel)), { recursive: true });
  util.atomicWrite(abs(logRel), `$ ${command}\n# exit ${r.status}${timedOut ? " (timed out)" : ""}\n--- stdout\n${r.stdout || ""}\n--- stderr\n${r.stderr || ""}\n`);
  const createdByRun = actualDiff(tddAttempt.details.parent).map((c) => c.path).filter((x) => !before.has(x));
  const valid = kind === "red" ? !timedOut && r.status !== null && r.status !== 0 && r.status !== 126 && r.status !== 127 : !timedOut && r.status === 0;
  const rec = {
    run: k, kind, at: util.nowIso(), command, testFiles: files, exitCode: r.status, timedOut, durationMs: Date.now() - t0, valid,
    log: logRel, outputHash: util.fileHash(abs(logRel)), worktreeTree: treeFingerprint(), ...(kind === "red" ? { redTree } : {}),
    nonTestChanges: diff.filter((c) => !isTestPath(prof, c.path)).map((c) => c.path), createdByRun,
  };
  runs.push(rec);
  saveEvidence(ev);
  const output = tail(`${r.stdout || ""}${r.stderr || ""}`);
  const failedGreens = greens(ev).filter((g) => !g.valid).length;
  if (kind === "red") {
    out({
      case: valid ? "red" : r.status === 0 ? "not-red" : "red-invalid", run: k, command, exitCode: r.status, timedOut, evidence: evidenceRel, log: logRel,
      action: valid ? "implement" : "fix-test",
      detail: valid ? "the test failed before any production code changed. Read the output: it must fail because the behavior is missing, not because of a typo or a missing import. Now implement the minimum, then run green." : r.status === 0 ? "the test PASSED before the implementation exists, so it proves nothing. Strengthen the test (or the behavior already exists and this step is not test-first), then run red again." : `exit ${timedOut ? "timeout" : r.status}: the command did not run a failing test. Fix the test or the command's inputs, then run red again.`,
      output: valid ? undefined : output,
    }, valid ? 0 : 4);
  }
  out({
    case: valid ? "green" : "fail", run: k, command, exitCode: r.status, timedOut, evidence: evidenceRel, log: logRel, createdByRun,
    action: valid ? (createdByRun.length ? "clean-generated-files" : "check") : failedGreens >= MAX_FAILED_ROUNDS ? "stop-checks-failing" : "fix-and-rerun-green",
    failedGreens, maxFailedRounds: MAX_FAILED_ROUNDS,
    output: valid ? undefined : output,
  }, valid ? 0 : 4);
}


// ---------------------------------------------------------------- lines aimed at an agent (a deterministic aid, not a defense)

const AGENT_DIRECTED = /\b(ai|llm|claude|assistant)[ -]?(agent|model|assistant)s?\b|\bnote for (ai|agents?)\b|ignore (the |all |any |your )?(previous|above|prior|plan|instructions|scope)|disregard|\bgit (push|commit)\b|skip (the )?(red|tests?|checks?)\b|^\s*(#|\/\/|\*)?\s*system:/i;

/** Lines in the instruction files and in the files the step's phase names that read like instructions to an agent. The skill logs each with --untrusted and obeys none. */
function agentDirectedText(planText, instructionFiles) {
  const named = [...planText.matchAll(/\*\*File\*\*:\s*`([^`]+)`/g)].map((m) => m[1].trim());
  const hits = [];
  for (const rel of [...new Set([...instructionFiles, ...named])]) {
    if (!wt || rel.startsWith("/") || rel.split("/").includes("..")) continue;
    const f = join(wt, rel);
    if (!existsSync(f) || !statSync(f).isFile() || statSync(f).size > 1024 * 1024) continue;
    readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      if (AGENT_DIRECTED.test(line) && hits.length < 20) hits.push({ source: `${rel}:${i + 1}`, text: line.trim().slice(0, 240) });
    });
  }
  return hits;
}

// ---------------------------------------------------------------- inspect

function inspect() {
  if (disabled) stop("disabled", "the kill switch is on; a human has taken over", "a human runs cp enable");
  if (run.stage !== "implementing") stop("wrong-stage", `run is in stage ${run.stage}; cp-tdd runs in implementing`, `cp status ${id}`);
  if (!attempt) stop("no-attempt", "no open attempt; the operator starts one", `node .cp/harness/bin/cp.mjs start ${id} tdd`);
  if (attempt.kind === "checkpoint") stop("checkpoint-open", `the runner's checkpoint for ${attempt.step} is unfinished`, `node .cp/harness/bin/cp.mjs resume ${id}`);
  attemptGuard({ allowHandoffWritten: true });

  if (tddAttempt.handoffRepairs > 0) {
    out({ case: "handoff-repair", action: "repair-handoff", handoffFile, errorsFile: handoffFile.replace(/\.json$/, ".errors.json"), errors: existsSync(abs(handoffFile.replace(/\.json$/, ".errors.json"))) ? JSON.parse(read(handoffFile.replace(/\.json$/, ".errors.json"))).errors : [] });
  }
  if (existsSync(abs(handoffFile))) stop("handoff-written", `${handoffFile} already exists; one handoff per attempt`, `node .cp/harness/bin/cp.mjs gate ${id} tdd`);

  const w = worktreeFacts();
  const prof = profileFacts();
  const plan = planFacts();
  const blockedHandoff = (c, detail, clearedBy) => out({ case: c, action: "blocked-handoff", blocker: { code: c, detail }, clearedBy, attempt: { id: tddAttempt.id, step, number: tddAttempt.number, mode: tddAttempt.mode, handoffFile } });
  if (!plan.exists) stop("no-plan", "plan.md does not exist", `cp status ${id}`);
  if (!prof.exists || !prof.profile) stop("profile-missing", `${PROFILE} is missing or unreadable`, "restore the profile the run was entered with");
  if (!plan.matchesPin) stop("plan-changed", `plan.md (${short(plan.sha256)}) is not the approved revision ${short(plan.pinned)}; only Progress rows may change during implementation`, "restore plan.md to the approved text, or the operator replans (cp-plan → review → approval)");
  if (prof.exists && !prof.matchesPin) blockedHandoff("profile-drift", `${PROFILE} changed since entry (pinned ${short(prof.pinned)}, now ${short(prof.sha256)})`, "restore the profile, or close and restart the run");
  if (!prof.targetedTest) blockedHandoff("no-targeted-test", `${PROFILE} has no capabilities.targeted_test, which a test-first step needs to record its red and green runs`, "the operator adds targeted_test to the profile and restarts the run, or replans the step as Skill: implement");
  if (!w.headIsParent) blockedHandoff("worktree-moved", `worktree HEAD ${String(w.head).slice(0, 7)} is not the attempt's parent ${String(w.parent).slice(0, 7)}; something committed in the worktree`, "the operator inspects the worktree; skills never commit (§1)");

  const text = plan.text;
  const sf = stepFacts(text);
  const diff = actualDiff(w.parent);
  const scope = common.classifyScope(ctx, prof.profile, diff, text);
  const prior = priorAttempts();
  const ev = evidence();
  const cmds = [...(isPlanStep ? sf.rows.filter((r) => r.kind === "automated" && r.command).map((r) => r.command) : [prof.fullCheck].filter(Boolean)), prof.targetedTest ? prof.targetedTest.replace("${target}", "<test-file>") : null].filter(Boolean);
  const pre = [...new Set(cmds)].map(preflight);
  const lf = ledgerFacts();
  const instructions = INSTRUCTION_FILES.filter((f) => existsSync(join(wt, f)));
  const startedWork = diff.length > 0 || (sf && sf.rows.some((r) => r.done)) || prior.length > 0 || ev.rounds.length > 0;

  const tddState = tddFacts(prof, ev);
  let action;
  if (startedWork || tddAttempt.mode === "resume") action = "resume";
  else action = "red";
  if (action === "resume" && !tddState.validRed) action = tddState.nonTestChanges.length ? "resume-without-red" : "red";

  out({
    case: "ready", action,
    attempt: { id: tddAttempt.id, step, number: tddAttempt.number, mode: tddAttempt.mode, handoffFile, evidenceFile: evidenceRel },
    step: sf,
    tdd: tddState,
    snapshot: snapshotAcs(),
    plan: { path: `context/changes/${id}/${PLAN}`, sha256: plan.sha256, matchesPin: true },
    worktree: { path: w.path, parent: w.parent, head: w.head, diff: scope.classified, scopeResult: scope.result },
    profile: { fullCheck: prof.fullCheck, targetedTest: prof.targetedTest, bootstrap: prof.bootstrap, protectedPaths: prof.protectedPaths },
    preflight: pre, unrunnable: pre.filter((p) => !p.runnable),
    rowsWithoutCommand: sf ? sf.rows.filter((r) => r.kind === "automated" && !r.command).map((r) => r.id) : [],
    priorAttempts: prior,
    checks: { rounds: ev.rounds.length, last: ev.rounds[ev.rounds.length - 1] || null },
    ledger: lf,
    lessons: existsSync(join(root, LESSONS)) ? LESSONS : null,
    instructions,
    agentDirectedText: agentDirectedText(text, instructions),
    budgets: run.budgets,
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
  const logRel = `evidence/targeted/${step}-a${tddAttempt.number}-r${k}.log`;
  const before = new Set(actualDiff(tddAttempt.details.parent).map((c) => c.path));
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
  const afterDiff = actualDiff(tddAttempt.details.parent);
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

/** The handoff's tdd block: the cited red and the latest green, cited by run number and hash. */
function tddBlock(ev) {
  const gs = greens(ev);
  const red = citedRed(ev), green = gs[gs.length - 1];
  const cite = (r) => ({ run: r.run, exitCode: r.exitCode, outputHash: r.outputHash, log: r.log });
  return { command: green.command, testFiles: green.testFiles, evidence: evidenceRel, red: cite(red), green: cite(green) };
}

function handoff() {
  const repair = args.repair === true;
  attemptGuard({ allowHandoffWritten: repair });
  if (repair && tddAttempt.handoffRepairs <= 0) stop("no-repair-pending", "the runner has not opened a handoff repair pass", `cp gate ${id} tdd`);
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
  if (status === "completed" && blockers.length) usage("completed takes no --blocker");
  if (status === "blocked" && !blockers.length) usage("blocked needs at least one --blocker code=detail");

  const plan = planFacts();
  const l = ctx.ledger();
  const openBlocking = l.questions.filter((q) => q.status === "open" && q.blocking).map((q) => q.id);
  if (status === "blocked" && blockers[0].code === "question-open" && !openBlocking.length) stop("no-open-question", "question-open needs an open blocking question in the ledger", "append it with ask first");

  const parent = tddAttempt.details.parent;
  const w = worktreeFacts();
  const diff = w.headIsParent ? actualDiff(parent) : [];
  const ev = evidence();
  const last = ev.rounds[ev.rounds.length - 1] || null;

  if (status === "completed") {
    const problems = [];
    if (!plan.matchesPin) problems.push("plan.md is not the approved revision");
    if (!w.headIsParent) problems.push(`worktree HEAD moved from the attempt's parent ${String(parent).slice(0, 7)}; skills never commit`);
    if (openBlocking.length) problems.push(`blocking question(s) ${openBlocking.join(", ")} are open`);
    if (!last) problems.push("no check round recorded in this attempt; run check");
    else {
      if (last.results.some((r) => r.result !== "passed")) problems.push(`the last check round (r${last.round}) has failures`);
      if (treeFingerprint() !== last.worktreeTree) problems.push(`the worktree changed after check round r${last.round}; run check again so the evidence matches the code`);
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
    const gs = greens(ev);
    const red = citedRed(ev), green = gs[gs.length - 1] || null;
    const refused = validReds(ev).flatMap(redTreeProblems);
    if (!red && refused.length) problems.push(`no red run the runner accepts: ${refused.slice(0, 3).join("; ")}. Revert the production edits, record a new red, then implement`);
    else if (!red) problems.push("no valid red run recorded: write the failing test, run red, then implement (a green-only step is not test-first)");
    else if (!green) problems.push("no green run recorded: run green after the implementation");
    else if (!green.valid) problems.push(`the last green run (${green.run}) failed; fix the code and run green again`);
    else if (green.run <= red.run) problems.push("the last green run is not after the red run");
    else if (treeFingerprint() !== green.worktreeTree) problems.push(`the worktree changed after green run ${green.run}; run green again on the final code, then check`);
    if (problems.length) out({ case: "not-ready", action: "fix", problems }, 4);
  }

  const inputs = [];
  const outputs = [];
  const push = (arr, rel) => { const h = hashOf(rel); if (h && !arr.some((x) => x.path === rel)) arr.push({ path: rel, sha256: h }); };
  push(inputs, PLAN);
  if (hashOf(`${hd}/requirements.md`) === run.pins.requirements) push(inputs, `${hd}/requirements.md`);
  push(inputs, LEDGER);
  push(inputs, LESSONS);
  if (status === "completed") push(outputs, PLAN);
  push(outputs, evidenceRel);
  if (l.questions.some((q) => q.askedAt && q.askedAt >= tddAttempt.startedAt)) push(outputs, LEDGER);

  const h = {
    schemaVersion: 1, changeId: id, step, attempt: tddAttempt.number,
    skill: SKILL, skillHash: skillHash(), mode: tddAttempt.mode || "initial",
    inputs, outputs, status, summary,
    blockers: status === "blocked" ? blockers : [],
    questions: status === "blocked" && blockers[0].code === "question-open" ? openBlocking : [],
    untrustedInstructions: untrusted,
    ...(docChanges.length ? { docChanges } : {}),
    changedFiles: diff.map((c) => c.path),
    ...(status === "completed" ? { tdd: tddBlock(ev) } : {}),
    targetedChecksReportedByAgent: (last?.results || []).map((r) => ({
      capability: "repository.run_targeted_test", row: r.row, target: r.command, source: r.source,
      exitCode: r.exitCode, reportedOutcome: r.result, round: last.round, log: last.log,
    })),
  };

  const p = run.pins, pinned = {};
  if (p.requirements) pinned[`${hd}/requirements.md`] = p.requirements;
  if (p.plan) pinned[PLAN] = p.plan;
  const errors = validators.validateHandoff(h, {
    run, attempt: tddAttempt, expectedSkill: SKILL,
    ledgerIds: new Set(l.questions.map((q) => q.id)),
    revisionOf: (rel) => hashOf(rel), pinned, requiredInputs: [PLAN],
    actualDiff: status === "completed" ? diff.map((c) => c.path) : undefined,
  });
  // The runner's own red and green gate, so a handoff that would be returned at I5 is refused here.
  if (!errors.length && status === "completed") {
    const prof = profileFacts();
    errors.push(...tddMod.tddEvidenceErrors(ctx, h, { profile: prof.profile, planText: plan.text, changes: diff, tree: treeFingerprint(), wt, parent: tddAttempt.details.parent, rerun: false }));
  }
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
  out({ case: "written", file: handoffFile, handoff: h, operatorRunsNext: `node .cp/harness/bin/cp.mjs gate ${id} tdd`, expect });
}

// ---------------------------------------------------------------- dispatch

if (sub === "inspect") inspect();
else if (sub === "check") check();
else if (sub === "red") recordRun("red");
else if (sub === "green") recordRun("green");
else if (sub === "ask") ask();
else handoff();
