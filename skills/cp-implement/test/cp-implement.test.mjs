// cp-implement verification: the helper script against the real vendored runner in a throwaway
// repository. Each test drives the operator's runner commands and simulates what SKILL.md tells the
// agent to do (edit code in the worktree, run the script). No network, no remote. Run: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "..", "scripts", "cp-implement.mjs");
const INSTALL = join(HERE, "..", "..", "..", "harness", "install.mjs");
const ID = "add-math";
const SKILL_HASH = "sha256:" + "a".repeat(64);

const sh = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s); };

const PROFILE = `schema_version: 1
repository: { id: acme/app, remote: origin, base_branch: main }
capabilities:
  full_check: { command: "node --test tests/*.test.mjs && node scripts/lint.mjs", timeout_seconds: 60 }
  targeted_test: { command_template: "node --test \${target}" }
paths: { source: ["src/**"], tests: ["tests/**"] }
protected_paths: [".cp/**", ".github/workflows/**", "CODEOWNERS"]
context_commit: { exclude: ["**/*.log", "**/*.png"] }
ci: { provider: none, required_checks: [] }
publication: { host: github, branch_prefix: "cp/", draft: true, pr_marker: "<!-- cp-run: \${change_id} -->" }
worktree: { root: "../worktrees" }
tracker: { kind: none, read_only: true }
`;
const PRD = `---\nproject: app\nversion: 1\nstatus: locked\ncreated: 2026-11-01\ncontext_type: brownfield\n---\n\n# PRD\n\n## Goals\n\nA small math library.\n`;
const LINT = `import { readFileSync, readdirSync } from "node:fs";
const bad = readdirSync("src", { withFileTypes: true }).filter((d) => d.isFile() && readFileSync("src/" + d.name, "utf8").includes("TODO")).map((d) => d.name);
if (bad.length) { console.error("TODO markers in: " + bad.join(", ")); process.exit(1); }
`;

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "cp-implement-"));
  const repo = join(base, "app");
  mkdirSync(repo);
  sh(repo, "git", ["init", "-q", "-b", "main"]);
  sh(repo, "git", ["config", "user.name", "Fixture"]);
  sh(repo, "git", ["config", "user.email", "fixture@example.invalid"]);
  sh(repo, "git", ["config", "commit.gpgsign", "false"]);
  write(join(repo, "src/math.js"), "export const zero = () => 0;\n");
  write(join(repo, "src/billing/invoice.js"), "export const invoice = () => null;\n");
  write(join(repo, "tests/base.test.mjs"), "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { zero } from '../src/math.js';\ntest('zero', () => assert.equal(zero(), 0));\n");
  write(join(repo, "scripts/lint.mjs"), LINT);
  write(join(repo, "package.json"), '{ "name": "app", "type": "module", "scripts": { "test": "node --test tests/*.test.mjs" } }\n');
  write(join(repo, "CLAUDE.md"), "# Conventions\n\nTests live in tests/.\n");
  write(join(repo, "context/foundation/prd.md"), PRD);
  write(join(repo, ".cp/repository-profile.yaml"), PROFILE);
  execFileSync("node", [INSTALL, repo], { encoding: "utf8" });
  sh(repo, "git", ["add", "-A"]);
  sh(repo, "git", ["commit", "-q", "-m", "initial"]);
  return { base, repo, dir: join(repo, "context/changes", ID), wt: join(base, "worktrees", ID), cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

// The outer node --test leaks NODE_TEST_CONTEXT; without removing it, nested node --test runs skip silently.
const CHILD_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "NODE_TEST_CONTEXT"));

function tool(fx, ...args) {
  const r = spawnSync("node", [SCRIPT, ...args], { cwd: fx.repo, encoding: "utf8", env: CHILD_ENV });
  let out = null;
  try { out = JSON.parse(r.stdout); } catch { /* keep null */ }
  return { code: r.status, out, stderr: r.stderr };
}

/** The operator's (human) runner commands, each in a fresh process. */
/** The first `publish` needs the human's recorded authorization (S01); record it as the conversation would, then publish. */
function cp(fx, ...args) {
  if (args[0] === "publish") {
    const d = cpRaw(fx, "decision", args[1]).out?.decision;
    if (d?.subject === "publish") cpRaw(fx, "decide", args[1], "--key", d.key, "--response", "approve");
  }
  return cpRaw(fx, ...args);
}
function cpRaw(fx, ...args) {
  const r = spawnSync("node", [".cp/harness/bin/cp.mjs", ...args, "--json"], {
    cwd: fx.repo, encoding: "utf8", env: { ...CHILD_ENV, CP_APPROVAL_NONINTERACTIVE: "1", CP_AGENT_SESSION: "", CP_ADAPTER: "fake", CP_FAKE_STATE: join(fx.base, "fake-remote.json") },
  });
  const lines = (r.stdout || "").trim().split("\n").filter(Boolean);
  let out = null;
  try { out = JSON.parse(lines[lines.length - 1]); } catch { /* keep null */ }
  return { code: r.status, out, stderr: r.stderr };
}
const ok = (r) => { assert.equal(r.code, 0, JSON.stringify(r.out ?? r.stderr)); return r.out; };
const runJson = (fx) => JSON.parse(readFileSync(join(fx.dir, "run.json"), "utf8"));
const vendored = async (fx, p) => import(pathToFileURL(join(fx.repo, ".cp/harness/lib", p)).href);
const planText = (fx) => readFileSync(join(fx.dir, "plan.md"), "utf8");

// ---------------------------------------------------------------- reaching the implementing stage

function planMd(req, baseSha, o = {}) {
  return `---
requirements_sha256: "${req}"
base_sha: "${baseSha}"
research_sha256: null
plan_revision: 1
---

# Add math functions Implementation Plan

## Overview

Add sum and product.

## Current State Analysis

\`src/math.js:1\` exports only zero.

## Desired End State

sum and product exist and are tested.

## What We're NOT Doing

- Billing changes.

## Implementation Approach

One function per phase.

## Technical Assumptions

None.

## Rollout and Rollback

Not applicable: ships and reverts with the code.

## Scope

\`\`\`yaml
allowed: ["src/math.js", "tests/**"]
requires_approval: ["package.json"]
prohibited: ["src/billing/**"]
\`\`\`

## Acceptance Mapping

| AC ID | Step | Verification | Evidence expected |
| --- | --- | --- | --- |
| AC-1 | P1 | automated: \`node --test tests/sum.test.mjs\` | local check |
| AC-2 | P2 | automated: \`node --test tests/product.test.mjs\` | local check |
| AC-3 | P1 | manual | operator records cp qa --manual |

## Phase 1: Sum

Skill: implement

### Changes Required:

#### 1. Math module

**File**: \`src/math.js\`

**Intent**: Add sum(a, b).

### Success Criteria:

#### Automated Verification:

- Sum tests pass: \`node --test tests/sum.test.mjs\`

#### Manual Verification:

- AC-3: sum is listed in the README by a human

---

## Phase 2: Product

Skill: implement

### Changes Required:

#### 1. Math module

**File**: \`src/math.js\`

**Intent**: Add product(a, b).

### Success Criteria:

#### Automated Verification:

- Product tests pass: \`node --test tests/product.test.mjs\`
- No lint findings in src

---

## Testing Strategy

Unit tests per function.

## References

- Requirements snapshot: \`context/changes/${ID}/handoff/requirements.md\`

## Progress

> Convention: \`- [ ]\` pending, \`- [x]\` done. Append \` — <commit sha>\` when a step lands. Do not rename step titles.

### Phase 1: Sum

#### Automated

- [ ] 1.1 Sum tests pass: \`node --test tests/sum.test.mjs\`

#### Manual

- [ ] 1.2 AC-3: sum is listed in the README by a human

### Phase 2: Product

#### Automated

- [ ] 2.1 Product tests pass: \`node --test tests/product.test.mjs\`
- [ ] 2.2 No lint findings in src
${o.extra ?? ""}`;
}

async function toImplementing(fx) {
  const util = await vendored(fx, "util.mjs");
  const md = await vendored(fx, "markdown.mjs");
  ok(cp(fx, "new", ID, "--source", "ticket:LIN-7", "--title", "Add math functions"));
  ok(cp(fx, "gate", ID, "baseline"));
  ok(cp(fx, "start", ID, "ticket"));
  const prd = util.fileHash(join(fx.repo, "context/foundation/prd.md"));
  write(join(fx.dir, "requirements/ticket.md"), `---
change_id: ${ID}
source_ref: "LIN-7"
source_revision: null
prd_revision: "${prd}"
roadmap_revision: null
milestone: null
slice: null
adrs: []
design_refs: []
dependencies: []
---

# Add math functions

## Outcome

Callers can sum and multiply.

## Scope

- sum and product.

## Exclusions

- Billing.

## Acceptance Criteria

- **AC-1** sum(2, 3) returns 5.
- **AC-2** product(2, 3) returns 6.
- **AC-3** The README lists sum.

## Open Questions

- None.
`);
  write(join(fx.dir, "handoffs/ticket-a1.json"), JSON.stringify({
    schemaVersion: 1, changeId: ID, step: "ticket", attempt: 1, skill: "cp-ticket", skillHash: SKILL_HASH,
    inputs: [{ path: "context/foundation/prd.md", sha256: prd }], outputs: [{ path: "requirements/ticket.md", sha256: util.fileHash(join(fx.dir, "requirements/ticket.md")) }],
    status: "completed", summary: "ticket ready", blockers: [], questions: [], untrustedInstructions: [],
  }, null, 2));
  ok(cp(fx, "gate", ID, "ticket"));
  ok(cp(fx, "approve", ID, "requirements"));
  ok(cp(fx, "gate", ID, "entry"));
  const run = runJson(fx);
  ok(cp(fx, "start", ID, "plan"));
  write(join(fx.dir, "plan.md"), planMd(run.pins.requirements, run.repository.baseSha));
  const planHash = md.planRevisionHash(planText(fx));
  write(join(fx.dir, "handoffs/plan-a1.json"), JSON.stringify({
    schemaVersion: 1, changeId: ID, step: "plan", attempt: 1, skill: "cp-plan", skillHash: SKILL_HASH,
    inputs: [{ path: "handoff/requirements.md", sha256: run.pins.requirements }], outputs: [{ path: "plan.md", sha256: planHash }],
    status: "completed", summary: "plan ready", blockers: [], questions: [], untrustedInstructions: [],
  }, null, 2));
  ok(cp(fx, "gate", ID, "plan"));
  ok(cp(fx, "start", ID, "plan-review"));
  write(join(fx.dir, "reviews/plan-review-r1.md"), `<!-- PLAN-REVIEW-REPORT -->\n# Plan Review\n\n- **Plan sha256**: ${planHash}\n- **Verdict**: SOUND\n\n## Findings\n\nNone.\n`);
  write(join(fx.dir, "handoffs/plan-review-a1.json"), JSON.stringify({
    schemaVersion: 1, changeId: ID, step: "plan-review", attempt: 1, skill: "cp-plan-review", skillHash: SKILL_HASH,
    inputs: [{ path: "plan.md", sha256: planHash }], outputs: [{ path: "reviews/plan-review-r1.md", sha256: util.fileHash(join(fx.dir, "reviews/plan-review-r1.md")) }],
    status: "completed", summary: "sound", blockers: [], questions: [], untrustedInstructions: [],
  }, null, 2));
  ok(cp(fx, "gate", ID, "plan-review"));
  ok(cp(fx, "approve", ID, "plan"));
  assert.equal(runJson(fx).stage, "implementing");
  assert.equal(runJson(fx).currentStep, "P1");
}

// ---------------------------------------------------------------- what SKILL.md tells the agent to do

const SUM_SRC = "export const zero = () => 0;\nexport const sum = (a, b) => a + b;\n";
const SUM_TEST = "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { sum } from '../src/math.js';\ntest('sum', () => assert.equal(sum(2, 3), 5));\n";
const PRODUCT_SRC = (todo = false) => `${SUM_SRC}export const product = (a, b) => a * b;${todo ? " // TODO tidy" : ""}\n`;
const PRODUCT_TEST = "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { product } from '../src/math.js';\ntest('product', () => assert.equal(product(2, 3), 6));\n";

function implementP1(fx) {
  write(join(fx.wt, "src/math.js"), SUM_SRC);
  write(join(fx.wt, "tests/sum.test.mjs"), SUM_TEST);
}

function implementP2(fx, { todo = false } = {}) {
  write(join(fx.wt, "src/math.js"), PRODUCT_SRC(todo));
  write(join(fx.wt, "tests/product.test.mjs"), PRODUCT_TEST);
}

/** One full cp-implement invocation for a plan step, as SKILL.md §1–§6 prescribe. */
function invokeStep(fx, implement, { rowArgs = [] } = {}) {
  const ins = tool(fx, "inspect", "--id", ID);
  assert.equal(ins.code, 0, JSON.stringify(ins.out));
  implement(fx);
  const chk = tool(fx, "check", "--id", ID, ...rowArgs);
  assert.equal(chk.out.case, "pass", JSON.stringify(chk.out));
  const h = tool(fx, "handoff", "--id", ID, "--status", "completed", "--summary", `${ins.out.step.id} implemented; targeted checks pass.`);
  assert.equal(h.out.case, "written", JSON.stringify(h.out));
  return { ins: ins.out, chk: chk.out, h: h.out };
}

// ---------------------------------------------------------------- tests

test("success: one step per invocation, runner checkpoints, last step → cp verify → locally verified candidate", async () => {
  const fx = fixture();
  try {
    await toImplementing(fx);
    ok(cp(fx, "start", ID, "implement", "P1"));
    const ins = tool(fx, "inspect", "--id", ID);
    assert.equal(ins.out.case, "ready");
    assert.equal(ins.out.action, "implement");
    assert.equal(ins.out.step.id, "P1");
    assert.deepEqual(ins.out.step.rows.map((r) => [r.id, r.kind, r.command]), [["1.1", "automated", "node --test tests/sum.test.mjs"], ["1.2", "manual", null]]);
    assert.deepEqual(ins.out.unrunnable, []);
    assert.equal(ins.out.worktree.diff.length, 0);

    // Before any code: the targeted check fails, the row stays pending, and handoff refuses.
    const red = tool(fx, "check", "--id", ID);
    assert.equal(red.code, 4);
    assert.equal(red.out.action, "fix-and-recheck");
    assert.match(planText(fx), /- \[ \] 1\.1 Sum tests pass/);
    assert.equal(tool(fx, "handoff", "--id", ID, "--status", "completed", "--summary", "x").out.case, "not-ready");

    implementP1(fx);
    const green = tool(fx, "check", "--id", ID);
    assert.equal(green.out.case, "pass", JSON.stringify(green.out));
    assert.deepEqual(green.out.rows, [{ row: "1.1", done: true }]);
    assert.match(planText(fx), /- \[x\] 1\.1 Sum tests pass/);
    assert.match(planText(fx), /- \[ \] 1\.2 AC-3/, "manual rows are never flipped");

    // Deliberate-break check: the test goes red on broken code and the file is restored byte for byte.
    assert.equal(tool(fx, "break", "begin", "--id", ID, "--file", "src/math.js").out.case, "saved");
    write(join(fx.wt, "src/math.js"), SUM_SRC.replace("a + b", "a - b"));
    const br = tool(fx, "break", "end", "--id", ID, "--file", "src/math.js", "--test", "node --test tests/sum.test.mjs");
    assert.equal(br.out.case, "pass", JSON.stringify(br.out));
    assert.equal(readFileSync(join(fx.wt, "src/math.js"), "utf8"), SUM_SRC);

    const h = tool(fx, "handoff", "--id", ID, "--status", "completed", "--summary", "P1 sum implemented; 1.1 passes; break check red; AC-3 is manual.");
    assert.equal(h.out.case, "written", JSON.stringify(h.out));
    assert.deepEqual(h.out.handoff.changedFiles.sort(), ["src/math.js", "tests/sum.test.mjs"]);
    assert.equal(h.out.handoff.mode, "initial");
    assert.ok(h.out.handoff.outputs.some((o) => o.path === "evidence/targeted/P1-a1.json"));
    assert.match(h.out.expect, /next step/);
    // The skill never commits and never stages.
    assert.equal(sh(fx.wt, "git", ["rev-parse", "HEAD"]), runJson(fx).repository.baseSha);
    assert.equal(sh(fx.wt, "git", ["diff", "--cached", "--name-only"]), "");

    const g1 = ok(cp(fx, "gate", ID, "implement"));
    assert.equal(g1.result, "pass");
    const run = runJson(fx);
    assert.equal(run.currentStep, "P2");
    const head = sh(fx.wt, "git", ["rev-parse", "HEAD"]);
    assert.match(sh(fx.wt, "git", ["log", "-1", "--format=%B"]), new RegExp(`CP-Step: ${ID}/P1`));
    assert.match(planText(fx), new RegExp(`- \\[x\\] 1\\.1 Sum tests pass: \`node --test tests/sum.test.mjs\` — ${head.slice(0, 7)}`));
    const committed = sh(fx.wt, "git", ["show", "--name-only", "--format=", "HEAD"]).split("\n");
    assert.ok(committed.includes(`context/changes/${ID}/evidence/targeted/P1-a1.json`), "check evidence is committed with the checkpoint");
    assert.ok(!committed.some((p) => p.endsWith(".log")), "logs stay in the primary checkout");
    assert.ok(existsSync(join(fx.dir, "evidence/targeted/P1-a1-r2.log")));

    // P2: one row has no command; the agent names it with --row.
    ok(cp(fx, "start", ID, "implement", "P2"));
    const ins2 = tool(fx, "inspect", "--id", ID);
    assert.deepEqual(ins2.out.rowsWithoutCommand, ["2.2"]);
    const noCmd = tool(fx, "check", "--id", ID);
    assert.equal(noCmd.out.case, "fail");
    assert.deepEqual(noCmd.out.pendingAutomated, ["2.1", "2.2"], "2.1 fails before the code exists; 2.2 is never flipped without a command");
    implementP2(fx);
    const c2 = tool(fx, "check", "--id", ID, "--row", "2.2=node scripts/lint.mjs");
    assert.equal(c2.out.case, "pass", JSON.stringify(c2.out));
    assert.equal(tool(fx, "handoff", "--id", ID, "--status", "completed", "--summary", "P2 product implemented; 2.1 and 2.2 pass.").out.expect, "checkpoint commit → verifying (cp verify)");
    ok(cp(fx, "gate", ID, "implement"));
    assert.equal(runJson(fx).stage, "verifying");

    // The locally verified candidate: the runner's full check on the checkpointed head.
    const v = ok(cp(fx, "verify", ID));
    assert.equal(v.result, "pass", JSON.stringify(v));
    assert.equal(runJson(fx).stage, "publishing");
    const local = readdirSync(join(fx.dir, "evidence")).filter((f) => /^local-check-[0-9a-f]{7}\.json$/.test(f));
    assert.equal(local.length, 1);
    assert.equal(JSON.parse(readFileSync(join(fx.dir, "evidence", local[0]), "utf8")).result, "passed");
    assert.ok(existsSync(join(fx.dir, "evidence/checkpoints/P1.json")) && existsSync(join(fx.dir, "evidence/checkpoints/P2.json")));
  } finally {
    fx.cleanup();
  }
});

test("one step only: the runner rejects P2 while P1 is unfinished, and the handoff refuses incomplete or stale evidence", async () => {
  const fx = fixture();
  try {
    await toImplementing(fx);
    assert.equal(cp(fx, "start", ID, "implement", "P2").out.code, "out-of-order"); // AS-08
    ok(cp(fx, "start", ID, "implement", "P1"));
    implementP1(fx);
    assert.equal(tool(fx, "check", "--id", ID).out.case, "pass");

    // Code changed after the last check round → evidence no longer matches the code.
    write(join(fx.wt, "src/math.js"), SUM_SRC + "// later edit\n");
    const stale = tool(fx, "handoff", "--id", ID, "--status", "completed", "--summary", "x");
    assert.equal(stale.out.case, "not-ready");
    assert.ok(stale.out.problems.some((p) => /changed after check round/.test(p)), JSON.stringify(stale.out));

    // A prohibited path must be reverted before handing off.
    write(join(fx.wt, "src/billing/invoice.js"), "export const invoice = () => 1;\n");
    assert.equal(tool(fx, "check", "--id", ID).out.case, "pass");
    const prohibited = tool(fx, "handoff", "--id", ID, "--status", "completed", "--summary", "x");
    assert.ok(prohibited.out.problems.some((p) => /prohibited paths in the diff: src\/billing\/invoice\.js/.test(p)), JSON.stringify(prohibited.out));
    sh(fx.wt, "git", ["checkout", "--", "src/billing/invoice.js"]);

    // The worktree copy of the change folder is runner-owned (AS-25).
    write(join(fx.wt, `context/changes/${ID}/notes.md`), "agent notes\n");
    assert.equal(tool(fx, "check", "--id", ID).out.case, "pass");
    const ctxEdit = tool(fx, "handoff", "--id", ID, "--status", "completed", "--summary", "x");
    assert.ok(ctxEdit.out.problems.some((p) => /runner-owned/.test(p)), JSON.stringify(ctxEdit.out));
    rmSync(join(fx.wt, "context"), { recursive: true, force: true });

    // A test that stays green on broken code fails the deliberate-break check.
    tool(fx, "break", "begin", "--id", ID, "--file", "src/math.js");
    write(join(fx.wt, "src/math.js"), SUM_SRC.replace("export const zero = () => 0;\n", "export const zero = () => 1;\n"));
    const weak = tool(fx, "break", "end", "--id", ID, "--file", "src/math.js", "--test", "node --test tests/sum.test.mjs");
    assert.equal(weak.out.case, "fail");
    assert.equal(readFileSync(join(fx.wt, "src/math.js"), "utf8"), SUM_SRC + "// later edit\n", "restored even when the check fails");

    // Three failed rounds for the same row exhaust the in-attempt fix budget.
    write(join(fx.wt, "tests/sum.test.mjs"), SUM_TEST.replace("5", "6"));
    let last;
    for (let i = 0; i < 3; i++) last = tool(fx, "check", "--id", ID);
    assert.equal(last.out.action, "stop-checks-failing");
    assert.deepEqual(last.out.exhausted, ["1.1"]);
    assert.match(planText(fx), /- \[ \] 1\.1/, "a failing row is set back to pending");
    const b = tool(fx, "handoff", "--id", ID, "--status", "blocked", "--blocker", "checks-failing=1.1 fails: sum(2,3) expected 6 by the test, 5 by AC-1; expected value is ambiguous", "--summary", "P1 blocked: the test expectation contradicts AC-1.");
    assert.equal(b.out.case, "written", JSON.stringify(b.out));
    const g = cp(fx, "gate", ID, "implement");
    assert.equal(g.out.result, "block");
    assert.equal(runJson(fx).blocker.code, "checks-failing");
    assert.equal(sh(fx.wt, "git", ["rev-parse", "HEAD"]), runJson(fx).repository.baseSha, "nothing committed");
  } finally {
    fx.cleanup();
  }
});

test("resume: an interrupted session keeps its worktree changes; a fresh invocation resumes the same step", async () => {
  const fx = fixture();
  try {
    await toImplementing(fx);
    ok(cp(fx, "start", ID, "implement", "P1"));
    // Session 1 edits code, starts a deliberate break, and dies before handing off.
    implementP1(fx);
    tool(fx, "break", "begin", "--id", ID, "--file", "src/math.js");
    write(join(fx.wt, "src/math.js"), "export const sum = () => { throw new Error('broken'); };\n");

    // The operator reconciles: no handoff, so the step stays unfinished and is re-invoked.
    const r = ok(cp(fx, "resume", ID));
    assert.match(r.next, /re-invoke cp-implement for P1 in resume mode/);

    // Session 2: inspect restores the broken file first, then reports the kept work.
    const ins = tool(fx, "inspect", "--id", ID);
    assert.equal(ins.out.case, "ready", JSON.stringify(ins.out));
    assert.equal(ins.out.action, "resume");
    assert.deepEqual(ins.out.restoredBreak, { path: "src/math.js", restored: true });
    assert.equal(readFileSync(join(fx.wt, "src/math.js"), "utf8"), SUM_SRC);
    assert.deepEqual(ins.out.worktree.diff.map((d) => d.path).sort(), ["src/math.js", "tests/sum.test.mjs"]);
    assert.equal(ins.out.worktree.scopeResult, "pass");

    // It blocks on a technical question; the human answers; the next attempt resumes with the answer.
    const q = tool(fx, "ask", "--id", ID, "--text", "Should sum accept strings?", "--recommended", "No: numbers only, as the other functions");
    assert.equal(q.out.case, "appended");
    const bh = tool(fx, "handoff", "--id", ID, "--status", "blocked", "--blocker", `question-open=${q.out.question.id} is open`, "--summary", "P1 waits on Q-1.");
    assert.deepEqual(bh.out.handoff.questions, ["Q-1"]);
    assert.equal(cp(fx, "gate", ID, "implement").out.result, "block");
    ok(cp(fx, "answer", ID, "Q-1", "--answer", "No: numbers only"));
    ok(cp(fx, "resume", ID, "--clear"));
    const st = ok(cp(fx, "start", ID, "implement"));
    assert.match(st.next, /mode resume/);
    const ins2 = tool(fx, "inspect", "--id", ID);
    assert.equal(ins2.out.attempt.number, 2);
    assert.equal(ins2.out.attempt.mode, "resume");
    assert.equal(ins2.out.priorAttempts[0].blockers[0].code, "question-open");
    assert.ok(ins2.out.ledger.resolved.some((x) => x.id === "Q-1" && x.answer === "No: numbers only"));
    assert.deepEqual(ins2.out.worktree.diff.map((d) => d.path).sort(), ["src/math.js", "tests/sum.test.mjs"], "uncommitted work survives the blocked attempt");

    assert.equal(tool(fx, "check", "--id", ID).out.case, "pass");
    const h = tool(fx, "handoff", "--id", ID, "--status", "completed", "--summary", "P1 resumed; Q-1 adopted (numbers only).");
    assert.equal(h.out.handoff.mode, "resume");
    ok(cp(fx, "gate", ID, "implement"));
    assert.equal(runJson(fx).currentStep, "P2");
    assert.ok(existsSync(join(fx.dir, "evidence/targeted/P1-a2.json")));
  } finally {
    fx.cleanup();
  }
});

test("repair (fix-check): a failed local check returns to cp-implement with its evidence; the repair reaches a verified candidate", async () => {
  const fx = fixture();
  try {
    await toImplementing(fx);
    ok(cp(fx, "start", ID, "implement", "P1"));
    invokeStep(fx, implementP1);
    ok(cp(fx, "gate", ID, "implement"));
    ok(cp(fx, "start", ID, "implement", "P2"));
    // The agent's targeted rows pass but the TODO survives; 2.2 is checked only against tests here.
    invokeStep(fx, (f) => implementP2(f, { todo: true }), { rowArgs: ["--row", "2.2=node --test tests/product.test.mjs"] });
    ok(cp(fx, "gate", ID, "implement"));
    const v = cp(fx, "verify", ID);
    assert.equal(v.out.result, "return");
    assert.equal(runJson(fx).repair.step, "R1");
    assert.equal(runJson(fx).budgets.checkRepairs.used, 1);

    ok(cp(fx, "start", ID, "implement"));
    const ins = tool(fx, "inspect", "--id", ID);
    assert.equal(ins.out.action, "repair");
    assert.equal(ins.out.repair.mode, "fix-check");
    assert.ok(ins.out.repair.evidence.some((e) => /local-check-[0-9a-f]{7}\.log$/.test(e.path) && e.exists));
    assert.equal(ins.out.step, null);

    write(join(fx.wt, "src/math.js"), PRODUCT_SRC(false));
    const c = tool(fx, "check", "--id", ID);
    assert.equal(c.out.case, "pass", JSON.stringify(c.out));
    assert.equal(c.out.results[0].source, "profile full_check");
    const h = tool(fx, "handoff", "--id", ID, "--status", "completed", "--summary", "R1 fix-check: removed the TODO that failed lint.");
    assert.equal(h.out.handoff.step, "R1");
    assert.equal(h.out.handoff.mode, "fix-check");
    assert.ok(h.out.handoff.inputs.some((i) => /local-check-[0-9a-f]{7}\.json$/.test(i.path)));
    ok(cp(fx, "gate", ID, "implement"));
    assert.match(sh(fx.wt, "git", ["log", "-1", "--format=%B"]), new RegExp(`CP-Step: ${ID}/R1`));
    assert.equal(runJson(fx).stage, "verifying");
    assert.equal(ok(cp(fx, "verify", ID)).result, "pass");
    assert.equal(runJson(fx).stage, "publishing");
  } finally {
    fx.cleanup();
  }
});

test("scope extension and handoff repair: a requires_approval path waits for an approver; --repair fixes the handoff", async () => {
  const fx = fixture();
  try {
    await toImplementing(fx);
    ok(cp(fx, "start", ID, "implement", "P1"));
    implementP1(fx);
    write(join(fx.repo, "..", "worktrees", ID, "package.json"), '{ "name": "app", "type": "module", "scripts": { "test": "node --test tests/*.test.mjs", "sum": "node -e 1" } }\n');
    assert.equal(tool(fx, "check", "--id", ID).out.case, "pass");
    const h = tool(fx, "handoff", "--id", ID, "--status", "completed", "--summary", "P1 done; package.json needs approval for a sum script.");
    assert.match(h.out.expect, /wait scope-extension-required for package\.json/);

    // Corrupt the handoff once: the runner opens the first repair pass.
    const file = join(fx.dir, "handoffs/P1-a1.json");
    const good = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...good, changedFiles: ["src/math.js"] }, null, 2));
    assert.equal(cp(fx, "gate", ID, "implement").out.code, "handoff-invalid");
    const ins = tool(fx, "inspect", "--id", ID);
    assert.equal(ins.out.case, "handoff-repair");
    assert.ok(ins.out.errors.some((e) => /omits files in the actual diff/.test(e)));
    assert.equal(tool(fx, "handoff", "--id", ID, "--status", "completed", "--summary", "P1 done; package.json needs approval.", "--repair").out.case, "written");

    const g = cp(fx, "gate", ID, "implement");
    assert.equal(g.out.result, "wait");
    assert.equal(runJson(fx).blocker.code, "scope-extension-required");
    ok(cp(fx, "approve", ID, "scope-extension", "--scope", "package.json"));
    assert.equal(ok(cp(fx, "checkpoint", ID)).result, "pass");
    assert.equal(runJson(fx).currentStep, "P2");
  } finally {
    fx.cleanup();
  }
});

test("stop cases: wrong stage, kill switch, plan edited after approval, worktree committed by someone, no attempt", async () => {
  const fx = fixture();
  try {
    assert.equal(tool(fx, "inspect", "--id", ID).out.case, "no-run");
    await toImplementing(fx);
    assert.equal(tool(fx, "inspect", "--id", ID).out.case, "no-attempt");
    ok(cp(fx, "start", ID, "implement", "P1"));

    ok(cp(fx, "disable", ID, "--reason", "human takeover"));
    assert.equal(tool(fx, "inspect", "--id", ID).out.case, "disabled");
    ok(cp(fx, "enable", ID));

    const orig = planText(fx);
    writeFileSync(join(fx.dir, "plan.md"), orig.replace("Add sum(a, b).", "Add sum(a, b, c)."));
    assert.equal(tool(fx, "inspect", "--id", ID).out.case, "plan-changed");
    writeFileSync(join(fx.dir, "plan.md"), orig);

    implementP1(fx);
    sh(fx.wt, "git", ["add", "-A"]);
    sh(fx.wt, "git", ["commit", "-q", "-m", "agent commit"]);
    const ins = tool(fx, "inspect", "--id", ID);
    assert.equal(ins.out.case, "worktree-moved");
    assert.equal(ins.out.action, "blocked-handoff");
    const h = tool(fx, "handoff", "--id", ID, "--status", "blocked", "--blocker", `worktree-moved=${ins.out.blocker.detail}`, "--summary", "stopped: the worktree has a commit the runner did not make");
    assert.equal(h.out.case, "written", JSON.stringify(h.out));
    assert.equal(cp(fx, "gate", ID, "implement").out.result, "block");

    // Outside implementing the skill refuses to act.
    const fx2 = fixture();
    try {
      ok(cp(fx2, "new", ID, "--source", "ticket:LIN-7", "--title", "x"));
      assert.equal(tool(fx2, "inspect", "--id", ID).out.case, "wrong-stage");
    } finally {
      fx2.cleanup();
    }
  } finally {
    fx.cleanup();
  }
});

test("repair (fix-feedback): inspect prints the feedback items; the handoff reports every open item; all deferred changes nothing and opens a plan amendment", async () => {
  const fx = fixture();
  try {
    await toImplementing(fx);
    ok(cp(fx, "start", ID, "implement", "P1"));
    invokeStep(fx, implementP1);
    ok(cp(fx, "gate", ID, "implement"));
    ok(cp(fx, "start", ID, "implement", "P2"));
    invokeStep(fx, implementP2, { rowArgs: ["--row", "2.2=node scripts/lint.mjs"] });
    ok(cp(fx, "gate", ID, "implement"));
    ok(cp(fx, "verify", ID));
    ok(cp(fx, "publish", ID));
    const items = join(fx.base, "items.json");
    writeFileSync(items, JSON.stringify([{ title: "product ignores NaN", detail: "product(NaN, 2) returns NaN", location: "src/math.js:3" }, { title: "sum should round", detail: "contradicts AC-1" }]));
    const rv = cp(fx, "revise", ID, "--reason", "late review", "--items", items);
    assert.equal(rv.code, 0, JSON.stringify(rv.out));
    assert.equal(runJson(fx).budgets.checkRepairs.used + runJson(fx).budgets.reviewRepairs.used, 0, "no budget used");
    ok(cp(fx, "start", ID, "implement"));
    const ins = tool(fx, "inspect", "--id", ID);
    assert.equal(ins.out.action, "repair");
    assert.equal(ins.out.repair.kind, "feedback");
    assert.equal(ins.out.repair.mode, "fix-feedback");
    assert.equal(ins.out.repair.revision, 1);
    assert.deepEqual(ins.out.repair.items.map((i) => [i.id, i.title, i.location, i.status]), [["FB1.1", "product ignores NaN", "src/math.js:3", "open"], ["FB1.2", "sum should round", null, "open"]]);
    assert.ok(ins.out.repair.evidence.some((e) => e.path === "feedback/rev-1.json" && e.exists));
    // Everything deferred: no diff, no check round, and a deferred item must cite.
    const noCite = tool(fx, "handoff", "--id", ID, "--status", "completed", "--summary", "defer", "--feedback", "FB1.1=deferred=needs a product rule", "--feedback", "FB1.2=out-of-scope=needs src/other.js");
    assert.equal(noCite.out.case, "not-ready", JSON.stringify(noCite.out));
    assert.ok(noCite.out.problems.some((p) => /FB1\.1: deferred needs the quoted plan line/.test(p)));
    const h = tool(fx, "handoff", "--id", ID, "--status", "completed", "--summary", "both items need a different plan", "--feedback", 'FB1.1=deferred=needs a product rule=plan.md: "What We\'re NOT Doing"', "--feedback", "FB1.2=out-of-scope=needs src/other.js");
    assert.equal(h.out.case, "written", JSON.stringify(h.out));
    assert.deepEqual(h.out.handoff.changedFiles, []);
    const g = cp(fx, "gate", ID, "implement");
    assert.equal(g.out.code, "amendment-needed", JSON.stringify(g.out));
    assert.equal(runJson(fx).stage, "planning");
    assert.equal(runJson(fx).amendment.status, "drafting");
    assert.deepEqual(JSON.parse(readFileSync(join(fx.dir, "feedback/rev-1.json"), "utf8")).items.map((i) => i.status), ["deferred", "out-of-scope"]);
  } finally {
    fx.cleanup();
  }
});
