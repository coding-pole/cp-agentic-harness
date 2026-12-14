// Queue regression: a ready PR stays open while a later ticket parks on, then resumes from, a human decision.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import {
  makeFixture, cp, run, fake, setFake, toPrChecks, skillImplReview, ciGreen, ok,
  ID, readyTicket, newRun, writeLedger, CP,
} from "./helpers.mjs";

const SECOND = "refund-order";
const candidateScript = fileURLToPath(new URL("../../skills/cp-queue/scripts/candidates.mjs", import.meta.url));

function readQueue(fx) {
  return JSON.parse(execFileSync(process.execPath, [candidateScript, "--root", fx.repo, "--cp", CP], { encoding: "utf8", env: { ...process.env, CP_ADAPTER: "fake", CP_FAKE_STATE: fx.fake } }));
}

test("queue: final-head CI readies the first PR; a second ticket parks and resumes on its current decision key", () => {
  const fx = makeFixture();
  const firstDir = fx.dir;
  try {
    // Finish the first ticket through final-head CI and readiness. It remains open for its human review.
    toPrChecks(fx);
    const FIRST_REF = fx.ticket;
    const reviewedHead = run(fx).pr.headSha;
    assert.equal(cp(fx, ["ci", ID]).code, 10);
    ciGreen(fx, reviewedHead);
    ok(cp(fx, ["ci", ID]));
    ok(cp(fx, ["start", ID, "impl-review"]));
    skillImplReview(fx);
    ok(cp(fx, ["gate", ID, "impl-review"]));
    ok(cp(fx, ["qa", ID, "--manual", "--ac", "AC-2", "--result", "pass"]));
    assert.equal(cp(fx, ["ready", ID]).out.code, "ci-pending-final");
    const finalHead = run(fx).pr.headSha;
    assert.notEqual(finalHead, reviewedHead);
    assert.equal(cp(fx, ["ready", ID]).out.code, "ci-pending-final");
    ciGreen(fx, finalHead);
    ok(cp(fx, ["ready", ID]));
    assert.equal(run(fx).stage, "ready-for-human-approval");
    assert.equal(fake(fx).prs.length, 1);
    assert.equal(fake(fx).prs[0].isDraft, false);
    assert.ok(!fake(fx).calls.some((c) => c.op === "merge"));

    const SECOND_REF = readyTicket(fx, { title: "Refund an order" });
    mkdirSync(join(fx.repo, ".cp", "harness"));
    symlinkSync(fileURLToPath(new URL("../lib", import.meta.url)), join(fx.repo, ".cp", "harness", "lib"), "dir");
    const queue = readQueue(fx);
    assert.deepEqual(queue.readyRuns.map(({ id }) => id), [ID]);
    assert.notEqual(FIRST_REF, SECOND_REF);
    // The first ticket is in review (not ready any more); the second is eligible, and a run waiting for review holds no slot.
    assert.deepEqual(queue.candidates.map(({ ref, state }) => [ref, state]), [[SECOND_REF, "eligible"]]);
    assert.deepEqual(queue.proposed, [SECOND_REF]);

    // Start a distinct run in the same fixture repository and fake remote.
    const secondDir = join(fx.repo, "context", "changes", SECOND);
    ok(cp(fx, ["new", "--ticket", SECOND_REF, "--id", SECOND]));
    fx.dir = secondDir;

    writeLedger(fx, [{ id: "Q-1", text: "Can a partially refunded order be refunded again?", recommendedAnswer: "No" }]);
    const ledgerPath = join(secondDir, "questions.json");
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
    ledger.changeId = SECOND;
    writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));

    assert.equal(cp(fx, ["gate", SECOND, "intake"]).code, 10, "the second ticket parks on its blocker");
    assert.equal(JSON.parse(readFileSync(join(secondDir, "run.json"), "utf8")).blocker.code, "question-open");
    assert.deepEqual(readQueue(fx).candidates.map(({ state }) => state), ["active"], "the parked run keeps its ticket out of the proposals");
    const decision = ok(cp(fx, ["decision", SECOND])).out.decision;
    assert.equal(decision.kind, "answer");
    assert.equal(decision.question.id, "Q-1");
    assert.match(decision.key, /^[0-9a-f]{16}$/);
    ok(cp(fx, ["decide", SECOND, "--key", decision.key, "--response", "answer", "--text", "No"]));
    assert.equal(JSON.parse(readFileSync(join(secondDir, "run.json"), "utf8")).status, "active", "the current decision resumes the parked run");
    assert.equal(JSON.parse(readFileSync(join(secondDir, "run.json"), "utf8")).blocker, null);

    // The first PR is still awaiting a human review; the second run did not replace or merge it.
    fx.dir = firstDir;
    assert.equal(run(fx).stage, "ready-for-human-approval");
    assert.equal(fake(fx).prs.length, 1);
    assert.ok(!fake(fx).calls.some((c) => c.op === "merge"));

    // Only the simulated human merge and the runner's verified close unlock the dependent.
    setFake(fx, { prs: fake(fx).prs.map((pr) => ({ ...pr, state: "merged" })), fetchRef: `refs/heads/cp/${ID}` });
    ok(cp(fx, ["close", ID]));
    const afterMerge = readQueue(fx);
    assert.deepEqual(afterMerge.readyRuns, []);
    // The files tracker now derives done for a merged run (its closed archive), so the ticket is no longer listed as ready at all.
    assert.deepEqual(afterMerge.candidates.map(({ ref, state }) => [ref, state]), [[SECOND_REF, "active"]], "a merged ticket is not offered again");
    assert.deepEqual(afterMerge.proposed, []);
  } finally {
    fx.cleanup();
  }
});
