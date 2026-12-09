import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const SCRIPT = join(ROOT, "scripts/candidates.mjs");
const SOURCE_ROOT = join(ROOT, "..", "..");
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "cp-queue-"));
  mkdirSync(join(root, ".cp/harness/lib"), { recursive: true });
  for (const f of ["roadmap.mjs", "docs.mjs", "schema.mjs", "markdown.mjs", "util.mjs", "yaml.mjs"]) cpSync(join(SOURCE_ROOT, "harness/lib", f), join(root, ".cp/harness/lib", f));
  mkdirSync(join(root, "context/foundation"), { recursive: true });
  return root;
};
const write = (root, path, value) => {
  const dest = join(root, path);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, typeof value === "string" ? value : JSON.stringify(value, null, 2));
};
const runTool = (root, list) => JSON.parse(execFileSync(process.execPath, [SCRIPT, "--root", root, ...(list ? ["--list", list] : [])], { encoding: "utf8" }));
const cleanup = (t, root) => t.after(() => rmSync(root, { recursive: true, force: true }));
const prdHash = `sha256:${"a".repeat(64)}`;
const roadmap = `---\nproject: Demo\nversion: 1\nstatus: draft\ncreated: 2026-01-01\nprd_revision: ${prdHash}\nhistory:\n  - version: 1\n    date: 2026-01-01\n    change: initial\n    summary: Initial roadmap\n    prd_revision: ${prdHash}\n---\n\n## M-1: Foundation\nOutcome: Users can start.\n\n### M-1/S-1: Base\n- Status: done\n- Outcome: Base exists.\n- Dependencies: none\n\n### M-1/S-2: Ready\n- Status: planned\n- Outcome: Ready exists.\n- Dependencies: blocks M-1/S-1\n\n### M-1/S-3: Parked\n- Status: planned\n- Outcome: Parked exists.\n- Dependencies: blocks M-1/S-2\n\n### M-1/S-4: Claimed\n- Status: in-progress\n- Outcome: Claimed exists.\n- Dependencies: none\n`;
function makeRun(root, id, kind, ref, status = "active", stage = "implementing", archived = false, merged = false, selectedSlice = null) {
  const dir = join(root, archived ? ".git/cp/closed" : "context/changes", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "run.json"), JSON.stringify({ changeId: id, source: { kind, ref }, status, stage }));
  if (merged || selectedSlice) writeFileSync(join(dir, "events.jsonl"), [
    ...(merged ? [JSON.stringify({ type: "CLOSED", outcome: "merged", at: "2026-01-01" })] : []),
    ...(selectedSlice ? [JSON.stringify({ type: "SLICE_SELECTED", slice: selectedSlice })] : []),
  ].join("\n") + "\n");
}

test("roadmap mode offers only planned unblocked slices and reports parser status evidence", (t) => {
  const root = fixture(); cleanup(t, root); write(root, "context/foundation/roadmap.md", roadmap);
  const result = runTool(root);
  assert.equal(result.mode, "roadmap");
  assert.equal(result.readOnly, true);
  assert.equal(result.roadmap.status, "draft");
  assert.deepEqual(result.candidates.map((c) => [c.ref, c.state]), [["M-1/S-2", "ready"], ["M-1/S-3", "parked"]]);
  assert.deepEqual(result.candidates[0].dependencies, [{ ref: "M-1/S-1", status: "satisfied", source: "roadmap", roadmapStatus: "done" }]);
  assert.match(result.candidates[1].blockers[0], /M-1\/S-2 is planned/);
});

test("roadmap candidate selection event deduplicates an active claimed slice", (t) => {
  const root = fixture(); cleanup(t, root); write(root, "context/foundation/roadmap.md", roadmap);
  makeRun(root, "existing-task", "ticket", "LIN-12", "active", "implementing", false, false, "M-1/S-2");
  const item = runTool(root).candidates.find((c) => c.ref === "M-1/S-2");
  assert.equal(item.state, "deduplicated");
  assert.equal(item.duplicateRun.id, "existing-task");
});

test("ordered list preserves order, deduplicates active source identity, and requires authoritative external evidence", (t) => {
  const root = fixture(); cleanup(t, root);
  write(root, "docs/contract.md", "The API remains available.\n");
  makeRun(root, "known-parked", "ticket", "LIN-2", "blocked", "requirements");
  makeRun(root, "known-active", "ticket", "LIN-3", "active", "implementing");
  const list = join(root, "queue.json");
  write(root, "queue.json", { schemaVersion: 1, candidates: [
    { kind: "ticket", ref: "LIN-1", title: "First", dependencies: [{ kind: "external", ref: "API rollout" }] },
    { kind: "ticket", ref: "LIN-2", title: "Parked" },
    { kind: "ticket", ref: "LIN-3", title: "Already active" },
    { kind: "spec", ref: "docs/spec.md", dependencies: [{ kind: "external", ref: "contract", evidence: { status: "satisfied", authority: "approved contract", path: "docs/contract.md", anchor: "section-2", quote: "The API remains available." } }] },
  ] });
  const result = runTool(root, list);
  assert.deepEqual(result.candidates.map((c) => c.order), [1, 2, 3, 4]);
  assert.equal(result.candidates[0].state, "parked");
  assert.match(result.candidates[0].blockers[0], /lacks authoritative evidence/);
  assert.equal(result.candidates[1].state, "parked");
  assert.equal(result.candidates[1].duplicateRun.status, "blocked");
  assert.equal(result.candidates[2].state, "deduplicated");
  assert.equal(result.candidates[3].state, "ready");
  assert.equal(result.candidates[3].dependencies[0].source, "explicit");
  assert.equal(result.candidates[3].dependencies[0].citation, "docs/contract.md#section-2");
  assert.equal(readFileSync(list, "utf8").includes("LIN-1"), true);
});

test("known run dependencies count only after merged evidence; archived merged source is surfaced as archived", (t) => {
  const root = fixture(); cleanup(t, root);
  makeRun(root, "dependency", "spec", "docs/base.md", "closed", "closed", true, true);
  const list = join(root, "queue.json");
  write(root, "queue.json", { schemaVersion: 1, candidates: [{ kind: "ticket", ref: "LIN-8", dependencies: [{ kind: "spec", ref: "docs/base.md" }] }] });
  const result = runTool(root, list);
  assert.equal(result.candidates[0].state, "ready");
  assert.deepEqual(result.candidates[0].dependencies[0].source, { kind: "merged-event", path: "events.jsonl", at: "2026-01-01" });
  assert.equal(result.candidates[0].duplicateRun, null);
});

test("invalid ordered list fails clearly without creating repository files", (t) => {
  const root = fixture(); cleanup(t, root);
  const list = join(root, "bad.json"); write(root, "bad.json", { candidates: [] });
  let error;
  try { runTool(root, list); } catch (e) { error = e; }
  assert.ok(error);
  assert.match(error.stderr.toString(), /schemaVersion:1/);
});

test("ready PRs remain visible for merge reconciliation and block dependents until merged", (t) => {
  const root = fixture();
  cleanup(t, root);
  makeRun(root, "first", "ticket", "LIN-1", "done", "ready-for-human-approval");
  write(root, "queue.json", { schemaVersion: 1, candidates: [
    { kind: "ticket", ref: "LIN-1" },
    { kind: "ticket", ref: "LIN-2", dependencies: [{ kind: "ticket", ref: "LIN-1" }] },
  ] });
  const result = runTool(root, join(root, "queue.json"));
  assert.deepEqual(result.readyRuns.map(({ id }) => id), ["first"]);
  assert.deepEqual(result.candidates.map(({ state }) => state), ["deduplicated", "parked"]);
});

test("roadmap intake is deduplicated before the runner pins the slice", (t) => {
  const root = fixture();
  cleanup(t, root);
  write(root, "context/foundation/roadmap.md", roadmap);
  makeRun(root, "roadmap-first", "idea", "roadmap slice M-1/S-2", "active", "shaping");
  const candidate = runTool(root).candidates.find(({ ref }) => ref === "M-1/S-2");
  assert.equal(candidate.state, "deduplicated");
  assert.equal(candidate.duplicateRun.id, "roadmap-first");
});

test("an invalid roadmap cannot authorize a candidate from a malformed dependency", (t) => {
  const root = fixture();
  cleanup(t, root);
  write(root, "context/foundation/roadmap.md", roadmap.replace("- Dependencies: none", "- Dependencies: invalid"));
  const result = runTool(root);
  assert.ok(result.roadmap.errors.length > 0);
  assert.equal(result.summary.ready, 0);
});
