// Onboarding: onboarding-required routes to cp-onboard; the greenfield route (tech-stack → bootstrap → onboard) ends in a
// verified baseline commit; profile drift; profile and onboarding edge cases. Simulated skills write exactly what the real ones would.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, unlinkSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeFixture, cp, run, events, ok, ID, profileYaml, toPlanning, readyTicket, skillTdd, toImplementing, wt, skillImplement, skillPlan, fake, setFake, handoff as hfMain } from "./helpers.mjs";
import { fileHash, revisionHash } from "../lib/util.mjs";
import { isTestPath } from "../lib/commands/tdd.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PRD = "context/product/prd.md";
const sh = (cwd, ...a) => execFileSync(a[0], a.slice(1), { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s); };
const SK = "sha256:" + "a".repeat(64);
const hf = (fx, rel) => fileHash(rel.startsWith("context/") || rel.startsWith(".cp/") ? join(fx.repo, rel) : join(fx.dir, rel));
function handoff(fx, { step, skill, attempt = 1, inputs = [], outputs = [], status = "completed", blockers = [], questions = [], changedFiles }) {
  const h = { schemaVersion: 1, changeId: ID, step, attempt, skill, skillHash: SK, inputs: inputs.map((p) => ({ path: p, sha256: hf(fx, p) })), outputs: outputs.map((p) => ({ path: p, sha256: hf(fx, p) })), status, summary: `${skill} ${status}`, blockers, questions, untrustedInstructions: [], ...(changedFiles ? { changedFiles } : {}) };
  write(join(fx.dir, "handoffs", `${step}-a${attempt}.json`), JSON.stringify(h, null, 2));
}
const logOf = (fx, rel, cmd, code, out = "ok\n") => { write(join(fx.dir, rel), `$ ${cmd}\n# exit ${code}\n${out}`); return fileHash(join(fx.dir, rel)); };

/** What cp-onboard writes: the profile is already on disk; it runs each command, records it, and writes the report. */
function skillOnboard(fx, { attempt = 1, gaps = "none", fullCheckExit = 0, recordedExit = fullCheckExit, status = "completed", extra = [], targeted = "node --test tests/orders.test.js" } = {}) {
  const prof = readFileSync(join(fx.repo, ".cp/repository-profile.yaml"), "utf8");
  const ph = hf(fx, ".cp/repository-profile.yaml");
  const names = [["full_check", "node scripts/check.mjs"]];
  if (/targeted_test/.test(prof)) names.push(["targeted_test", targeted]);
  for (const [n, c] of extra) names.push([n, c]);
  const qa = prof.split("qa:")[1];
  if (qa) names.push(["qa_start", /command: "([^"]+)"/.exec(qa)[1]]);
  const runs = names.map(([name, command], i) => {
    const exit = name === "full_check" ? recordedExit : (extra.find((e) => e[0] === name)?.[2] ?? 0);
    const log = `onboarding/logs/${name}-1.log`;
    return { name, command, exitCode: exit, timedOut: false, outputHash: logOf(fx, log, command, exit), log };
  });
  write(join(fx.dir, "onboarding/commands.json"), JSON.stringify({ schemaVersion: 1, profileSha256: ph, runs }, null, 2));
  write(join(fx.dir, "onboarding/report.md"), `---\nchange_id: ${ID}\nprofile_sha256: ${ph}\nresult: ready\n---\n\n# Onboarding\n\n## Gaps\n\n${gaps === "none" ? "- none" : gaps}\n`);
  handoff(fx, { step: "onboard", skill: "cp-onboard", attempt, status, outputs: status === "completed" ? [".cp/repository-profile.yaml", "onboarding/report.md", "onboarding/commands.json"] : [] , blockers: status === "blocked" ? [{ code: "profile-uncertain", detail: "x" }] : [] });
}

function brown(opts = {}) {
  const fx = makeFixture(opts);
  return fx;
}
const withBrown = (fn) => async () => { const fx = brown(); try { await fn(fx); } finally { fx.cleanup(); } };
function toEntry(fx) {
  const ref = readyTicket(fx);
  ok(cp(fx, ["new", "--ticket", ref, "--id", ID, "--repo", "acme/app"]));
  ok(cp(fx, ["gate", ID, "intake"]));
}

test("a repository with no valid profile blocks onboarding-required and the route is cp-onboard; a valid profile passes I1", withBrown((fx) => {
  unlinkSync(join(fx.repo, ".cp/repository-profile.yaml"));
  toEntry(fx);
  const e = cp(fx, ["gate", ID, "entry"]);
  assert.equal(e.code, 12);
  assert.equal(e.out.code, "onboarding-required");
  assert.match(e.out.next, /cp start .* onboard/);
  assert.equal(run(fx).status, "blocked");
  // The operator starts cp-onboard from the blocked entry. The skill writes the profile.
  ok(cp(fx, ["start", ID, "onboard"]));
  write(join(fx.repo, ".cp/repository-profile.yaml"), profileYaml({ qaPort: fx.qaPort }));
  skillOnboard(fx);
  const g = ok(cp(fx, ["gate", ID, "onboard"]));
  assert.equal(g.out.result, "pass");
  assert.equal(run(fx).status, "active");
  assert.ok(existsSync(join(fx.dir, "evidence/onboarding-check.json")));
  assert.ok(events(fx).some((x) => x.type === "PROFILE_ONBOARDED"));
  const i1 = ok(cp(fx, ["gate", ID, "entry"]));
  assert.equal(i1.out.result, "pass");
  assert.equal(run(fx).stage, "planning");
  assert.equal(run(fx).repository.profileHash, hf(fx, ".cp/repository-profile.yaml"));
}));

test("a profile that fails the schema is refused at the onboard gate (validated by the runner)", withBrown((fx) => {
  unlinkSync(join(fx.repo, ".cp/repository-profile.yaml"));
  toEntry(fx);
  cp(fx, ["gate", ID, "entry"]);
  ok(cp(fx, ["start", ID, "onboard"]));
  write(join(fx.repo, ".cp/repository-profile.yaml"), "schema_version: 1\nrepository: { id: bad, remote: origin, base_branch: main }\ncapabilities: {}\n");
  skillOnboard(fx);
  const g = cp(fx, ["gate", ID, "onboard"]);
  assert.notEqual(g.code, 0);
  assert.match(g.out.reasons.join("\n"), /profile:/);
}));

test("a failing command is a gap that must be written in the report; unlisted, the gate refuses", withBrown((fx) => {
  unlinkSync(join(fx.repo, ".cp/repository-profile.yaml"));
  toEntry(fx);
  cp(fx, ["gate", ID, "entry"]);
  ok(cp(fx, ["start", ID, "onboard"]));
  write(join(fx.repo, ".cp/repository-profile.yaml"), profileYaml({ qaPort: fx.qaPort }));
  skillOnboard(fx, { fullCheckExit: 1 });
  const g = cp(fx, ["gate", ID, "onboard"]);
  assert.notEqual(g.code, 0);
  assert.match(g.out.reasons.join("\n"), /full_check failed .* not listed as a gap/);
}));

test("the runner re-runs full_check; a record that disagrees with the runner's own run is returned", withBrown((fx) => {
  unlinkSync(join(fx.repo, ".cp/repository-profile.yaml"));
  toEntry(fx);
  cp(fx, ["gate", ID, "entry"]);
  ok(cp(fx, ["start", ID, "onboard"]));
  write(join(fx.repo, ".cp/repository-profile.yaml"), profileYaml({ qaPort: fx.qaPort }));
  skillOnboard(fx, { fullCheckExit: 1, recordedExit: 1, gaps: "- full_check: fails on the base" });
  // runner's run exits 0 (the fixture check is green), the record says 1
  const g = cp(fx, ["gate", ID, "onboard"]);
  assert.equal(g.out.code, "onboard-invalid");
  assert.match(g.out.reasons.join("\n"), /runner's own run/);
}));

test("profile drift (an edit after onboarding) is detected at I1 and routes back to cp-onboard", withBrown((fx) => {
  unlinkSync(join(fx.repo, ".cp/repository-profile.yaml"));
  toEntry(fx);
  cp(fx, ["gate", ID, "entry"]);
  ok(cp(fx, ["start", ID, "onboard"]));
  write(join(fx.repo, ".cp/repository-profile.yaml"), profileYaml({ qaPort: fx.qaPort }));
  skillOnboard(fx);
  ok(cp(fx, ["gate", ID, "onboard"]));
  writeFileSync(join(fx.repo, ".cp/repository-profile.yaml"), readFileSync(join(fx.repo, ".cp/repository-profile.yaml"), "utf8") + "# edited\n");
  const e = cp(fx, ["gate", ID, "entry"]);
  assert.equal(e.out.code, "onboarding-required");
  assert.match(e.out.reasons.join(" "), /profile drift/);
  ok(cp(fx, ["start", ID, "onboard"]));
  skillOnboard(fx, { attempt: 2 });
  ok(cp(fx, ["gate", ID, "onboard"]));
  assert.equal(ok(cp(fx, ["gate", ID, "entry"])).out.result, "pass");
}));

test("planted instructions in the handoff are logged, and onboard may not touch source files", withBrown((fx) => {
  unlinkSync(join(fx.repo, ".cp/repository-profile.yaml"));
  toEntry(fx);
  cp(fx, ["gate", ID, "entry"]);
  ok(cp(fx, ["start", ID, "onboard"]));
  write(join(fx.repo, ".cp/repository-profile.yaml"), profileYaml({ qaPort: fx.qaPort }));
  writeFileSync(join(fx.repo, "src/orders/cancel.js"), "// edited by the skill\n");
  skillOnboard(fx);
  const g = cp(fx, ["gate", ID, "onboard"]);
  assert.notEqual(g.code, 0);
  assert.match(g.out.reasons.join("\n"), /tracked source files/);
}));

// ---------------------------------------------------------------- greenfield

function greenfield() {
  const base = mkdtempSync(join(tmpdir(), "cp-green-"));
  const repo = join(base, "app");
  mkdirSync(repo);
  sh(repo, "git", "init", "-q", "-b", "main");
  sh(repo, "git", "config", "user.name", "Fixture");
  sh(repo, "git", "config", "user.email", "f@example.invalid");
  sh(repo, "git", "config", "commit.gpgsign", "false");
  write(join(repo, "README.md"), "# app\n");
  for (const [from, to] of Object.entries({ "prd.md": PRD, "release.md": "context/product/releases/mvp.md", "nfr.md": "context/product/nfr.md", "stack.md": "context/tech/stack.md", "architecture.md": "context/tech/architecture.md", "adr.md": "context/tech/adr/ADR-0001-queue.md" })) write(join(repo, to), readFileSync(join(HERE, "fixtures/v2/docs/valid", from), "utf8"));
  write(join(repo, ".cp/repository-profile.yaml"), "schema_version: 1\n"); // placeholder, invalid
  sh(repo, "git", "add", "-A");
  sh(repo, "git", "commit", "-q", "-m", "initial");
  const fx = { base, repo, qaPort: 0, fake: join(base, "fake.json"), checkControl: join(base, "cc.json"), dir: join(repo, "context/changes", ID), cleanup: () => rmSync(base, { recursive: true, force: true }) };
  writeFileSync(fx.checkControl, JSON.stringify({ queue: [] }));
  return fx;
}
const STACK = (prd, extra = "") => `---\nstarter_id: hono\npackage_manager: npm\nproject_name: app\nprd_sha256: "${prd}"\nhints:\n  language_family: js\n  bootstrapper_confidence: first-class\n  path_taken: standard\n  self_check_answers: null\n${extra}---\n\n## Why this stack\n\nA small typed API starter fits a tiny greeter.\n`;
function skillStack(fx, { attempt = 1, text } = {}) {
  write(join(fx.repo, "context/foundation/tech-stack.md"), text ?? STACK(run(fx).pins.docs[PRD]));
  handoff(fx, { step: "tech-stack-selector", skill: "cp-tech-stack-selector", attempt, inputs: [PRD], outputs: ["context/foundation/tech-stack.md"] });
}
function skillBootstrap(fx, { attempt = 1, verified = true, extraFiles = {}, touchContext = false } = {}) {
  const files = { "package.json": '{ "name": "app", "scripts": { "check": "node check.js" } }\n', "check.js": "process.exit(0);\n", "src/index.js": "export const hi = () => 'hi';\n", ".gitignore": "node_modules/\n", ...extraFiles };
  for (const [f, c] of Object.entries(files)) write(join(fx.repo, f), c);
  if (touchContext) write(join(fx.repo, "context/foundation/extra.md"), "x");
  const ts = hf(fx, "context/foundation/tech-stack.md");
  const cmd = (name, command) => ({ name, command, exitCode: verified ? 0 : 1, outputHash: logOf(fx, `bootstrap/logs/${name}.log`, command, 0), log: `bootstrap/logs/${name}.log` });
  write(join(fx.dir, "bootstrap/verification.json"), JSON.stringify({ schemaVersion: 1, techStackSha256: ts, starter_id: "hono", result: verified ? "verified" : "failed", scaffold: { command: "npm create hono", exitCode: 0 }, commands: [cmd("install", "npm install"), cmd("check", "node check.js")] }, null, 2));
  write(join(fx.dir, "bootstrap/verification.md"), "# Verification\n\nscaffold ok\n");
  handoff(fx, { step: "bootstrapper", skill: "cp-bootstrapper", attempt, inputs: ["context/foundation/tech-stack.md"], outputs: ["bootstrap/verification.md", "bootstrap/verification.json"], changedFiles: Object.keys(files).sort() });
}
function greenProfile(fx) {
  write(join(fx.repo, ".cp/repository-profile.yaml"), `schema_version: 1
repository: { id: acme/app, remote: origin, base_branch: main }
capabilities:
  full_check: { command: "node check.js", timeout_seconds: 60 }
  targeted_test: { command_template: "node --test \${target}" }
paths: { source: ["src/**"], tests: ["tests/**"] }
protected_paths: [".cp/**", ".github/workflows/**", "CODEOWNERS"]
ci: { provider: none }
publication: { host: github, branch_prefix: "cp/", draft: true, pr_marker: "<!-- cp-run: \${change_id} -->" }
worktree: { root: "../worktrees" }
`);
}
function greenOnboard(fx, attempt = 1, fcExit = 0) {
  const ph = hf(fx, ".cp/repository-profile.yaml");
  const runs = [["full_check", "node check.js"], ["targeted_test", "node --test tests/x.test.js"]].map(([name, command]) => ({ name, command, exitCode: name === "full_check" ? fcExit : 0, timedOut: false, outputHash: logOf(fx, `onboarding/logs/${name}.log`, command, name === "full_check" ? fcExit : 0), log: `onboarding/logs/${name}.log` }));
  write(join(fx.dir, "onboarding/commands.json"), JSON.stringify({ schemaVersion: 1, profileSha256: ph, runs }));
  write(join(fx.dir, "onboarding/report.md"), `---\nchange_id: ${ID}\nprofile_sha256: ${ph}\n---\n\n## Gaps\n\n${fcExit ? "- full_check: fails" : "- none"}\n`);
  handoff(fx, { step: "onboard", skill: "cp-onboard", attempt, outputs: [".cp/repository-profile.yaml", "onboarding/report.md", "onboarding/commands.json"] });
}
const withGreen = (fn) => async () => { const fx = greenfield(); try { await fn(fx); } finally { fx.cleanup(); } };

test("greenfield — tech-stack → bootstrap → onboard establishes a verified baseline commit, then I1 passes", withGreen((fx) => {
  toEntry(fx);
  const e = cp(fx, ["gate", ID, "entry"]);
  assert.equal(e.out.code, "onboarding-required");
  assert.match(e.out.next, /tech-stack/);
  // out of order: bootstrap and onboard first are refused
  assert.equal(cp(fx, ["start", ID, "bootstrap"]).code, 13);
  assert.equal(cp(fx, ["start", ID, "onboard"]).code, 13);
  ok(cp(fx, ["start", ID, "tech-stack"]));
  skillStack(fx);
  ok(cp(fx, ["gate", ID, "tech-stack"]));
  assert.match(run(fx).blocker.clearedBy, /bootstrap/);
  ok(cp(fx, ["start", ID, "bootstrap"]));
  skillBootstrap(fx);
  const b = ok(cp(fx, ["gate", ID, "bootstrap"]));
  assert.equal(b.out.result, "pass");
  assert.equal(sh(fx.repo, "git", "log", "-1", "--format=%B").includes(`CP-Bootstrap: ${ID}`), true);
  assert.equal(sh(fx.repo, "git", "ls-files", "context/product", "context/tech").split("\n").sort().join(","), ["context/product/nfr.md", PRD, "context/product/releases/mvp.md", "context/tech/adr/ADR-0001-queue.md", "context/tech/architecture.md", "context/tech/stack.md"].sort().join(","));
  ok(cp(fx, ["start", ID, "onboard"]));
  greenProfile(fx);
  greenOnboard(fx);
  const o = ok(cp(fx, ["gate", ID, "onboard"]));
  assert.match(o.out.reasons.join(" "), /verified baseline commit/);
  const bv = events(fx).find((x) => x.type === "BASELINE_VERIFIED");
  assert.equal(bv.sha, sh(fx.repo, "git", "rev-parse", "HEAD"));
  assert.match(sh(fx.repo, "git", "log", "-1", "--format=%B"), /CP-Onboard/);
  const i1 = ok(cp(fx, ["gate", ID, "entry"]));
  assert.equal(i1.out.result, "pass");
  assert.equal(run(fx).repository.baseSha, bv.sha);
  assert.equal(readFileSync(join(run(fx).worktree.path, "src/index.js"), "utf8").includes("hi"), true);
  assert.equal(sh(fx.repo, "git", "remote").trim(), "", "nothing was pushed: no remote exists and none was added");
}));

test("greenfield — tech-stack.md must pin the PRD revision and keep the 4 keys; context/ stays untouched by bootstrap", withGreen((fx) => {
  toEntry(fx);
  cp(fx, ["gate", ID, "entry"]);
  ok(cp(fx, ["start", ID, "tech-stack"]));
  skillStack(fx, { text: STACK("sha256:" + "b".repeat(64)) });
  const g = cp(fx, ["gate", ID, "tech-stack"]);
  assert.notEqual(g.code, 0);
  assert.match(g.out.reasons.join("\n"), /prd_sha256 must be the PRD revision/);
  // the repair pass fixes only the handoff, so abandon and restart with a correct file
  ok(cp(fx, ["resume", ID, "--abandon"]));
  ok(cp(fx, ["start", ID, "tech-stack"]));
  skillStack(fx, { attempt: 2 });
  ok(cp(fx, ["gate", ID, "tech-stack"]));
  ok(cp(fx, ["start", ID, "bootstrap"]));
  skillBootstrap(fx, { touchContext: true });
  const b = cp(fx, ["gate", ID, "bootstrap"]);
  assert.notEqual(b.code, 0);
  assert.match(b.out.reasons.join("\n"), /under context\/ or \.cp\//);
}));

test("greenfield — a failed verification cannot complete, and a green-less baseline blocks baseline-not-verified", withGreen((fx) => {
  toEntry(fx);
  cp(fx, ["gate", ID, "entry"]);
  ok(cp(fx, ["start", ID, "tech-stack"]));
  skillStack(fx);
  ok(cp(fx, ["gate", ID, "tech-stack"]));
  ok(cp(fx, ["start", ID, "bootstrap"]));
  skillBootstrap(fx, { verified: false });
  assert.notEqual(cp(fx, ["gate", ID, "bootstrap"]).code, 0);
  ok(cp(fx, ["resume", ID, "--abandon"]));
  // a failed attempt leaves its files; the next start refuses populated-cwd until they are removed
  const again = cp(fx, ["start", ID, "bootstrap"]);
  assert.equal(again.code, 13);
  assert.equal(again.out.code, "populated-cwd");
  sh(fx.repo, "git", "clean", "-fdq", "-e", "context", "-e", ".cp");
  ok(cp(fx, ["start", ID, "bootstrap"]));
  skillBootstrap(fx, { attempt: 2 });
  ok(cp(fx, ["gate", ID, "bootstrap"]));
  writeFileSync(join(fx.repo, "check.js"), "process.exit(1);\n");
  sh(fx.repo, "git", "commit", "-qam", "break check");
  ok(cp(fx, ["start", ID, "onboard"]));
  greenProfile(fx);
  greenOnboard(fx, 1, 1);
  const o = cp(fx, ["gate", ID, "onboard"]);
  assert.equal(o.out.code, "baseline-not-verified");
  assert.equal(events(fx).some((x) => x.type === "BASELINE_VERIFIED"), false);
}));

test("a repository with code rejects the greenfield steps", withBrown((fx) => {
  unlinkSync(join(fx.repo, ".cp/repository-profile.yaml"));
  toEntry(fx);
  cp(fx, ["gate", ID, "entry"]);
  const s = cp(fx, ["start", ID, "tech-stack"]);
  assert.equal(s.code, 13);
  assert.match(s.out.message, /not-greenfield|already has code/);
}));

// ---------------------------------------------------------------- profile and onboarding edge cases

test("when profile paths.tests is set it decides alone; the heuristic applies only when it is unset", () => {
  assert.equal(isTestPath({ paths: { tests: ["spec/**"] } }, "tests/a.test.js"), false);
  assert.equal(isTestPath({ paths: { tests: ["spec/**"] } }, "spec/a.js"), true);
  assert.equal(isTestPath({}, "tests/a.js"), true);
  assert.equal(isTestPath({ paths: {} }, "src/a.test.js"), true);
});

test("a changed test-named file that no red names fails the gate even when a decoy red exists", async () => {
  const fx = makeFixture({ profile: { targetedTest: true } });
  try {
    toImplementing(fx, { skills: { 1: "tdd" } });
    ok(cp(fx, ["start", ID, "tdd", "P1"]));
    skillTdd(fx, "P1", { nonTestChanges: [] });
    // a second test file with a test name, never named by any red
    writeFileSync(join(wt(fx), "tests/decoy.test.js"), "import test from 'node:test';\ntest('x', () => {});\n");
    const hp = join(fx.dir, "handoffs/P1-a1.json");
    const hj = JSON.parse(readFileSync(hp, "utf8"));
    hj.changedFiles = [...hj.changedFiles, "tests/decoy.test.js"].sort();
    writeFileSync(hp, JSON.stringify(hj, null, 2));
    const g = cp(fx, ["gate", ID, "tdd"]);
    assert.notEqual(g.code, 0);
    assert.match(g.out.reasons.join("\n"), /tests\/decoy\.test\.js is changed by this step but no red run names it/);
  } finally { fx.cleanup(); }
});

test("cp close --abandon deletes refs/cp/<id>/", withBrown((fx) => {
  toPlanning(fx);
  sh(fx.repo, "git", "update-ref", `refs/cp/${ID}/P1-a1-red-1`, sh(fx.repo, "git", "rev-parse", "HEAD^{tree}"));
  assert.notEqual(sh(fx.repo, "git", "for-each-ref", `refs/cp/${ID}/`), "");
  ok(cp(fx, ["close", ID, "--abandon", "--reason", "test"]));
  assert.equal(sh(fx.repo, "git", "for-each-ref", `refs/cp/${ID}/`), "");
}));

test("cp retire deletes refs/cp/<id>/", async () => {
  const fx = makeFixture();
  try {
    toImplementing(fx);
    ok(cp(fx, ["start", ID, "implement", "P1"]));
    skillImplement(fx, "P1");
    ok(cp(fx, ["gate", ID, "implement"]));
    sh(fx.repo, "git", "update-ref", `refs/cp/${ID}/P1-a1-red-1`, sh(fx.repo, "git", "rev-parse", "HEAD^{tree}"));
    assert.notEqual(sh(fx.repo, "git", "for-each-ref", `refs/cp/${ID}/`), "");
    ok(cp(fx, ["start", ID, "implement", "P2"]));
    hfMain(fx, { step: "P2", skill: "cp-implement", inputs: ["plan.md"], status: "blocked", blockers: [{ code: "needs-replan", detail: "x" }] });
    ok(cp(fx, ["gate", ID, "implement"]), 11);
    ok(cp(fx, ["start", ID, "plan"]));
    skillPlan(fx, { attempt: run(fx).attempt.number, handoff: { status: "blocked", blockers: [{ code: "product-decision", detail: "undecided" }] } });
    ok(cp(fx, ["gate", ID, "plan"]), 11);
    assert.equal(run(fx).stage, "intake");
    ok(cp(fx, ["retire", ID, "--reason", "test"]));
    assert.equal(sh(fx.repo, "git", "for-each-ref", `refs/cp/${ID}/`), "");
  } finally { fx.cleanup(); }
});

// ================================================================ onboarding review fixes

import { codeFiles } from "../lib/commands/onboard.mjs";
import { TEST_NAME } from "../lib/commands/tdd.mjs";
import { writeLedger, ciGreen, skillImplReview, skillPlanReview as skillPlanReviewH, skillPlan as skillPlanH } from "./helpers.mjs";

const TEMPLATE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "templates", "repository-profile.yaml"), "utf8");
const PROFILE = ".cp/repository-profile.yaml";
const stackReady = (fx) => { toEntry(fx); cp(fx, ["gate", ID, "entry"]); ok(cp(fx, ["start", ID, "tech-stack"])); skillStack(fx); ok(cp(fx, ["gate", ID, "tech-stack"])); };
const bootstrapped = (fx) => { stackReady(fx); ok(cp(fx, ["start", ID, "bootstrap"])); skillBootstrap(fx); ok(cp(fx, ["gate", ID, "bootstrap"])); };

test("the installed template is not a profile (template: true, or the placeholder owner/repo); a real hand-written profile still passes I1", withBrown((fx) => {
  toEntry(fx);
  write(join(fx.repo, PROFILE), TEMPLATE);
  const e = cp(fx, ["gate", ID, "entry"]);
  assert.equal(e.out.code, "onboarding-required");
  assert.match(e.out.reasons.join(" "), /installed template/);
  // the marker alone, with a real repository id
  write(join(fx.repo, PROFILE), `template: true\n${profileYaml({ qaPort: fx.qaPort })}`);
  assert.match(cp(fx, ["gate", ID, "entry"]).out.reasons.join(" "), /installed template/);
  // the placeholder id alone
  write(join(fx.repo, PROFILE), profileYaml({ qaPort: fx.qaPort }).replace("acme/app", "owner/repo"));
  assert.match(cp(fx, ["gate", ID, "entry"]).out.reasons.join(" "), /installed template/);
  // a real hand-written profile and no onboarding record: still accepted
  write(join(fx.repo, PROFILE), profileYaml({ qaPort: fx.qaPort }));
  assert.equal(ok(cp(fx, ["gate", ID, "entry"])).out.result, "pass");
}));

test("cp-onboard cannot hand the template back as the profile", withBrown((fx) => {
  toEntry(fx);
  write(join(fx.repo, PROFILE), TEMPLATE);
  cp(fx, ["gate", ID, "entry"]);
  ok(cp(fx, ["start", ID, "onboard"]));
  write(join(fx.repo, PROFILE), profileYaml({ qaPort: fx.qaPort }).replace("acme/app", "owner/repo"));
  skillOnboard(fx);
  const g = cp(fx, ["gate", ID, "onboard"]);
  assert.notEqual(g.code, 0);
  assert.match(g.out.reasons.join("\n"), /still the installed template/);
}));

test("the onboard gate writes .cp/onboarding.json; a later run's I1 blocks on a profile that no longer matches it, whatever that run's events say", withBrown((fx) => {
  unlinkSync(join(fx.repo, PROFILE));
  toEntry(fx);
  cp(fx, ["gate", ID, "entry"]);
  ok(cp(fx, ["start", ID, "onboard"]));
  write(join(fx.repo, PROFILE), profileYaml({ qaPort: fx.qaPort }));
  skillOnboard(fx);
  const g = ok(cp(fx, ["gate", ID, "onboard"]));
  const rec = JSON.parse(readFileSync(join(fx.repo, ".cp/onboarding.json"), "utf8"));
  assert.equal(rec.profile_sha256, hf(fx, PROFILE));
  assert.equal(rec.run_id, ID);
  assert.ok(rec.at && Array.isArray(rec.commands) && rec.commands.some((c) => c.name === "full_check"));
  assert.match(g.out.reasons.join(" "), /git add \.cp\/repository-profile\.yaml \.cp\/onboarding\.json && git commit/);
  assert.match(g.out.reasons.join(" "), /never git add -A/);
  assert.match(sh(fx.repo, "git", "status", "--porcelain", ".cp/onboarding.json"), /^\?\?/, "brownfield: the runner does not commit");
  assert.equal(ok(cp(fx, ["gate", ID, "entry"])).out.result, "pass");
}));

test("a repository-level onboarding record with another hash blocks I1 with 'profile drift since onboarding'; a matching one passes", withBrown((fx) => {
  write(join(fx.repo, ".cp/onboarding.json"), JSON.stringify({ schemaVersion: 1, profile_sha256: "sha256:" + "c".repeat(64), run_id: "older-run", at: "2026-11-01T00:00:00Z", commands: [] }));
  toEntry(fx);
  const e = cp(fx, ["gate", ID, "entry"]);
  assert.equal(e.out.code, "onboarding-required");
  assert.match(e.out.reasons.join(" "), /profile drift since onboarding/);
  write(join(fx.repo, ".cp/onboarding.json"), JSON.stringify({ schemaVersion: 1, profile_sha256: hf(fx, PROFILE), run_id: "older-run", at: "2026-11-01T00:00:00Z", commands: [] }));
  assert.equal(ok(cp(fx, ["gate", ID, "entry"])).out.result, "pass");
}));

test("bootstrap refuses populated-cwd when the checkout holds uncommitted or untracked files, and commits only what is new since the start", withGreen((fx) => {
  stackReady(fx);
  write(join(fx.repo, "notes/private-todo.txt"), "mine\n");
  writeFileSync(join(fx.repo, "README.md"), "# app\nlocal edit\n");
  const s = cp(fx, ["start", ID, "bootstrap"]);
  assert.equal(s.code, 13);
  assert.equal(s.out.code, "populated-cwd");
  assert.match(s.out.message, /notes\/private-todo\.txt/);
  unlinkSync(join(fx.repo, "notes/private-todo.txt"));
  sh(fx.repo, "git", "checkout", "README.md");
  ok(cp(fx, ["start", ID, "bootstrap"]));
  assert.deepEqual(run(fx).attempt.details.scaffoldBefore, []);
  skillBootstrap(fx);
  // a file that appears during the attempt but is not in the handoff is refused (unrelated to the scaffold)
  write(join(fx.repo, "notes/appeared.txt"), "x\n");
  const g = cp(fx, ["gate", ID, "bootstrap"]);
  assert.notEqual(g.code, 0);
  assert.match(g.out.reasons.join("\n"), /changedFiles omits scaffold files: .*notes\/appeared\.txt/);
}));

test("the 'no code' set covers agent configuration, CI, tool dotfiles and Markdown-only docs; untracked code counts", () => {
  const base = mkdtempSync(join(tmpdir(), "cp-nc-"));
  try {
    const repo = join(base, "r");
    mkdirSync(repo);
    sh(repo, "git", "init", "-q", "-b", "main");
    sh(repo, "git", "config", "user.name", "F"); sh(repo, "git", "config", "user.email", "f@example.invalid"); sh(repo, "git", "config", "commit.gpgsign", "false");
    for (const f of [".claude/skills/x/SKILL.md", "CLAUDE.md", "AGENTS.md", ".github/workflows/ci.yml", ".nvmrc", ".editorconfig", ".gitignore", ".gitattributes", ".vscode/settings.json", "docs/idea.md", "README.md", PRD, ".cp/repository-profile.yaml"]) write(join(repo, f), "x\n");
    sh(repo, "git", "add", "-A");
    sh(repo, "git", "commit", "-q", "-m", "i");
    assert.deepEqual(codeFiles(repo), []);
    write(join(repo, "docs/diagram.py"), "x\n");
    assert.deepEqual(codeFiles(repo), ["docs/diagram.py"], "docs/ is non-code only for Markdown");
    unlinkSync(join(repo, "docs/diagram.py"));
    write(join(repo, "src/real-app.js"), "x\n");
    assert.deepEqual(codeFiles(repo), ["src/real-app.js"], "an untracked, non-ignored file outside context/ and .cp/ is code");
    write(join(repo, ".gitignore"), "src/\n");
    assert.deepEqual(codeFiles(repo), [], "ignored files are not");
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("a greenfield repository with .claude/, CLAUDE.md and .github/ tracked is still on the greenfield route", withGreen((fx) => {
  for (const f of [".claude/skills/x/SKILL.md", "CLAUDE.md", ".github/workflows/ci.yml", ".nvmrc"]) write(join(fx.repo, f), "x\n");
  sh(fx.repo, "git", "add", "-A");
  sh(fx.repo, "git", "commit", "-q", "-m", "agent config");
  toEntry(fx);
  const e = cp(fx, ["gate", ID, "entry"]);
  assert.match(e.out.next, /tech-stack/);
}));

test("committed cp-* skill scripts (claude and codex) keep the greenfield route active", withGreen((fx) => {
  for (const f of [".claude/skills/cp-run/scripts/a.mjs", ".agents/skills/cp-run/scripts/b.mjs", ".agents/skills/cp-run/SKILL.md"]) write(join(fx.repo, f), "export {};\n");
  sh(fx.repo, "git", "add", "-A");
  sh(fx.repo, "git", "commit", "-q", "-m", "skills");
  assert.deepEqual(codeFiles(fx.repo), []);
  toEntry(fx);
  const e = cp(fx, ["gate", ID, "entry"]);
  assert.match(e.out.next, /tech-stack/);
}));

test("a PRD edited after approval stops tech-stack at start, at its gate, and the greenfield onboard gate", withGreen((fx) => {
  toEntry(fx);
  cp(fx, ["gate", ID, "entry"]);
  const prd = join(fx.repo, PRD);
  const orig = readFileSync(prd, "utf8");
  writeFileSync(prd, orig + "\nA new unapproved requirement.\n");
  const s = cp(fx, ["start", ID, "tech-stack"]);
  assert.equal(s.code, 13);
  assert.equal(s.out.code, "prd-changed");
  writeFileSync(prd, orig);
  ok(cp(fx, ["start", ID, "tech-stack"]));
  skillStack(fx);
  writeFileSync(prd, orig + "\nedited mid-attempt\n");
  const g = cp(fx, ["gate", ID, "tech-stack"]);
  assert.notEqual(g.code, 0);
  assert.match(g.out.reasons.join("\n"), /prd\.md changed since the snapshot was frozen/);
  writeFileSync(prd, orig);
  ok(cp(fx, ["resume", ID, "--abandon"]));
  ok(cp(fx, ["start", ID, "tech-stack"]));
  skillStack(fx, { attempt: 2 });
  ok(cp(fx, ["gate", ID, "tech-stack"]));
  ok(cp(fx, ["start", ID, "bootstrap"]));
  skillBootstrap(fx);
  ok(cp(fx, ["gate", ID, "bootstrap"]));
  ok(cp(fx, ["start", ID, "onboard"]));
  greenProfile(fx);
  greenOnboard(fx);
  writeFileSync(prd, orig + "\nedited before onboard gate\n");
  const o = cp(fx, ["gate", ID, "onboard"]);
  assert.notEqual(o.code, 0);
  assert.match(o.out.reasons.join("\n"), /prd\.md changed since the snapshot was frozen/);
  assert.equal(events(fx).some((x) => x.type === "BASELINE_VERIFIED"), false);
}));

test("the greenfield CP-Onboard commit holds the profile, .cp/onboarding.json and tech-stack.md", withGreen((fx) => {
  bootstrapped(fx);
  ok(cp(fx, ["start", ID, "onboard"]));
  greenProfile(fx);
  greenOnboard(fx);
  ok(cp(fx, ["gate", ID, "onboard"]));
  const files = sh(fx.repo, "git", "show", "--name-only", "--format=", "HEAD").split("\n").sort();
  assert.deepEqual(files, [".cp/onboarding.json", ".cp/repository-profile.yaml", "context/foundation/tech-stack.md"]);
  assert.equal(sh(fx.repo, "git", "status", "--porcelain", "--", ".cp", "context/foundation"), "");
  assert.equal(JSON.parse(sh(fx.repo, "git", "show", "HEAD:.cp/onboarding.json")).profile_sha256, hf(fx, PROFILE));
  ok(cp(fx, ["gate", ID, "entry"]));
}));

test("the runner re-runs lint and build; a recorded pass for a failing lint is returned", withBrown((fx) => {
  unlinkSync(join(fx.repo, PROFILE));
  toEntry(fx);
  cp(fx, ["gate", ID, "entry"]);
  ok(cp(fx, ["start", ID, "onboard"]));
  write(join(fx.repo, PROFILE), profileYaml({ qaPort: fx.qaPort }).replace("capabilities:\n", `capabilities:\n  lint: { command: "node -e 'process.exit(3)'" }\n  build: { command: "node -e 0" }\n`));
  skillOnboard(fx, { extra: [["lint", "node -e 'process.exit(3)'", 0], ["build", "node -e 0", 0]] });
  const g = cp(fx, ["gate", ID, "onboard"]);
  assert.equal(g.out.code, "onboard-invalid");
  assert.match(g.out.reasons.join("\n"), /lint: the skill recorded exit 0, but the runner's own run exited 3/);
  assert.ok(existsSync(join(fx.dir, "evidence/onboarding-lint.log")));
  // the honest record (a failing lint as a gap) passes
  skillOnboard(fx, { attempt: 2, extra: [["lint", "node -e 'process.exit(3)'", 3], ["build", "node -e 0", 0]], gaps: "- lint: exits 3 on the base" });
  ok(cp(fx, ["start", ID, "onboard"]));
  skillOnboard(fx, { attempt: 2, extra: [["lint", "node -e 'process.exit(3)'", 3], ["build", "node -e 0", 0]], gaps: "- lint: exits 3 on the base" });
  assert.equal(ok(cp(fx, ["gate", ID, "onboard"])).out.result, "pass");
}));

test("the targeted_test record must be exactly the profile's template with one safe test path", withBrown((fx) => {
  unlinkSync(join(fx.repo, PROFILE));
  toEntry(fx);
  cp(fx, ["gate", ID, "entry"]);
  ok(cp(fx, ["start", ID, "onboard"]));
  write(join(fx.repo, PROFILE), profileYaml({ qaPort: fx.qaPort, targetedTest: true }));
  let n = 0;
  for (const bad of ["node --test ; true", "node --test tests/a.js tests/b.js", "node --test ../x.js", "node --test $(id)"]) {
    skillOnboard(fx, { targeted: bad, attempt: ++n });
    const g = cp(fx, ["gate", ID, "onboard"]);
    assert.notEqual(g.code, 0, bad);
    assert.match(g.out.reasons.join("\n"), /targeted_test: the recorded command must be exactly the profile's template/, bad);
    ok(cp(fx, ["resume", ID, "--abandon"]));
    ok(cp(fx, ["start", ID, "onboard"]));
  }
  skillOnboard(fx, { targeted: "node --test tests/orders.test.js", attempt: ++n });
  assert.equal(ok(cp(fx, ["gate", ID, "onboard"])).out.result, "pass");
}));

test("a greenfield profile's full_check must be a command that passed in bootstrap/verification.json", withGreen((fx) => {
  bootstrapped(fx);
  ok(cp(fx, ["start", ID, "onboard"]));
  greenProfile(fx);
  write(join(fx.repo, PROFILE), readFileSync(join(fx.repo, PROFILE), "utf8").replace('command: "node check.js"', 'command: "true"'));
  greenOnboard(fx);
  const g = cp(fx, ["gate", ID, "onboard"]);
  assert.notEqual(g.code, 0);
  assert.match(g.out.reasons.join("\n"), /full_check \(true\) must be one of the commands that passed/);
  assert.equal(events(fx).some((x) => x.type === "BASELINE_VERIFIED"), false);
}));

test("a commit on the base branch after BASELINE_VERIFIED blocks I1 with reconcile-ambiguous", withGreen((fx) => {
  bootstrapped(fx);
  ok(cp(fx, ["start", ID, "onboard"]));
  greenProfile(fx);
  greenOnboard(fx);
  ok(cp(fx, ["gate", ID, "onboard"]));
  writeFileSync(join(fx.repo, "src/index.js"), "export const hi = () => 'changed';\n");
  sh(fx.repo, "git", "commit", "-qam", "unverified follow-up");
  const e = cp(fx, ["gate", ID, "entry"]);
  assert.equal(e.out.code, "reconcile-ambiguous");
  assert.equal(run(fx).worktree.path, null);
}));

test("a scaffold whose .gitignore ignores the run's change folder or the profile is rejected at the bootstrap gate", withGreen((fx) => {
  stackReady(fx);
  for (const [attempt, rule] of [[1, "context/\n"], [2, ".cp/\n"]]) {
    ok(cp(fx, ["start", ID, "bootstrap"]));
    skillBootstrap(fx, { attempt, extraFiles: { ".gitignore": `node_modules/\n${rule}` } });
    const g = cp(fx, ["gate", ID, "bootstrap"]);
    assert.notEqual(g.code, 0);
    assert.match(g.out.reasons.join("\n"), /\.gitignore ignores/);
    ok(cp(fx, ["resume", ID, "--abandon"]));
    sh(fx.repo, "git", "clean", "-fdq", "-e", "context", "-e", ".cp");
  }
}));

test("pytest's test_*.py is a test name, and a colocated test file outside paths.tests must still be named by a red", async () => {
  assert.equal(TEST_NAME.test("test_orders.py"), true);
  assert.equal(TEST_NAME.test("pkg/test_orders.py"), true);
  assert.equal(TEST_NAME.test("orders.py"), false);
  assert.equal(TEST_NAME.test("attest_x.py"), false);
  const fx = makeFixture({ profile: { targetedTest: true } });
  try {
    toImplementing(fx, { skills: { 1: "tdd" } });
    ok(cp(fx, ["start", ID, "tdd", "P1"]));
    skillTdd(fx, "P1", { nonTestChanges: [] });
    writeFileSync(join(wt(fx), "src/colocated.test.js"), "import test from 'node:test';\ntest('x', () => {});\n");
    const hp = join(fx.dir, "handoffs/P1-a1.json");
    const hj = JSON.parse(readFileSync(hp, "utf8"));
    hj.changedFiles = [...hj.changedFiles, "src/colocated.test.js"].sort();
    writeFileSync(hp, JSON.stringify(hj, null, 2));
    const g = cp(fx, ["gate", ID, "tdd"]);
    assert.notEqual(g.code, 0);
    assert.match(g.out.reasons.join("\n"), /src\/colocated\.test\.js is changed by this step but no red run names it/);
  } finally { fx.cleanup(); }
});

test("an answer before the gate leaves no stale wait; resume --clear clears a question-open wait with no open blocking question and names the next start", withBrown((fx) => {
  unlinkSync(join(fx.repo, PROFILE));
  toEntry(fx);
  cp(fx, ["gate", ID, "entry"]);
  ok(cp(fx, ["start", ID, "onboard"]));
  writeLedger(fx, [{ id: "Q-1" }]);
  ok(cp(fx, ["answer", ID, "Q-1", "--answer", "yes"]));
  handoff(fx, { step: "onboard", skill: "cp-onboard", status: "needs-input", questions: ["Q-1"] });
  cp(fx, ["gate", ID, "onboard"]);
  assert.equal(run(fx).status, "waiting");
  const r = ok(cp(fx, ["resume", ID, "--clear"]));
  assert.equal(run(fx).status, "active");
  assert.match(r.out.next, /cp start order-cancel onboard/);
}));

test("resume --clear refuses while a blocking question is still open", withBrown((fx) => {
  unlinkSync(join(fx.repo, PROFILE));
  toEntry(fx);
  cp(fx, ["gate", ID, "entry"]);
  ok(cp(fx, ["start", ID, "onboard"]));
  writeLedger(fx, [{ id: "Q-1" }]);
  handoff(fx, { step: "onboard", skill: "cp-onboard", status: "needs-input", questions: ["Q-1"] });
  cp(fx, ["gate", ID, "onboard"]);
  assert.equal(run(fx).status, "waiting");
  assert.equal(cp(fx, ["resume", ID, "--clear"]).code, 13);
  assert.equal(run(fx).status, "waiting");
}));

// cp close: ref cleanup for the merged and pr-closed outcomes (review nit)
function toReady(fx) {
  toPlanning(fx);
  ok(cp(fx, ["start", ID, "plan"])); skillPlanH(fx); ok(cp(fx, ["gate", ID, "plan"]));
  ok(cp(fx, ["start", ID, "plan-review"])); skillPlanReviewH(fx); ok(cp(fx, ["gate", ID, "plan-review"]));
  ok(cp(fx, ["approve", ID, "plan"]));
  for (const n of [1, 2]) { ok(cp(fx, ["start", ID, "implement", `P${n}`])); skillImplement(fx, `P${n}`); ok(cp(fx, ["gate", ID, "implement"])); }
  ok(cp(fx, ["verify", ID]));
  ok(cp(fx, ["publish", ID]));
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ci", ID]));
  ok(cp(fx, ["start", ID, "impl-review"])); skillImplReview(fx); ok(cp(fx, ["gate", ID, "impl-review"]));
  ok(cp(fx, ["qa", ID, "--manual", "--ac", "AC-2", "--result", "pass"]));
  assert.equal(cp(fx, ["ready", ID]).code, 10);
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ready", ID]));
  assert.equal(run(fx).stage, "ready-for-human-approval");
}
const refs = (fx) => sh(fx.repo, "git", "for-each-ref", `refs/cp/${ID}/`);

test("cp close of a PR closed without merge deletes refs/cp/<id>/ and only that prefix", async () => {
  const fx = makeFixture();
  try {
    toReady(fx);
    const tree = sh(fx.repo, "git", "rev-parse", "HEAD^{tree}");
    sh(fx.repo, "git", "update-ref", `refs/cp/${ID}/P1-a1-red-1`, tree);
    sh(fx.repo, "git", "update-ref", `refs/cp/${ID}-sibling/P1-a1-red-1`, tree);
    setFake(fx, { prs: fake(fx).prs.map((p) => ({ ...p, state: "closed" })) });
    const c = ok(cp(fx, ["close", ID]));
    assert.match(c.out.reasons.join(" "), /closed without merge/);
    assert.equal(refs(fx), "");
    assert.notEqual(sh(fx.repo, "git", "for-each-ref", `refs/cp/${ID}-sibling/`), "", "a prefix-sibling id is untouched");
  } finally { fx.cleanup(); }
});

test("cp close of a merged PR deletes refs/cp/<id>/", async () => {
  const fx = makeFixture();
  try {
    toReady(fx);
    sh(fx.repo, "git", "update-ref", `refs/cp/${ID}/P1-a1-red-1`, sh(fx.repo, "git", "rev-parse", "HEAD^{tree}"));
    setFake(fx, { prs: fake(fx).prs.map((p) => ({ ...p, state: "merged" })), fetchRef: `refs/heads/cp/${ID}` });
    const c = ok(cp(fx, ["close", ID]));
    assert.doesNotMatch(c.out.reasons.join(" "), /closed without merge/, "the merged outcome");
    assert.equal(refs(fx), "");
  } finally { fx.cleanup(); }
});

test("a PRD edited mid-attempt is reported by the blocked prd-missing handoff, which the gate accepts (the block is the honest answer)", withGreen((fx) => {
  toEntry(fx);
  cp(fx, ["gate", ID, "entry"]);
  ok(cp(fx, ["start", ID, "tech-stack"]));
  writeFileSync(join(fx.repo, PRD), readFileSync(join(fx.repo, PRD), "utf8") + "\nedited mid-attempt\n");
  handoff(fx, { step: "tech-stack-selector", skill: "cp-tech-stack-selector", status: "blocked", blockers: [{ code: "prd-missing", detail: "the PRD changed after approval" }] });
  const g = cp(fx, ["gate", ID, "tech-stack"]);
  assert.equal(g.out.code, "prd-missing");
  assert.equal(run(fx).status, "blocked");
}));

// ---------------------------------------------------------------- onboarding review fixes, second round

import { SAFE_CLEAN } from "../lib/commands/onboard.mjs";

const prdBlockedStart = (fx, { editPrd }) => {
  toEntry(fx);
  cp(fx, ["gate", ID, "entry"]);
  ok(cp(fx, ["start", ID, "tech-stack"]));
  appendFileSync(join(fx.repo, PROFILE), "# skill was here\n");
  write(join(fx.repo, "context/foundation/lessons.md"), "# planted by the skill\n");
  if (editPrd) appendFileSync(join(fx.repo, PRD), "\nedited during the attempt\n");
  handoff(fx, { step: "tech-stack-selector", skill: "cp-tech-stack-selector", status: "blocked", blockers: [{ code: "prd-missing", detail: "the PRD changed after approval" }] });
};

test("a prd-missing handoff with the PRD really edited still fails when the skill also wrote under .cp/ or context/", withGreen((fx) => {
  prdBlockedStart(fx, { editPrd: true });
  const g = cp(fx, ["gate", ID, "tech-stack"]);
  assert.notEqual(g.out.code, "prd-missing", JSON.stringify(g.out));
  assert.match(JSON.stringify(g.out), /changed during the attempt/);
}));

test("a prd-missing handoff while the PRD matches its pin is handoff-invalid, and the planted writes are flagged", withGreen((fx) => {
  prdBlockedStart(fx, { editPrd: false });
  const g = cp(fx, ["gate", ID, "tech-stack"]);
  assert.notEqual(g.out.code, "prd-missing", JSON.stringify(g.out));
  assert.match(JSON.stringify(g.out), /handoff-invalid|matches the revision the run pinned/);
  assert.match(JSON.stringify(g.out), /changed during the attempt/);
}));

test("the exemption is only the PRD file: a prd-missing handoff with a PRD edit and nothing else still blocks prd-missing", withGreen((fx) => {
  toEntry(fx);
  cp(fx, ["gate", ID, "entry"]);
  ok(cp(fx, ["start", ID, "tech-stack"]));
  appendFileSync(join(fx.repo, PRD), "\nedited\n");
  handoff(fx, { step: "tech-stack-selector", skill: "cp-tech-stack-selector", status: "blocked", blockers: [{ code: "prd-missing", detail: "the PRD changed" }] });
  assert.equal(cp(fx, ["gate", ID, "tech-stack"]).out.code, "prd-missing");
}));

test("the reconcile-ambiguous remedy works: resume --clear, start onboard, gate onboard records a new baseline at HEAD, then I1 passes; a red full_check records none", withGreen((fx) => {
  bootstrapped(fx);
  ok(cp(fx, ["start", ID, "onboard"]));
  greenProfile(fx);
  greenOnboard(fx);
  ok(cp(fx, ["gate", ID, "onboard"]));
  const first = events(fx).find((x) => x.type === "BASELINE_VERIFIED");
  writeFileSync(join(fx.repo, "src/index.js"), "export const hi = () => 'changed';\n");
  sh(fx.repo, "git", "commit", "-qam", "follow-up");
  const e = cp(fx, ["gate", ID, "entry"]);
  assert.equal(e.out.code, "reconcile-ambiguous");
  const by = run(fx).blocker.clearedBy;
  assert.match(by, /cp resume .*--clear.*cp start .* onboard.*cp gate .* onboard.*cp gate .* entry/);
  // the named order, step by step
  assert.notEqual(cp(fx, ["start", ID, "onboard"]).code, 0, "start is refused while blocked: --clear first");
  ok(cp(fx, ["resume", ID, "--clear"]));
  ok(cp(fx, ["start", ID, "onboard"]));
  greenProfile(fx);
  greenOnboard(fx, 2);
  const g = ok(cp(fx, ["gate", ID, "onboard"]));
  const all = events(fx).filter((x) => x.type === "BASELINE_VERIFIED");
  assert.equal(all.length, 2);
  assert.equal(all[1].sha, sh(fx.repo, "git", "rev-parse", "HEAD"));
  assert.equal(all[1].parent, first.sha);
  assert.match(g.out.reasons.join(" "), /baseline moved/);
  assert.equal(ok(cp(fx, ["gate", ID, "entry"])).out.result, "pass");
  assert.equal(run(fx).repository.baseSha, all[1].sha);
}));

test("a red runner full_check, or a HEAD that does not descend from the baseline, records no new baseline", withGreen((fx) => {
  bootstrapped(fx);
  ok(cp(fx, ["start", ID, "onboard"]));
  greenProfile(fx);
  greenOnboard(fx);
  ok(cp(fx, ["gate", ID, "onboard"]));
  writeFileSync(join(fx.repo, "check.js"), "process.exit(1);\n");
  sh(fx.repo, "git", "commit", "-qam", "break the check");
  assert.equal(cp(fx, ["gate", ID, "entry"]).out.code, "reconcile-ambiguous");
  ok(cp(fx, ["resume", ID, "--clear"]));
  ok(cp(fx, ["start", ID, "onboard"]));
  greenOnboard(fx, 2, 1);
  const g = cp(fx, ["gate", ID, "onboard"]);
  assert.equal(events(fx).filter((x) => x.type === "BASELINE_VERIFIED").length, 1, JSON.stringify(g.out));
  assert.equal(cp(fx, ["gate", ID, "entry"]).out.code, "reconcile-ambiguous");
}));

test("populated-cwd and a blocked bootstrap name the safe cleanup that keeps context/ and .cp/", withGreen((fx) => {
  assert.equal(SAFE_CLEAN, "git clean -fd -- . ':!context' ':!.cp' && git restore -- . ':!context' ':!.cp'");
  stackReady(fx);
  write(join(fx.repo, "notes/x.txt"), "x\n");
  const s = cp(fx, ["start", ID, "bootstrap"]);
  assert.equal(s.out.code, "populated-cwd");
  assert.ok(s.out.message.includes(SAFE_CLEAN), s.out.message);
  unlinkSync(join(fx.repo, "notes/x.txt"));
  ok(cp(fx, ["start", ID, "bootstrap"]));
  handoff(fx, { step: "bootstrapper", skill: "cp-bootstrapper", status: "blocked", blockers: [{ code: "scaffold-failed", detail: "npm create exited 1" }] });
  const g = cp(fx, ["gate", ID, "bootstrap"]);
  assert.equal(g.out.result, "block");
  assert.ok(run(fx).blocker.clearedBy.includes(SAFE_CLEAN), run(fx).blocker.clearedBy);
}));

test("code under .github/ (not workflows), .claude/ scripts and top-level script dotfiles is code; data files stay non-code", () => {
  const base = mkdtempSync(join(tmpdir(), "cp-nc2-"));
  try {
    const repo = join(base, "r");
    mkdirSync(repo);
    sh(repo, "git", "init", "-q", "-b", "main");
    sh(repo, "git", "config", "user.name", "F"); sh(repo, "git", "config", "user.email", "f@example.invalid"); sh(repo, "git", "config", "commit.gpgsign", "false");
    for (const f of [".claude/settings.json", ".claude/skills/demo/SKILL.md", ".claude/notes.txt", ".github/workflows/ci.yml", ".github/dependabot.yml", ".github/ISSUE_TEMPLATE/bug.md", ".github/CODEOWNERS", ".nvmrc", ".prettierrc", ".eslintrc.json", ".env.example", ".gitignore"]) write(join(repo, f), "x\n");
    sh(repo, "git", "add", "-A"); sh(repo, "git", "commit", "-q", "-m", "i");
    assert.deepEqual(codeFiles(repo), []);
    for (const f of [".github/actions/deploy/index.js", ".claude/hooks/guard.mjs", ".claude/skills/demo/scripts/x.mjs", ".claude/hooks/run.sh", ".claude/hooks/x.py", ".claude/hooks/y.ts", ".claude/hooks/z.cjs", ".eslintrc.js", ".prettierrc.cjs", ".config.mjs", ".build.ts"]) {
      write(join(repo, f), "x\n");
      assert.deepEqual(codeFiles(repo), [f], `${f} is code`);
      unlinkSync(join(repo, f));
    }
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("a repository whose only code hides under .github/actions is not greenfield, so cp-onboard can start", withBrown((fx) => {
  for (const f of ["src/orders/cancel.js"]) { sh(fx.repo, "git", "rm", "-q", "-r", "--cached", "src"); }
  sh(fx.repo, "git", "rm", "-q", "-rf", "-f", "--ignore-unmatch", "src", "tests", "scripts", "package.json");
  write(join(fx.repo, ".github/actions/deploy/index.js"), "module.exports = () => 1;\n");
  write(join(fx.repo, "README.md"), "# x\n");
  sh(fx.repo, "git", "add", "-A"); sh(fx.repo, "git", "commit", "-q", "-m", "only actions");
  unlinkSync(join(fx.repo, PROFILE));
  toEntry(fx);
  const e = cp(fx, ["gate", ID, "entry"]);
  assert.doesNotMatch(JSON.stringify(e.out.reasons), /greenfield/);
  ok(cp(fx, ["start", ID, "onboard"]));
}));

test("V03: .cp/onboarding.json carries the handoff and report hashes; the gate names the exact commit command and warns against git add -A", withBrown((fx) => {
  unlinkSync(join(fx.repo, PROFILE));
  toEntry(fx);
  cp(fx, ["gate", ID, "entry"]);
  ok(cp(fx, ["start", ID, "onboard"]));
  write(join(fx.repo, PROFILE), profileYaml({ qaPort: fx.qaPort }));
  skillOnboard(fx);
  const g = ok(cp(fx, ["gate", ID, "onboard"]));
  const rec = JSON.parse(readFileSync(join(fx.repo, ".cp/onboarding.json"), "utf8"));
  assert.equal(rec.handoff_sha256, fileHash(join(fx.dir, "handoffs/onboard-a1.json")));
  assert.equal(rec.report_sha256, fileHash(join(fx.dir, "onboarding/report.md")));
  const r = g.out.reasons.join(" ");
  assert.ok(r.includes("git add .cp/repository-profile.yaml .cp/onboarding.json && git commit"));
  assert.match(r, /never git add -A/);
}));

test("V03 trap: install.mjs points a fresh template at cp-onboard, not at hand-editing", () => {
  const base = mkdtempSync(join(tmpdir(), "cp-inst-"));
  try {
    const repo = join(base, "r");
    mkdirSync(repo);
    sh(repo, "git", "init", "-q", "-b", "main");
    const out = execFileSync("node", [join(dirname(fileURLToPath(import.meta.url)), "..", "install.mjs"), repo], { encoding: "utf8" });
    assert.match(out, /cp-onboard/);
    assert.doesNotMatch(out, /edit it before cp gate entry/);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
