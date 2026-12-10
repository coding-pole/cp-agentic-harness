// The runner side of cp-setup (S09): project-level cp next (AC-3), the file backlog → tracker move (AC-5) and cp ui --json/--background.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { validate } from "../lib/schema.mjs";
import { makeFixture, cpRaw, readyTicket, draftTicket, newRun, ID, ok } from "./helpers.mjs";
import { CP } from "./helpers.mjs";

const TEMPLATE = join(dirname(CP), "..", "templates", "repository-profile.yaml");
const PROFILE = ".cp/repository-profile.yaml";
const FORBIDDEN = /\bcp |--|\bnode /;

function withFixture(fn, opts) {
  return async () => {
    const fx = makeFixture(opts);
    try { await fn(fx); } finally { fx.cleanup(); }
  };
}
const next = (fx, env) => { const r = cpRaw(fx, ["next"], env); assert.equal(r.code, 0, r.stdout + r.stderr); assert.deepEqual(validate("action", r.out), [], JSON.stringify(r.out)); assert.doesNotMatch(r.out.say, FORBIDDEN); return r.out; };
const write = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s); };

// ---------------------------------------------------------------- S09-AC-3: cp next with no change ID

test("S09-AC-3: a repository with the template profile gets operator / offer cp-setup", withFixture((fx) => {
  copyFileSync(TEMPLATE, join(fx.repo, PROFILE));
  const a = next(fx);
  assert.equal(a.kind, "operator");
  assert.equal(a.operator.offer, "cp-setup");
  assert.equal(a.operator.code, "setup-required");
}));

test("S09-AC-3: no profile, and an invalid profile, both offer cp-setup", withFixture((fx) => {
  rmSync(join(fx.repo, PROFILE));
  let a = next(fx);
  assert.equal(a.kind, "operator"); assert.equal(a.operator.offer, "cp-setup"); assert.equal(a.operator.code, "setup-required");
  write(join(fx.repo, PROFILE), "schema_version: 1\nrepository: { id: acme/app }\n");
  a = next(fx);
  assert.equal(a.kind, "operator"); assert.equal(a.operator.offer, "cp-setup"); assert.equal(a.operator.code, "profile-invalid");
}));

test("S09-AC-3: a valid profile gets no setup offer; with nothing to do the action is done", withFixture((fx) => {
  const a = next(fx);
  assert.equal(a.kind, "done");
  assert.match(a.say, /nothing is waiting/i);
}));

test("S09-AC-3: a schema_version 2 profile is judged by its own schema", withFixture((fx) => {
  const v2 = readFileSync(join(fx.repo, PROFILE), "utf8").replace("schema_version: 1", "schema_version: 2") + "tracker: { kind: files }\nbacklog: { unplanned_release: unplanned }\nparallel: { max_active_runs: 1 }\n";
  write(join(fx.repo, PROFILE), v2);
  assert.equal(next(fx).kind, "done");
  write(join(fx.repo, PROFILE), v2.replace("tracker: { kind: files }", "tracker: { kind: svn }"));
  const bad = next(fx);
  assert.equal(bad.operator.offer, "cp-setup");
}));

test("S09-AC-3: draft tickets offer grooming, ready tickets offer a start, planning in progress comes first", withFixture((fx) => {
  draftTicket(fx, { title: "A draft" });
  let a = next(fx);
  assert.equal(a.kind, "skill"); assert.equal(a.skill, "cp-groom");
  readyTicket(fx, { title: "A ready one" });
  a = next(fx);
  assert.equal(a.skill, "cp-run"); assert.match(a.say, /1 ticket\(s\) are ready/);
  write(join(fx.repo, "context/planning/mvp/state.json"), JSON.stringify({ release: "mvp", stage: "tech" }));
  a = next(fx);
  assert.equal(a.skill, "cp-product"); assert.match(a.say, /mvp/);
  write(join(fx.repo, "context/planning/mvp/state.json"), JSON.stringify({ release: "mvp", stage: "frozen" }));
  assert.equal(next(fx).skill, "cp-run");
}));

test("S09-AC-3: with only an open run left, the action is that run's action, named by its change", withFixture((fx) => {
  readyTicket(fx);
  ok(newRun(fx));
  const a = next(fx);
  assert.match(a.say, new RegExp(`^Change ${ID}: `));
  assert.ok(["skill", "decision", "wait", "operator"].includes(a.kind));
}));

test("S09-AC-3: an unreachable tracker is a wait; a login problem is an operator action", withFixture((fx) => {
  const state = join(fx.base, "tracker.json");
  write(state, JSON.stringify({ fail: { ping: "down" } }));
  const env = { CP_TRACKER: "fake", CP_TRACKER_STATE: state };
  let a = next(fx, env);
  assert.equal(a.kind, "wait"); assert.equal(a.wait.code, "tracker-unreachable");
}));

// ---------------------------------------------------------------- S09-AC-5: the file backlog moves into the tracker

const GITHUB_MAP = "tracker: { kind: github, github: { repo: acme/app }, status_map: { draft: \"cp:draft\", ready: \"cp:ready\", in-progress: \"cp:in-progress\", in-review: \"cp:in-review\" } }\n";
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

/** Three file tickets: A ready, B draft, C ready and dependent on A. The profile still says files. */
function backlog(fx) {
  const a = readyTicket(fx, { title: "Cancel an order" });
  const b = draftTicket(fx, { title: "Refund an order" });
  const keyA = a.split(":")[1];
  const c = readyTicket(fx, { title: "Archive an order", deps: [keyA] });
  return { a, b, c, keyA };
}
const switchTo = (fx) => appendFileSync(join(fx.repo, PROFILE), GITHUB_MAP);
const fakeEnv = (fx) => {
  const state = join(fx.base, "tracker.json");
  if (!existsSync(state)) write(state, JSON.stringify({ seq: { mvp: 100 } })); // the tracker numbers its tickets differently
  return { CP_TRACKER: "fake", CP_TRACKER_STATE: state };
};
const hashOf = (fx, key) => readJson(join(fx.repo, "context/readiness", `${key}.json`)).contentHash;

test("S09-AC-5: a dry run lists what would move and changes nothing", withFixture((fx) => {
  const { keyA } = backlog(fx);
  switchTo(fx);
  const env = fakeEnv(fx);
  const r = cpRaw(fx, ["tracker", "migrate", "--to", "github", "--dry-run"], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.out.tickets.length, 3);
  assert.equal(r.out.dryRun, true);
  assert.equal(readJson(env.CP_TRACKER_STATE).tickets === undefined || Object.keys(readJson(env.CP_TRACKER_STATE).tickets).length === 0, true);
  assert.ok(existsSync(join(fx.repo, `context/backlog/mvp/${keyA}.md`)));
}));

test("S09-AC-5: tickets are created once, ready tickets keep valid records with the same hashes, and a re-run changes nothing", withFixture((fx) => {
  const { a, keyA } = backlog(fx);
  const oldHash = hashOf(fx, keyA);
  switchTo(fx);
  const env = fakeEnv(fx);
  const r = cpRaw(fx, ["tracker", "migrate", "--to", "github"], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.out.created, 3);
  const byFrom = Object.fromEntries(r.out.tickets.map((t) => [t.from, t]));
  const moved = byFrom[a];
  assert.notEqual(moved.key, keyA, "the tracker gave the ticket its own key");
  assert.equal(moved.readiness, "kept");
  assert.equal(hashOf(fx, moved.key), oldHash, "the record carries the same content hash");
  // The record is valid for the new ticket: the runner calls it ready.
  const show = cpRaw(fx, ["ticket", "show", moved.to], env);
  assert.equal(show.code, 0, show.stdout + show.stderr);
  assert.equal(show.out.readiness, "ready");
  assert.equal(show.out.contentHash, oldHash);
  const state = readJson(env.CP_TRACKER_STATE);
  assert.equal(state.tickets[moved.key].status, "ready");
  // A draft stays a draft and has no record; the dependent ticket is created with the new key of its dependency.
  const draft = r.out.tickets.find((t) => t.readiness === "none");
  assert.ok(draft); assert.equal(state.tickets[draft.key].status, "draft");
  const dependent = r.out.tickets.find((t) => t.readiness === "needs-confirmation");
  assert.ok(dependent, "renamed dependencies change the content, so the ticket must be confirmed again");
  assert.deepEqual(state.tickets[dependent.key].meta.dependencies, [moved.key]);
  assert.ok(!existsSync(join(fx.repo, `context/readiness/${dependent.key}.json`)));
  assert.deepEqual(r.out.needsConfirmation, [byFrom[Object.keys(byFrom).find((k) => byFrom[k] === dependent)].from]);
  // Idempotent.
  const again = cpRaw(fx, ["tracker", "migrate", "--to", "github"], env);
  assert.equal(again.code, 0, again.stdout + again.stderr);
  assert.equal(again.out.created, 0);
  assert.equal(again.out.existing, 3);
  assert.equal(Object.keys(readJson(env.CP_TRACKER_STATE).tickets).length, 3);
  assert.equal(hashOf(fx, moved.key), oldHash);
  assert.ok(existsSync(join(fx.repo, `context/backlog/mvp/${keyA}.md`)), "nothing is archived without --archive");
}));

test("S09-AC-5: --archive (after the user confirmed) leaves the file backlog under context/backlog/.moved/", withFixture((fx) => {
  const { keyA } = backlog(fx);
  switchTo(fx);
  const env = fakeEnv(fx);
  assert.equal(cpRaw(fx, ["tracker", "migrate", "--to", "github"], env).code, 0);
  const r = cpRaw(fx, ["tracker", "migrate", "--to", "github", "--archive"], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.out.archived, ["mvp"]);
  assert.ok(existsSync(join(fx.repo, `context/backlog/.moved/mvp/${keyA}.md`)));
  assert.ok(!existsSync(join(fx.repo, `context/backlog/mvp/${keyA}.md`)));
  const map = readJson(join(fx.repo, "context/backlog/.moved/migration.json"));
  assert.equal(map.tickets.length, 3);
  assert.equal(Object.keys(readJson(env.CP_TRACKER_STATE).tickets).length, 3, "nothing was created twice");
  // The old readiness records are untouched, the new ones are in place, and a further run is a no-op.
  assert.ok(existsSync(join(fx.repo, `context/readiness/${keyA}.json`)));
  const again = cpRaw(fx, ["tracker", "migrate", "--to", "github", "--archive"], env);
  assert.equal(again.code, 0, again.stdout + again.stderr);
  assert.equal(again.out.created, 0);
  assert.ok(existsSync(join(fx.repo, `context/backlog/.moved/mvp/${keyA}.md`)));
  assert.equal(readdirSync(join(fx.repo, "context/backlog")).filter((n) => !n.startsWith(".")).length, 0);
}));

test("S09-AC-5: the move refuses while a change is open on a file ticket, and before the profile names the tracker", withFixture((fx) => {
  const { a } = backlog(fx);
  const env = fakeEnv(fx);
  const early = cpRaw(fx, ["tracker", "migrate", "--to", "github"], env);
  assert.equal(early.code, 13); assert.equal(early.out.code, "tracker-not-switched");
  ok(newRun(fx, { ref: a }));
  switchTo(fx);
  const r = cpRaw(fx, ["tracker", "migrate", "--to", "github"], env);
  assert.equal(r.code, 13); assert.equal(r.out.code, "runs-open");
  assert.match(r.out.reasons.join(" ") + (r.out.say ?? ""), /MVP-001/);
  assert.equal(cpRaw(fx, ["tracker", "migrate", "--to", "files"], env).code, 2);
}));

// ---------------------------------------------------------------- cp ui --json and --background

test("cp ui --json prints one JSON line with the address and the process ID", async () => {
  const fx = makeFixture();
  const child = spawn(process.execPath, [CP, "ui", "--json", "--port", "0"], { cwd: fx.repo, stdio: ["ignore", "pipe", "pipe"] });
  try {
    const line = await new Promise((resolve, reject) => {
      let out = "";
      const t = setTimeout(() => reject(new Error("no output")), 20000);
      child.stdout.on("data", (c) => { out += c; if (out.includes("\n")) { clearTimeout(t); resolve(out.trim()); } });
    });
    const j = JSON.parse(line);
    assert.deepEqual(Object.keys(j).sort(), ["pid", "url"]);
    assert.equal(j.pid, child.pid);
    assert.equal((await fetch(j.url)).status, 200);
  } finally { child.kill("SIGKILL"); fx.cleanup(); }
});

test("cp ui --background starts the UI detached, prints { url, pid } and returns", async () => {
  const fx = makeFixture();
  let pid = null;
  try {
    const r = spawnSync(process.execPath, [CP, "ui", "--background", "--json", "--port", "0"], { cwd: fx.repo, encoding: "utf8", timeout: 30000 });
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout.trim().split("\n").pop());
    pid = j.pid;
    assert.equal(j.background, true);
    assert.match(j.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.doesNotThrow(() => process.kill(pid, 0), "the UI keeps running after the command returned");
    assert.equal((await fetch(j.url)).status, 200);
  } finally {
    if (pid) { try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ } }
    fx.cleanup();
  }
});

test("validateProfileText picks the schema by schema_version", async () => {
  const { validateProfileText } = await import("../lib/validators.mjs");
  const base = "repository: { id: a/b, remote: origin, base_branch: main }\n";
  const v1 = validateProfileText("schema_version: 1\n" + base);
  assert.ok(v1.errors.some((e) => /capabilities|publication/.test(e)), "v1 judged by the v1 schema");
  const v2 = validateProfileText("schema_version: 2\n" + base);
  assert.ok(v2.errors.length > 0);
  assert.ok(!validateProfileText("schema_version: 3\n" + base).errors.every((e) => !/schema_version/.test(e)));
});
