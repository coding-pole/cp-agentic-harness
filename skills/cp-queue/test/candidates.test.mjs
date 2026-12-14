// cp-queue candidate discovery (S08-AC-6): built on `cp ticket list --status ready`, with dependency closure and the selection of an
// independent set. The policy is tested as pure data; one test drives the script against a real backlog.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { evaluate } from "../scripts/candidates.mjs";
import { makeFixture, readyTicket, draftTicket, cpRaw, cp, ok, CP } from "../../../harness/test/helpers.mjs";
import { commonDir } from "../../../harness/lib/git.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "..", "scripts", "candidates.mjs");

const T = (n) => ({ ref: `files:MVP-00${n}`, key: `MVP-00${n}`, title: `Ticket ${n}`, release: "mvp", epic: "E-1" });
const world = (deps, statuses = {}) => (ref) => ({ status: statuses[ref] ?? "ready", dependencies: deps[ref] ?? [] });

test("independent ready tickets are all proposed, in backlog order, up to the free slots", () => {
  const tickets = [T(1), T(2), T(3)];
  const r = evaluate({ tickets, info: world({}), runs: [], max: 2 });
  assert.deepEqual(r.proposed, ["files:MVP-001", "files:MVP-002"]);
  assert.deepEqual(r.parallel, { maxActiveRuns: 2, activeRuns: 0, freeSlots: 2 });
  assert.deepEqual(r.candidates.map((c) => c.state), ["eligible", "eligible", "eligible"]);
});

test("the active runs of the project take slots; a run waiting for review does not", () => {
  const runs = [
    { id: "a", ref: "files:MVP-009", stage: "implementing", status: "active" },
    { id: "b", ref: "files:MVP-008", stage: "ready-for-human-approval", status: "done" },
    { id: "c", ref: "files:MVP-007", stage: "closed", status: "closed" },
  ];
  const r = evaluate({ tickets: [T(1), T(2), T(3)], info: world({}), runs, max: 3 });
  assert.equal(r.parallel.activeRuns, 1);
  assert.equal(r.parallel.freeSlots, 2);
  assert.deepEqual(r.proposed, ["files:MVP-001", "files:MVP-002"]);
  assert.deepEqual(evaluate({ tickets: [T(1)], info: world({}), runs, max: 1 }).proposed, [], "no free slot, nothing proposed");
});

test("dependency closure: a ticket behind an undone dependency is blocked, also through a chain", () => {
  const deps = { "files:MVP-002": ["files:MVP-001"], "files:MVP-003": ["files:MVP-002"] };
  const r = evaluate({ tickets: [T(1), T(2), T(3)], info: world(deps), runs: [], max: 3 });
  assert.deepEqual(r.candidates.map((c) => c.state), ["eligible", "blocked", "blocked"]);
  assert.deepEqual(r.proposed, ["files:MVP-001"], "only the independent one starts");
  assert.match(r.candidates[1].blockers[0], /MVP-001 is ready, not done/);
  assert.match(r.candidates[2].blockers[0], /MVP-002 is ready, not done/);
});

test("a dependency in an active run is named as such; a done dependency does not block", () => {
  const deps = { "files:MVP-002": ["files:MVP-001"], "files:MVP-003": ["files:MVP-004"] };
  const runs = [{ id: "mvp-001-run", ref: "files:MVP-001", stage: "pr-checks", status: "active" }];
  const info = world(deps, { "files:MVP-001": "in-review", "files:MVP-004": "done" });
  const r = evaluate({ tickets: [T(2), T(3)], info, runs, max: 3 });
  assert.equal(r.candidates[0].state, "blocked");
  assert.match(r.candidates[0].blockers[0], /active change mvp-001-run/);
  assert.equal(r.candidates[1].state, "eligible");
});

test("two eligible tickets that share an undone dependency chain are never proposed together", () => {
  // MVP-002 waits for MVP-001 (not done); MVP-001 is not itself ready-listed, so both candidates look eligible only if the closure is ignored.
  const deps = { "files:MVP-002": ["files:MVP-001"], "files:MVP-001": [] };
  const info = world(deps, { "files:MVP-001": "done" });
  const r = evaluate({ tickets: [T(1), T(2)], info, runs: [], max: 2 });
  assert.deepEqual(r.proposed, ["files:MVP-001", "files:MVP-002"], "a done dependency is no relation");
  const info2 = (ref) => ({ status: "ready", dependencies: deps[ref] ?? [] });
  const r2 = evaluate({ tickets: [T(1), T(2)], info: info2, runs: [], max: 2 });
  assert.deepEqual(r2.proposed, ["files:MVP-001"]);
  assert.equal(r2.candidates[1].state, "blocked");
});

test("a ticket that already has a run is active, not proposed again", () => {
  const runs = [{ id: "x", ref: "files:MVP-001", stage: "intake", status: "waiting" }];
  const r = evaluate({ tickets: [T(1), T(2)], info: world({}), runs, max: 3 });
  assert.equal(r.candidates[0].state, "active");
  assert.deepEqual(r.candidates[0].run, { id: "x", stage: "intake", status: "waiting" });
  assert.deepEqual(r.proposed, ["files:MVP-002"]);
});

test("the script reads the backlog through cp ticket list and proposes the independent set", (t) => {
  const fx = makeFixture({ profile: {} });
  t.after(() => fx.cleanup());
  writeFileSync(join(fx.repo, ".cp/repository-profile.yaml"), `${(execFileSync("cat", [join(fx.repo, ".cp/repository-profile.yaml")], { encoding: "utf8" }))}parallel: { max_active_runs: 3 }\n`);
  const a = readyTicket(fx, { title: "Alpha ticket" });
  const b = readyTicket(fx, { title: "Beta ticket", deps: [a] });
  const c = readyTicket(fx, { title: "Gamma ticket" });
  draftTicket(fx, { title: "Delta draft ticket" });
  mkdirSync(join(fx.repo, ".cp", "harness"), { recursive: true });
  symlinkSync(join(HERE, "..", "..", "..", "harness", "lib"), join(fx.repo, ".cp", "harness", "lib"), "dir");
  const out = JSON.parse(execFileSync(process.execPath, [SCRIPT, "--root", fx.repo, "--cp", CP], { encoding: "utf8", env: { ...process.env, CP_ADAPTER: "fake", CP_FAKE_STATE: fx.fake } }));
  assert.equal(out.mode, "backlog");
  assert.equal(out.readOnly, true);
  assert.deepEqual(out.candidates.map((x) => [x.ref, x.state]), [[a, "eligible"], [b, "blocked"], [c, "eligible"]], "drafts are not candidates");
  assert.deepEqual(out.proposed, [a, c]);
  assert.equal(out.parallel.maxActiveRuns, 3);
  assert.ok(cpRaw(fx, ["ticket", "list", "--status", "ready"]).out.tickets.length === 3);
});

test("evaluate compares tickets by identity: a bare dependency key meets the qualified run, the merged set and the status of its ticket", () => {
  const canon = (ref) => (/^[A-Z]/.test(ref) ? `files:${ref}` : ref);
  const tickets = [T(2)];
  const info = (ref) => ({ status: ref === "files:MVP-001" ? "in-review" : "ready", dependencies: ref === "files:MVP-002" ? ["MVP-001"] : [] });
  const runs = [{ id: "run-1", ref: "files:MVP-001", stage: "pr-checks", status: "active" }];
  const blocked = evaluate({ tickets, info, runs, max: 3, canon });
  assert.deepEqual(blocked.candidates[0].dependencies, [{ ref: "files:MVP-001", status: "in-review", activeRun: "run-1" }]);
  assert.match(blocked.candidates[0].blockers[0], /active change run-1/);
  const merged = evaluate({ tickets, info, runs: [], max: 3, canon, merged: new Set(["files:MVP-001"]) });
  assert.equal(merged.candidates[0].state, "eligible");
});

test("the script, run from the entry point, treats a bare dependency (as planning writes it) as the ticket of an active run, and as done after the merge", (t) => {
  const fx = makeFixture({ profile: {} });
  t.after(() => fx.cleanup());
  appendFileSync(join(fx.repo, ".cp/repository-profile.yaml"), "parallel: { max_active_runs: 3 }\n");
  const a = readyTicket(fx, { title: "Alpha ticket" });
  const b = readyTicket(fx, { title: "Beta ticket", deps: [a.split(":")[1]] });
  mkdirSync(join(fx.repo, ".cp", "harness"), { recursive: true });
  symlinkSync(join(HERE, "..", "..", "..", "harness", "lib"), join(fx.repo, ".cp", "harness", "lib"), "dir");
  const queue = () => JSON.parse(execFileSync(process.execPath, [SCRIPT, "--root", fx.repo, "--cp", CP], { encoding: "utf8", env: { ...process.env, CP_ADAPTER: "fake", CP_FAKE_STATE: fx.fake } }));
  const row = (out, ref) => out.candidates.find((c) => c.ref === ref);

  ok(cp(fx, ["new", "--ticket", a, "--id", "run-a"]));
  const during = queue();
  assert.equal(row(during, a).state, "active");
  assert.equal(row(during, b).state, "blocked");
  assert.deepEqual(row(during, b).dependencies, [{ ref: a, status: "ready", activeRun: "run-a" }], "the bare key is the ticket in the active change");
  assert.match(row(during, b).blockers[0], /active change run-a/);
  assert.deepEqual(during.proposed, []);

  // The merge: the canonical copy of the run moved to the closed archive.
  const from = join(fx.repo, "context", "changes", "run-a");
  const dest = join(commonDir(fx.repo), "cp", "closed", `run-a-${Date.now()}`);
  mkdirSync(join(dest, ".."), { recursive: true });
  cpSync(from, dest, { recursive: true });
  const run = JSON.parse(readFileSync(join(dest, "run.json"), "utf8"));
  writeFileSync(join(dest, "run.json"), JSON.stringify({ ...run, stage: "closed", status: "closed" }));
  appendFileSync(join(dest, "events.jsonl"), `${JSON.stringify({ type: "CLOSED", outcome: "merged", pr: null })}\n`);
  rmSync(from, { recursive: true, force: true });
  const after = queue();
  assert.equal(row(after, b).state, "eligible", JSON.stringify(row(after, b)));
  assert.equal(row(after, b).dependencies[0].status, "done");
  assert.ok(after.proposed.includes(b));
  assert.equal(after.parallel.activeRuns, 0);
});
