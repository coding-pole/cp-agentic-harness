// Pilot P-v2-1: a merged PR leaves its mirror on the base branch at stage pr-checks; a closed run must not count as active.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync, cpSync, appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { makeFixture, cp, ok, readyTicket } from "./helpers.mjs";
import { loadBacklog } from "../ui/data/index.mjs";
import { commonDir } from "../lib/git.mjs";
import { isClosedRun } from "../lib/commands/intake.mjs";
import { holderLive } from "../lib/commands/pr.mjs";

const sh = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const forRun = (fx, id) => ({ ...fx, id, dir: join(fx.repo, "context", "changes", id), ticket: null });

function fixture(max) {
  const fx = makeFixture({});
  const p = join(fx.repo, ".cp", "repository-profile.yaml");
  writeFileSync(p, `${readFileSync(p, "utf8")}\nparallel: { max_active_runs: ${max} }\n`);
  sh(fx.repo, ["add", "-A"]);
  sh(fx.repo, ["commit", "-q", "-m", "profile"]);
  return fx;
}

/** The archive as cp close leaves it (pr.mjs): the run at stage closed and a CLOSED event in the log. */
function archiveAsClosed(dest, patch = {}) {
  const f = join(dest, "run.json");
  const run = JSON.parse(readFileSync(f, "utf8"));
  writeFileSync(f, JSON.stringify({ ...run, stage: "closed", status: "closed", ...patch }, null, 2));
  const ev = join(dest, "events.jsonl");
  appendFileSync(ev, `${JSON.stringify({ type: "CLOSED", outcome: "merged", pr: run.pr?.number })}\n`);
}

/** Two runs reach pr-checks with a PR; their mirror is merged into main; optionally cp close moved the canonical copy away. */
function mergeBoth(fx, ids, { archive }) {
  for (const [i, id] of ids.entries()) {
    const dir = join(fx.repo, "context", "changes", id);
    const f = join(dir, "run.json");
    const run = JSON.parse(readFileSync(f, "utf8"));
    writeFileSync(f, JSON.stringify({ ...run, stage: "pr-checks", status: "active", repository: { ...run.repository, baseBranch: "main" }, worktree: { ...run.worktree, path: join(fx.repo, "..", `gone-${id}`) }, pr: { number: 10 + i } }, null, 2));
  }
  sh(fx.repo, ["add", "-A", "context/changes"]);
  sh(fx.repo, ["commit", "-q", "-m", "merged mirrors"]);
  if (archive) for (const id of ids) {
    // What cp close does after the merge: the canonical copy moves to <git-common-dir>/cp/closed/<id>-<ms>; the pull restores the mirror.
    const dir = join(fx.repo, "context", "changes", id);
    const dest = join(commonDir(fx.repo), "cp", "closed", `${id}-${Date.now()}`);
    mkdirSync(join(dest, ".."), { recursive: true });
    cpSync(dir, dest, { recursive: true });
    archiveAsClosed(dest);
  }
}

for (const archive of [true, false]) {
  test(`merged and closed runs do not leak active slots (${archive ? "closed record" : "fresh clone: mirror only"})`, async (t) => {
    const fx = fixture(2);
    t.after(() => fx.cleanup());
    const tmp = forRun(fx, "run-a");
    const a = readyTicket(tmp, { title: "First" }), b = readyTicket(tmp, { title: "Second" });
    const dep = readyTicket(tmp, { title: "Needs first", deps: [a] });
    const c = readyTicket(tmp, { title: "Third" });
    ok(cp(tmp, ["new", "--ticket", a, "--id", "run-a"]));
    ok(cp(tmp, ["new", "--ticket", b, "--id", "run-b"]));
    assert.equal(cp(tmp, ["new", "--ticket", c, "--id", "run-c"]).out.code, "parallel-limit", "limit holds while both are live");
    mergeBoth(fx, ["run-a", "run-b"], { archive });
    assert.ok(existsSync(join(fx.repo, "context", "changes", "run-a", "run.json")) || archive, "mirror state as expected");
    assert.equal((await loadBacklog(fx.repo)).parallel.activeRuns, 0, "the UI does not count merged mirrors");
    ok(cp(tmp, ["new", "--ticket", c, "--id", "run-c"]));
    ok(cp(tmp, ["new", "--ticket", dep, "--id", "run-dep"])); // its dependency is merged and closed
  });
}

test("the parallel-limit refusal names the active changes", (t) => {
  const fx = fixture(1);
  t.after(() => fx.cleanup());
  const tmp = forRun(fx, "run-a");
  const a = readyTicket(tmp, { title: "First" }), b = readyTicket(tmp, { title: "Second" });
  ok(cp(tmp, ["new", "--ticket", a, "--id", "run-a"]));
  const r = cp(tmp, ["new", "--ticket", b, "--id", "run-b"]);
  assert.equal(r.out.code, "parallel-limit");
  assert.match(r.out.say, /run-a/);
  assert.match(r.out.fix, /run-a/);
});

// ---- negative table: each case keeps the run active (and counted by parallel-limit)

const MIRROR = { stage: "pr-checks", status: "active", pr: { number: 10 } };
const cases = [
  ["the worktree still exists", (fx) => { mkdirSync(join(fx.repo, "..", "wt-run-a"), { recursive: true }); return { path: join(fx.repo, "..", "wt-run-a") }; }],
  ["only the local branch exists", (fx) => { sh(fx.repo, ["branch", "cp/run-a"]); }],
  ["the primary checkout is on another branch", (fx) => { sh(fx.repo, ["checkout", "-q", "-b", "other"]); }],
  ["the folder is untracked", (fx) => ({ untracked: true })],
  ["the run is not at pr-checks", (fx) => ({ patch: { stage: "implementing" } })],
  ["an archive has the same ref but a different PR", (fx) => ({ path: fx.repo, archive: { pr: { number: 99 } } })],
  ["an archive has the same id but another ticket", (fx) => ({ path: fx.repo, archive: { source: { ref: "files:OTHER-1" } } })],
];
for (const [name, arrange] of cases) {
  test(`stays active: ${name}`, (t) => {
    const fx = fixture(1);
    t.after(() => fx.cleanup());
    const tmp = forRun(fx, "run-a");
    const a = readyTicket(tmp, { title: "First" }), b = readyTicket(tmp, { title: "Second" });
    ok(cp(tmp, ["new", "--ticket", a, "--id", "run-a"]));
    const dir = join(fx.repo, "context", "changes", "run-a"), f = join(dir, "run.json");
    const base = JSON.parse(readFileSync(f, "utf8"));
    const extra = arrange(fx) || {};
    writeFileSync(f, JSON.stringify({ ...base, ...MIRROR, ...(extra.patch || {}), repository: { ...base.repository, baseBranch: "main" }, worktree: { ...base.worktree, path: extra.path || join(fx.repo, "..", "gone-run-a") } }, null, 2));
    if (!extra.untracked) { sh(fx.repo, ["add", "-A", "context/changes"]); sh(fx.repo, ["commit", "-q", "-m", "mirror"]); }
    if (extra.archive) {
      const dest = join(commonDir(fx.repo), "cp", "closed", `run-a-${Date.now()}`);
      mkdirSync(join(dest, ".."), { recursive: true });
      cpSync(dir, dest, { recursive: true });
      archiveAsClosed(dest, extra.archive);
    }
    const run = JSON.parse(readFileSync(f, "utf8"));
    assert.equal(isClosedRun(fx.repo, "run-a", run), false);
    const r = cp(tmp, ["new", "--ticket", b, "--id", "run-b"]);
    assert.equal(r.out.code, "parallel-limit");
    assert.equal(holderLive({ root: fx.repo }, "run-a"), true, "its QA port reservation stays held");
  });
}

test("a merged mirror does not hold a QA port reservation", (t) => {
  const fx = fixture(2);
  t.after(() => fx.cleanup());
  const tmp = forRun(fx, "run-a");
  ok(cp(tmp, ["new", "--ticket", readyTicket(tmp, { title: "First" }), "--id", "run-a"]));
  assert.equal(holderLive({ root: fx.repo }, "run-a"), true, "a live run holds its port");
  mergeBoth(fx, ["run-a"], { archive: false });
  assert.equal(holderLive({ root: fx.repo }, "run-a"), false);
});
