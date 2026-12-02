// Queue regression: a ready PR stays open while a later ticket parks on, then resumes from, a human decision.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import {
  makeFixture, cp, run, fake, setFake, toPrChecks, skillImplReview, ciGreen, ok,
  ID, skillTicket, writeLedger,
} from "./helpers.mjs";

const SECOND = "refund-order";
const candidateScript = fileURLToPath(new URL("../../skills/cp-queue/scripts/candidates.mjs", import.meta.url));

function readQueue(fx) {
  return JSON.parse(execFileSync(process.execPath, [
    candidateScript, "--root", fx.repo, "--list", join(fx.base, "queue.json"),
  ], { encoding: "utf8" }));
}

test("queue: final-head CI readies the first PR; a second ticket parks and resumes on its current decision key", () => {
  const fx = makeFixture();
  const firstDir = fx.dir;
  try {
    // Finish the first ticket through final-head CI and readiness. It remains open for its human review.
    toPrChecks(fx);
    const reviewedHead = run(fx).pr.headSha;
    assert.equal(cp(fx, ["ci", ID]).code, 10);
    ciGreen(fx, reviewedHead);
    ok(cp(fx, ["ci", ID]));
    ok(cp(fx, ["start", ID, "impl-review"]));
    skillImplReview(fx);
    ok(cp(fx, ["gate", ID, "impl-review"]));
    ok(cp(fx, ["qa", ID, "--manual", "--ac", "AC-2", "--result", "pass", "--by", "Pat"]));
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

    mkdirSync(join(fx.repo, ".cp", "harness"));
    symlinkSync(fileURLToPath(new URL("../lib", import.meta.url)), join(fx.repo, ".cp", "harness", "lib"), "dir");
    writeFileSync(join(fx.base, "queue.json"), JSON.stringify({ schemaVersion: 1, candidates: [
      { kind: "ticket", ref: "LIN-123" },
      { kind: "ticket", ref: "LIN-999" },
      { kind: "ticket", ref: "LIN-1000", dependencies: [{ kind: "ticket", ref: "LIN-123" }] },
    ] }));
    const queue = readQueue(fx);
    assert.deepEqual(queue.readyRuns.map(({ id }) => id), [ID]);
    assert.deepEqual(queue.candidates.map(({ state }) => state), ["deduplicated", "ready", "parked"]);

    // Start a distinct run in the same fixture repository and fake remote.
    const secondDir = join(fx.repo, "context", "changes", SECOND);
    ok(cp(fx, ["new", SECOND, "--source", "ticket:LIN-999", "--title", "Refund an order"]));
    ok(cp(fx, ["gate", SECOND, "baseline"]));
    ok(cp(fx, ["start", SECOND, "ticket"]));
    fx.dir = secondDir;
    skillTicket(fx);

    // The shared skill helper writes its standard ID; adapt only this run's generated fixture artifacts.
    const ticketPath = join(secondDir, "requirements", "ticket.md");
    writeFileSync(ticketPath, readFileSync(ticketPath, "utf8")
      .replace(`change_id: ${ID}`, `change_id: ${SECOND}`)
      .replace('source_ref: "LIN-123"', 'source_ref: "LIN-999"'));
    const handoffPath = join(secondDir, "handoffs", "ticket-a1.json");
    const ticketHandoff = JSON.parse(readFileSync(handoffPath, "utf8"));
    ticketHandoff.changeId = SECOND;
    ticketHandoff.status = "needs-input";
    ticketHandoff.questions = ["Q-1"];
    writeFileSync(handoffPath, JSON.stringify(ticketHandoff, null, 2));
    writeLedger(fx, [{ id: "Q-1", text: "Can a partially refunded order be refunded again?", recommendedAnswer: "No" }]);
    const ledgerPath = join(secondDir, "discovery", "questions.json");
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
    ledger.changeId = SECOND;
    writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));

    assert.equal(cp(fx, ["gate", SECOND, "ticket"]).code, 10, "the second ticket parks on its blocker");
    assert.equal(JSON.parse(readFileSync(join(secondDir, "run.json"), "utf8")).blocker.code, "question-open");
    assert.equal(readQueue(fx).candidates[1].state, "parked");
    const decision = ok(cp(fx, ["decision", SECOND])).out.decision;
    assert.equal(decision.kind, "answer");
    assert.equal(decision.question.id, "Q-1");
    assert.match(decision.key, /^[0-9a-f]{16}$/);
    ok(cp(fx, ["decide", SECOND, "--key", decision.key, "--response", "answer", "--by", "Pat", "--text", "No"]));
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
    assert.deepEqual(afterMerge.candidates.map(({ state }) => state), ["archived", "deduplicated", "ready"]);
  } finally {
    fx.cleanup();
  }
});
