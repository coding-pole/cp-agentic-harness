// Parallel runs (S08, architecture §10): two independent runs in one repository, eligibility, per-run QA ports and docs-drifted.
// A run here is a change folder `context/changes/<id>` with its own worktree; the helpers of the single-run tests take a fixture whose
// `dir` is that folder, so each run gets its own view of the same repository.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import {
  makeFixture, cp, cpRaw, run, events, fake, wt, ok, readyTicket, handoff, skillPlan, skillPlanReview, skillImplement, ciGreen, hashOf, CP,
} from "./helpers.mjs";
import { codeTreeHash } from "../lib/git.mjs";

const sh = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const profilePath = (fx) => join(fx.repo, ".cp", "repository-profile.yaml");

/** A fixture whose profile allows `max` runs at once and, with `range`, per-run QA ports. */
function fixture({ max = 3, range = null } = {}) {
  const fx = makeFixture({ profile: range ? { qaPort: "${port}", qaCommand: "node scripts/qa-server.mjs ${port}" } : {} });
  let text = readFileSync(profilePath(fx), "utf8");
  if (range) text = text.replace(/(\n  browser: [^\n]*)/, `$1\n  port_range: [${range[0]}, ${range[1]}]`);
  writeFileSync(profilePath(fx), `${text}\nparallel: { max_active_runs: ${max} }\n`);
  sh(fx.repo, ["add", "-A"]);
  sh(fx.repo, ["commit", "-q", "-m", "profile: parallel"]);
  return fx;
}

const forRun = (fx, id) => ({ ...fx, id, dir: join(fx.repo, "context", "changes", id), ticket: null });
const patchHandoffs = (r) => {
  const d = join(r.dir, "handoffs");
  for (const f of existsSync(d) ? readdirSync(d) : []) {
    const h = JSON.parse(readFileSync(join(d, f), "utf8"));
    if (h.changeId !== r.id) writeFileSync(join(d, f), JSON.stringify({ ...h, changeId: r.id }, null, 2));
  }
};
const exit = (child) => new Promise((resolve) => { let out = "", err = ""; child.stdout.on("data", (d) => { out += d; }); child.stderr.on("data", (d) => { err += d; }); child.on("exit", (code) => resolve({ code, out, err })); });
/** Run the same command for several runs at the same time, each in its own process, and return the parsed last JSON lines. */
async function together(fx, runs, args) {
  const env = { ...process.env, CP_ADAPTER: "fake", CP_FAKE_STATE: fx.fake, CP_APPROVAL_NONINTERACTIVE: "1", CP_CHECK_CONTROL: fx.checkControl, CP_AGENT_SESSION: "" };
  const done = await Promise.all(runs.map((r) => exit(spawn(process.execPath, [CP, ...args(r), "--json"], { cwd: fx.repo, env, stdio: ["ignore", "pipe", "pipe"] }))));
  return done.map((d) => ({ code: d.code, out: JSON.parse(d.out.trim().split("\n").filter(Boolean).pop()) }));
}

/** The change's implementation review (cp-impl-review) for the current head, for any change ID. */
function implReview(r, attempt = 1) {
  const s = run(r), h = s.pr.headSha, rel = `reviews/impl-review-${h.slice(0, 7)}.md`;
  mkdirSync(join(r.dir, "reviews"), { recursive: true });
  writeFileSync(join(r.dir, rel), `<!-- IMPL-REVIEW-REPORT -->
# Implementation Review

- **Head**: ${h}
- **Base**: ${s.repository.baseSha}
- **Code tree**: ${codeTreeHash(wt(r), h, r.id)}
- **Snapshot**: ${s.pins.requirements}
- **Verdict**: APPROVED

## Findings

### F1 — Finding 1

- **Severity**: OBSERVATION
- **Decision**: PENDING
`);
  handoff(r, { step: "impl-review", attempt, skill: "cp-impl-review", inputs: ["plan.md", "handoff/requirements.md"], outputs: [rel] });
  patchHandoffs(r);
}

const start = (fx, id, title, extra = {}) => {
  const r = forRun(fx, id);
  const ref = readyTicket(r, { title, ...extra });
  r.ticket = ref;
  ok(cp(r, ["new", "--ticket", ref, "--id", id]));
  return r;
};

/** Both runs go from intake to a published draft PR (stage pr-checks), interleaved, with the pure runner commands at the same time. */
async function toPrChecks(fx, rs) {
  for (const r of rs) assert.equal(run(r).stage, "intake");
  for (const x of await together(fx, rs, (r) => ["gate", r.id, "intake"])) assert.equal(x.code, 0, JSON.stringify(x.out));
  for (const r of rs) ok(cp(r, ["gate", r.id, "entry"]));
  for (const r of rs) { ok(cp(r, ["start", r.id, "plan"])); skillPlan(r); patchHandoffs(r); ok(cp(r, ["gate", r.id, "plan"])); }
  for (const r of rs) { ok(cp(r, ["start", r.id, "plan-review"])); skillPlanReview(r); patchHandoffs(r); ok(cp(r, ["gate", r.id, "plan-review"])); ok(cp(r, ["approve", r.id, "plan"])); }
  for (const n of [1, 2]) {
    for (const r of rs) { ok(cp(r, ["start", r.id, "implement", `P${n}`])); skillImplement(r, `P${n}`); patchHandoffs(r); ok(cp(r, ["gate", r.id, "implement"])); }
  }
  for (const x of await together(fx, rs, (r) => ["verify", r.id])) assert.equal(x.code, 0, JSON.stringify(x.out));
  for (const r of rs) ok(cp(r, ["publish", r.id]));
}

/** CI, the implementation review and the manual QA result for a run at pr-checks, then readiness (final head CI first). */
function evidence(r) {
  ciGreen(r, run(r).pr.headSha);
  ok(cp(r, ["ci", r.id]));
  ok(cp(r, ["start", r.id, "impl-review"]));
  implReview(r);
  ok(cp(r, ["gate", r.id, "impl-review"]));
  ok(cp(r, ["qa", r.id, "--manual", "--ac", "AC-2", "--result", "pass"]));
}
function ready(r) {
  assert.equal(cp(r, ["ready", r.id]).out.code, "ci-pending-final");
  ciGreen(r, run(r).pr.headSha);
  ok(cp(r, ["ready", r.id]));
}
const cleanup = (fx, rs) => () => {
  for (const r of rs) {
    const evd = join(r.dir, "evidence");
    if (existsSync(evd)) for (const f of readdirSync(evd).filter((x) => /^qa-env-[0-9a-f]{7}\.json$/.test(x))) { try { process.kill(-JSON.parse(readFileSync(join(evd, f), "utf8")).pid, "SIGTERM"); } catch { /* gone */ } }
  }
  fx.cleanup();
};
const get = async (url) => (await fetch(url, { signal: AbortSignal.timeout(3000) })).status;

test("S08-AC-1 and S08-AC-4: two independent runs go from intake to ready for approval at the same time, with distinct QA ports", async (t) => {
  const lo = 42000 + Math.floor(Math.random() * 15000);
  const fx = fixture({ max: 2, range: [lo, lo + 5] });
  const A = start(fx, "run-a", "Cancel an order"), B = start(fx, "run-b", "Refund an order");
  t.after(cleanup(fx, [A, B]));
  assert.notEqual(A.ticket, B.ticket);
  await toPrChecks(fx, [A, B]);
  assert.equal(run(A).stage, "pr-checks");
  assert.equal(run(B).stage, "pr-checks");
  assert.notEqual(run(A).worktree.path, run(B).worktree.path, "each run has its own worktree");
  assert.notEqual(run(A).worktree.branch, run(B).worktree.branch, "and its own branch");

  // QA environments: the lowest free port each, recorded in the environment record, with ${port} substituted.
  ok(cp(A, ["qa-env", "run-a", "up"]));
  ok(cp(B, ["qa-env", "run-b", "up"]));
  const envOf = (r) => { const f = readdirSync(join(r.dir, "evidence")).find((x) => /^qa-env-[0-9a-f]{7}\.json$/.test(x)); return JSON.parse(readFileSync(join(r.dir, "evidence", f), "utf8")); };
  const ea = envOf(A), eb = envOf(B);
  assert.equal(ea.port, lo);
  assert.equal(eb.port, lo + 1);
  assert.equal(ea.readyUrl, `http://127.0.0.1:${lo}/health`);
  assert.equal(eb.baseUrl, `http://127.0.0.1:${lo + 1}`);
  assert.match(ea.command, new RegExp(`qa-server\\.mjs ${lo}$`));
  assert.equal(await get(ea.readyUrl), 200);
  assert.equal(await get(eb.readyUrl), 200);
  // Down frees the port: the reservation file is gone and the other environment still answers.
  ok(cp(A, ["qa-env", "run-a", "down"]));
  const reserved = readdirSync(join(sh(fx.repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), "cp", "qa-ports"));
  assert.deepEqual(reserved, [`${lo + 1}.json`]);
  assert.equal(await get(eb.readyUrl), 200);

  // Interleaved evidence and readiness of both runs; neither run's state leaks into the other.
  evidence(A); evidence(B);
  ready(B); ready(A);
  for (const r of [A, B]) {
    assert.equal(run(r).stage, "ready-for-human-approval", r.id);
    assert.equal(run(r).status, "done");
    assert.equal(run(r).changeId, r.id);
    assert.equal(events(r).every((e) => e.changeId === r.id), true, "every event of a run names that run");
  }
  assert.equal(fake(fx).prs.length, 2);
  assert.deepEqual(new Set(fake(fx).prs.map((p) => p.headRefName)).size, 2);
  const bursts = await together(fx, [A, B, A, B], (r) => ["next", r.id]);
  for (const x of bursts) assert.equal(x.code, 0);
});

test("S08-AC-2: a dependent ticket is refused while its dependency is in an active run, and the limit on active runs is enforced", (t) => {
  const fx = fixture({ max: 2 });
  t.after(() => fx.cleanup());
  const tmp = forRun(fx, "run-a");
  const a = readyTicket(tmp, { title: "First ticket" });
  const b = readyTicket(tmp, { title: "Dependent ticket", deps: [a] });
  const c = readyTicket(tmp, { title: "Third ticket" });
  const d = readyTicket(tmp, { title: "Fourth ticket" });
  ok(cp(tmp, ["new", "--ticket", a, "--id", "run-a"]));
  const refused = cp(tmp, ["new", "--ticket", b, "--id", "run-b"]);
  assert.equal(refused.code, 13);
  assert.equal(refused.out.code, "dependency-active");
  assert.match(refused.out.say, new RegExp(a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "the say names the dependency");
  assert.ok(!existsSync(join(fx.repo, "context", "changes", "run-b")), "no run is created");
  ok(cp(tmp, ["new", "--ticket", c, "--id", "run-c"]));
  const over = cp(tmp, ["new", "--ticket", d, "--id", "run-d"]);
  assert.equal(over.code, 13);
  assert.equal(over.out.code, "parallel-limit");
  assert.ok(!existsSync(join(fx.repo, "context", "changes", "run-d")));
  // An abandoned run frees its slot; the dependency stays refused until its own run closes.
  ok(cp(tmp, ["close", "run-c", "--abandon", "--reason", "test"]));
  ok(cp(tmp, ["new", "--ticket", d, "--id", "run-d"]));
  ok(cp(tmp, ["close", "run-d", "--abandon", "--reason", "test"]));
  assert.equal(cp(tmp, ["new", "--ticket", b, "--id", "run-b"]).out.code, "dependency-active");
  ok(cp(tmp, ["close", "run-a", "--abandon", "--reason", "test"]));
  ok(cp(tmp, ["new", "--ticket", b, "--id", "run-b"]));
});

test("S08-AC-2: with the default limit (one active run) a second start is refused with parallel-limit", (t) => {
  const fx = makeFixture();
  t.after(() => fx.cleanup());
  const tmp = forRun(fx, "run-a");
  const a = readyTicket(tmp, { title: "First ticket" });
  const b = readyTicket(tmp, { title: "Second ticket" });
  ok(cp(tmp, ["new", "--ticket", a, "--id", "run-a"]));
  assert.equal(cp(tmp, ["new", "--ticket", b, "--id", "run-b"]).out.code, "parallel-limit");
});

test("S08-AC-4: without qa.port_range the second QA environment gets qa-env-busy, as in v1", async (t) => {
  const fx = fixture({ max: 2 });
  const A = start(fx, "run-a", "Cancel an order"), B = start(fx, "run-b", "Refund an order");
  t.after(cleanup(fx, [A, B]));
  await toPrChecks(fx, [A, B]);
  ok(cp(A, ["qa-env", "run-a", "up"]));
  const second = cp(B, ["qa-env", "run-b", "up"]);
  assert.equal(second.code, 10);
  assert.equal(second.out.code, "qa-env-busy");
  assert.equal(run(B).blocker.code, "qa-env-busy");
  const env = JSON.parse(readFileSync(join(A.dir, "evidence", readdirSync(join(A.dir, "evidence")).find((x) => /^qa-env-[0-9a-f]{7}\.json$/.test(x))), "utf8"));
  assert.equal(env.port, undefined, "no port is recorded without a range");
  assert.equal(env.baseUrl, `http://127.0.0.1:${fx.qaPort}`);
});

test("S08-AC-4: a port range with no free port waits with qa-env-busy; a malformed range is refused", async (t) => {
  const lo = 42000 + Math.floor(Math.random() * 15000);
  const fx = fixture({ max: 2, range: [lo, lo] });
  const A = start(fx, "run-a", "Cancel an order"), B = start(fx, "run-b", "Refund an order");
  t.after(cleanup(fx, [A, B]));
  await toPrChecks(fx, [A, B]);
  ok(cp(A, ["qa-env", "run-a", "up"]));
  const second = cp(B, ["qa-env", "run-b", "up"]);
  assert.equal(second.code, 10);
  assert.equal(second.out.code, "qa-env-busy");
  assert.match(run(B).blocker.detail, /no free port/);
  ok(cp(A, ["qa-env", "run-a", "down"]));
  ok(cp(B, ["qa-env", "run-b", "up"]));
  assert.equal(run(B).status, "active");
});

test("S08-AC-5: a merged change to a pinned document sends the other run to a repair; after it the run reaches readiness with the new pins", async (t) => {
  const fx = fixture({ max: 2 });
  const A = start(fx, "run-a", "Cancel an order"), B = start(fx, "run-b", "Refund an order");
  t.after(cleanup(fx, [A, B]));
  await toPrChecks(fx, [A, B]);
  const REL = "context/product/releases/mvp.md";
  const oldPin = run(B).pins.docs[REL];
  assert.ok(oldPin, "run B pinned the release document");
  evidence(B);

  // Run A's pull request is merged into main, and it changed the release document that B pinned.
  writeFileSync(join(fx.repo, REL), `${readFileSync(join(fx.repo, REL), "utf8")}\nA merged note: scope clarified by run A.\n`);
  sh(fx.repo, ["commit", "-q", "-am", "A: clarify the release scope"]);
  const newDoc = hashOf(B, REL);
  assert.notEqual(newDoc, oldPin);

  const drifted = cp(B, ["ready", "run-b"]);
  assert.equal(drifted.code, 11, JSON.stringify(drifted.out));
  assert.equal(drifted.out.code, "check-repair");
  assert.match(run(B).repair.reason, /^docs-drifted: context\/product\/releases\/mvp\.md changed on main/);
  assert.equal(run(B).stage, "implementing");
  const dd = events(B).find((e) => e.type === "DOCS_DRIFTED");
  assert.deepEqual(dd.paths, [REL]);
  assert.equal(run(B).pins.docs[REL], oldPin, "re-taking the pin is not the runner's first move");
  assert.match(sh(wt(B), ["log", "--format=%s", "-1", "--no-merges"]), /./);
  assert.equal(readFileSync(join(wt(B), REL), "utf8"), readFileSync(join(fx.repo, REL), "utf8"), "the base was merged into the branch");

  // The repair step: the agent has nothing to fix (the documents came in with the merge); the runner then verifies, publishes and re-checks.
  ok(cp(B, ["start", "run-b", "implement"]));
  skillImplement(B, "R1", { files: {}, changedFiles: [] }); patchHandoffs(B);
  ok(cp(B, ["gate", "run-b", "implement"]));
  ok(cp(B, ["verify", "run-b"]));
  assert.equal(run(B).pins.docs[REL], newDoc, "the pins are re-taken after the merge");
  assert.ok(events(B).some((e) => e.type === "DOCS_REPINNED"));
  ok(cp(B, ["publish", "run-b"]));
  ciGreen(B, run(B).pr.headSha);
  ok(cp(B, ["ci", "run-b"]));
  ok(cp(B, ["qa", "run-b", "--manual", "--ac", "AC-2", "--result", "pass"]));
  // Re-taking the pins alone clears nothing: a fresh implementation review of the new head is required.
  const early = cp(B, ["ready", "run-b"]);
  assert.equal(early.out.code, "evidence-missing");
  assert.match(early.out.reasons.join(" "), /implementation review/);
  ok(cp(B, ["start", "run-b", "impl-review"]));
  implReview(B, 2);
  ok(cp(B, ["gate", "run-b", "impl-review"]));
  ready(B);
  assert.equal(run(B).stage, "ready-for-human-approval");
  assert.equal(run(B).pins.docs[REL], newDoc);
  assert.equal(events(B).filter((e) => e.type === "DOCS_DRIFTED").length, 1, "the drift was found once");
});

test("docs-drifted: a document the run changed itself is not drift, and a base without changes is not either", async (t) => {
  const fx = fixture({ max: 2 });
  const B = start(fx, "run-b", "Refund an order");
  t.after(cleanup(fx, [B]));
  await toPrChecks(fx, [B]);
  evidence(B);
  ready(B);
  assert.equal(run(B).stage, "ready-for-human-approval");
  assert.ok(!events(B).some((e) => e.type === "DOCS_DRIFTED"));
});
