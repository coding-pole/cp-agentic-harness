// Planning flow (S04): fixture documents stand in for the skills' output; cp plan-state is the real runner. Covers AS-v2-1 and AS-v2-2,
// the crash in the middle of publishing (S04-AC-3), and the vision boundary (S04-AC-5).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DRAFT, FIX, accept, acceptAll, cp, freezeCommits, gitOut, repoWithDocs, write } from "./plan-state.test.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILLS = join(HERE, "..", "..", "skills");
const initMvp = (repo, context = "greenfield") => cp(repo, ["plan-state", "init", "mvp", "--kind", "mvp", "--context", context]);
const state = (repo, rel = "mvp") => JSON.parse(readFileSync(join(repo, `context/planning/${rel}/state.json`), "utf8"));
const rd = (repo, p) => readFileSync(join(repo, p), "utf8");

function fakeEnv(repo) {
  const path = join(repo, "..", "fake-tracker.json");
  return { env: { CP_TRACKER: "fake", CP_TRACKER_STATE: path }, path, load: () => JSON.parse(readFileSync(path, "utf8")) };
}

test("AS-v2-1: plan an MVP end to end (greenfield, fake tracker): documents accepted in turn, backlog accepted, freeze publishes and commits once", () => {
  const repo = repoWithDocs(); const fake = fakeEnv(repo);
  const init = initMvp(repo);
  assert.equal(init.code, 0, init.stderr);
  let n = 0;
  for (const [doc, stage] of [["prd", "release"], ["release", "nfr"], ["nfr", "tech"], ["stack", "tech"], ["architecture", "backlog"]]) {
    assert.equal(accept(repo, doc).code, 0, doc);
    assert.equal(cp(repo, ["plan-state", "set-stage", "mvp", stage]).code, 0); n++;
  }
  write(join(repo, "context/planning/mvp/backlog-draft.md"), DRAFT);
  assert.equal(accept(repo, "backlog").code, 0);
  cp(repo, ["plan-state", "set-stage", "mvp", "freeze"]);
  const shown = cp(repo, ["plan-state", "show", "mvp"]).out;
  assert.deepEqual(shown.pending, []);

  const r = cp(repo, ["plan-state", "freeze", "mvp"], fake.env);
  assert.equal(r.code, 0, r.stderr + JSON.stringify(r.out));
  const st = state(repo);
  assert.equal(st.stage, "frozen");
  for (const d of ["prd", "release", "nfr", "stack", "architecture"]) assert.equal(st.documents[d].status, "accepted", d);
  assert.equal(st.backlog.published.length, 4);
  assert.deepEqual(st.backlog.published.map((p) => p.clientId), ["mvp-create-order", "mvp-list-orders", "mvp-cancel-order", "mvp-cancel-confirm"]);
  const tracker = fake.load();
  assert.equal(Object.keys(tracker.tickets).length, 4);
  assert.ok(Object.values(tracker.tickets).every((t) => t.status === "draft" && t.release === "mvp"));
  assert.deepEqual(Object.keys(tracker.epics).sort(), ["mvp/E-1", "mvp/E-2"]);
  assert.deepEqual(tracker.tickets["MVP-004"].meta.dependencies, ["MVP-003"]);
  assert.equal(freezeCommits(repo), 1);
  assert.equal(gitOut(repo, ["remote"]), "");
  assert.equal(gitOut(repo, ["status", "--porcelain"]), "");
  assert.equal(n, 5);
});

test("S04-AC-3: a freeze interrupted after k of n tickets publishes only the remaining n-k, and ends with exactly one commit", () => {
  const repo = repoWithDocs(); const fake = fakeEnv(repo);
  initMvp(repo); acceptAll(repo);
  const crashed = cp(repo, ["plan-state", "freeze", "mvp"], { ...fake.env, CP_CRASH_AT: "plan-freeze-after-2" });
  assert.equal(crashed.code, 99);
  assert.equal(state(repo).stage, "freeze");
  assert.equal(state(repo).backlog.published.length, 2);
  assert.equal(freezeCommits(repo), 0);
  assert.equal(fake.load().calls.filter((c) => c.op === "createTicket").length, 2);

  const r = cp(repo, ["plan-state", "freeze", "mvp"], fake.env);
  assert.equal(r.code, 0, r.stderr + JSON.stringify(r.out));
  assert.equal(r.out.created, 2);
  const creates = fake.load().calls.filter((c) => c.op === "createTicket").map((c) => c.args.title);
  assert.equal(creates.length, 4);
  assert.equal(new Set(creates).size, 4, "no ticket was published twice");
  assert.equal(Object.keys(fake.load().tickets).length, 4);
  assert.equal(state(repo).backlog.published.length, 4);
  assert.equal(freezeCommits(repo), 1);
  assert.equal(cp(repo, ["plan-state", "freeze", "mvp"], fake.env).out.already, true);
  assert.equal(freezeCommits(repo), 1);
});

test("S04-AC-3: a ticket written to the tracker whose answer was lost is found again by its client ID", () => {
  const repo = repoWithDocs(); const fake = fakeEnv(repo);
  initMvp(repo); acceptAll(repo);
  writeFileSync(fake.path, JSON.stringify({ partial: { createTicket: true } }));
  const lost = cp(repo, ["plan-state", "freeze", "mvp"], fake.env);
  assert.equal(lost.code, 10); assert.equal(lost.out.code, "tracker-unavailable");
  assert.equal(Object.keys(fake.load().tickets).length, 1);
  assert.equal(state(repo).backlog.published.length, 0);
  const s = fake.load(); s.partial = {}; writeFileSync(fake.path, JSON.stringify(s));
  const r = cp(repo, ["plan-state", "freeze", "mvp"], fake.env);
  assert.equal(r.code, 0, r.stderr + JSON.stringify(r.out));
  assert.equal(Object.keys(fake.load().tickets).length, 4, "the lost ticket was adopted, not duplicated");
  assert.equal(state(repo).backlog.published.length, 4);
  const events = rd(repo, "context/planning/mvp/events.jsonl").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(events.filter((e) => e.type === "TRACKER_WRITE_INTENDED" && e.op === "createTicket").length >= 5);
  assert.equal(freezeCommits(repo), 1);
});

test("S04-AC-5: a detailed vision is refused as a PRD; the detail is carried to the release scope and the short PRD passes", () => {
  const repo = repoWithDocs(); initMvp(repo);
  const detailed = rd(repo, "context/product/prd.md").replace("## Non-Goals\nBilling.", "## Non-Goals\nBilling.\n\n## Functional Requirements\n- Staff cancel an order with a reason\n\n## Access Control\nOnly managers refund.\n");
  write(join(repo, "context/product/prd.md"), detailed);
  const refused = accept(repo, "prd");
  assert.equal(refused.out.code, "doc-invalid");
  assert.ok(refused.out.reasons.filter((x) => x.includes("forbidden-heading")).length >= 2);
  // what cp-vision does: keep the PRD short, carry the detail to the release scope through the ledger
  write(join(repo, "context/product/prd.md"), rd(repo, "context/product/prd.md").replace(/\n## Functional Requirements[\s\S]*$/, "\n"));
  const q = cp(repo, ["plan-state", "question", "mvp", "--text", "Carry to the release scope: staff cancel an order with a reason; only managers refund", "--recommended", "Add to the release capabilities"]);
  assert.equal(q.out.id, "PQ-1");
  assert.equal(accept(repo, "prd").code, 0);
  assert.equal(cp(repo, ["plan-state", "show", "mvp"]).out.openQuestions.length, 1);
  // what cp-release does: take the detail into the capabilities and resolve the question
  write(join(repo, "context/product/releases/mvp.md"), rd(repo, "context/product/releases/mvp.md").replace("- cancel an order\n", "- cancel an order with a reason\n- only managers can refund a cancelled order\n"));
  assert.equal(cp(repo, ["plan-state", "answer", "mvp", "PQ-1", "--text", "Added to E-2"]).code, 0);
  assert.equal(accept(repo, "release").code, 0);
  assert.deepEqual(cp(repo, ["plan-state", "show", "mvp"]).out.openQuestions, []);
  const skill = readFileSync(join(SKILLS, "cp-vision/SKILL.md"), "utf8");
  assert.match(skill, /Carry to the release scope/);
});

const evidence = (skill, repo, file) => {
  const r = spawnSync(process.execPath, [join(SKILLS, skill, "scripts/evidence-check.mjs"), join(repo, file), "--root", repo], { encoding: "utf8" });
  return { code: r.status, out: JSON.parse(r.stdout.trim().split("\n").pop()) };
};

test("AS-v2-2: brownfield reverse documents cite evidence, are accepted, and release planning continues to the freeze", () => {
  const repo = repoWithDocs();
  write(join(repo, "package.json"), '{ "name": "desk" }\n'); write(join(repo, "src/app.ts"), "export {};\n"); write(join(repo, "README.md"), "# Order desk\n");
  const init = initMvp(repo, "brownfield");
  assert.equal(init.code, 0);

  const cur = (items) => `\n## Current State\n${items}\n`;
  const noPins = (t) => t.replace(/^prd_revision:.*\n/m, "").replace(/^release_revision:.*\n/m, "");
  write(join(repo, "context/tech/stack.md"), noPins(rd(repo, "context/tech/stack.md")) + cur("- TypeScript on Node (evidence: package.json)"));
  write(join(repo, "context/tech/architecture.md"), rd(repo, "context/tech/architecture.md") + cur("- One web app entry point (evidence: src/app.ts:1)\n- Orders tracked in tickets (evidence: linear:ENG-12)"));
  write(join(repo, "context/product/nfr.md"), rd(repo, "context/product/nfr.md") + cur("- Local checks run before merge (evidence: package.json)"));
  write(join(repo, "context/product/prd.md"), rd(repo, "context/product/prd.md") + cur("- Staff handle orders by email today (evidence: README.md)"));

  // the reverse skills' self-check: a statement without evidence is refused
  write(join(repo, "bad.md"), "# X\n\n## Current State\n- Uses Postgres\n");
  assert.equal(evidence("cp-architecture", repo, "bad.md").code, 1);
  for (const [skill, file] of [["cp-tech-stack-selector", "context/tech/stack.md"], ["cp-architecture", "context/tech/architecture.md"], ["cp-nfr", "context/product/nfr.md"], ["cp-vision", "context/product/prd.md"]]) {
    const e = evidence(skill, repo, file);
    assert.equal(e.code, 0, `${skill}: ${JSON.stringify(e.out)}`);
  }
  // an inferred statement the user disputes is a question; the reverse documents are accepted one by one
  const q = cp(repo, ["plan-state", "question", "mvp", "--text", "Is the email flow still used?", "--recommended", "Yes, keep it in scope"]);
  assert.equal(q.code, 0);
  cp(repo, ["plan-state", "answer", "mvp", "PQ-1", "--text", "Yes"]);
  for (const d of ["stack", "architecture", "nfr", "prd"]) assert.equal(accept(repo, d).code, 0, d);
  // then the release continues as normal
  assert.equal(accept(repo, "release").code, 0);
  write(join(repo, "context/planning/mvp/backlog-draft.md"), DRAFT);
  assert.equal(accept(repo, "backlog").code, 0);
  const r = cp(repo, ["plan-state", "freeze", "mvp"]);
  assert.equal(r.code, 0, r.stderr + JSON.stringify(r.out));
  assert.equal(state(repo).context, "brownfield");
  assert.equal(freezeCommits(repo), 1);
  assert.ok(existsSync(join(repo, "context/backlog/mvp/MVP-004.md")));
});

test("a later release reuses the accepted documents: unchanged ones need no new acceptance, and the new release freezes on its own", () => {
  const repo = repoWithDocs();
  initMvp(repo); acceptAll(repo);
  assert.equal(cp(repo, ["plan-state", "freeze", "mvp"]).code, 0);
  const r2 = cp(repo, ["plan-state", "init", "r2", "--kind", "release", "--context", "greenfield"]);
  assert.equal(r2.code, 0);
  write(join(repo, "context/product/releases/r2.md"), rd(repo, "context/product/releases/mvp.md").replace("release: mvp", "release: r2").replace("kind: mvp", "kind: release").replace("by_change: \"planning:mvp\"", "by_change: \"planning:r2\"").replace("# Order desk MVP", "# Order desk release 2"));
  // "unchanged": accepting the vision as it is records it for this release without a new version
  const same = accept(repo, "prd", "r2");
  assert.equal(same.out.changed, false); assert.equal(same.out.version, 1);
  assert.equal(accept(repo, "release", "r2").code, 0);
  write(join(repo, "context/planning/r2/backlog-draft.md"), DRAFT.replace(/mvp-/g, "r2-"));
  assert.equal(accept(repo, "backlog", "r2").code, 0);
  const fz = cp(repo, ["plan-state", "freeze", "r2"]);
  assert.equal(fz.code, 0, fz.stderr + JSON.stringify(fz.out));
  assert.deepEqual(fz.out.published.map((p) => p.ref), ["files:R2-001", "files:R2-002", "files:R2-003", "files:R2-004"]);
  assert.equal(freezeCommits(repo, "r2"), 1); assert.equal(freezeCommits(repo, "mvp"), 1);
  // a vision revised after the mvp freeze must be accepted again before another freeze would pass
  write(join(repo, "context/product/prd.md"), rd(repo, "context/product/prd.md").replace("Support staff.", "Support staff and managers."));
  assert.equal(cp(repo, ["plan-state", "show", "mvp"]).out.changedSinceAccepted[0], "prd");
});
