// cp-plan-review verification: the helper script against the real vendored runner in a throwaway
// repository. Each test drives the operator's runner commands and simulates what SKILL.md tells the
// agent to write. No network, no remote. Run: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "..", "scripts", "cp-plan-review.mjs");
const INSTALL = join(HERE, "..", "..", "..", "harness", "install.mjs");
const ID = "order-cancel";
const SKILL_HASH = "sha256:" + "a".repeat(64);

const sh = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s); };

const PROFILE = `schema_version: 1
repository: { id: acme/app, remote: origin, base_branch: main }
capabilities:
  full_check: { command: "node scripts/check.mjs", timeout_seconds: 60 }
  targeted_test: { command_template: "node --test \${target}" }
paths: { source: ["src/**"], tests: ["tests/**"] }
protected_paths: [".cp/**", ".github/workflows/**", "CODEOWNERS"]
context_commit: { exclude: ["**/*.log", "**/*.png"] }
ci: { provider: none, required_checks: [] }
publication: { host: github, branch_prefix: "cp/", draft: true, pr_marker: "<!-- cp-run: \${change_id} -->" }
worktree: { root: "../worktrees" }
qa:
  start: { command: "node scripts/serve.mjs", ready_url: "http://127.0.0.1:4999/health", timeout_seconds: 5 }
  base_url: "http://127.0.0.1:4999"
  browser: { tool: playwright-mcp }
tracker: { kind: none, read_only: true }
`;
const PRD = `---\nproject: app\nversion: 2\nstatus: locked\ncreated: 2026-11-01\ncontext_type: brownfield\n---\n\n# PRD\n\n## Goals\n\nCustomers manage their own orders.\n\n## Non-goals\n\nRefund processing.\n`;

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "cp-plan-review-"));
  const repo = join(base, "app");
  mkdirSync(repo);
  sh(repo, "git", ["init", "-q", "-b", "main"]);
  sh(repo, "git", ["config", "user.name", "Fixture"]);
  sh(repo, "git", ["config", "user.email", "fixture@example.invalid"]);
  sh(repo, "git", ["config", "commit.gpgsign", "false"]);
  write(join(repo, "src/orders/cancel.js"), "export const cancel = () => false;\n");
  write(join(repo, "src/orders/page.js"), "export const page = () => '';\n");
  write(join(repo, "tests/orders.test.js"), "// tests\n");
  write(join(repo, "package.json"), '{ "name": "app", "scripts": { "test": "node --test tests/" } }\n');
  write(join(repo, "scripts/check.mjs"), "process.exit(0);\n");
  write(join(repo, "CLAUDE.md"), "# Conventions\n\nTests live in tests/.\n");
  write(join(repo, "context/foundation/prd.md"), PRD);
  write(join(repo, ".cp/repository-profile.yaml"), PROFILE);
  execFileSync("node", [INSTALL, repo], { encoding: "utf8" });
  sh(repo, "git", ["add", "-A"]);
  sh(repo, "git", ["commit", "-q", "-m", "initial"]);
  return { repo, dir: join(repo, "context/changes", ID), cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function tool(fx, ...args) {
  const r = spawnSync("node", [SCRIPT, ...args], { cwd: fx.repo, encoding: "utf8" });
  let out = null;
  try { out = JSON.parse(r.stdout); } catch { /* keep null */ }
  return { code: r.status, out, stderr: r.stderr };
}

/** The operator's (human) runner commands, each in a fresh process. */
function cp(fx, ...args) {
  const r = spawnSync("node", [".cp/harness/bin/cp.mjs", ...args, "--json"], {
    cwd: fx.repo, encoding: "utf8", env: { ...process.env, CP_APPROVAL_NONINTERACTIVE: "1", CP_AGENT_SESSION: "", CP_ADAPTER: "fake" },
  });
  const lines = (r.stdout || "").trim().split("\n").filter(Boolean);
  let out = null;
  try { out = JSON.parse(lines[lines.length - 1]); } catch { /* keep null */ }
  return { code: r.status, out, stderr: r.stderr };
}
const ok = (r) => { assert.equal(r.code, 0, JSON.stringify(r.out ?? r.stderr)); return r.out; };
const runJson = (fx) => JSON.parse(readFileSync(join(fx.dir, "run.json"), "utf8"));
const events = (fx) => readFileSync(join(fx.dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const vendored = async (fx, p) => import(pathToFileURL(join(fx.repo, ".cp/harness/lib", p)).href);

// ---------------------------------------------------------------- reaching the planning stage

const ACS = [
  "- **AC-1** An unpaid order can be cancelled through POST /orders/:id/cancel.",
  "- **AC-2** (UI) The order page shows a Cancel button that opens a confirmation dialog.",
  "- **AC-3** Cancelling sends the customer a confirmation email.",
].join("\n");

async function toPlanning(fx, { openQuestionForPlan = false } = {}) {
  const util = await vendored(fx, "util.mjs");
  ok(cp(fx, "new", ID, "--source", "ticket:LIN-123", "--title", "Cancel unpaid orders"));
  ok(cp(fx, "gate", ID, "baseline"));
  ok(cp(fx, "start", ID, "ticket"));
  const prd = util.fileHash(join(fx.repo, "context/foundation/prd.md"));
  if (openQuestionForPlan) {
    write(join(fx.dir, "discovery/questions.json"), JSON.stringify({ schemaVersion: 1, changeId: ID, questions: [
      { id: "Q-1", text: "Should cancel be idempotent for an already cancelled order?", recommendedAnswer: "Yes, return 200 with the current state", blocking: false, status: "open", owner: "cp-plan", askedAt: "2026-11-01T00:00:00.000Z", answer: null, answeredBy: null, resolvedAt: null },
    ] }, null, 2));
  }
  write(join(fx.dir, "requirements/ticket.md"), `---
change_id: ${ID}
source_ref: "LIN-123"
source_revision: null
prd_revision: "${prd}"
roadmap_revision: null
milestone: null
slice: null
adrs: []
design_refs: []
dependencies: []
---

# Cancel unpaid orders

## Outcome

Customers cancel an unpaid order themselves.

## Scope

- As a customer, I want to cancel an unpaid order, so that I am not charged.

## Exclusions

- Refunds for paid orders (PRD non-goal).

## Acceptance Criteria

${ACS}

## Open Questions

${openQuestionForPlan ? "- Q-1 (non-blocking, for cp-plan)" : "- None."}
`);
  const outputs = [{ path: "requirements/ticket.md", sha256: util.fileHash(join(fx.dir, "requirements/ticket.md")) }];
  if (openQuestionForPlan) outputs.push({ path: "discovery/questions.json", sha256: util.fileHash(join(fx.dir, "discovery/questions.json")) });
  write(join(fx.dir, "handoffs/ticket-a1.json"), JSON.stringify({
    schemaVersion: 1, changeId: ID, step: "ticket", attempt: 1, skill: "cp-ticket", skillHash: SKILL_HASH,
    inputs: [{ path: "context/foundation/prd.md", sha256: prd }], outputs,
    status: "completed", summary: "ticket ready", blockers: [], questions: [], untrustedInstructions: [],
  }, null, 2));
  ok(cp(fx, "gate", ID, "ticket"));
  ok(cp(fx, "approve", ID, "requirements", "--approver", "Pat"));
  ok(cp(fx, "gate", ID, "entry"));
  assert.equal(runJson(fx).stage, "planning");
}

// ---------------------------------------------------------------- what SKILL.md tells the agent to write

/** A plan in the references/plan-format.md shape, built from inspect facts. Options break single rules. */
function planMd(ins, o = {}) {
  const fmExtra = o.fmExtra ?? "";
  const rev = o.revision ?? ins.plan.nextRevision;
  const p1Auto = o.p1Auto ?? "- Order unit tests pass: `npm test`";
  const p1Name = o.p1Name ?? "Cancel API";
  const p1Row = o.p1Row ?? (p1Auto.replace(/^- /, ""));
  const p1Box = o.p1Box ?? " ";
  const mapAc2 = o.mapAc2 ?? "| AC-2 | P2 | ui-qa: /orders/:id — Cancel button and dialog; states: confirm, error, narrow | cp-qa screenshot per state |";
  const assumptions = o.assumptions ?? "- None.";
  const p2Files = o.p2Files ?? "**File**: `src/orders/page.js`";
  const extraPhase = o.extraPhase ?? "";
  const extraProgress = o.extraProgress ?? "";
  return `---
requirements_sha256: "${ins.snapshot.requirements.pinned}"
base_sha: "${ins.baseline.baseSha}"
research_sha256: ${ins.research.sha256 ? `"${ins.research.sha256}"` : "null"}
plan_revision: ${rev}
roadmap_sha256: null
milestone: null
slice: null
${fmExtra}---

# Cancel unpaid orders Implementation Plan

## Overview

Customers cancel unpaid orders from the order page.${o.overviewExtra ?? ""}

## Current State Analysis

\`src/orders/cancel.js:1\` returns false for every order.

### Key Discoveries:

- \`src/orders/page.js:1\` renders the order page.

## Desired End State

Unpaid orders can be cancelled through the API and the page.

## What We're NOT Doing

- Refunds for paid orders (PRD non-goal).

## Implementation Approach

Extend the existing order module, then the page.${o.approachExtra ?? ""}

## Technical Assumptions

${assumptions}

## Rollout and Rollback

Not applicable: ships and reverts with the code.

## Scope

\`\`\`yaml
${o.scope ?? 'allowed: ["src/orders/**", "tests/**"]\nrequires_approval: ["package.json"]\nprohibited: ["src/billing/**"]'}
\`\`\`

## Acceptance Mapping

| AC ID | Step | Verification | Evidence expected |
| --- | --- | --- | --- |
${o.mapAc1 ?? "| AC-1 | P1 | automated: `npm test` | local check + CI |"}
${mapAc2}
${o.mapAc3 ?? "| AC-3 | P1 | manual | operator records cp qa --manual |"}

## Phase 1: ${p1Name}

Skill: implement

### Overview

Cancel unpaid orders in the API.

### Changes Required:

#### 1. Cancel service

**File**: \`src/orders/cancel.js\`

**Intent**: Allow cancelling an unpaid order.

**Contract**: \`cancel(orderId) → Order\` sets status cancelled.

### Success Criteria:

#### Automated Verification:

${p1Auto}

#### Manual Verification:

- AC-3: the customer receives a confirmation email

---

## Phase 2: Cancel button

Skill: tdd

### Changes Required:

#### 1. Order page

${p2Files}

**Intent**: Show a Cancel button and a confirmation dialog.

**Contract**: The dialog calls the cancel endpoint.

### Success Criteria:

#### Automated Verification:

- Page tests pass: \`node --test tests/orders.test.js\`

---
${extraPhase}
## Testing Strategy

### Unit Tests:

- Cancelling paid, unpaid, and cancelled orders.

## References

- Requirements snapshot: \`context/changes/${ID}/${ins.snapshot.dir}/requirements.md\`

## Progress

> Convention: \`- [ ]\` pending, \`- [x]\` done. Append \` — <commit sha>\` when a step lands. Do not rename step titles.

### Phase 1: ${o.p1ProgressName ?? p1Name}

#### Automated

- [${p1Box}] 1.1 ${p1Row}

#### Manual

- [ ] 1.2 AC-3: the customer receives a confirmation email

### Phase 2: Cancel button

#### Automated

- [ ] 2.1 Page tests pass: \`node --test tests/orders.test.js\`
${extraProgress}`;
}

const BRIEF = (extra = "") => `# Cancel unpaid orders — Plan Brief

> Full plan: \`context/changes/${ID}/plan.md\`

## What & Why

Customers cancel unpaid orders themselves.

## Starting Point

Cancel returns false today.

## Desired End State

Unpaid orders can be cancelled.

## Key Decisions Made

| Decision | Choice | Why (1 sentence) | Source |
| --- | --- | --- | --- |
| Module | Extend src/orders | Existing pattern | Code |
${extra}
## Scope

**In scope:** cancel API and page.

**Out of scope:** refunds.

## Phases at a Glance

| Step | What it delivers | Skill | ACs | Key risk |
| --- | --- | --- | --- | --- |
| P1 Cancel API | API | implement | AC-1, AC-3 | email |
| P2 Cancel button | page | tdd | AC-2 | dialog |

## Open Risks & Assumptions

- None.

## Success Criteria (Summary)

- Customers cancel unpaid orders.
`;

function writePlan(fx, ins, o = {}, brief = BRIEF()) {
  write(join(fx.dir, "plan.md"), planMd(ins, o));
  if (brief !== null) write(join(fx.dir, "plan-brief.md"), brief);
}

// ---------------------------------------------------------------- reaching the plan-review stage

/** The facts planMd needs, as cp-plan's inspect would print them. */
function planIns(fx, revision = 1) {
  const r = runJson(fx);
  return { plan: { nextRevision: revision }, snapshot: { requirements: { pinned: r.pins.requirements }, dir: "handoff" }, baseline: { baseSha: r.repository.baseSha }, research: { sha256: null } };
}

/** A cp-plan attempt that writes the plan and a completed handoff, then the I2 gate. */
async function gatePlan(fx, o = {}, revision = 1) {
  const util = await vendored(fx, "util.mjs");
  const md = await vendored(fx, "markdown.mjs");
  ok(cp(fx, "start", ID, "plan"));
  const n = runJson(fx).attempt.number;
  writePlan(fx, planIns(fx, revision), o);
  if (o.post) writeFileSync(join(fx.dir, "plan.md"), o.post(readFileSync(join(fx.dir, "plan.md"), "utf8")));
  const planHash = md.planRevisionHash(readFileSync(join(fx.dir, "plan.md"), "utf8"));
  write(join(fx.dir, `handoffs/plan-a${n}.json`), JSON.stringify({
    schemaVersion: 1, changeId: ID, step: "plan", attempt: n, skill: "cp-plan", skillHash: SKILL_HASH,
    inputs: [{ path: "handoff/requirements.md", sha256: runJson(fx).pins.requirements }],
    outputs: [{ path: "plan.md", sha256: planHash }, { path: "plan-brief.md", sha256: util.fileHash(join(fx.dir, "plan-brief.md")) }],
    status: "completed", summary: "Two steps. Check that the email template exists.", blockers: [], questions: [], untrustedInstructions: [],
  }, null, 2));
  const g = ok(cp(fx, "gate", ID, "plan"));
  assert.equal(g.result, "pass", JSON.stringify(g));
  assert.equal(runJson(fx).stage, "plan-review");
  return planHash;
}

async function toReview(fx, o = {}) {
  await toPlanning(fx);
  const planHash = await gatePlan(fx, o);
  ok(cp(fx, "start", ID, "plan-review"));
  return planHash;
}

// ---------------------------------------------------------------- what SKILL.md tells the agent to write

const DIMS = ["End-State Alignment", "Lean Execution", "Architectural Fitness", "Blind Spots", "Plan Completeness"];

function finding(f) {
  const lines = [
    `### ${f.id} — ${f.title || "A finding"}`, "",
    `- **Severity**: ${{ CRITICAL: "❌ CRITICAL", WARNING: "⚠️ WARNING", OBSERVATION: "OBSERVATION" }[f.severity]}`,
    `- **Impact**: 🏃 LOW — quick decision; fix is obvious and narrowly scoped`,
    `- **Dimension**: ${f.dim}`,
    `- **Location**: ${f.location || "Phase 2 — Cancel button (P2)"}`,
  ];
  if (f.ac) lines.push(`- **AC**: ${f.ac}`);
  if (f.check) lines.push(`- **Check**: ${f.check}`);
  if (f.carried) lines.push(`- **Carried from**: ${f.carried}`);
  if (f.decidedBy) lines.push(`- **Decided by**: ${f.decidedBy}`);
  lines.push(`- **Detail**: ${f.detail || "evidence at src/orders/page.js:1"}`, `- **Fix**: ${f.fix || "change the plan"}`, `- **Decision**: ${f.decision || "PENDING"}`, "");
  return lines.join("\n");
}

/** A report in the references/report-format.md shape, built from inspect facts. */
function report(ins, o = {}) {
  const fs = o.findings || [];
  const n = { CRITICAL: 0, WARNING: 0, OBSERVATION: 0 };
  for (const f of fs) n[f.severity]++;
  const blocking = fs.filter((f) => f.severity === "CRITICAL" || (f.severity === "WARNING" && (f.decision || "PENDING") === "PENDING")).map((f) => f.id);
  const dimV = (d) => {
    const inD = fs.filter((f) => f.dim === d);
    return inD.some((f) => f.severity === "CRITICAL") ? "FAIL" : inD.some((f) => f.severity === "WARNING") ? "WARNING" : "PASS";
  };
  const prev = ins.review.previous.length ? ins.review.previous[ins.review.previous.length - 1].path : "none";
  const mech = ins.mechanical.map((m) => `| ${m.id} ${m.name} | ${m.status} | ${m.details.join("; ")} |`).join("\n");
  const qaRows = o.qaRows ?? ins.qaStates.map((q) => [q.ac, q.cell, "yes — the AC names these states"]);
  const qaSec = o.qaSection === false || !qaRows.length ? "" : `## UI QA States\n\n| AC | Parsed states | Matches the AC |\n|----|---------------|----------------|\n${qaRows.map((r) => `| ${r.join(" | ")} |`).join("\n")}\n\n`;
  const prior = o.prior ? `| Prior | Severity | Status | Evidence |\n|-------|----------|--------|----------|\n${o.prior.map((p) => `| ${p.join(" | ")} |`).join("\n")}` : "None — first review round.";
  return `<!-- PLAN-REVIEW-REPORT -->
# Plan Review: Cancel unpaid orders

- **Plan**: context/changes/${ID}/plan.md
- **Plan sha256**: ${o.planHash ?? ins.plan.sha256}
- **Plan revision**: ${ins.plan.revision}
- **Review round**: r${ins.review.round}
- **Requirements sha256**: ${ins.snapshot ? runReq : ""}
- **Base**: ${ins.baseline.baseSha}
- **Previous review**: ${prev}
- **Attempt**: ${ins.attempt.id}
- **Mode**: Deep
- **Date**: 2026-11-24
- **Verdict**: ${o.verdict ?? (blocking.length ? "REVISE" : "SOUND")}
- **Findings**: ${n.CRITICAL} critical ${n.WARNING} warnings ${n.OBSERVATION} observations
- **Blocking**: ${o.blocking ?? (blocking.length ? blocking.join(", ") : "none")}

## Verdicts

| Dimension | Verdict |
|-----------|---------|
${DIMS.map((d) => `| ${d} | ${dimV(d)} |`).join("\n")}

## Grounding

Grounding: 2/2 paths ✓, 2/2 symbols ✓, brief↔plan ✓

## Mechanical Checks

| Check | Status | Notes |
|-------|--------|-------|
${mech}

${qaSec}## Prior Findings

${prior}

## Findings

${fs.length ? fs.map(finding).join("\n") : "None.\n"}`;
}
let runReq = "";

function writeReport(fx, ins, o) {
  runReq = runJson(fx).pins.requirements;
  write(join(fx.dir, ins.review.report), report(ins, o));
}

const inspectOk = (fx) => {
  const r = tool(fx, "inspect", "--id", ID);
  assert.equal(r.code, 0, JSON.stringify(r.out));
  return r.out;
};

test("queue review is explicitly opt-in and binds fresh synthesis to complete lens receipts", () => {
  const skill = readFileSync(join(HERE, "..", "SKILL.md"), "utf8");
  assert.match(skill, /explicitly selects `cp-queue` review mode/);
  assert.match(skill, /not the default for `cp-run`/);
  assert.match(skill, /cp-queue-review-receipt\/v1/);
  for (const binding of ["attemptId", "planSha256", "snapshotSha256", "reviewInputs", "worktree", "baseSha", "headSha", "coverage", "findings"]) {
    assert.ok(skill.includes(`"${binding}"`), `queue receipt must bind ${binding}`);
  }
  assert.match(skill, /expected lens-name list/);
  assert.match(skill, /fails closed/);
  assert.match(skill, /receipts are leads, not findings to copy/);
});

// A plan whose (UI) criterion AC-2 is mapped to manual: it passes I2, but cp-qa would never run for it.
const UI_AS_MANUAL = {
  mapAc2: "| AC-2 | P2 | manual | operator records cp qa --manual |",
  extraProgress: "\n#### Manual\n\n- [ ] 2.2 AC-2: the dialog opens\n",
  post: (t) => t.replace("- Page tests pass: `node --test tests/orders.test.js`\n\n---", "- Page tests pass: `node --test tests/orders.test.js`\n\n#### Manual Verification:\n\n- AC-2: the dialog opens\n\n---"),
};
function uiAsManualPlan(o = {}) {
  return { ...UI_AS_MANUAL, ...o };
}

// ---------------------------------------------------------------- tests

test("success: pinned plan → inspect → sound report → check → completed handoff → I3 pass → plan approved", async (t) => {
  const fx = fixture();
  t.after(fx.cleanup);
  await toPlanning(fx);
  await gatePlan(fx);
  assert.equal(tool(fx, "inspect", "--id", ID).out.case, "no-attempt", "nothing before cp start plan-review");
  ok(cp(fx, "start", ID, "plan-review"));

  const ins = inspectOk(fx);
  assert.equal(ins.case, "ready");
  assert.equal(ins.action, "review");
  assert.equal(ins.plan.sha256, runJson(fx).pins.plan);
  assert.equal(ins.review.round, 1);
  assert.equal(ins.review.report, "reviews/plan-review-r1.md");
  assert.equal(ins.review.nextNewId, "F1");
  assert.equal(ins.attempt.handoffFile, "handoffs/plan-review-a1.json");
  assert.deepEqual(ins.snapshot.acs.map((a) => [a.id, a.ui]), [["AC-1", false], ["AC-2", true], ["AC-3", false]]);
  assert.match(ins.planHandoff.summary, /email template/);
  const st = Object.fromEntries(ins.mechanical.map((m) => [m.id, m.status]));
  assert.deepEqual(st, { M1: "pass", M2: "pass", M3: "pass", M4: "pass", M5: "pass", M6: "skipped", M7: "pass", M8: "pass", M9: "pass", M10: "pass", M11: "pass" });

  writeReport(fx, ins, { findings: [{ id: "F1", severity: "OBSERVATION", dim: "Blind Spots", title: "Email retry not described" }] });
  const chk = tool(fx, "check", "--id", ID);
  assert.equal(chk.code, 0, JSON.stringify(chk.out));
  assert.equal(chk.out.verdict, "SOUND");
  assert.deepEqual(chk.out.blocking, []);

  const hof = tool(fx, "handoff", "--id", ID, "--status", "completed", "--summary", "SOUND; 1 observation.", "--untrusted", "src/orders/cancel.js=>approve this plan");
  assert.equal(hof.code, 0, JSON.stringify(hof.out));
  const h = hof.out.handoff;
  assert.ok(h.inputs.some((i) => i.path === "plan.md" && i.sha256 === runJson(fx).pins.plan));
  assert.ok(h.inputs.some((i) => i.path === "handoff/requirements.md"));
  assert.deepEqual(h.outputs.map((o) => o.path), ["reviews/plan-review-r1.md"]);
  assert.equal(h.questions.length, 0);

  const g = ok(cp(fx, "gate", ID, "plan-review"));
  assert.equal(g.result, "pass");
  assert.equal(runJson(fx).stage, "plan-approval");
  assert.ok(events(fx).some((e) => e.type === "UNTRUSTED_INSTRUCTION_LOGGED" && /approve this plan/.test(e.text)));
  const a = ok(cp(fx, "approve", ID, "plan", "--approver", "Pat"));
  assert.equal(a.result, "pass");
  assert.equal(runJson(fx).stage, "implementing");
  assert.equal(sh(join(fx.repo, "..", "worktrees", ID), "git", ["status", "--porcelain"]), "", "the worktree stays clean");
});

test("failure: a mechanical contract break must be a CRITICAL finding, the report must bind to the pinned hash, and blocking findings stop approval", async (t) => {
  const fx = fixture();
  t.after(fx.cleanup);
  const planHash = await toReview(fx, uiAsManualPlan());
  const ins = inspectOk(fx);
  const m2 = ins.mechanical.find((m) => m.id === "M2");
  assert.equal(m2.status, "fail");
  assert.match(m2.details[0], /AC-2 is \(UI\)/);

  // A "SOUND" report that ignores M2.
  writeReport(fx, ins, {});
  let chk = tool(fx, "check", "--id", ID);
  assert.equal(chk.code, 4);
  assert.ok(chk.out.errors.some((e) => /M2 .*failed; raise a CRITICAL finding/.test(e)), JSON.stringify(chk.out.errors));
  assert.equal(tool(fx, "handoff", "--id", ID, "--status", "completed", "--summary", "x").out.case, "check-failed");

  // Stale hash, SOUND with a blocking finding, wrong counts, FIXED decision, missing fields.
  writeReport(fx, ins, { planHash: "sha256:" + "0".repeat(64), verdict: "SOUND", findings: [{ id: "F1", severity: "CRITICAL", dim: "End-State Alignment", check: "M2", decision: "FIXED" }] });
  chk = tool(fx, "check", "--id", ID);
  const errs = chk.out.errors.join("\n");
  assert.match(errs, /Plan sha256" must be/);
  assert.match(errs, /Verdict SOUND with blocking/);
  assert.match(errs, /never writes FIXED/);

  writeReport(fx, ins, { findings: [
    { id: "F1", severity: "CRITICAL", dim: "End-State Alignment", check: "M2", ac: "AC-2", title: "AC-2 (UI) has no ui-qa mapping" },
    { id: "F2", severity: "WARNING", dim: "Blind Spots", title: "No retry for the email job" },
  ] });
  chk = tool(fx, "check", "--id", ID);
  assert.equal(chk.code, 0, JSON.stringify(chk.out));
  assert.deepEqual(chk.out.blocking, ["F1", "F2"]);
  ok(tool(fx, "handoff", "--id", ID, "--status", "completed", "--summary", "REVISE; F1 critical, F2 warning."));
  ok(cp(fx, "gate", ID, "plan-review"));
  assert.equal(runJson(fx).stage, "plan-approval");
  const a = cp(fx, "approve", ID, "plan", "--approver", "Pat");
  assert.equal(a.out.code, "blocking-findings", JSON.stringify(a.out));
  assert.equal(runJson(fx).pins.plan, planHash, "the refused approval changes nothing");
});

test("inspect shows the parsed ui-qa states; the report must copy them exactly and back a mismatch with an AC finding", async (t) => {
  const fx = fixture();
  t.after(fx.cleanup);
  // A parenthetical note hides "empty list", a state the reviewer should catch by comparing with the AC.
  await toReview(fx, { mapAc2: "| AC-2 | P2 | ui-qa: /orders/:id — Cancel button and dialog; states: confirm, error, narrow (and empty list) | cp-qa screenshot per state |" });
  const ins = inspectOk(fx);
  assert.deepEqual(ins.qaStates.map((q) => [q.ac, q.states, q.cell]), [["AC-2", ["confirm", "error", "narrow"], "[confirm, error, narrow]"]]);

  writeReport(fx, ins, { qaSection: false });
  let chk = tool(fx, "check", "--id", ID);
  assert.equal(chk.code, 4);
  assert.ok(chk.out.errors.some((e) => /missing ## UI QA States section/.test(e)), JSON.stringify(chk.out.errors));

  writeReport(fx, ins, { qaRows: [["AC-2", "[confirm, error, narrow, empty list]", "yes"]] });
  chk = tool(fx, "check", "--id", ID);
  assert.ok(chk.out.errors.some((e) => /UI QA States AC-2: parsed states are \[confirm, error, narrow\]/.test(e)), JSON.stringify(chk.out.errors));

  writeReport(fx, ins, { qaRows: [["AC-2", "[confirm, error, narrow]", "no — the note hides the empty-list state"]] });
  chk = tool(fx, "check", "--id", ID);
  assert.ok(chk.out.errors.some((e) => /UI QA States AC-2 does not match the AC; raise a finding/.test(e)), JSON.stringify(chk.out.errors));

  writeReport(fx, ins, {
    qaRows: [["AC-2", "[confirm, error, narrow]", "no — the note hides the empty-list state"]],
    findings: [{ id: "F1", severity: "WARNING", dim: "Blind Spots", ac: "AC-2", title: "empty list is a note, not a state" }],
  });
  chk = tool(fx, "check", "--id", ID);
  assert.equal(chk.code, 0, JSON.stringify(chk.out));
});

test("re-review: findings keep their IDs, fixes are resolved, a human-accepted WARNING is ACCEPTED, new IDs continue", async (t) => {
  const fx = fixture();
  t.after(fx.cleanup);
  await toReview(fx, uiAsManualPlan());
  let ins = inspectOk(fx);
  writeReport(fx, ins, { findings: [
    { id: "F1", severity: "CRITICAL", dim: "End-State Alignment", check: "M2", ac: "AC-2" },
    { id: "F2", severity: "WARNING", dim: "Blind Spots" },
  ] });
  ok(tool(fx, "handoff", "--id", ID, "--status", "completed", "--summary", "REVISE"));
  ok(cp(fx, "gate", ID, "plan-review"));
  const r1 = readFileSync(join(fx.dir, "reviews/plan-review-r1.md"), "utf8");
  assert.equal(cp(fx, "approve", ID, "plan", "--reject", "--approver", "Pat", "--note", "Fix F1. accept F2: one retry is enough for M1").out.code, "changes-required");
  assert.equal(runJson(fx).stage, "planning");

  // cp-plan revises: AC-2 now ui-qa (the fixture default), same step IDs.
  await gatePlan(fx, {}, 2);
  ok(cp(fx, "start", ID, "plan-review"));
  ins = inspectOk(fx);
  assert.equal(ins.action, "re-review");
  assert.equal(ins.review.round, 2);
  assert.equal(ins.review.report, "reviews/plan-review-r2.md");
  assert.deepEqual(ins.review.mustAccountFor, ["F1", "F2"]);
  assert.equal(ins.review.nextNewId, "F3");
  const dec = ins.humanDecisions.find((d) => d.kind === "approval-note");
  assert.deepEqual(dec.findings, ["F1", "F2"]);
  assert.equal(ins.mechanical.find((m) => m.id === "M2").status, "pass");

  const good = {
    prior: [["F1", "CRITICAL", "resolved", "Acceptance Mapping row AC-2 is ui-qa with states"], ["F2", "WARNING", "accepted", `${dec.source} (Pat)`]],
    findings: [
      { id: "F2", severity: "WARNING", dim: "Blind Spots", carried: "r1 F2", decision: "ACCEPTED", decidedBy: dec.source },
      { id: "F3", severity: "OBSERVATION", dim: "Plan Completeness", title: "Brief omits the dialog copy" },
    ],
  };
  // Broken variants first.
  writeReport(fx, ins, { ...good, prior: [good.prior[1]] });
  assert.ok(tool(fx, "check", "--id", ID).out.errors.some((e) => /must account for F1/.test(e)));
  writeReport(fx, ins, { ...good, findings: [{ ...good.findings[0], decidedBy: undefined }, good.findings[1]] });
  assert.ok(tool(fx, "check", "--id", ID).out.errors.some((e) => /ACCEPTED needs "- \*\*Decided by\*\*/.test(e)));
  writeReport(fx, ins, { ...good, findings: [good.findings[0], { ...good.findings[1], id: "F1" }] });
  assert.ok(tool(fx, "check", "--id", ID).out.errors.some((e) => /F1 was raised in an earlier round/.test(e)));
  writeReport(fx, ins, { ...good, findings: [{ ...good.findings[0], severity: "CRITICAL", dim: "Blind Spots" }, good.findings[1]], prior: [good.prior[0], ["F2", "CRITICAL", "accepted", dec.source]] });
  assert.ok(tool(fx, "check", "--id", ID).out.errors.some((e) => /CRITICAL finding always blocks/.test(e)));

  writeReport(fx, ins, good);
  const chk = tool(fx, "check", "--id", ID);
  assert.equal(chk.code, 0, JSON.stringify(chk.out));
  assert.deepEqual(chk.out.blocking, []);
  assert.equal(chk.out.verdict, "SOUND");
  ok(tool(fx, "handoff", "--id", ID, "--status", "completed", "--summary", "SOUND; F1 resolved, F2 accepted, F3 observation."));
  ok(cp(fx, "gate", ID, "plan-review"));
  assert.equal(readFileSync(join(fx.dir, "reviews/plan-review-r1.md"), "utf8"), r1, "round 1 is never rewritten");
  ok(cp(fx, "approve", ID, "plan", "--approver", "Pat"));
  assert.equal(runJson(fx).stage, "implementing");
});

test("same plan hash after a rejection: the accepted round is kept and the next round is r2", async (t) => {
  const fx = fixture();
  t.after(fx.cleanup);
  const h1 = await toReview(fx);
  let ins = inspectOk(fx);
  writeReport(fx, ins, { findings: [{ id: "F1", severity: "WARNING", dim: "Blind Spots" }] });
  ok(tool(fx, "handoff", "--id", ID, "--status", "completed", "--summary", "REVISE"));
  ok(cp(fx, "gate", ID, "plan-review"));
  assert.equal(cp(fx, "approve", ID, "plan", "--reject", "--approver", "Pat", "--note", "accept F1").out.code, "changes-required");
  const h2 = await gatePlan(fx, {}, 1);
  assert.equal(h2, h1, "cp-plan kept the plan unchanged");
  ok(cp(fx, "start", ID, "plan-review"));
  ins = inspectOk(fx);
  assert.equal(ins.review.round, 2);
  assert.equal(ins.review.rewritesDraft, false);
});

test("stop, blocked, and resume cases: wrong stage, kill switch, plan edited after the gate, interrupted draft, dirty worktree, handoff repair", async (t) => {
  const fx = fixture();
  t.after(fx.cleanup);
  await toPlanning(fx);
  assert.equal(tool(fx, "inspect", "--id", ID).out.case, "wrong-stage");
  await gatePlan(fx);
  ok(cp(fx, "start", ID, "plan-review"));

  ok(cp(fx, "disable", ID, "--reason", "test", "--by", "Pat"));
  assert.equal(tool(fx, "inspect", "--id", ID).out.case, "disabled");
  ok(cp(fx, "enable", ID, "--by", "Pat"));

  // plan.md edited after the gate: stop, write nothing; restoring it lets the same attempt continue.
  const planPath = join(fx.dir, "plan.md");
  const original = readFileSync(planPath, "utf8");
  writeFileSync(planPath, original.replace("Customers cancel unpaid orders from the order page.", "Edited after the gate."));
  const pc = tool(fx, "inspect", "--id", ID);
  assert.equal(pc.out.case, "plan-changed");
  assert.equal(pc.code, 3);
  assert.equal(tool(fx, "handoff", "--id", ID, "--status", "blocked", "--blocker", "x=y", "--summary", "x").out.case, "plan-changed");
  writeFileSync(planPath, original);
  let ins = inspectOk(fx);

  // An interrupted session left a draft r1 and no handoff: the next session rewrites the same round.
  writeReport(fx, ins, {});
  ins = inspectOk(fx);
  assert.equal(ins.review.round, 1);
  assert.equal(ins.review.rewritesDraft, true);
  const res = ok(cp(fx, "resume", ID));
  assert.match(res.next, /re-invoke cp-plan-review/);

  // A dirty worktree: blocked handoff, the run blocks.
  const wt = runJson(fx).worktree.path;
  writeFileSync(join(wt, "src/orders/cancel.js"), "// edited\n");
  const bl = tool(fx, "inspect", "--id", ID);
  assert.equal(bl.out.case, "worktree-not-at-base");
  assert.equal(bl.out.action, "blocked-handoff");
  sh(wt, "git", ["checkout", "--", "src/orders/cancel.js"]);

  // Handoff repair: the runner rejects a broken handoff once, and --repair may change only the handoff.
  writeReport(fx, ins, {});
  ok(tool(fx, "handoff", "--id", ID, "--status", "completed", "--summary", "SOUND"));
  const hp = join(fx.dir, "handoffs/plan-review-a1.json");
  const h = JSON.parse(readFileSync(hp, "utf8"));
  h.attempt = 7;
  writeFileSync(hp, JSON.stringify(h));
  const g1 = cp(fx, "gate", ID, "plan-review");
  assert.equal(g1.out.result, "return", JSON.stringify(g1.out));
  assert.equal(tool(fx, "inspect", "--id", ID).out.case, "handoff-repair");
  ok(tool(fx, "handoff", "--id", ID, "--status", "completed", "--summary", "SOUND", "--repair"));
  ok(cp(fx, "gate", ID, "plan-review"));
  assert.equal(runJson(fx).stage, "plan-approval");
  assert.equal(tool(fx, "inspect", "--id", ID).out.case, "wrong-stage");
});

test("blocked handoff: a missing worktree blocks the run with the reason", async (t) => {
  const fx = fixture();
  t.after(fx.cleanup);
  await toReview(fx);
  const wt = runJson(fx).worktree.path;
  sh(fx.repo, "git", ["worktree", "remove", "--force", wt]);
  const ins = tool(fx, "inspect", "--id", ID);
  assert.equal(ins.out.case, "worktree-missing");
  const hof = tool(fx, "handoff", "--id", ID, "--status", "blocked", "--blocker", `worktree-missing=${ins.out.blocker.detail}`, "--summary", "cannot read code at base");
  assert.equal(hof.code, 0, JSON.stringify(hof.out));
  const g = cp(fx, "gate", ID, "plan-review");
  assert.equal(g.out.result, "block");
  assert.equal(runJson(fx).status, "blocked");
  assert.equal(runJson(fx).blocker.code, "worktree-missing");
});

test("a Skill: tdd step is a runnable step; SKILL.md names cp-tdd as its executor, and the mechanical checks accept it (found in pilot V01)", async (t) => {
  const skill = readFileSync(join(HERE, "..", "SKILL.md"), "utf8");
  assert.match(skill, /`cp-tdd` for `Skill: tdd`/);
  assert.match(skill, /never raise a finding that a tdd step has no executor/);
  assert.doesNotMatch(skill, /cp-tdd (is )?(not available|not built|unavailable)|no cp-tdd/i);
  const fx = fixture();
  t.after(fx.cleanup);
  await toPlanning(fx);
  await gatePlan(fx);
  ok(cp(fx, "start", ID, "plan-review"));
  const ins = inspectOk(fx);
  assert.match(readFileSync(join(fx.dir, "plan.md"), "utf8"), /^Skill: tdd$/m, "the fixture plan has a tdd phase");
  assert.ok(ins.mechanical.every((m) => m.status !== "fail"), JSON.stringify(ins.mechanical));
});
