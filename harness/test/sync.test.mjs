// cp sync: the runner merges the base branch into an open pull request (issue #2).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  makeFixture, cp, run, events, fake, wt, head, ok, ID, treeOf, hashOf, queueChecks,
  skillImplement, skillImplReview, ciGreen, toPrChecks, toImplementing,
} from "./helpers.mjs";

const sh = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const withFixture = (fn) => async () => { const fx = makeFixture(); try { await fn(fx); } finally { fx.cleanup(); } };
const SRC = "src/orders/cancel.js";

/** A run at pr-checks whose P1 changed cancel.js. */
function atPrChecks(fx, files = { [SRC]: "export const cancel = () => 'ours';\n" }) {
  toImplementing(fx);
  for (const step of ["P1", "P2"]) {
    ok(cp(fx, ["start", ID, "implement", step]));
    skillImplement(fx, step, step === "P1" ? { files } : {});
    ok(cp(fx, ["gate", ID, "implement"]));
  }
  ok(cp(fx, ["verify", ID]));
  ok(cp(fx, ["publish", ID]));
}
/** Another pull request is merged: a commit on main. A null value deletes the file. */
function mergeOnMain(fx, files) {
  for (const [p, t] of Object.entries(files)) {
    const abs = join(fx.repo, p);
    if (t === null) rmSync(abs); else { mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, t); }
    sh(fx.repo, ["add", "-A", "--", p]);
  }
  sh(fx.repo, ["commit", "-q", "-m", "another change"]);
  return sh(fx.repo, ["rev-parse", "HEAD"]);
}
function toReady(fx, attempt) {
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ci", ID]));
  ok(cp(fx, ["start", ID, "impl-review"]));
  skillImplReview(fx, { attempt });
  ok(cp(fx, ["gate", ID, "impl-review"]));
  ok(cp(fx, ["qa", ID, "--manual", "--ac", "AC-2", "--result", "pass"]));
  assert.equal(cp(fx, ["ready", ID]).out.code, "ci-pending-final");
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ready", ID]));
  assert.equal(run(fx).stage, "ready-for-human-approval");
}
const parents = (fx, rev = "HEAD") => sh(wt(fx), ["log", "-1", "--format=%P", rev]).split(" ");

test("a clean base merge goes to the full check and the PR reaches readiness on the merged code", withFixture((fx) => {
  atPrChecks(fx);
  const before = run(fx).pr.headSha;
  const tip = mergeOnMain(fx, { "src/billing/total.js": "export const total = 1;\n" });
  const dry = ok(cp(fx, ["sync", ID, "--dry-run"]));
  assert.match(dry.out.reasons.join(" "), /merges cleanly/);
  assert.equal(head(fx), before, "a dry run changes nothing");
  assert.ok(!events(fx).some((e) => e.type === "BASE_SYNCED"));

  const r = ok(cp(fx, ["sync", ID]));
  assert.equal(r.out.code, "base-synced");
  assert.deepEqual(parents(fx), [before, tip]);
  assert.equal(run(fx).stage, "verifying");
  assert.equal(run(fx).repository.syncedBaseSha, tip);
  assert.equal(run(fx).repair, null, "no repair and no budget");
  assert.equal(run(fx).budgets.repairTotal.used, 0);
  assert.ok(existsSync(join(wt(fx), "src/billing/total.js")), "a file outside the plan scope arrives with the merge");
  ok(cp(fx, ["verify", ID]));
  ok(cp(fx, ["publish", ID]));
  toReady(fx, 1);
  assert.equal(ok(cp(fx, ["sync", ID])).out.code, "up-to-date");
  assert.equal(run(fx).stage, "ready-for-human-approval", "nothing to merge leaves a ready PR alone");
}));

test("a conflict is committed with its markers and the repair step has to resolve every one", withFixture((fx) => {
  atPrChecks(fx);
  const tip = mergeOnMain(fx, { [SRC]: "export const cancel = () => 'theirs';\n", "src/billing/total.js": "export const total = 1;\n" });
  assert.match(ok(cp(fx, ["sync", ID, "--dry-run"])).out.reasons.join(" "), /conflicts in src\/orders\/cancel\.js/);
  const r = cp(fx, ["sync", ID]);
  assert.equal(r.code, 11, JSON.stringify(r.out));
  assert.equal(run(fx).stage, "implementing");
  assert.match(run(fx).repair.reason, /^base-sync: merging main .* conflicts in src\/orders\/cancel\.js/);
  const ev = JSON.parse(readFileSync(join(fx.dir, run(fx).repair.evidence[0]), "utf8"));
  assert.deepEqual([ev.baseHead, ev.conflicts], [tip, [SRC]]);
  assert.match(readFileSync(join(wt(fx), SRC), "utf8"), /^<{7} /m);

  ok(cp(fx, ["start", ID, "implement"]));
  skillImplement(fx, "R1", { files: {}, changedFiles: [] });
  const left = cp(fx, ["gate", ID, "implement"]);
  assert.equal(left.code, 11);
  assert.equal(left.out.code, "conflict-markers");
  assert.equal(run(fx).stage, "implementing");

  ok(cp(fx, ["start", ID, "implement"]));
  skillImplement(fx, "R1", { attempt: 2, files: { [SRC]: "export const cancel = () => 'both';\n" } });
  ok(cp(fx, ["gate", ID, "implement"]));
  const cpr = JSON.parse(readFileSync(join(fx.dir, "evidence/checkpoints/R1.json"), "utf8"));
  assert.deepEqual(cpr.changedFiles, [SRC], "only the resolution is the repair's, not the merged files");
  ok(cp(fx, ["verify", ID]));
  ok(cp(fx, ["publish", ID]));
  toReady(fx, 1);
}));

test("cp verify refuses markers that are left when the repair was closed another way", withFixture((fx) => {
  atPrChecks(fx);
  mergeOnMain(fx, { [SRC]: "export const cancel = () => 'theirs';\n" });
  cp(fx, ["sync", ID]);
  const s = run(fx);
  writeFileSync(join(fx.dir, "run.json"), JSON.stringify({ ...s, repair: null, stage: "verifying", currentStep: null }, null, 2));
  const r = cp(fx, ["verify", ID]);
  assert.equal(r.code, 11, JSON.stringify(r.out));
  assert.match(run(fx).repair.reason, /conflict markers .* src\/orders\/cancel\.js/);
}));

test("text that only looks like a conflict marker is not one", withFixture((fx) => {
  atPrChecks(fx);
  mergeOnMain(fx, { [SRC]: "export const cancel = () => 'theirs';\n" });
  cp(fx, ["sync", ID]);
  ok(cp(fx, ["start", ID, "implement"]));
  skillImplement(fx, "R1", { files: { [SRC]: "export const sample = `\n<<<<<<< HEAD\n>>>>>>> main\n`;\n" } });
  ok(cp(fx, ["gate", ID, "implement"]));
}));

test("a file deleted on the base and changed here conflicts without markers and can be resolved either way", withFixture((fx) => {
  atPrChecks(fx);
  mergeOnMain(fx, { [SRC]: null });
  assert.equal(cp(fx, ["sync", ID]).code, 11);
  assert.match(run(fx).repair.reason, /modify\/delete/);
  ok(cp(fx, ["start", ID, "implement"]));
  rmSync(join(wt(fx), SRC));
  skillImplement(fx, "R1", { files: {}, changedFiles: [SRC] });
  ok(cp(fx, ["gate", ID, "implement"]));
  ok(cp(fx, ["verify", ID]));
}));

test("a ready PR goes back to a draft, and its evidence has to be taken again", withFixture((fx) => {
  atPrChecks(fx);
  toReady(fx, 1);
  const tree = treeOf(fx, "HEAD");
  mergeOnMain(fx, { "src/billing/total.js": "export const total = 1;\n" });
  ok(cp(fx, ["sync", ID]));
  assert.equal(fake(fx).prs[0].isDraft, true);
  assert.equal(run(fx).stage, "verifying");
  assert.notEqual(treeOf(fx, "HEAD"), tree);
  ok(cp(fx, ["verify", ID]));
  ok(cp(fx, ["publish", ID]));
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ci", ID]));
  const early = cp(fx, ["ready", ID]);
  assert.equal(early.out.code, "evidence-missing");
  assert.match(early.out.reasons.join(" "), /implementation review.*AC-2|AC-2.*implementation review/);
}));

test("a merged PR, a moved worktree, a dirty worktree and a run without a PR are refused, and nothing changes", withFixture((fx) => {
  atPrChecks(fx);
  mergeOnMain(fx, { "src/billing/total.js": "export const total = 1;\n" });
  const before = head(fx);
  writeFileSync(join(wt(fx), "stray.txt"), "x");
  assert.equal(cp(fx, ["sync", ID]).out.code, "worktree-dirty");
  sh(wt(fx), ["add", "-A"]);
  sh(wt(fx), ["commit", "-q", "-m", "by hand"]);
  assert.equal(cp(fx, ["sync", ID]).out.code, "worktree-moved");
  sh(wt(fx), ["reset", "-q", "--hard", before]);
  toReady(fx, 1);
  const s = fake(fx); s.prs[0].state = "merged";
  writeFileSync(fx.fake, JSON.stringify(s));
  assert.equal(cp(fx, ["sync", ID]).out.code, "pr-merged");
  assert.equal(run(fx).stage, "ready-for-human-approval");
  assert.ok(!events(fx).some((e) => e.type === "BASE_SYNCED"));
}));

test("a conflict in a protected path is refused before anything changes", withFixture((fx) => {
  toPrChecks(fx);
  // The branch holds a protected file only when it was committed outside a step; the fixture makes the published head that commit.
  writeFileSync(join(wt(fx), "CODEOWNERS"), "* @ours\n");
  sh(wt(fx), ["commit", "-qam", "owners"]);
  const s = run(fx);
  writeFileSync(join(fx.dir, "run.json"), JSON.stringify({ ...s, pr: { ...s.pr, headSha: head(fx) } }, null, 2));
  mergeOnMain(fx, { CODEOWNERS: "* @theirs\n" });
  const before = head(fx);
  const r = cp(fx, ["sync", ID]);
  assert.equal(r.out.code, "base-conflict-protected", JSON.stringify(r.out));
  assert.equal(head(fx), before);
  assert.equal(run(fx).stage, "pr-checks");
}));

test("a crash after the merge commit is adopted, and a crash while drafting is resumed without a second markDraft", withFixture((fx) => {
  atPrChecks(fx);
  toReady(fx, 1);
  mergeOnMain(fx, { [SRC]: "export const cancel = () => 'theirs';\n" });
  assert.equal(cp(fx, ["sync", ID], { CP_CRASH_AT: "fake-after-markDraft" }).code, 99);
  assert.equal(cp(fx, ["resume", ID], { CP_CRASH_AT: "sync-after-merge" }).code, 99);
  assert.equal(fake(fx).calls.filter((c) => c.op === "markDraft").length, 1);
  const merged = head(fx);
  assert.equal(run(fx).stage, "pr-checks");
  assert.equal(cp(fx, ["sync", ID]).code, 11);
  assert.equal(head(fx), merged, "the same merge commit is used");
  assert.equal(events(fx).filter((e) => e.type === "BASE_SYNCED").length, 1);
  assert.match(run(fx).repair.reason, /cancel\.js/);
}));

test("a pinned document that comes in with the merge has its pin re-taken by cp verify", withFixture((fx) => {
  atPrChecks(fx);
  const REL = "context/product/releases/mvp.md";
  const old = run(fx).pins.docs[REL];
  mergeOnMain(fx, { [REL]: `${readFileSync(join(fx.repo, REL), "utf8")}\nClarified.\n` });
  ok(cp(fx, ["sync", ID]));
  ok(cp(fx, ["verify", ID]));
  assert.notEqual(run(fx).pins.docs[REL], old);
  assert.equal(run(fx).pins.docs[REL], hashOf(fx, REL));
  ok(cp(fx, ["publish", ID]));
  toReady(fx, 1);
}));

test("docs-drifted with a conflict opens a repair that can resolve it", withFixture((fx) => {
  atPrChecks(fx);
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ci", ID]));
  const REL = "context/product/releases/mvp.md";
  mergeOnMain(fx, { [REL]: `${readFileSync(join(fx.repo, REL), "utf8")}\nClarified.\n`, [SRC]: "export const cancel = () => 'theirs';\n" });
  assert.equal(cp(fx, ["ready", ID]).code, 11);
  assert.match(run(fx).repair.reason, /^docs-drifted: .*conflicts in src\/orders\/cancel\.js/);
  ok(cp(fx, ["start", ID, "implement"]));
  skillImplement(fx, "R1", { files: { [SRC]: "export const cancel = () => 'both';\n" } });
  ok(cp(fx, ["gate", ID, "implement"]));
  ok(cp(fx, ["verify", ID]));
  assert.equal(run(fx).pins.docs[REL], hashOf(fx, REL));
}));

test("a full check that fails on the merged code opens an ordinary check repair", withFixture((fx) => {
  atPrChecks(fx);
  mergeOnMain(fx, { "src/billing/total.js": "export const total = 1;\n" });
  ok(cp(fx, ["sync", ID]));
  queueChecks(fx, [1]);
  assert.equal(cp(fx, ["verify", ID]).code, 11);
  assert.match(run(fx).repair.reason, /full_check failed/);
}));
