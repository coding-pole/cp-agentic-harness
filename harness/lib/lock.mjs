// File locks for parallel runs (architecture §10): one lock per run (`run.lock`) and named project locks.
//
// A lock is a file created exclusively (`open wx`). It records the owner's PID, host and start time. Lock files live under the
// git common directory (`<common>/cp/locks/`), so they never show in `git status`, are never committed with a change folder and
// are not moved when `cp close` archives a run. Locks are short: they are taken only inside runner commands, never across a
// skill invocation. A lock is broken when its owner is a dead process on this host, or when it is older than `staleAfterSeconds`
// and its owner lives on another host (a live PID is never broken). Every break is recorded as a LOCK_BROKEN event.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { CpError, appendLine, nowIso, sha256Hex } from "./util.mjs";
import { commonDir } from "./git.mjs";
import { sleepMs } from "./tracker/exec.mjs";
import { withProjectLock as backlogLock } from "./tracker/sync.mjs";

export const STALE_AFTER_SECONDS = 600;
const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const HOST = hostname();
const held = new Set();

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

function locksDir(root) {
  let base;
  try { base = join(commonDir(root), "cp", "locks"); } catch { base = join(tmpdir(), `cp-locks-${sha256Hex(Buffer.from(String(root))).slice(0, 12)}`); }
  mkdirSync(base, { recursive: true });
  return base;
}

function readOwner(p) {
  try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; }
}

/** Is the lock at `p` breakable? Returns the reason, or null. */
function staleReason(p, staleAfterSeconds) {
  let st;
  try { st = statSync(p); } catch { return "gone"; }
  const owner = readOwner(p);
  const ageS = (Date.now() - st.mtimeMs) / 1000;
  if (!owner || !Number.isInteger(owner.pid)) return ageS > 5 ? "owner record unreadable" : null; // a creator may still be writing it
  if (owner.host === HOST) return alive(owner.pid) ? null : `owner pid ${owner.pid} is not running`;
  return ageS >= staleAfterSeconds ? `owner on ${String(owner.host).slice(0, 60)} silent for ${Math.round(ageS)}s` : null;
}

/** Take a stale lock over: rename it to a name only this process uses, then verify that it was the lock judged stale. */
function breakLock(p, reason, onBreak) {
  const seen = readOwner(p);
  const grave = `${p}.stale.${process.pid}.${sha256Hex(Buffer.from(String(Math.random()))).slice(0, 8)}`;
  try { renameSync(p, grave); } catch { return; } // someone else took it over first
  const now = readOwner(grave);
  if (JSON.stringify(now) !== JSON.stringify(seen)) { // a live owner took over in between: put it back if nothing newer exists
    try { if (!existsSync(p)) renameSync(grave, p); else rmSync(grave, { force: true }); } catch { /* a newer lock exists already */ }
    return;
  }
  rmSync(grave, { force: true });
  try { onBreak?.({ lock: basename(p), reason, owner: seen }); } catch { /* the record is best effort */ }
}

function release(p, token) {
  const o = readOwner(p);
  if (o && o.token === token) rmSync(p, { force: true }); // a lock another process took over is not ours to delete
}

/**
 * Hold the lock file `p` while `fn` runs (sync or async). Waits up to `timeoutMs`, then rejects with a `wait` result.
 * Re-entrant within a process.
 */
function withLockFile(p, fn, { timeoutMs = 30_000, staleAfterSeconds = STALE_AFTER_SECONDS, onBreak, what = "this run" } = {}) {
  if (held.has(p)) return fn();
  const deadline = Date.now() + timeoutMs;
  const token = `${process.pid}.${sha256Hex(Buffer.from(String(Math.random()))).slice(0, 10)}`;
  for (;;) {
    let fd = null;
    try {
      fd = openSync(p, "wx");
      writeSync(fd, JSON.stringify({ pid: process.pid, host: HOST, token, since: nowIso() }));
      closeSync(fd);
      break;
    } catch (e) {
      if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } rmSync(p, { force: true }); }
      if (e.code !== "EEXIST") throw e;
      const why = staleReason(p, staleAfterSeconds);
      if (why) { if (why !== "gone") breakLock(p, why, onBreak); continue; }
      if (Date.now() > deadline) throw new CpError("wait", "locked", `another harness command is working on ${what}; try again in a moment`, { owner: "external" });
      sleepMs(40);
    }
  }
  held.add(p);
  const done = () => { held.delete(p); release(p, token); };
  let out;
  try { out = fn(); } catch (e) { done(); throw e; }
  if (out && typeof out.then === "function") return out.finally(done);
  done();
  return out;
}

/** The root of the repository a run directory (`<root>/context/changes/<id>`) belongs to. */
const rootOfRunDir = (runDir) => dirname(dirname(dirname(runDir)));

/**
 * Serialize the state-changing commands of one run. `runDir` is `<root>/context/changes/<change-id>`. The lock file is
 * `<git-common-dir>/cp/locks/run-<change-id>.lock`; a break is recorded in the run's events.jsonl.
 */
export function withRunLock(runDir, fn, opts = {}) {
  const id = basename(runDir);
  if (!NAME.test(id)) throw new CpError("usage", "usage", `"${id.slice(0, 60)}" is not a change ID`);
  const root = rootOfRunDir(runDir);
  const p = join(locksDir(root), `run-${id}.lock`);
  return withLockFile(p, fn, {
    ...opts,
    what: `change ${id}`,
    onBreak: (b) => appendLine(join(runDir, "events.jsonl"), JSON.stringify({ type: "LOCK_BROKEN", at: nowIso(), changeId: id, ...b })),
  });
}

/**
 * Serialize writes of one kind across all runs of a repository. `name` is a short kebab-case word: `backlog` guards readiness
 * records and backlog writes (the same lock `cp ticket ready` takes), `runs` guards the start of a run.
 */
export function withProjectLock(root, name, fn, opts = {}) {
  if (!NAME.test(String(name))) throw new CpError("usage", "usage", `"${String(name).slice(0, 40)}" is not a lock name`);
  if (name === "backlog") return backlogLock(root, fn, opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : undefined);
  const p = join(locksDir(root), `project-${name}.lock`);
  return withLockFile(p, fn, {
    ...opts,
    what: `the ${name} of this project`,
    onBreak: (b) => appendLine(join(locksDir(root), "events.jsonl"), JSON.stringify({ type: "LOCK_BROKEN", at: nowIso(), ...b })),
  });
}
