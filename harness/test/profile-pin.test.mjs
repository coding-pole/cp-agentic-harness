// A run ignores a change of `parallel` in the repository profile; every other change is still profile-drift (issue #4).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { makeFixture, cp, run, ok, ID, toPrChecks, toImplementing, implementAll, skillImplReview, ciGreen } from "./helpers.mjs";

const withFixture = (fn) => async () => { const fx = makeFixture(); try { await fn(fx); } finally { fx.cleanup(); } };
const path = (fx) => join(fx.repo, ".cp/repository-profile.yaml");
const edit = (fx, f) => writeFileSync(path(fx), f(readFileSync(path(fx), "utf8")));

test("the limit is raised while a run is open: the run goes on to readiness with its evidence", withFixture((fx) => {
  toPrChecks(fx);
  const pin = run(fx).repository.profileHash;
  edit(fx, (t) => `# two runs at once from now on\n${t}\nparallel: { max_active_runs: 2 }\n`);
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ci", ID]));
  ok(cp(fx, ["start", ID, "impl-review"]));
  skillImplReview(fx);
  ok(cp(fx, ["gate", ID, "impl-review"]));
  ok(cp(fx, ["qa", ID, "--manual", "--ac", "AC-2", "--result", "pass"]));
  assert.equal(cp(fx, ["ready", ID]).out.code, "ci-pending-final");
  ciGreen(fx, run(fx).pr.headSha);
  ok(cp(fx, ["ready", ID]));
  assert.equal(run(fx).repository.profileHash, pin, "the pin does not move");
}));

test("any other change is still drift, alone or together with the limit", withFixture((fx) => {
  toImplementing(fx);
  implementAll(fx);
  const original = readFileSync(path(fx), "utf8");
  for (const f of [
    (t) => t.replace(/protected_paths: \[/, 'protected_paths: ["extra/**", '),
    (t) => t.replace("scripts/check.mjs", "scripts/other.mjs"),
    (t) => `${t.replace("scripts/check.mjs", "scripts/other.mjs")}\nparallel: { max_active_runs: 2 }\n`,
  ]) {
    assert.notEqual(f(original), original, "the edit changes the fixture");
    writeFileSync(path(fx), f(original));
    assert.equal(cp(fx, ["verify", ID]).out.code, "profile-drift");
  }
  writeFileSync(path(fx), original);
  ok(cp(fx, ["verify", ID]));
}));

test("without the pinned text at the base commit only the exact profile matches", withFixture((fx) => {
  // The pinned profile differs from the committed one, so the base commit cannot prove what was pinned.
  edit(fx, (t) => `${t}# local\n`);
  toImplementing(fx);
  implementAll(fx);
  edit(fx, (t) => `${t}parallel: { max_active_runs: 2 }\n`);
  assert.equal(cp(fx, ["verify", ID]).out.code, "profile-drift");
  assert.ok(execFileSync("git", ["show", `${run(fx).repository.baseSha}:.cp/repository-profile.yaml`], { cwd: fx.repo, encoding: "utf8" }).length);
}));
