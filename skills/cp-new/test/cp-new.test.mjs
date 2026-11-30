// cp-new verification: the inspector's cases and the skill → `cp new` round trip against the real
// vendored runner in a throwaway repository. No network, no remote. Run: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const INSPECT = join(HERE, "..", "scripts", "inspect.mjs");
const INSTALL = join(HERE, "..", "..", "..", "harness", "install.mjs");

const sh = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s); };

const PROFILE = (id) => `schema_version: 1
repository: { id: ${id}, remote: origin, base_branch: main }
capabilities:
  full_check: { command: "true", timeout_seconds: 60 }
paths: { source: ["src/**"], tests: ["tests/**"] }
protected_paths: [".cp/**", "CODEOWNERS"]
context_commit: { exclude: ["**/*.log", "**/*.png"] }
ci: { provider: none, required_checks: [] }
publication: { host: github, branch_prefix: "cp/", draft: true, pr_marker: "<!-- cp-run: \${change_id} -->" }
worktree: { root: "../worktrees" }
tracker: { kind: none, read_only: true }
`;

function fixture({ repoId = "acme/app", install = true } = {}) {
  const base = mkdtempSync(join(tmpdir(), "cp-new-"));
  const repo = join(base, "app");
  mkdirSync(repo);
  sh(repo, "git", ["init", "-q", "-b", "main"]);
  sh(repo, "git", ["config", "user.name", "Fixture"]);
  sh(repo, "git", ["config", "user.email", "fixture@example.invalid"]);
  sh(repo, "git", ["config", "commit.gpgsign", "false"]);
  write(join(repo, "src/index.js"), "export {};\n");
  write(join(repo, "docs/specs/csv-export.md"), "# CSV export\r\n\r\nExport orders as CSV.\r\n");
  if (repoId) write(join(repo, ".cp/repository-profile.yaml"), PROFILE(repoId));
  if (install) execFileSync("node", [INSTALL, repo], { encoding: "utf8" });
  sh(repo, "git", ["add", "-A"]);
  sh(repo, "git", ["commit", "-q", "-m", "initial"]);
  return { base, repo, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function inspect(cwd, ...args) {
  const r = spawnSync("node", [INSPECT, ...args], { cwd, encoding: "utf8" });
  return { code: r.status, out: JSON.parse(r.stdout), stderr: r.stderr };
}

function cp(cwd, ...args) {
  const r = spawnSync("node", [".cp/harness/bin/cp.mjs", ...args, "--json"], { cwd, encoding: "utf8" });
  return { code: r.status, out: r.stdout ? JSON.parse(r.stdout) : null, stderr: r.stderr };
}

/** Run the handed-over command string exactly as the operator would paste it. */
function runHandedCommand(cwd, command) {
  const r = spawnSync("sh", ["-c", `${command} --json`], { cwd, encoding: "utf8" });
  return { code: r.status, out: r.stdout ? JSON.parse(r.stdout) : null, stderr: r.stderr };
}

/** Write change.md exactly as SKILL.md §3 prescribes. */
function skillWritesChangeMd(repo, id, { title, kind, ref, intent }) {
  const today = new Date().toISOString().slice(0, 10);
  const notes = intent || "<!-- Free-form notes. status and updated are written by the cp runner only; it mirrors run.json. -->";
  write(join(repo, "context/changes", id, "change.md"),
    `---\nchange_id: ${id}\ntitle: ${JSON.stringify(title)}\nstatus: new\ncreated: ${today}\nupdated: ${today}\narchived_at: null\n---\n\n## Notes\n\nSource: ${kind} ${ref}\n\n${notes}\n`);
}

test("success: fresh → skill writes change.md → prepared → handed cp new creates one record → second start resolves it", (t) => {
  const fx = fixture();
  t.after(fx.cleanup);
  const id = "order-cancel";
  const title = `Let customers cancel "unpaid" orders, if they're not shipped`;

  const fresh = inspect(fx.repo, "--id", id, "--source", "ticket:LIN-123");
  assert.equal(fresh.code, 0);
  assert.equal(fresh.out.case, "fresh");
  assert.equal(fresh.out.repository, "acme/app");
  assert.deepEqual(fresh.out.source, { kind: "ticket", ref: "LIN-123", revision: null });

  skillWritesChangeMd(fx.repo, id, { title, kind: "ticket", ref: "LIN-123", intent: "Customers asked for self-service cancellation." });
  const prepared = inspect(fx.repo, "--id", id, "--source", "ticket:LIN-123");
  assert.equal(prepared.out.case, "prepared");
  assert.equal(prepared.out.changeMd.title, title, "title round-trips through the runner's YAML reader");
  assert.match(prepared.out.command, /^node \.cp\/harness\/bin\/cp\.mjs new order-cancel --source ticket:LIN-123 --title '/);

  const created = runHandedCommand(fx.repo, prepared.out.command);
  assert.equal(created.code, 0, created.stderr);
  assert.equal(created.out.result, "pass");
  assert.equal(created.out.next, `cp gate ${id} baseline`);

  const dir = join(fx.repo, "context/changes", id);
  const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
  assert.equal(run.title, title, "run.json title equals change.md title");
  assert.equal(run.workflowVersion, "cp-workflow@1");
  assert.deepEqual(run.source, { kind: "ticket", ref: "LIN-123", revision: null });
  assert.equal(run.repository.id, "acme/app");
  assert.equal(run.stage, "baseline");
  const cm = readFileSync(join(dir, "change.md"), "utf8");
  assert.match(cm, /^status: baseline$/m, "runner mirrors status into the skill's change.md");
  assert.match(cm, /Customers asked for self-service cancellation\./, "skill-written notes are kept");
  assert.ok(existsSync(join(dir, "discovery/questions.json")));

  // Resume: the same ID resolves to the same record, both through the skill and the runner.
  const before = readFileSync(join(dir, "run.json"), "utf8");
  const again = runHandedCommand(fx.repo, prepared.out.command);
  assert.equal(again.out.code, "resolved");
  const resolved = inspect(fx.repo, "--id", id);
  assert.equal(resolved.code, 0);
  assert.equal(resolved.out.case, "resolved");
  assert.equal(resolved.out.run.stage, "baseline");
  assert.equal(resolved.out.command, undefined, "no cp new is handed over on resume");
  const resolvedWithSource = inspect(fx.repo, "--id", id, "--source", "ticket:LIN-123");
  assert.equal(resolvedWithSource.out.case, "resolved");
  const status = cp(fx.repo, "status", id);
  assert.equal(status.out.run.stage, "baseline");
  assert.equal(status.out.next, `cp gate ${id} baseline`);
  const after = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
  assert.equal(after.createdAt, JSON.parse(before).createdAt, "one durable record: never re-created");
  const events = readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(events.filter((e) => e.type === "RUN_CREATED").length, 1);
  assert.equal(events.filter((e) => e.type === "RUN_RESOLVED").length, 1);
});

test("resume after interruption: change.md written, cp new never ran → prepared keeps the file and re-hands the command", (t) => {
  const fx = fixture();
  t.after(fx.cleanup);
  skillWritesChangeMd(fx.repo, "dark-mode", { title: "Dark mode for the dashboard", kind: "idea", ref: "dark theme" });
  const bytes = readFileSync(join(fx.repo, "context/changes/dark-mode/change.md"), "utf8");
  const noSource = inspect(fx.repo, "--id", "dark-mode");
  assert.equal(noSource.code, 3);
  assert.equal(noSource.out.case, "needs-source");
  const p = inspect(fx.repo, "--id", "dark-mode", "--source", "idea:dark theme");
  assert.equal(p.out.case, "prepared");
  assert.equal(readFileSync(join(fx.repo, "context/changes/dark-mode/change.md"), "utf8"), bytes, "inspector is read-only");
  const r = runHandedCommand(fx.repo, p.out.command);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(readFileSync(join(fx.repo, "context/changes/dark-mode/run.json"), "utf8")).source.ref, "dark theme");
});

test("failure: same ID for a different source is a collision; the runner agrees", (t) => {
  const fx = fixture();
  t.after(fx.cleanup);
  assert.equal(cp(fx.repo, "new", "order-cancel", "--source", "ticket:LIN-123").code, 0);
  const c = inspect(fx.repo, "--id", "order-cancel", "--source", "ticket:LIN-999");
  assert.equal(c.code, 3);
  assert.equal(c.out.case, "id-collision");
  assert.equal(c.out.run.source.ref, "LIN-123");
  const r = cp(fx.repo, "new", "order-cancel", "--source", "ticket:LIN-999");
  assert.equal(r.code, 13);
  assert.equal(r.out.code, "id-collision");
  const repo = inspect(fx.repo, "--id", "order-cancel", "--source", "ticket:LIN-123", "--repo", "other/repo");
  assert.equal(repo.out.case, "id-collision");
});

test("a second ID for a source that already has a run is surfaced", (t) => {
  const fx = fixture();
  t.after(fx.cleanup);
  cp(fx.repo, "new", "order-cancel", "--source", "ticket:LIN-123");
  const f = inspect(fx.repo, "--id", "cancel-orders", "--source", "ticket:LIN-123");
  assert.equal(f.out.case, "fresh");
  assert.deepEqual(f.out.sameSourceRuns, ["order-cancel"]);
});

test("spec source: repo-relative path, LF-normalized revision equals the runner's; outside or missing paths stop", (t) => {
  const fx = fixture();
  t.after(fx.cleanup);
  const f = inspect(fx.repo, "--id", "csv-export", "--source", `spec:@${join(fx.repo, "docs/specs/csv-export.md")}`);
  assert.equal(f.out.case, "fresh");
  assert.equal(f.out.source.ref, "docs/specs/csv-export.md");
  assert.match(f.out.source.revision, /^sha256:[0-9a-f]{64}$/);
  const r = runHandedCommand(fx.repo, f.out.command);
  assert.equal(r.code, 0, r.stderr);
  const run = JSON.parse(readFileSync(join(fx.repo, "context/changes/csv-export/run.json"), "utf8"));
  assert.equal(run.source.revision, f.out.source.revision);
  assert.equal(inspect(fx.repo, "--id", "x-spec", "--source", `spec:${join(fx.base, "outside.md")}`).out.case, "spec-outside-repo");
  assert.equal(inspect(fx.repo, "--id", "x-spec", "--source", "spec:docs/specs/missing.md").out.case, "spec-missing");
});

test("stop cases: bad ID, bad source, kill switch, closed and archived IDs", (t) => {
  const fx = fixture();
  t.after(fx.cleanup);
  for (const bad of ["Order Cancel", "order--cancel", "-x", "9lives", "LIN-123"]) {
    const r = inspect(fx.repo, "--id", bad, "--source", "idea:x");
    assert.equal(r.code, 3, bad);
    assert.equal(r.out.case, "bad-id", bad);
  }
  assert.equal(inspect(fx.repo, "--id", "ok-id", "--source", "jira:X-1").out.case, "bad-source");

  assert.equal(cp(fx.repo, "disable", "--reason", "human takeover").code, 0);
  const d = inspect(fx.repo, "--id", "order-cancel", "--source", "ticket:LIN-1");
  assert.equal(d.out.case, "disabled");
  assert.match(d.out.detail, /human takeover/);
  cp(fx.repo, "enable");

  const common = sh(fx.repo, "git", ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  mkdirSync(join(common, "cp", "closed", "old-change-1764000000000"), { recursive: true });
  assert.equal(inspect(fx.repo, "--id", "old-change", "--source", "idea:x").out.case, "id-closed");
  assert.equal(inspect(fx.repo, "--id", "old", "--source", "idea:x").out.case, "fresh", "prefix of a closed ID is not a match");

  mkdirSync(join(fx.repo, "context/archive/legacy"), { recursive: true });
  assert.equal(inspect(fx.repo, "--id", "legacy", "--source", "idea:x").out.case, "id-archived");

  assert.equal(cp(fx.repo, "new", "gone", "--source", "idea:x").code, 0);
  assert.equal(cp(fx.repo, "close", "gone", "--abandon", "--reason", "test").code, 0);
  assert.equal(inspect(fx.repo, "--id", "gone").out.case, "id-closed");
});

test("repository not ready: no runner, placeholder profile, no profile, linked worktree", (t) => {
  const noRunner = fixture({ install: false });
  t.after(noRunner.cleanup);
  assert.equal(inspect(noRunner.repo, "--id", "a-b", "--source", "idea:x").out.case, "runner-missing");

  const placeholder = fixture({ repoId: "owner/repo" });
  t.after(placeholder.cleanup);
  assert.equal(inspect(placeholder.repo, "--id", "a-b", "--source", "idea:x").out.case, "profile-placeholder");
  assert.equal(inspect(placeholder.repo, "--id", "a-b", "--source", "idea:x", "--repo", "acme/app").out.case, "fresh", "--repo overrides the profile");

  const noProfile = fixture({ repoId: null, install: false });
  t.after(noProfile.cleanup);
  execFileSync("node", [INSTALL, noProfile.repo]); // install writes the template profile …
  rmSync(join(noProfile.repo, ".cp/repository-profile.yaml")); // … remove it to test the missing case
  assert.equal(inspect(noProfile.repo, "--id", "a-b", "--source", "idea:x").out.case, "no-repo-id");

  const wt = join(placeholder.base, "wt");
  sh(placeholder.repo, "git", ["worktree", "add", "-q", wt, "-b", "side"]);
  assert.equal(inspect(wt, "--id", "a-b", "--source", "idea:x").out.case, "not-primary");
});

test("change.md for another ID in the folder is a mismatch, for the skill and for cp new", (t) => {
  const fx = fixture();
  t.after(fx.cleanup);
  skillWritesChangeMd(fx.repo, "order-cancel", { title: "x", kind: "idea", ref: "x" });
  const p = join(fx.repo, "context/changes/order-cancel/change.md");
  writeFileSync(p, readFileSync(p, "utf8").replace("change_id: order-cancel", "change_id: other-id"));
  assert.equal(inspect(fx.repo, "--id", "order-cancel", "--source", "idea:x").out.case, "change-md-mismatch");
  assert.equal(cp(fx.repo, "new", "order-cancel", "--source", "idea:x").out.code, "change-md-mismatch");
});
