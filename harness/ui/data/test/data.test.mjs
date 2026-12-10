import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { revisionHash } from "../../../lib/util.mjs";
import { writeRecord } from "../../../lib/readiness.mjs";
import { createFixture, git, write } from "../../test/fixture.mjs";
import { listChanges, loadBacklog, loadDocuments, loadPlanning, loadReleases, readChange, readProductDocument } from "../index.mjs";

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
  assert.deepEqual(change.prerequisites.map(edge => [edge.label, edge.changeId, edge.status]), [["files:MVP-001", "foundation", "satisfied"]]);
  assert.deepEqual(change.dependents, []);
  const foundation = await readChange(root, "foundation");
  assert.deepEqual(foundation.dependents.map(edge => edge.changeId).sort(), ["ci-wait", "delivery"]);
  assert.deepEqual(foundation.dependents.map(edge => edge.label).sort(), ["files:MVP-002", "files:MVP-003"]);
  assert.equal(change.source.ref, "files:MVP-002");
  assert.deepEqual(change.acceptance.map(row => row.status), ["passing", "stale", "missing-screenshot", "missing"]);
  assert.ok(change.acceptance[0].evidence.some(row => row.documentId?.endsWith("step-01-confirmation.png")));
  assert.ok(change.acceptance[2].evidence.some(row => row.status === "missing-screenshot"));
  assert.deepEqual(change.attempts.map(row => row.status), ["failed", "running"]);
  assert.equal(change.attempts[0].step, "P2");
  assert.ok(change.attempts[0].summary.includes("Receipt format verification failed"));
  assert.ok(change.diagnostics.some(message => message.includes("malformed event line")));
  assert.equal((await readChange(root, "does-not-exist")), null);
});

const byKey = (list) => new Map(list.map(item => [item.key ?? item.id ?? item.path, item]));

test("S10-AC-1: the backlog shows every ticket state of the Order Desk sample", async (t) => {
  const { root } = await fixture(t);
  const backlog = await loadBacklog(root);
  const tickets = byKey(backlog.tickets);
  const view = (key) => { const x = tickets.get(key); return [x.status, x.readiness.state, x.blocked, x.eligibility.eligible]; };
  assert.deepEqual(view("MVP-006"), ["draft", "no-record", true, false]);                  // draft, blocked by MVP-005
  assert.deepEqual(view("MVP-004"), ["ready", "ready", false, true]);                      // ready and eligible now
  assert.deepEqual(view("MVP-007"), ["draft", "changed-since-ready", false, false]);       // edited after it was confirmed
  assert.deepEqual(view("MVP-002"), ["in-progress", "ready", false, false]);               // run "delivery"
  assert.deepEqual(view("MVP-003"), ["in-review", "ready", false, false]);                 // run "ci-wait"
  assert.deepEqual(view("MVP-001"), ["done", "ready", false, false]);                      // merged and archived
  assert.deepEqual(view("MVP-005"), ["ready", "ready", true, false]);                      // blocked by a dependency
  assert.deepEqual(tickets.get("MVP-005").blockedBy, ["files:MVP-002"]);
  assert.equal(tickets.get("MVP-005").eligibility.code, "dependency-unmet");
  assert.deepEqual(tickets.get("MVP-005").dependencies, [{ ref: "files:MVP-002", status: "in-progress" }]);
  assert.deepEqual(tickets.get("MVP-002").dependencies, [{ ref: "files:MVP-001", status: "done" }]);
  assert.equal(tickets.get("MVP-002").run.changeId, "delivery");
  assert.equal(tickets.get("MVP-003").run.stage, "pr-checks");
  assert.equal(tickets.get("MVP-001").run.changeId, "foundation");
  assert.equal(tickets.get("MVP-004").run, null);
  assert.deepEqual(backlog.parallel, { maxActiveRuns: 3, activeRuns: 2 });
  assert.deepEqual(backlog.tracker, { kind: "files", source: "files", fetchedAt: null, missing: false, say: null });
  assert.deepEqual(backlog.tickets.filter(x => x.eligibility.eligible).map(x => x.key), ["MVP-004", "MVP-008"]);
});

test("eligibility reuses the runner's parallel-limit rule", async (t) => {
  const { root } = await fixture(t);
  const profile = join(root, ".cp/repository-profile.yaml");
  await writeFile(profile, (await readFile(profile, "utf8")).replace("max_active_runs: 3", "max_active_runs: 2"));
  const tickets = byKey((await loadBacklog(root)).tickets);
  assert.equal(tickets.get("MVP-004").eligibility.eligible, false);
  assert.equal(tickets.get("MVP-004").eligibility.code, "parallel-limit");
  assert.match(tickets.get("MVP-004").eligibility.reasons[0], /limit for this project/);
});

test("S10-AC-1: documents carry version, status, changed-since-accepted and validation warnings", async (t) => {
  const { root } = await fixture(t);
  const { documents, diagnostics } = await loadDocuments(root);
  assert.deepEqual(diagnostics, []);
  const docs = byKey(documents);
  assert.deepEqual(Object.keys(docs.get("context/product/prd.md")).sort(), ["changedSinceAccepted", "kind", "path", "status", "version", "warnings"]);
  assert.deepEqual(documents.map(d => d.kind), ["prd", "nfr", "stack", "architecture", "release", "release", "adr"]);
  assert.equal(docs.get("context/product/prd.md").version, 2);
  assert.equal(docs.get("context/product/prd.md").changedSinceAccepted, false);
  assert.equal(docs.get("context/product/nfr.md").changedSinceAccepted, true);
  assert.equal(docs.get("context/tech/architecture.md").status, "draft");
  assert.match(docs.get("context/tech/stack.md").warnings[0], /Alternatives Considered/);
  const prd = await readProductDocument(root, "context/product/prd.md");
  assert.equal(prd.title, "Order Desk: product vision");
  assert.doesNotMatch(prd.content, /^---/);
  assert.deepEqual(prd.history.map(h => h.version), [1, 2]);
  assert.equal(prd.history[1].byChange, "groom:files:MVP-002");
  assert.match(prd.acceptedRevision, /^sha256:/);
  assert.equal(await readProductDocument(root, "context/product/other.md"), null);
  assert.equal(await readProductDocument(root, "../outside.md"), null);
});

test("S10-AC-1: releases list epics in order with their tickets and progress", async (t) => {
  const { root } = await fixture(t);
  const { releases } = await loadReleases(root);
  assert.deepEqual(releases.map(r => r.id), ["mvp", "r2"]);
  const mvp = releases[0];
  assert.equal(mvp.title, "Order Desk MVP");
  assert.deepEqual(mvp.epics.map(e => [e.id, e.order, e.dependsOn]), [["E-1", 1, []], ["E-2", 2, ["E-1"]], ["E-3", 3, ["E-1"]]]);
  assert.deepEqual(mvp.epics.map(e => e.tickets.map(x => x.key)), [["MVP-001", "MVP-004", "MVP-008"], ["MVP-002", "MVP-003"], ["MVP-005", "MVP-006", "MVP-007"]]);
  assert.deepEqual(mvp.epics.map(e => e.status), ["in-progress", "in-progress", "ready"]);
  assert.deepEqual(mvp.progress, { total: 8, done: 1, inProgress: 1, inReview: 1, ready: 3, draft: 2, percent: 13 });
  assert.equal(mvp.successCriteria.length, 3);
  assert.deepEqual(mvp.unassigned, []);
  assert.equal(releases[1].status, "draft");
  assert.equal(releases[1].planningStage, "release");
});

test("S10-AC-1: planning state and pending document changes", async (t) => {
  const { root } = await fixture(t);
  const { planning, docChanges, diagnostics } = await loadPlanning(root);
  assert.deepEqual(diagnostics, []);
  assert.equal(planning.length, 1);
  assert.deepEqual([planning[0].release, planning[0].stage, planning[0].kind, planning[0].context], ["r2", "release", "release", "brownfield"]);
  assert.deepEqual(planning[0].documents.slice(0, 2).map(d => [d.doc, d.state]), [["prd", "accepted"], ["release", "draft"]]);
  assert.deepEqual(planning[0].questions.map(q => [q.id, q.status, q.blocking]), [["PQ-1", "open", true], ["PQ-2", "resolved", false]]);
  assert.deepEqual(planning[0].openQuestions.map(q => q.id), ["PQ-1"]);
  assert.deepEqual(docChanges.map(c => [c.id, c.status, c.target]), [["D1", "proposed", "context/product/releases/mvp.md"]]);
});

test("S04-F3: a duplicate planning question ID is a diagnostic, and a bad state file is skipped", async (t) => {
  const { root } = await fixture(t);
  const path = join(root, "context/planning/r2/questions.json");
  const ledger = JSON.parse(await readFile(path, "utf8"));
  ledger.questions.push({ ...ledger.questions[0] });
  await writeFile(path, JSON.stringify(ledger));
  await mkdir(join(root, "context/planning/broken"), { recursive: true });
  await writeFile(join(root, "context/planning/broken/state.json"), JSON.stringify({ schemaVersion: 1, release: "broken" }));
  const { planning, diagnostics } = await loadPlanning(root);
  assert.deepEqual(planning.map(p => p.release), ["r2"]);
  assert.ok(diagnostics.some(message => /PQ-1 appears more than once/.test(message)));
  assert.ok(diagnostics.some(message => /broken\/state\.json is invalid/.test(message)));
});

test("S10-AC-1: a tracker other than files is read from the cache, never the tracker", async (t) => {
  const { root } = await fixture(t);
  const profile = join(root, ".cp/repository-profile.yaml");
  await writeFile(profile, (await readFile(profile, "utf8")).replace("tracker: { kind: files }", "tracker: { kind: github }"));
  let backlog = await loadBacklog(root);
  assert.deepEqual(backlog.tickets, []);
  assert.deepEqual(backlog.tracker, { kind: "github", source: "cache", fetchedAt: null, missing: true, say: "No cache yet: ask the agent to refresh the backlog." });
  await mkdir(join(root, "context/tracker-cache"), { recursive: true });
  await writeFile(join(root, "context/tracker-cache/github.json"), JSON.stringify({
    schemaVersion: 1, kind: "github", fetchedAt: "2026-11-27T11:00:00Z", releases: [], epics: [],
    tickets: [
      { ref: "github:#7", key: "7", title: "Cached ready", release: "mvp", epic: "E-1", status: "ready" },
      { ref: "github:#8", key: "8", title: "Cached started", release: "mvp", epic: "E-2", status: "in-progress" },
    ],
  }));
  writeRecord(root, { ref: "github:#7", title: "Cached ready", sections: { acceptanceCriteria: "- **AC-1** It works. _(verify: test)_" }, meta: {} }, { now: "2026-11-27T10:00:00Z" });
  backlog = await loadBacklog(root);
  assert.equal(backlog.tracker.fetchedAt, "2026-11-27T11:00:00Z");
  assert.equal(backlog.tracker.missing, false);
  const tickets = byKey(backlog.tickets);
  assert.deepEqual([tickets.get("7").status, tickets.get("7").readiness.state, tickets.get("7").eligibility.eligible], ["ready", "recorded", true]);
  assert.deepEqual([tickets.get("8").status, tickets.get("8").readiness.state], ["in-progress", "no-record"]);
  const { releases } = await loadReleases(root);
  assert.deepEqual(releases.find(r => r.id === "mvp").epics.find(e => e.id === "E-1").tickets.map(x => x.ref), ["github:#7"]);
});

test("a tracker cache with a malformed readiness record or a traversal ref is a diagnostic, not a failure", async (t) => {
  const { root } = await fixture(t);
  const profile = join(root, ".cp/repository-profile.yaml");
  await writeFile(profile, (await readFile(profile, "utf8")).replace("tracker: { kind: files }", "tracker: { kind: github }"));
  await mkdir(join(root, "context/tracker-cache"), { recursive: true });
  await writeFile(join(root, "context/tracker-cache/github.json"), JSON.stringify({
    schemaVersion: 1, kind: "github", fetchedAt: "2026-11-27T11:00:00Z", releases: [], epics: [],
    tickets: [
      { ref: "github:9", key: "9", title: "Bad record", release: "mvp", epic: "E-1", status: "ready" },
      { ref: "github:../../../../tmp/evil", key: "x", title: "Evil", release: "mvp", epic: "E-1", status: "ready" },
    ],
  }));
  await writeFile(join(root, "context/readiness/9.json"), "not json");
  const backlog = await loadBacklog(root);
  assert.deepEqual(backlog.tickets.map(x => x.ref), ["github:9"]);
  assert.equal(backlog.tickets[0].readiness.state, "no-record");
  assert.ok(backlog.diagnostics.some(m => m.startsWith("github:9:")));
  assert.ok(backlog.diagnostics.some(m => m.includes("invalid reference")));
  await loadReleases(root);
});

test("a corrupt ticket file or readiness record is a diagnostic, not a failure", async (t) => {
  const { root } = await fixture(t);
  await writeFile(join(root, "context/readiness/MVP-004.json"), "{not json");
  const backlog = await loadBacklog(root);
  assert.ok(backlog.diagnostics.some(message => message.startsWith("MVP-004:")));
  assert.equal(backlog.tickets.length, 7);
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
