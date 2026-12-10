// File locks (S08, architecture §10): run and project locks, stale takeover, and no lost readiness record under concurrent processes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn, execFileSync } from "node:child_process";
import { hostname } from "node:os";
import { makeFixture, draftTicket, cpRaw, CP } from "./helpers.mjs";
import { withRunLock, withProjectLock } from "../lib/lock.mjs";
import { CpError } from "../lib/util.mjs";

const LOCK = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "lib", "lock.mjs")).href;
const commonDir = (repo) => execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: repo, encoding: "utf8" }).trim();
const locks = (repo) => join(commonDir(repo), "cp", "locks");
const runDirOf = (fx, id = "alpha-run") => { const d = join(fx.repo, "context", "changes", id); mkdirSync(d, { recursive: true }); return d; };
const exit = (child) => new Promise((resolve) => { let err = ""; child.stderr.on("data", (d) => { err += d; }); child.on("exit", (code) => resolve({ code, err })); });

test("a run lock excludes other processes: a read-modify-write across forked processes loses no update", async (t) => {
  const fx = makeFixture();
  t.after(() => fx.cleanup());
  const runDir = runDirOf(fx);
  const counter = join(fx.base, "counter.txt");
  writeFileSync(counter, "0");
  const worker = join(fx.base, "worker.mjs");
  writeFileSync(worker, `import { withRunLock } from ${JSON.stringify(LOCK)};
import { readFileSync, writeFileSync } from "node:fs";
const [runDir, counter, n] = process.argv.slice(2);
for (let i = 0; i < Number(n); i++) withRunLock(runDir, () => {
  const v = Number(readFileSync(counter, "utf8"));
  const until = Date.now() + 2; while (Date.now() < until) { /* widen the window */ }
  writeFileSync(counter, String(v + 1));
});
`);
  const kids = Array.from({ length: 4 }, () => spawn(process.execPath, [worker, runDir, counter, "20"], { stdio: ["ignore", "ignore", "pipe"] }));
  for (const r of await Promise.all(kids.map(exit))) assert.equal(r.code, 0, r.err);
  assert.equal(readFileSync(counter, "utf8"), "80");
  assert.deepEqual(readdirSync(locks(fx.repo)).filter((f) => f.endsWith(".lock")), [], "every lock was released");
});

test("locks are per run: two runs hold their locks at the same time, and a lock is re-entrant in its process", (t) => {
  const fx = makeFixture();
  t.after(() => fx.cleanup());
  const a = runDirOf(fx, "run-a"), b = runDirOf(fx, "run-b");
  const seen = withRunLock(a, () => withRunLock(b, () => withRunLock(a, () => "nested")));
  assert.equal(seen, "nested");
  assert.throws(() => withRunLock(a, () => { throw new Error("boom"); }), /boom/);
  assert.equal(withRunLock(a, () => "free again"), "free again", "a failing section releases the lock");
});

test("a lock held by a live process is not broken: the caller waits and then gets a wait result", async (t) => {
  const fx = makeFixture();
  t.after(() => fx.cleanup());
  const runDir = runDirOf(fx);
  const holder = spawn(process.execPath, ["-e", `import(${JSON.stringify(LOCK)}).then(({ withRunLock }) => withRunLock(process.argv[1], () => { process.stdout.write("held\\n"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500); }))`, runDir], { stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((r) => holder.stdout.once("data", r));
  assert.throws(() => withRunLock(runDir, () => "never", { timeoutMs: 300, staleAfterSeconds: 0 }), (e) => e instanceof CpError && e.result === "wait" && e.code === "locked");
  assert.equal((await exit(holder)).code, 0);
  assert.equal(withRunLock(runDir, () => "after"), "after");
});

test("a lock of a dead process on this host is broken, and the break is recorded as an event", (t) => {
  const fx = makeFixture();
  t.after(() => fx.cleanup());
  const runDir = runDirOf(fx);
  const dead = spawn(process.execPath, ["-e", ""]); // a pid that is gone once it exits
  const pid = execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  dead.kill();
  mkdirSync(locks(fx.repo), { recursive: true });
  writeFileSync(join(locks(fx.repo), "run-alpha-run.lock"), JSON.stringify({ pid: Number(pid), host: hostname(), token: "old", since: "2026-01-01T00:00:00Z" }));
  assert.equal(withRunLock(runDir, () => "took over"), "took over");
  const evs = readFileSync(join(runDir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(evs.length, 1);
  assert.equal(evs[0].type, "LOCK_BROKEN");
  assert.match(evs[0].reason, /not running/);
  assert.equal(evs[0].owner.token, "old");
});

test("a lock of another host is broken only after staleAfterSeconds", (t) => {
  const fx = makeFixture();
  t.after(() => fx.cleanup());
  const runDir = runDirOf(fx);
  mkdirSync(locks(fx.repo), { recursive: true });
  writeFileSync(join(locks(fx.repo), "run-alpha-run.lock"), JSON.stringify({ pid: 1, host: "another-host.invalid", token: "far", since: "2026-01-01T00:00:00Z" }));
  assert.throws(() => withRunLock(runDir, () => "no", { timeoutMs: 150 }), (e) => e.code === "locked", "a fresh lock of another host is respected (default 600 s)");
  assert.equal(withRunLock(runDir, () => "stale", { staleAfterSeconds: 0, timeoutMs: 500 }), "stale");
  assert.ok(existsSync(join(runDir, "events.jsonl")));
});

test("project locks are named: unrelated names don't block each other, bad names are refused", (t) => {
  const fx = makeFixture();
  t.after(() => fx.cleanup());
  const inner = withProjectLock(fx.repo, "runs", () => withProjectLock(fx.repo, "qa-ports", () => withProjectLock(fx.repo, "backlog", () => "all three")));
  assert.equal(inner, "all three");
  for (const bad of ["../x", "Runs", "a/b", "", "-x"]) assert.throws(() => withProjectLock(fx.repo, bad, () => 1), (e) => e.code === "usage");
  assert.throws(() => withRunLock(join(fx.repo, "context", "changes", "Bad_Id"), () => 1), (e) => e.code === "usage");
});

test("S08-AC-3: concurrent cp ticket ready calls never lose a readiness record", async (t) => {
  const fx = makeFixture();
  t.after(() => fx.cleanup());
  const refs = [];
  for (let i = 1; i <= 6; i++) refs.push(draftTicket(fx, { title: `Concurrent ticket number ${i}` }));
  const hashes = refs.map((ref) => cpRaw(fx, ["ticket", "show", ref]).out.contentHash);
  const env = { ...process.env, CP_ADAPTER: "fake", CP_FAKE_STATE: fx.fake, CP_APPROVAL_NONINTERACTIVE: "1", CP_AGENT_SESSION: "" };
  const kids = refs.map((ref, i) => spawn(process.execPath, [CP, "ticket", "ready", ref, "--hash", hashes[i], "--relay", "conversation", "--json"], { cwd: fx.repo, env, stdio: ["ignore", "pipe", "pipe"] }));
  const results = await Promise.all(kids.map(exit));
  results.forEach((r, i) => assert.equal(r.code, 0, `${refs[i]}: ${r.err}`));
  const dir = join(fx.repo, "context", "readiness");
  const files = readdirSync(dir, { recursive: true }).map(String);
  for (const ref of refs) {
    const key = ref.split(":")[1];
    assert.ok(files.some((f) => f.includes(key) && f.endsWith(".json")), `readiness record of ${ref} exists (${files.join(", ")})`);
  }
  const shown = refs.map((ref) => cpRaw(fx, ["ticket", "show", ref]).out.readiness);
  assert.deepEqual(shown, refs.map(() => "ready"));
});
