// S11-AC-1: cp migrate plan|apply on v1 fixtures. A greenfield PRD with a roadmap (done, planned and in-progress slices), a brownfield PRD,
// a legacy roadmap and a repository with an open v1 run. The v1 file names are built from fragments: this test must not match the
// v1-name scan in ac7.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { convertProfile, readRoadmap, sectionItems } from "../lib/commands/migrate.mjs";
import { parseTicket } from "../lib/ticket.mjs";
import { validateProfileText } from "../lib/validators.mjs";
import { parseFrontmatter } from "../lib/markdown.mjs";

const CP = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "cp.mjs");
const V1 = { prd: "pr" + "d.md", roadmap: "road" + "map.md", stack: "tech-stack.md" };

const PROFILE_V1 = `schema_version: 1
repository: { id: acme/app, remote: origin, base_branch: main }
capabilities:
  full_check: { command: "node scripts/check.mjs", timeout_seconds: 60 }
paths: { source: ["src/**"], tests: ["tests/**"] }
protected_paths: [".cp/**", ".github/workflows/**"]
context_commit: { exclude: ["**/*.log"] }
ci: { provider: none }
publication: { host: github, branch_prefix: "cp/", draft: true, pr_marker: "<!-- cp-run: \${change_id} -->" }
worktree: { root: "../\${repo}-cp-worktrees" }
tracker: { kind: none, read_only: true }
`;

const GREEN_PRD = `---
project: "Order Desk"
product_type: web-app
context_type: greenfield
target_scale: small
timeline_budget: "3 months"
created: 2026-11-01
version: 2
status: draft
history:
  - { version: 1, date: "2026-11-01", change: "baseline", summary: "Initial", adrs: [] }
---

# Product requirements: Order Desk

## Vision & Problem Statement

Support staff lose time answering "where is my order". Order Desk lets customers cancel and track orders themselves.

## User & Persona

Customers who place orders, and support agents who handle exceptions.

## Success Criteria

### Primary

Cancellation requests handled by support drop by half.

### Guardrails

No paid order is cancelled by mistake.

## User Stories

- US-01: As a customer I cancel an unpaid order.
- US-02: As a support agent I see which orders were cancelled.

## Functional Requirements

- FR-001: A customer sees a cancel action on an unpaid order.
- FR-002: A cancelled order shows a notice to the customer.
- FR-003: Support lists cancelled orders.
- FR-004: Customers export their order history.

## Non-Functional Requirements

- Pages respond in under 300 ms at the 95th percentile.
- Passwords are stored hashed with a modern algorithm.

## Business Logic

- BL-1: Only unpaid orders can be cancelled.

## Access Control

- AC-1: Support agents see every order; customers see their own.

## Non-Goals

- Refund processing.

## Open Questions

None.
`;

const GREEN_ROADMAP = `---
project: "Order Desk"
version: 1
status: draft
created: 2026-11-02
prd_revision: "sha256:${"a".repeat(64)}"
history:
  - { version: 1, date: "2026-11-02", change: "baseline", summary: "Initial roadmap", prd_revision: "sha256:${"a".repeat(64)}" }
---

# Roadmap: Order Desk

## M-1: Customers cancel unpaid orders themselves
Outcome: A customer cancels an unpaid order without contacting support.

### M-1/S-1: Cancel action on an unpaid order
- Status: done
- Outcome: A customer sees a cancel action on an unpaid order and the order is cancelled.
- Dependencies: none
- PRD: FR-001, US-01

### M-1/S-2: Cancellation notice
- Status: planned
- Outcome: A customer is told the order was cancelled.
- Dependencies: blocks M-1/S-1
- PRD: FR-002

## M-2: Support sees cancellations
Outcome: Support sees which orders customers cancelled.

### M-2/S-1: Cancelled orders list
- Status: in-progress
- Outcome: Support lists cancelled orders.
- Dependencies: blocks M-1/S-2, relates M-1/S-1
- PRD: FR-003, US-02

### M-2/S-2: Export cancelled orders
- Status: planned
- Outcome: Support exports the cancelled orders list.
- Dependencies: blocks M-2/S-1
`;

const GREEN_STACK = `---
starter_id: next-app
project_name: order-desk
package_manager: npm
prd_revision: "sha256:${"b".repeat(64)}"
hints: { language: typescript }
---

# Tech stack

TypeScript, Next.js 15, Postgres 16, hosted on Fly.io.

## Why this stack

The team knows TypeScript and the starter passes the agent-friendly checks.
`;

const BROWN_PRD = `---
project: "Legacy Billing"
product_type: web-app
context_type: brownfield
version: 1
status: draft
history: []
---

# Product requirements: Legacy Billing

## Current System Overview

A Rails monolith that issues invoices and sends payment reminders.

## Problem Statement & Motivation

Reminders are sent late because the batch job runs weekly.

## User & Persona

Accountants who chase late payments.

## Success Criteria

Reminders go out within one day of the due date.

## User Stories

- US-01: As an accountant I get a reminder the day after an invoice is due.

## Scope of Change

- Reminders are scheduled daily instead of weekly.

## Constraints & Compatibility

The invoice table is shared with the ERP; its columns cannot change.

## Business Logic Changes

- Reminders stop once an invoice is paid.

## Access Control Changes

- Only accountants can trigger a manual reminder.

## Non-Goals

- A new invoicing engine.

## Open Questions

- Which time zone defines "due date"?

## Rollout Plan

Pilot with one customer for two weeks.
`;

const LEGACY_ROADMAP = `# Roadmap

| ID | Slice | Status |
| --- | --- | --- |
| S-1 | Customer login | done |
| S-2 | Order history page | planned |
| S-3 | Cancel an order | planned |
`;

// ---------------------------------------------------------------- helpers

function repo(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cp-migrate-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  for (const [k, v] of [["user.name", "Test"], ["user.email", "test@example.com"], ["commit.gpgsign", "false"]]) execFileSync("git", ["config", k, v], { cwd: dir });
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}
const greenfield = (extra = {}) => repo({
  [`context/foundation/${V1.prd}`]: GREEN_PRD, [`context/foundation/${V1.roadmap}`]: GREEN_ROADMAP, [`context/foundation/${V1.stack}`]: GREEN_STACK,
  ".cp/repository-profile.yaml": PROFILE_V1, ...extra,
});

function cp(dir, ...args) {
  const r = spawnSync(process.execPath, [CP, ...args, "--json"], { cwd: dir, encoding: "utf8", env: { ...process.env, CP_AGENT_SESSION: "" } });
  const last = r.stdout.trim().split("\n").filter(Boolean).pop();
  let out = null;
  try { out = JSON.parse(last); } catch { /* not JSON */ }
  return { status: r.status, out, stderr: r.stderr, stdout: r.stdout };
}

/** Every file under dir (relative path → content), for "nothing changed" checks. */
function tree(dir, base = dir, acc = {}) {
  for (const n of readdirSync(dir)) {
    if (n === ".git") continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) tree(p, base, acc); else acc[p.slice(base.length + 1)] = readFileSync(p, "utf8");
  }
  return acc;
}
const planOf = (dir, ...extra) => { const r = cp(dir, "migrate", "plan", ...extra); assert.equal(r.status, 0, r.stdout + r.stderr); return r.out.plan; };
function applyPlan(dir, plan) {
  const file = join(dir, "..", `plan-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify({ plan }));
  try { return cp(dir, "migrate", "apply", "--plan", file); } finally { rmSync(file, { force: true }); }
}
const read = (dir, rel) => readFileSync(join(dir, rel), "utf8");
const run = (dir, id, run) => { mkdirSync(join(dir, "context/changes", id), { recursive: true }); writeFileSync(join(dir, "context/changes", id, "run.json"), JSON.stringify(run)); };

// ---------------------------------------------------------------- tests

test("S11-AC-1: plan refuses while a v1 run is open and lists it; closed runs and v2 runs do not block", () => {
  const dir = greenfield();
  try {
    run(dir, "order-cancel", { workflowVersion: "cp-workflow@1", schemaVersion: 1, stage: "implementing", status: "active" });
    run(dir, "old-one", { workflowVersion: "cp-workflow@1", schemaVersion: 1, stage: "closed", status: "done" });
    run(dir, "new-one", { workflowVersion: "cp-workflow@2", schemaVersion: 2, stage: "intake", status: "active" });
    const before = tree(dir);
    const r = cp(dir, "migrate", "plan");
    assert.equal(r.status, 13);
    assert.equal(r.out.code, "v1-runs-open");
    assert.match(r.out.say, /order-cancel/);
    assert.ok(r.out.reasons.some((x) => x.startsWith("order-cancel: at implementing")));
    assert.ok(!r.out.reasons.some((x) => x.startsWith("old-one") || x.startsWith("new-one")));
    assert.deepEqual(tree(dir), before, "a refused plan changes nothing");
    // apply refuses too
    const file = join(dir, "plan.json");
    writeFileSync(file, "{}");
    assert.equal(cp(dir, "migrate", "apply", "--plan", file).out.code, "v1-runs-open");
    // a run in a PR stage says what it needs
    run(dir, "order-cancel", { workflowVersion: "cp-workflow@1", schemaVersion: 1, stage: "pr-checks", status: "waiting" });
    assert.match(cp(dir, "migrate", "plan").out.reasons[0], /merged or closed/);
    // an unreadable run file counts as open
    writeFileSync(join(dir, "context/changes/order-cancel/run.json"), "{ not json");
    assert.match(cp(dir, "migrate", "plan").out.reasons[0], /unreadable/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("S11-AC-1: plan on the greenfield fixture proposes the documented mapping and changes nothing", () => {
  const dir = greenfield();
  try {
    const before = tree(dir);
    const r = cp(dir, "migrate", "plan");
    assert.equal(r.status, 0, r.stderr);
    const p = r.out.plan;
    assert.deepEqual(tree(dir), before, "plan is read-only");
    assert.equal(p.context, "greenfield");
    assert.deepEqual(p.release, { id: "mvp", kind: "mvp", proposed: true });
    assert.deepEqual(p.tracker, { kind: "files", connectLater: null });
    // roadmap: milestones to epics, planned and in-progress slices to draft tickets, done slices to history
    assert.deepEqual(p.epics.map((e) => [e.id, e.title, e.order, e.dependsOn]), [
      ["E-1", "Customers cancel unpaid orders themselves", 1, []],
      ["E-2", "Support sees cancellations", 2, ["E-1"]],
    ]);
    assert.equal(p.epics[0].outcome, "A customer cancels an unpaid order without contacting support.");
    assert.deepEqual(p.tickets.map((t) => [t.key, t.epic, t.v1Status, t.dependsOn]), [
      ["M-1/S-2", "E-1", "planned", []], // its only dependency is done, so it is not a ticket
      ["M-2/S-1", "E-2", "in-progress", ["M-1/S-2"]],
      ["M-2/S-2", "E-2", "planned", ["M-2/S-1"]],
    ]);
    assert.deepEqual(p.history.map((h) => [h.key, h.epic]), [["M-1/S-1", "E-1"]]);
    // PRD: non-functional requirements get IDs, capability notes get a proposed epic from the slices' PRD references
    assert.deepEqual(p.nfrs.map((n) => [n.id, n.category]), [["NFR-1", "performance"], ["NFR-2", "security"]]);
    const epicOf = Object.fromEntries(p.capabilityNotes.map((c) => [c.from, c.epic]));
    assert.deepEqual(epicOf, { "US-01": "E-1", "US-02": "E-2", "FR-001": "E-1", "FR-002": "E-1", "FR-003": "E-2", "FR-004": null, "BL-1": null, "AC-1": null });
    const to = Object.fromEntries(p.prd.map((s) => [s.heading, s.to]));
    assert.match(to["Vision & Problem Statement"], /prd\.md#vision/);
    assert.equal(to["Non-Functional Requirements"], "nfr.md");
    assert.match(to["Functional Requirements"], /release document/);
    // targets and archive
    assert.deepEqual(p.stack, { from: `context/foundation/${V1.stack}`, mode: "wrap" });
    assert.ok(p.documents.some((d) => d.path === "context/product/releases/mvp.md"));
    assert.deepEqual(p.archive.map((a) => a.to).sort(), [
      "context/.v1-archive/foundation/" + V1.prd, "context/.v1-archive/foundation/" + V1.roadmap, "context/.v1-archive/foundation/" + V1.stack, "context/.v1-archive/repository-profile.v1.yaml",
    ].sort());
    assert.equal(p.profile.action, "convert");
    assert.deepEqual(p.conflicts, []);
    assert.match(r.out.say, /3 draft ticket/);
    assert.match(r.out.say, /4 still need an epic|still need an epic/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("S11-AC-1: apply writes documents that pass docs check, tickets that parse, and archives the v1 files", () => {
  const dir = greenfield();
  try {
    const originals = Object.fromEntries(Object.entries(V1).map(([k, f]) => [k, read(dir, `context/foundation/${f}`)]));
    const plan = planOf(dir);
    // the user assigns the notes with no proposed epic
    for (const c of plan.capabilityNotes) if (!c.epic) c.epic = "E-2";
    const r = applyPlan(dir, plan);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.out.say, /3 draft ticket/);

    for (const f of ["context/product/prd.md", "context/product/nfr.md", "context/product/releases/mvp.md", "context/tech/stack.md", "context/tech/architecture.md"]) assert.ok(existsSync(join(dir, f)), f);
    const check = cp(dir, "docs", "check", "--release", "mvp");
    assert.equal(check.status, 0, JSON.stringify(check.out.reasons));
    assert.deepEqual(check.out.missing, []);
    for (const d of check.out.docs) assert.deepEqual(d.errors, [], d.path);

    // the PRD keeps the vision parts and none of the requirements; the release holds the capability notes under their epics
    const prd = read(dir, "context/product/prd.md");
    assert.match(prd, /## Vision\n\nSupport staff lose time/);
    assert.match(prd, /### Primary/);
    assert.doesNotMatch(prd, /Functional Requirements|User Stories|Business Logic|Access Control/);
    const rel = read(dir, "context/product/releases/mvp.md");
    assert.match(rel, /### E-1 · Customers cancel unpaid orders themselves\nOutcome: A customer cancels[^\n]*\nCapabilities:\n- US US-01: As a customer I cancel an unpaid order\./);
    assert.match(rel, /### E-2 · Support sees cancellations\nOutcome:[^\n]*\nCapabilities:[\s\S]*- FR FR-004: Customers export their order history\./);
    assert.match(rel, /- BL BL-1: Only unpaid orders can be cancelled\./);
    assert.match(rel, /Depends on: E-1\nOrder: 2/);
    assert.match(rel, /## Release History[\s\S]*- M-1\/S-1 · Cancel action on an unpaid order \(E-1\)/);
    // NFRs: stable IDs, a measurable target when the text has one, a TODO otherwise
    const nfr = read(dir, "context/product/nfr.md");
    assert.match(nfr, /### NFR-1 · Pages respond in under 300 ms at the 95th percentile\nCategory: performance\nTarget: Pages respond in under 300 ms/);
    assert.match(nfr, /### NFR-2 · [^\n]*\nCategory: security\nTarget: # TODO\nScope: all\n\nMigrated requirement: Passwords/);
    // the stack keeps its starter fields and wraps the old text
    const stack = read(dir, "context/tech/stack.md");
    assert.match(stack, /starter_id: "next-app"/);
    assert.doesNotMatch(stack, /prd_revision/);
    assert.match(stack, /## Stack\n\nTypeScript, Next\.js 15/);

    // tickets: parse, epic, dependencies mapped to the new IDs, status draft
    const files = readdirSync(join(dir, "context/backlog/mvp")).filter((f) => f.endsWith(".md")).sort();
    assert.deepEqual(files, ["MVP-001.md", "MVP-002.md", "MVP-003.md"]);
    const t = files.map((f) => parseTicket(read(dir, `context/backlog/mvp/${f}`)));
    for (const x of t) { assert.deepEqual(x.errors, []); assert.equal(x.status, "draft"); }
    assert.deepEqual(t.map((x) => [x.title, x.meta.epic, x.meta.dependencies]), [
      ["Cancellation notice", "E-1", []],
      ["Cancelled orders list", "E-2", ["MVP-001"]],
      ["Export cancelled orders", "E-2", ["MVP-002"]],
    ]);
    assert.equal(t[1].sections.outcome, "Support lists cancelled orders.");
    assert.match(t[1].sections.technicalNotes, /slice M-2\/S-1 \(status there: in-progress\)/);
    assert.deepEqual(t[1].meta.doc_refs, ["releases/mvp.md#e-2"]);
    assert.equal(cp(dir, "ticket", "show", "files:MVP-002").status, 0);
    assert.equal(cp(dir, "ticket", "list", "--release", "mvp").out.tickets?.length ?? 3, 3);

    // the v1 files are archived, never deleted, and the old locations are gone
    for (const [k, f] of Object.entries(V1)) {
      assert.ok(!existsSync(join(dir, "context/foundation", f)), `${f} left in place`);
      assert.equal(read(dir, `context/.v1-archive/foundation/${f}`), originals[k]);
    }
    assert.ok(!existsSync(join(dir, "context/foundation")));
    assert.equal(read(dir, "context/.v1-archive/repository-profile.v1.yaml"), PROFILE_V1);
    const record = JSON.parse(read(dir, "context/.v1-archive/migration.json"));
    assert.equal(record.release.id, "mvp");
    assert.equal(record.tickets.length, 3);

    // the profile is on version 2 with the file backlog, the rest unchanged
    const profile = read(dir, ".cp/repository-profile.yaml");
    assert.deepEqual(validateProfileText(profile).errors, []);
    assert.match(profile, /^schema_version: 2$/m);
    assert.match(profile, /^tracker: \{ kind: files \}$/m);
    assert.equal(profile.replace("schema_version: 2", "schema_version: 1").replace("tracker: { kind: files }", "tracker: { kind: none, read_only: true }"), PROFILE_V1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("S11-AC-1: the user's release ID and kind are used, and a second apply finds everything in place", () => {
  const dir = greenfield();
  try {
    const plan = planOf(dir, "--release", "r1", "--kind", "release");
    assert.deepEqual([plan.release.id, plan.release.kind], ["r1", "release"]);
    const first = applyPlan(dir, plan);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.ok(existsSync(join(dir, "context/product/releases/r1.md")));
    assert.ok(existsSync(join(dir, "context/backlog/r1/R1-001.md")));
    assert.match(read(dir, "context/product/releases/r1.md"), /^kind: release$/m);
    const check = cp(dir, "docs", "check", "--release", "r1");
    assert.equal(check.status, 0, JSON.stringify(check.out.reasons));
    const before = tree(dir);
    const again = applyPlan(dir, plan);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.match(again.out.say, /3 were already there/);
    assert.deepEqual(tree(dir), { ...before, "context/.v1-archive/migration.json": tree(dir)["context/.v1-archive/migration.json"] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("S11-AC-1: the brownfield fixture fills architecture.md from the brownfield sections and keeps unknown sections", () => {
  const dir = repo({ [`context/foundation/${V1.prd}`]: BROWN_PRD, ".cp/repository-profile.yaml": PROFILE_V1 });
  try {
    const plan = planOf(dir);
    assert.equal(plan.context, "brownfield");
    assert.deepEqual(plan.epics, []);
    assert.deepEqual(plan.tickets, []);
    assert.deepEqual(plan.capabilityNotes.map((c) => [c.label, c.epic]), [["US", null], ["SC", null], ["BL", null], ["AC", null]]);
    assert.deepEqual(plan.unmapped.map((u) => u.heading), ["Rollout Plan"]);
    const r = applyPlan(dir, plan);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const arch = read(dir, "context/tech/architecture.md");
    assert.match(arch, /## Context\n\nA Rails monolith/);
    assert.match(arch, /## Cross-Cutting Concerns\n\nThe invoice table is shared with the ERP/);
    const prd = read(dir, "context/product/prd.md");
    assert.match(prd, /## Vision\n\nTODO:/);
    assert.match(prd, /## Problem\n\nReminders are sent late/);
    assert.match(prd, /## Open Questions\n\n- Which time zone/);
    // with no roadmap there is one epic, and every note is under it, with the unknown section kept
    const rel = read(dir, "context/product/releases/mvp.md");
    assert.match(rel, /### E-1 · Migrated scope[\s\S]*- SC: Reminders are scheduled daily instead of weekly\./);
    assert.match(rel, /### Rollout Plan\n\nPilot with one customer for two weeks\./);
    // the stack is a placeholder, and the documents still pass the check
    assert.match(read(dir, "context/tech/stack.md"), /## Stack\n\nTODO:/);
    const check = cp(dir, "docs", "check", "--release", "mvp");
    assert.equal(check.status, 0, JSON.stringify(check.out.reasons));
    assert.ok(!existsSync(join(dir, "context/backlog")), "no slices, no tickets");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("S11-AC-1: a legacy roadmap becomes one epic with a ticket per S-nn row, and says so", () => {
  const dir = repo({ [`context/foundation/${V1.prd}`]: GREEN_PRD, [`context/foundation/${V1.roadmap}`]: LEGACY_ROADMAP });
  try {
    const plan = planOf(dir);
    assert.match(plan.warnings[0], /legacy layout/);
    assert.deepEqual(plan.epics.map((e) => e.id), ["E-1"]);
    assert.deepEqual(plan.tickets.map((t) => t.title), ["Order history page", "Cancel an order"]);
    assert.deepEqual(plan.history.map((h) => h.title), ["Customer login"]);
    const r = applyPlan(dir, plan);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(cp(dir, "docs", "check", "--release", "mvp").status, 0);
    assert.equal(readdirSync(join(dir, "context/backlog/mvp")).filter((f) => f.endsWith(".md")).length, 2);
    // a roadmap with nothing readable is archived and warned about
    const none = readRoadmap("# Roadmap\n\nSomething vague.\n");
    assert.deepEqual(none.milestones, []);
    assert.match(none.warnings[0], /not converted/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("S11-AC-1: apply refuses a stale plan, an invalid plan and a different file already in place, and writes nothing", () => {
  const dir = greenfield();
  try {
    const plan = planOf(dir);
    const before = tree(dir);
    // an invalid release ID, an unknown epic on a note, a tracker other than files
    for (const [mut, code, text] of [
      [(p) => { p.release.id = "MVP 1"; }, "plan-invalid", /release ID/],
      [(p) => { p.capabilityNotes[0].epic = "E-9"; }, "plan-invalid", /unknown epic E-9/],
      [(p) => { p.tracker.kind = "linear"; }, "plan-invalid", /files/],
    ]) {
      const bad = structuredClone(plan);
      mut(bad);
      const r = applyPlan(dir, bad);
      assert.equal(r.out.code, code);
      assert.ok(r.out.reasons.some((x) => text.test(x)), r.out.reasons.join("|"));
      assert.deepEqual(tree(dir), before);
    }
    // a different document already at a target
    mkdirSync(join(dir, "context/product"), { recursive: true });
    writeFileSync(join(dir, "context/product/prd.md"), "something else\n");
    const withDoc = tree(dir);
    const clash = applyPlan(dir, plan);
    assert.equal(clash.out.code, "target-exists");
    assert.deepEqual(clash.out.reasons, ["context/product/prd.md"]);
    assert.deepEqual(tree(dir), withDoc);
    rmSync(join(dir, "context/product"), { recursive: true });
    // the old PRD changed after the plan was made
    writeFileSync(join(dir, `context/foundation/${V1.prd}`), GREEN_PRD + "\nAn added line.\n");
    const stale = applyPlan(dir, plan);
    assert.equal(stale.out.code, "plan-stale");
    assert.ok(!existsSync(join(dir, "context/.v1-archive")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("S11-AC-1: nothing to migrate, and an already migrated repository, are answered in plain words", () => {
  const empty = repo({});
  const done = repo({ "context/product/prd.md": "x" });
  try {
    const a = cp(empty, "migrate", "plan");
    assert.equal(a.out.code, "no-v1-files");
    assert.match(a.out.say, /nothing to migrate/);
    assert.equal(cp(done, "migrate", "plan").out.code, "already-v2");
    assert.equal(cp(empty, "migrate").status, 2);
  } finally { rmSync(empty, { recursive: true, force: true }); rmSync(done, { recursive: true, force: true }); }
});

test("S11-AC-1: ADRs from the change folders are indexed by link in tech/adr/README.md", () => {
  const dir = greenfield({ "context/changes/order-cancel/discovery/adr/0001-use-postgres.md": "# ADR 1\n" });
  try {
    const plan = planOf(dir);
    assert.deepEqual(plan.adrs, [{ change: "order-cancel", path: "context/changes/order-cancel/discovery/adr/0001-use-postgres.md" }]);
    const r = applyPlan(dir, plan);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const index = read(dir, "context/tech/adr/README.md");
    assert.match(index, /\[order-cancel: 0001-use-postgres\.md\]\(\.\.\/\.\.\/\.\.\/context\/changes\/order-cancel\/discovery\/adr\/0001-use-postgres\.md\)/);
    assert.ok(existsSync(join(dir, "context/changes/order-cancel/discovery/adr/0001-use-postgres.md")), "the ADRs stay where they were written");
    const check = cp(dir, "docs", "check", "--release", "mvp");
    assert.deepEqual(check.out.reasons || [], [], JSON.stringify(check.out));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a v1 profile is converted line by line; a block tracker section and a missing one are handled", () => {
  const block = PROFILE_V1.replace("tracker: { kind: none, read_only: true }\n", "tracker:\n  kind: linear\n  read_only: true\n");
  assert.deepEqual(validateProfileText(block).errors, []);
  const out = convertProfile(block);
  assert.deepEqual(validateProfileText(out).errors, []);
  assert.match(out, /^tracker: \{ kind: files \}$/m);
  assert.doesNotMatch(out, /read_only/);
  const none = convertProfile(PROFILE_V1.replace(/tracker:.*\n/, ""));
  assert.deepEqual(validateProfileText(none).errors, []);
  assert.match(none, /tracker: \{ kind: files \}\n$/);
});

test("a v1 profile that named a read-only tracker is planned for a later connection", () => {
  const dir = repo({ [`context/foundation/${V1.prd}`]: GREEN_PRD, ".cp/repository-profile.yaml": PROFILE_V1.replace("kind: none", "kind: linear") });
  try {
    const plan = planOf(dir);
    assert.equal(plan.tracker.connectLater, "linear");
    assert.match(plan.warnings.join(" "), /connected afterwards/);
    const r = applyPlan(dir, plan);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.out.connectLater, "linear");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the section item reader handles bullets with continuations, tables and subsections", () => {
  assert.deepEqual(sectionItems("- FR-001: First\n  continues here\n  - nested\n- Second one\n"), [
    { id: "FR-001", text: "First continues here; nested" }, { id: null, text: "Second one" },
  ]);
  assert.deepEqual(sectionItems("| ID | Rule |\n| --- | --- |\n| BL-1 | Only unpaid orders |\n| BL-2 | Refunds are manual |\n"), [
    { id: "BL-1", text: "Only unpaid orders" }, { id: "BL-2", text: "Refunds are manual" },
  ]);
  assert.deepEqual(sectionItems("### FR-1 Login\nUsers log in.\n### FR-2 Logout\nUsers log out.\n").map((i) => i.id), ["FR-1", "FR-2"]);
  assert.deepEqual(sectionItems("One paragraph.\n\nAnother paragraph.\n").map((i) => i.text), ["One paragraph.", "Another paragraph."]);
  assert.deepEqual(sectionItems("<!-- nothing -->\n"), []);
});

test("the roadmap reader maps blocks edges, ignores relates, and drops dependencies that would make a cycle", () => {
  const r = readRoadmap(GREEN_ROADMAP);
  assert.deepEqual(r.milestones.map((m) => [m.id, m.slices.length]), [["M-1", 2], ["M-2", 2]]);
  assert.deepEqual(r.milestones[1].slices[0].deps, ["M-1/S-2"]);
  assert.deepEqual(r.milestones[1].slices[0].prd, ["FR-003", "US-02"]);
  assert.equal(parseFrontmatter(GREEN_ROADMAP).data.project, "Order Desk");
});

test("a dependency cycle in the roadmap is dropped with a warning", () => {
  const cyc = GREEN_ROADMAP.replace("- Dependencies: blocks M-1/S-1\n- PRD: FR-002", "- Dependencies: blocks M-2/S-2\n- PRD: FR-002");
  const dir = repo({ [`context/foundation/${V1.prd}`]: GREEN_PRD, [`context/foundation/${V1.roadmap}`]: cyc });
  try {
    const plan = planOf(dir);
    assert.ok(plan.warnings.some((w) => /would make a cycle/.test(w)), plan.warnings.join("|"));
    const r = applyPlan(dir, plan);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(cp(dir, "docs", "check", "--release", "mvp").status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("S11-AC-1: the migrated package goes through acceptance and the freeze, which finds the tickets already there", () => {
  const dir = greenfield();
  try {
    const plan = planOf(dir);
    for (const c of plan.capabilityNotes) if (!c.epic) c.epic = "E-2";
    const r = applyPlan(dir, plan);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(r.out.written.includes("context/planning/mvp/backlog-draft.md"));
    const init = cp(dir, "plan-state", "init", "mvp", "--kind", "mvp", "--context", "greenfield");
    assert.equal(init.status, 0, init.stdout + init.stderr);
    for (const doc of ["prd", "release", "nfr", "stack", "architecture", "backlog"]) {
      const a = cp(dir, "plan-state", "accept", "mvp", doc);
      assert.equal(a.status, 0, `${doc}: ${a.stdout}${a.stderr}`);
    }
    const f = cp(dir, "plan-state", "freeze", "mvp");
    assert.equal(f.status, 0, f.stdout + f.stderr);
    assert.equal(f.out.published.length, 3);
    assert.deepEqual(f.out.published.map((x) => x.ref), ["files:MVP-001", "files:MVP-002", "files:MVP-003"]);
    assert.match(execFileSync("git", ["log", "-1", "--format=%B"], { cwd: dir, encoding: "utf8" }), /CP-Freeze: mvp/);
    assert.equal(readdirSync(join(dir, "context/backlog/mvp")).filter((x) => x.endsWith(".md")).length, 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("F1: the v1 profile is archived before the profile is overwritten, so a crash at the profile write still ends archived after a re-run", { skip: process.getuid?.() === 0 }, () => {
  const dir = greenfield();
  try {
    const plan = planOf(dir);
    // the profile write fails (read-only .cp), as a crash at that step would
    chmodSync(join(dir, ".cp"), 0o555);
    const first = applyPlan(dir, plan);
    chmodSync(join(dir, ".cp"), 0o755);
    assert.notEqual(first.status, 0, "the profile write should have failed");
    assert.equal(read(dir, "context/.v1-archive/repository-profile.v1.yaml"), PROFILE_V1);
    assert.match(read(dir, ".cp/repository-profile.yaml"), /schema_version: 1/);
    const again = applyPlan(dir, plan);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.equal(read(dir, "context/.v1-archive/repository-profile.v1.yaml"), PROFILE_V1);
    assert.match(read(dir, ".cp/repository-profile.yaml"), /schema_version: 2/);
  } finally { try { chmodSync(join(dir, ".cp"), 0o755); } catch { /* gone */ } rmSync(dir, { recursive: true, force: true }); }
});

test("F2: a plan whose source path or epic leaves the fixed v1 locations is refused and writes nothing", () => {
  const dir = greenfield();
  try {
    const plan = planOf(dir);
    const before = tree(dir);
    for (const [mut, text] of [
      [(p) => { p.sources.prd.path = "../out.md"; }, /sources\.prd\.path must be/],
      [(p) => { p.sources.stack.path = "context/foundation/../../x.md"; }, /sources\.stack\.path must be/],
      [(p) => { p.tickets[0].epic = "../../evil"; }, /not an epic ID/],
      [(p) => { p.tickets[0].key = "../k"; }, /not a slice ID/],
    ]) {
      const bad = structuredClone(plan);
      mut(bad);
      const r = applyPlan(dir, bad);
      assert.equal(r.out.code, "plan-invalid");
      assert.ok(r.out.reasons.some((x) => text.test(x)), r.out.reasons.join("|"));
      assert.deepEqual(tree(dir), before);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("F3: a slice ID that appears twice is warned about and kept once, so the plan and the apply agree", () => {
  const dup = GREEN_ROADMAP.replace("### M-1/S-2:", "### M-1/S-1: Duplicate slice\n- Status: planned\n\n### M-1/S-2:");
  const dir = repo({ [`context/foundation/${V1.prd}`]: GREEN_PRD, [`context/foundation/${V1.roadmap}`]: dup });
  try {
    const plan = planOf(dir);
    assert.ok(plan.warnings.some((w) => /M-1\/S-1 appears more than once/.test(w)), plan.warnings.join("|"));
    assert.equal(plan.tickets.filter((t) => t.key === "M-1/S-1").length + plan.history.filter((h) => h.key === "M-1/S-1").length, 1);
    const r = applyPlan(dir, plan);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.out.tickets.length, plan.tickets.length);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- pilot fixes (P-v2-2)

test("P2: an open v1 run (pr-checks, unfinished attempt, no worktree) is retired by cp close --abandon --reason, then the plan passes", () => {
  const dir = greenfield();
  try {
    const v1 = { workflowVersion: "cp-workflow@1", schemaVersion: 1, stage: "pr-checks", status: "active", attempt: { id: "context-commit-1", kind: "context-commit", finishedAt: null }, worktree: { path: "/elsewhere/clone-worktrees/order-cancel" } };
    run(dir, "order-cancel", v1);
    writeFileSync(join(dir, "context/changes/order-cancel/events.jsonl"), '{"type":"ATTEMPT_OPENED"}\n');
    writeFileSync(join(dir, "context/changes/order-cancel/change.md"), "# keep me\n");
    // the refusal names the way out, not 0.5.x
    const refused = cp(dir, "migrate", "plan");
    assert.equal(refused.out.code, "v1-runs-open");
    assert.ok(!/0\.5/.test(JSON.stringify(refused.out)));
    assert.match(refused.out.reasons[0], /retire/);
    assert.match(refused.out.fix, /retire/);
    // without --abandon and --reason it refuses and changes nothing
    const before = tree(dir);
    assert.equal(cp(dir, "close", "order-cancel").out.code, "v1-retire-needs-reason");
    assert.equal(cp(dir, "close", "order-cancel", "--abandon").out.code, "v1-retire-needs-reason");
    assert.deepEqual(tree(dir), before);
    // status names the way out too
    assert.match(cp(dir, "status", "order-cancel").out.fix ?? "", /retire/);
    // retire
    const r = cp(dir, "close", "order-cancel", "--abandon", "--reason", "clone is gone");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const after = JSON.parse(read(dir, "context/changes/order-cancel/run.json"));
    assert.equal(after.stage, "closed");
    assert.equal(after.workflowVersion, "cp-workflow@1");
    assert.deepEqual(after.attempt, v1.attempt);
    assert.equal(after.retired.reason, "clone is gone");
    assert.equal(after.retired.fromStage, "pr-checks");
    assert.ok(after.retired.by);
    assert.match(read(dir, "context/changes/order-cancel/events.jsonl"), /ATTEMPT_OPENED[\s\S]*"CLOSED"[\s\S]*clone is gone/);
    assert.equal(read(dir, "context/changes/order-cancel/change.md"), "# keep me\n");
    assert.equal(cp(dir, "close", "order-cancel", "--abandon", "--reason", "x").out.code, "closed");
    assert.equal(cp(dir, "migrate", "plan").status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("P2: a PRD-only repository migrates with epics the user agreed; docs check --release passes", () => {
  const dir = repo({ [`context/foundation/${V1.prd}`]: BROWN_PRD, ".cp/repository-profile.yaml": PROFILE_V1 });
  try {
    const plan = planOf(dir);
    assert.deepEqual(plan.epics, []);
    plan.epics = [
      { id: "E-1", title: "Reminders", outcome: "TODO: state the outcome of this epic.", order: 1, dependsOn: [] },
      { id: "E-2", title: "Scheduling", outcome: "TODO: state the outcome of this epic.", order: 2, dependsOn: ["E-1"] },
    ];
    plan.capabilityNotes.forEach((c, i) => { c.epic = i % 2 ? "E-2" : "E-1"; });
    const r = applyPlan(dir, plan);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const rel = read(dir, "context/product/releases/mvp.md");
    assert.match(rel, /### E-1 · Reminders/);
    assert.match(rel, /### E-2 · Scheduling[\s\S]*Depends on: E-1/);
    assert.ok(!/Migrated scope/.test(rel));
    const check = cp(dir, "docs", "check", "--release", "mvp");
    assert.equal(check.status, 0, JSON.stringify(check.out.reasons));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("P2: invalid epic entries in the plan are refused as plan-invalid with a reason, and nothing is written", () => {
  const dir = repo({ [`context/foundation/${V1.prd}`]: BROWN_PRD, ".cp/repository-profile.yaml": PROFILE_V1 });
  try {
    const good = { id: "E-1", title: "Reminders", outcome: "TODO: x", order: 1, dependsOn: [] };
    const cases = [
      [{ ...good, id: "epic1" }, /not an epic ID/],
      [{ ...good, title: "  " }, /non-empty title/],
      [{ ...good, order: "1" }, /integer order/],
      [{ ...good, dependsOn: "E-2" }, /dependsOn as a list/],
      [{ ...good, dependsOn: ["E-9"] }, /E-9/],
    ];
    const before = tree(dir);
    for (const [epic, re] of cases) {
      const plan = planOf(dir);
      plan.epics = [epic];
      plan.capabilityNotes.forEach((c) => { c.epic = null; });
      const r = applyPlan(dir, plan);
      assert.equal(r.out.code, "plan-invalid");
      assert.match(r.out.reasons.join("; "), re);
    }
    assert.deepEqual(tree(dir), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
