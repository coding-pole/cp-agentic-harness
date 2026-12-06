// Budgets count consecutive failures (streaks) with a per-plan backstop (Shared Contracts §6.1; AS-30, AS-31).
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { makeFixture, cp, run, events, ok, ID, toPrChecks, skillImplement, skillImplReview, ciGreen } from "./helpers.mjs";

function withFixture(fn) {
  return async () => {
    const fx = makeFixture();
    try { await fn(fx); } finally { fx.cleanup(); }
  };
}
const ACS = { "AC-1": "automated", "AC-2": "manual" };

/** Run the open repair step R<n> through implement, verify and publish on the same PR. */
function repairCycle(fx) {
  const step = run(fx).repair.step;
  ok(cp(fx, ["start", ID, "implement"]));
  skillImplement(fx, step, { files: { "src/orders/fix.js": `// ${step}\n` } });
  ok(cp(fx, ["gate", ID, "implement"]));
  ok(cp(fx, ["verify", ID]));
  ok(cp(fx, ["publish", ID]));
}
const qa = (fx, result) => cp(fx, ["qa", ID, "--manual", "--ac", "AC-2", "--result", result, "--by", "Pat"]);
const used = (fx) => Object.fromEntries(Object.entries(run(fx).budgets).map(([k, v]) => [k, v.used]));

test("AS-30: a passing gate resets its streak; a later QA fail and a later CI fail each still get a repair", withFixture((fx) => {
  toPrChecks(fx, { acs: ACS });
  ok(cp(fx, ["start", ID, "impl-review"]));
  skillImplReview(fx, { blocking: true });
  assert.equal(cp(fx, ["gate", ID, "impl-review"]).code, 11);
  assert.deepEqual(used(fx), { checkRepairs: 0, reviewRepairs: 1, qaRepairs: 0, repairTotal: 1 });
  repairCycle(fx);
  ok(cp(fx, ["start", ID, "impl-review"]));
  skillImplReview(fx, { attempt: 2 });
  ok(cp(fx, ["gate", ID, "impl-review"]));
  assert.deepEqual(used(fx), { checkRepairs: 0, reviewRepairs: 0, qaRepairs: 0, repairTotal: 1 });
  const reset = events(fx).filter((e) => e.type === "BUDGET_STREAK_RESET");
  assert.deepEqual(reset.map((e) => [e.counter, e.gate]), [["reviewRepairs", "impl-review"]], "recorded only when used was above 0");

  assert.equal(qa(fx, "fail").out.code, "qa-repair");
  assert.deepEqual(used(fx), { checkRepairs: 0, reviewRepairs: 0, qaRepairs: 1, repairTotal: 2 });
  repairCycle(fx);
  ciGreen(fx, run(fx).pr.headSha, "check", "failure");
  assert.equal(cp(fx, ["ci", ID]).out.code, "check-repair");
  assert.deepEqual(used(fx), { checkRepairs: 1, reviewRepairs: 0, qaRepairs: 1, repairTotal: 3 });
}));

test("AS-31: the total cap blocks after 8 alternating repairs; override with repairTotal works", withFixture((fx) => {
  toPrChecks(fx, { acs: ACS });
  for (let i = 0; i < 4; i++) {
    assert.equal(qa(fx, "fail").out.code, "qa-repair", `qa fail ${i}`);
    repairCycle(fx);
    ok(qa(fx, "pass"));
    assert.equal(run(fx).budgets.qaRepairs.used, 0, "QA pass resets the streak");
    ciGreen(fx, run(fx).pr.headSha, "check", "failure");
    assert.equal(cp(fx, ["ci", ID]).out.code, "check-repair", `ci fail ${i}`);
    repairCycle(fx);
    ciGreen(fx, run(fx).pr.headSha);
    ok(cp(fx, ["ci", ID]));
    assert.equal(run(fx).budgets.checkRepairs.used, 0, "green CI resets the streak");
  }
  assert.equal(run(fx).budgets.repairTotal.used, 8);
  const r = qa(fx, "fail");
  assert.equal(r.out.code, "budget-exhausted");
  assert.equal(run(fx).blocker.facts[0].counter, "repairTotal");
  assert.equal(cp(fx, ["approve", ID, "budget-override", "--counter", "qaRepairs", "--increment", "1", "--approver", "Pat"]).out.code, "wrong-counter");
  assert.equal(cp(fx, ["approve", ID, "budget-override", "--counter", "repairTotal", "--increment", "1", "--approver", "Pat"]).out.code, "qa-repair");
  assert.deepEqual(run(fx).budgets.repairTotal, { used: 9, max: 9 });
}));

test("a run.json without repairTotal is treated as fresh", withFixture((fx) => {
  toPrChecks(fx, { acs: ACS });
  const r = run(fx);
  delete r.budgets.repairTotal;
  writeFileSync(`${fx.dir}/run.json`, JSON.stringify(r, null, 2));
  assert.equal(qa(fx, "fail").out.code, "qa-repair");
  assert.deepEqual(run(fx).budgets.repairTotal, { used: 1, max: 8 });
}));
