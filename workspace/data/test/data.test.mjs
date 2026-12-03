import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { revisionHash } from "../../../harness/lib/util.mjs";
import { createFixture, git, write } from "../../test/fixture.mjs";
import { listChanges, readChange, readRoadmap } from "../index.mjs";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "workspace-data-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return createFixture(dir);
}

test("lists canonical run state, new changes, and isolates malformed runs", async (t) => {
  const { root } = await fixture(t);
  const result = await listChanges(root);
  const byId = new Map(result.changes.map(change => [change.id, change]));
  assert.equal(byId.get("delivery").stage, "implementing");
  assert.equal(byId.get("delivery").status, "blocked");
  assert.equal(byId.get("delivery").blocker.owner, "operator");
  assert.equal(byId.get("ci-wait").blocker.owner, "ci");
  assert.equal(byId.get("new-change").title, "Draft the cancellation email");
  assert.equal(byId.get("malformed").status, "malformed");
  assert.ok(byId.get("malformed").diagnostics.some(message => message.includes("run.json")));
  assert.equal(byId.get("delivery").status, "blocked");
  assert.ok(result.diagnostics.some(message => message.includes("malformed: could not read run.json")));
});

test("opens requirements, dependency links, acceptance evidence, and partial attempt history", async (t) => {
  const { root } = await fixture(t);
  const change = await readChange(root, "delivery");
  assert.equal(change.prerequisites[0].changeId, "foundation");
  assert.equal(change.prerequisites[1].label, "Outside delivery team");
  assert.equal(change.prerequisites[1].status, "unresolved");
  assert.equal(change.dependents[0].changeId, "ci-wait");
  assert.equal(change.dependents[0].label, "LIN-33");
  assert.deepEqual(change.acceptance.map(row => row.status), ["passing", "stale", "missing-screenshot", "missing"]);
  assert.ok(change.acceptance[0].evidence.some(row => row.documentId?.endsWith("step-01-confirmation.png")));
  assert.ok(change.acceptance[2].evidence.some(row => row.status === "missing-screenshot"));
  assert.deepEqual(change.attempts.map(row => row.status), ["failed", "running"]);
  assert.equal(change.attempts[0].step, "P2");
  assert.ok(change.attempts[0].summary.includes("Receipt format verification failed"));
  assert.ok(change.diagnostics.some(message => message.includes("malformed event line")));
  assert.equal((await readChange(root, "does-not-exist")), null);
});

test("uses roadmap candidate policy and keeps related slices from gating eligibility", async (t) => {
  const { root } = await fixture(t);
  const roadmap = await readRoadmap(root);
  const slices = roadmap.milestones.flatMap(m => m.slices);
  assert.equal(slices.length, 4);
  assert.deepEqual(slices.map(s => s.status), ["done", "in-progress", "planned", "planned"]);
  assert.deepEqual(slices[2].eligibility, { eligible: true, reasons: [], evidence: [] });
  assert.equal(slices[3].eligibility.eligible, false);
  assert.ok(slices[3].eligibility.reasons.some(reason => reason.includes("M-1/S-2")));
  assert.deepEqual(slices[0].changeIds, ["foundation"]);
  assert.deepEqual(slices[1].changeIds, ["delivery"]);
});

test("marks event-linked QA stale if its accepted report bytes change", async (t) => {
  const { root } = await fixture(t);
  const before = await readChange(root, "delivery");
  const reportId = before.acceptance[0].evidence.find(e => e.label === "QA").documentId;
  await writeFile(join(root, reportId), "{}\n");
  const after = await readChange(root, "delivery");
  assert.equal(after.acceptance[0].status, "stale");
});

test("rejects structurally malformed run fields without affecting neighboring changes", async (t) => {
  const { root } = await fixture(t);
  await mkdir(join(root, "context/changes/wrong-source"));
  await writeFile(join(root, "context/changes/wrong-source/run.json"), JSON.stringify({
    changeId: "wrong-source", title: "Bad source", stage: "planning", status: "active",
    source: { kind: "idea", ref: 42 },
  }));
  const result = await listChanges(root);
  const byId = new Map(result.changes.map(change => [change.id, change]));
  assert.equal(byId.get("wrong-source").status, "malformed");
  assert.equal(byId.get("wrong-source").source, null);
  assert.ok(byId.get("wrong-source").diagnostics.some(message => message.includes("source must have")));
  assert.equal(byId.get("delivery").status, "blocked");
});

test("code-tree evidence survives a context-only commit while CI becomes stale", async t => {
  const { root, worktree } = await fixture(t);
  const dir = join(root, "context/changes/delivery");
  const run = JSON.parse(await readFile(join(dir, "run.json"), "utf8"));
  const head = run.pr.headSha;
  const tree = run.worktree.verifiedTree;
  const sha7 = head.slice(0, 7);
  const checkFile = `evidence/local-check-${sha7}.json`;
  write(join(dir, checkFile), {
    changeId: run.changeId, capability: "repository.full_check", commitSha: head,
    codeTreeHash: tree, profileHash: run.repository.profileHash,
    resolvedCommand: "node scripts/check.mjs", exitCode: 0, result: "passed",
  });
  const review = `<!-- IMPL-REVIEW-REPORT -->
# Review

- **Head**: ${head}
- **Base**: ${run.repository.baseSha}
- **Snapshot**: ${run.pins.requirements}
- **Code tree**: ${tree}
- **Verdict**: APPROVE
`;
  const report = `reviews/impl-review-${sha7}.md`;
  write(join(dir, report), review);
  write(join(dir, `evidence/ci-${sha7}.json`), {
    changeId: run.changeId, headSha: head, result: "passed", requiredChecks: ["check"], missing: [],
    checks: [{ name: "check", headSha: head, status: "completed", conclusion: "success" }],
  });
  const eventPath = join(dir, "events.jsonl");
  const previous = await readFile(eventPath, "utf8");
  const records = [
    { type: "CHECK_FINISHED", candidate: head, evidence: checkFile, result: "passed" },
    { type: "GUARD_RESULT", gate: "I8-review", result: "pass", report, tree, plan: run.pins.plan, sha256: revisionHash(review) },
    { type: "CI_RECORDED", head, result: "passed" },
  ];
  write(eventPath, previous.slice(0, previous.lastIndexOf("\n") + 1) + records.map(row => JSON.stringify(row)).join("\n") + "\n");
  const status = detail => Object.fromEntries(detail.verification.map(row => [row.label, row.status]));
  assert.deepEqual(status(await readChange(root, "delivery")), {
    "Local check": "passing", "Implementation review": "passing", CI: "passing",
  });

  git(worktree, "commit", "--allow-empty", "--only", "-qm", "Context-only fixture commit");
  run.pr.headSha = git(worktree, "rev-parse", "HEAD").trim();
  assert.notEqual(run.pr.headSha, head);
  write(join(dir, "run.json"), run);
  const after = await readChange(root, "delivery");
  assert.equal(after.acceptance[0].status, "passing");
  assert.deepEqual(status(after), {
    "Local check": "passing", "Implementation review": "passing", CI: "stale",
  });
});
