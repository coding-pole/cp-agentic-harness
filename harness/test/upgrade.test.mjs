// cp upgrade (S09-AC-2): across versions with a temporary clone that has a patched RUNNER_VERSION and CHANGELOG entries
// (the real runner version is not bumped here). A crash-point test patches the clone's setup to fail after the runner is replaced.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { changelogBetween, parseFrom } from "../lib/commands/upgrade.mjs";
import { RUNNER_VERSION, runnerHash } from "../lib/state.mjs";
import { isClosedRun } from "../lib/commands/intake.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const NEW = RUNNER_VERSION.replace(/^(\d+)\.(\d+)\..*$/, (_, major, minor) => `${major}.${Number(minor) + 1}.0`); // always newer than this checkout
/** A patch release between the installed version and NEW. */
const PATCH = RUNNER_VERSION.replace(/\d+$/, (n) => Number(n) + 1);
const sh = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

let base, clone;
const CHANGELOG = `# Changelog

## ${NEW} — 2026-12-20

Feature release.

### Added

- Something new.

## ${PATCH} — 2026-12-12

Patch.

### Fixed

- Something small.

## ${RUNNER_VERSION} — 2026-12-08

Already installed.
`;

/** A copy of the harness checkout that claims to be a newer version, with one changed skill and a changelog. */
function makeClone(dir, version = NEW) {
  mkdirSync(dir, { recursive: true });
  for (const f of ["harness", "skills", "setup.mjs", "package.json"]) cpSync(join(ROOT, f), join(dir, f), { recursive: true, filter: (p) => basename(p) !== "node_modules" });
  const state = join(dir, "harness/lib/state.mjs");
  writeFileSync(state, readFileSync(state, "utf8").replace(`RUNNER_VERSION = "${RUNNER_VERSION}"`, `RUNNER_VERSION = "${version}"`));
  appendFileSync(join(dir, "skills/cp-run/SKILL.md"), "\nA line the new version adds.\n");
  writeFileSync(join(dir, "CHANGELOG.md"), CHANGELOG);
  return dir;
}

/** A consuming checkout from the previous upgrade attempt-predicate, without depending on repository history. */
function makePreviousAttemptPredicateCheckout(dir) {
  mkdirSync(dir, { recursive: true });
  for (const f of ["harness", "skills", "setup.mjs", "package.json"]) cpSync(join(ROOT, f), join(dir, f), { recursive: true, filter: (p) => basename(p) !== "node_modules" });
  const file = join(dir, "harness/lib/commands/upgrade.mjs");
  const source = readFileSync(file, "utf8");
  const current = 'if (run.stage !== "closed" && !(mergedV2Mirror && isClosedRun(root, id, run, { requireMergedV2Archive: true })) && run.attempt && !run.attempt.finishedAt) out.push(id);';
  const previous = 'if (run.stage !== "closed" && run.attempt && !run.attempt.finishedAt) out.push(id);';
  assert.ok(source.includes(current), "the fixture source must contain the exact current predicate before replacement");
  writeFileSync(file, source.replace(current, previous));
  assert.ok(readFileSync(file, "utf8").includes(previous), "the explicit previous-attempt predicate replacement must be present");
  return dir;
}

before(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "cp-upgrade-test-")));
  clone = makeClone(join(base, "clone"));
});
after(() => rmSync(base, { recursive: true, force: true }));

/** A repository with the current checkout installed (runner and Claude skills), one commit. */
function target(name, from = ROOT) {
  const repo = join(base, name);
  mkdirSync(repo);
  sh(repo, "init", "-q", "-b", "main");
  sh(repo, "config", "user.name", "T"); sh(repo, "config", "user.email", "t@example.invalid"); sh(repo, "config", "commit.gpgsign", "false");
  const r = spawnSync(process.execPath, [join(from, "setup.mjs"), repo, "--agent", "claude"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  sh(repo, "add", "-A"); sh(repo, "commit", "-q", "-m", "setup");
  return repo;
}
const cp = (repo, ...args) => {
  const r = spawnSync(process.execPath, [join(repo, ".cp/harness/bin/cp.mjs"), ...args, "--json"], { cwd: repo, encoding: "utf8" });
  return { status: r.status, out: JSON.parse(r.stdout.trim().split("\n").pop()), stderr: r.stderr };
};
const fixedSourceCp = (repo, ...args) => {
  const r = spawnSync(process.execPath, [join(ROOT, "harness/bin/cp.mjs"), ...args, "--json"], { cwd: repo, encoding: "utf8" });
  return { status: r.status, out: JSON.parse(r.stdout.trim().split("\n").pop()), stderr: r.stderr };
};
const version = (repo) => JSON.parse(readFileSync(join(repo, ".cp/harness/VERSION.json"), "utf8"));
const skill = (repo) => readFileSync(join(repo, ".claude/skills/cp-run/SKILL.md"), "utf8");

test("changelogBetween returns the sections after the installed version up to the target, newest first", () => {
  const e = changelogBetween(CHANGELOG, RUNNER_VERSION, NEW);
  assert.deepEqual(e.map((x) => x.version), [NEW, PATCH]);
  assert.equal(e[0].date, "2026-12-20");
  assert.match(e[0].text, /Something new/);
  assert.deepEqual(changelogBetween(CHANGELOG, PATCH, NEW).map((x) => x.version), [NEW]);
  assert.deepEqual(changelogBetween(CHANGELOG, NEW, NEW), []);
});

test("parseFrom: an existing folder is a path; a URL takes an optional @tag; anything else is refused", () => {
  assert.deepEqual(parseFrom(base), { location: base, tag: null, url: false });
  assert.deepEqual(parseFrom("https://example.com/o/r.git@v0.6.0"), { location: "https://example.com/o/r.git", tag: "v0.6.0", url: true });
  assert.deepEqual(parseFrom("git@github.com:o/r.git"), { location: "git@github.com:o/r.git", tag: null, url: true });
  assert.deepEqual(parseFrom("git@github.com:o/r.git@v1"), { location: "git@github.com:o/r.git", tag: "v1", url: true });
  assert.throws(() => parseFrom("/no/such/folder-xyz"), (e) => e.code === "from-invalid");
});

test("S09-AC-2: a dry run reports the versions, the changelog entries and the changed skills, and changes nothing", () => {
  const repo = target("dry");
  const before = JSON.stringify(version(repo));
  const r = cp(repo, "upgrade", "--from", clone, "--dry-run");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.out.result, "pass");
  assert.equal(r.out.from, RUNNER_VERSION);
  assert.equal(r.out.to, NEW);
  assert.deepEqual(r.out.changelog.map((e) => e.version), [NEW, PATCH]);
  assert.deepEqual(r.out.changedSkills, ["cp-run"]);
  assert.equal(r.out.dryRun, true);
  assert.equal(r.out.blocked, false);
  assert.equal(JSON.stringify(version(repo)), before);
  assert.doesNotMatch(skill(repo), /a line the new version adds/i);
});

test("S09-AC-2: the upgrade replaces the runner and the skills, records the source, and commits nothing", () => {
  const repo = target("real");
  const head = sh(repo, "rev-parse", "HEAD");
  const r = cp(repo, "upgrade", "--from", clone);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.out.to, NEW);
  assert.deepEqual(r.out.changedSkills, ["cp-run"]);
  assert.equal(version(repo).version, NEW);
  assert.deepEqual(version(repo).source, { location: clone, tag: null });
  assert.match(skill(repo), /a line the new version adds/i);
  assert.match(readFileSync(join(repo, ".cp/harness/lib/state.mjs"), "utf8"), new RegExp(`RUNNER_VERSION = "${NEW}"`));
  assert.equal(sh(repo, "rev-parse", "HEAD"), head, "no commit was made");
  assert.match(sh(repo, "status", "--porcelain"), /\.cp\/harness/, "the changes are left for the user to commit");
  // The upgraded runner works, and a second upgrade finds nothing to do.
  const again = cp(repo, "upgrade", "--from", clone);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.out.upToDate, true);
});

test("upgrade without --from uses the source recorded in VERSION.json", () => {
  const repo = target("recorded");
  const r = cp(repo, "upgrade", "--dry-run");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.out.source.location, ROOT);
  assert.equal(r.out.upToDate, true);
});

test("S09-AC-2: an open attempt blocks the upgrade; a dry run says so", () => {
  const repo = target("attempt");
  const dir = join(repo, "context/changes/order-cancel");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "run.json"), JSON.stringify({ stage: "implementing", attempt: { id: "A1", startedAt: "2026-12-10T00:00:00Z", finishedAt: null } }));
  const dry = cp(repo, "upgrade", "--from", clone, "--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(dry.out.blocked, true);
  assert.deepEqual(dry.out.openAttempts, ["order-cancel"]);
  const before = JSON.stringify(version(repo));
  const r = cp(repo, "upgrade", "--from", clone);
  assert.equal(r.status, 13);
  assert.equal(r.out.code, "attempts-open");
  assert.match(r.out.say, /order-cancel/);
  assert.equal(JSON.stringify(version(repo)), before);
  assert.doesNotMatch(skill(repo), /a line the new version adds/i);
  // A finished attempt does not block.
  writeFileSync(join(dir, "run.json"), JSON.stringify({ stage: "implementing", attempt: { id: "A1", finishedAt: "2026-12-10T01:00:00Z" } }));
  assert.equal(cp(repo, "upgrade", "--from", clone).status, 0);
});

test("the fixed source CLI clears the previous vendored false blocker for same-version preview and apply", () => {
  const previous = makePreviousAttemptPredicateCheckout(join(base, "previous-attempt-predicate"));
  const previousUpgradeSource = readFileSync(join(previous, "harness/lib/commands/upgrade.mjs"), "utf8");
  assert.match(previousUpgradeSource, /if \(run\.stage !== "closed" && run\.attempt && !run\.attempt\.finishedAt\) out\.push\(id\);/);
  const repo = target("closed-mirror", previous);
  const id = "ticket-6-scaffold-r2";
  const run = {
    schemaVersion: 2,
    changeId: id,
    workflowVersion: "cp-workflow@2",
    stage: "pr-checks",
    status: "active",
    source: { kind: "ticket", ref: "github:6" },
    repository: { baseBranch: "main" },
    worktree: { path: join(repo, "../missing-worktree"), branch: "cp/ticket-6-scaffold-r2" },
    pr: { number: 14 },
    attempt: { id: "A1", startedAt: "2026-12-10T00:00:00Z", finishedAt: null },
  };
  const mirror = join(repo, "context/changes", id);
  mkdirSync(mirror, { recursive: true });
  writeFileSync(join(mirror, "run.json"), JSON.stringify(run));
  const closed = join(repo, ".git/cp/closed", `${id}-1796940000000`);
  mkdirSync(closed, { recursive: true });
  writeFileSync(join(closed, "run.json"), JSON.stringify({ ...run, stage: "closed", status: "closed" }));
  writeFileSync(join(closed, "events.jsonl"), `${JSON.stringify({ type: "CLOSED", outcome: "merged", pr: 14 })}\n`);

  const oldCliPreview = cp(repo, "upgrade", "--from", ROOT, "--dry-run");
  assert.equal(oldCliPreview.status, 0, oldCliPreview.stderr);
  assert.deepEqual(oldCliPreview.out.openAttempts, [id]);
  assert.equal(oldCliPreview.out.blocked, true, "the fixture's own vendored CLI reproduces the previous false blocker");

  const oldHash = version(repo).hash;
  const preview = fixedSourceCp(repo, "upgrade", "--from", ROOT, "--dry-run");
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual(preview.out.openAttempts, []);
  assert.equal(preview.out.blocked, false);
  assert.equal(preview.out.upToDate, false, "same-version source content differs");
  assert.deepEqual(preview.out.changedSkills, []);
  assert.match(preview.out.say, /0 skill\(s\) changed/);

  const upgraded = fixedSourceCp(repo, "upgrade", "--from", ROOT);
  assert.equal(upgraded.status, 0, upgraded.stderr);
  assert.equal(upgraded.out.installed, true);
  assert.equal(version(repo).version, RUNNER_VERSION);
  assert.notEqual(version(repo).hash, oldHash, "the fixed runner content hash was installed");
  assert.equal(version(repo).hash, runnerHash());
  assert.deepEqual(cp(repo, "upgrade", "--from", ROOT, "--dry-run").out.openAttempts, []);
});

test("legacy archive matching remains available to regular eligibility but does not hide live upgrade attempts", () => {
  const repo = target("legacy-archive");
  const id = "legacy-run";
  const run = { stage: "pr-checks", status: "active", source: { ref: "github:6" }, pr: { number: null }, attempt: { id: "A1", finishedAt: null } };
  const mirror = join(repo, "context/changes", id);
  mkdirSync(mirror, { recursive: true });
  writeFileSync(join(mirror, "run.json"), JSON.stringify(run));
  const closed = join(repo, ".git/cp/closed", `${id}-1796940000000`);
  mkdirSync(closed, { recursive: true });
  writeFileSync(join(closed, "run.json"), JSON.stringify({ stage: "closed", source: { ref: "github:6" }, pr: { number: null } }));
  assert.equal(isClosedRun(repo, id, run), true, "the shared eligibility helper keeps its original legacy archive match");
  const dry = cp(repo, "upgrade", "--from", ROOT, "--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(dry.out.openAttempts, [id], "the stricter upgrade proof leaves a legacy live attempt blocked");
  assert.equal(dry.out.blocked, true);
});

test("a tracked mirror without a closed archive still blocks an upgrade", () => {
  const repo = target("tracked-mirror-no-archive");
  const id = "ticket-6-scaffold-r2";
  const run = {
    schemaVersion: 2, changeId: id, workflowVersion: "cp-workflow@2", stage: "pr-checks", status: "active",
    source: { kind: "ticket", ref: "github:6" }, repository: { baseBranch: "main" },
    worktree: { path: join(repo, "../missing-worktree"), branch: `cp/${id}` },
    pr: { number: 14 }, attempt: { id: "A1", finishedAt: null },
  };
  const mirror = join("context/changes", id, "run.json");
  mkdirSync(dirname(join(repo, mirror)), { recursive: true });
  writeFileSync(join(repo, mirror), JSON.stringify(run));
  sh(repo, "add", "--", mirror);
  sh(repo, "commit", "-qm", "Merge run mirror");

  assert.equal(isClosedRun(repo, id, run), true, "eligibility still recognizes the tracked mirror");
  const dry = cp(repo, "upgrade", "--from", clone, "--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(dry.out.openAttempts, [id]);
  assert.equal(dry.out.blocked, true);
});

test("only a genuine closed v2 merged-PR mirror gets the upgrade exemption", (t) => {
  const cases = [
    ["v1 mirror with a matching archive", { mirror: { schemaVersion: 1 }, archive: { schemaVersion: 1 } }],
    ["v1 mirror with null PR identity and matching archive", { mirror: { schemaVersion: 1, pr: { number: null } }, archive: { schemaVersion: 1, pr: { number: null } } }],
    ["v2 mirror with null PR identity", { mirror: { pr: { number: null } } }],
    ["v2 mirror at the wrong stage", { mirror: { stage: "implementing" } }],
    ["malformed archive event", { archiveEvents: "not-json\n" }],
    ["archive without a merged close event", { archiveEvents: `${JSON.stringify({ type: "CLOSED", outcome: "abandoned", pr: 14 })}\n` }],
    ["archive whose run is not closed", { archive: { status: "active" } }],
  ];
  for (const [index, [label, patch]] of cases.entries()) {
    const repo = target(`invalid-closed-${index}`);
    const id = "ticket-6-scaffold-r2";
    const run = {
      schemaVersion: 2, changeId: id, workflowVersion: "cp-workflow@2", stage: "pr-checks", status: "active",
      source: { kind: "ticket", ref: "github:6" }, repository: { baseBranch: "main" },
      worktree: { path: join(repo, "../missing-worktree"), branch: "cp/ticket-6-scaffold-r2" },
      pr: { number: 14 }, attempt: { id: "A1", startedAt: "2026-12-10T00:00:00Z", finishedAt: null },
      ...patch.mirror,
    };
    const mirror = join(repo, "context/changes", id);
    mkdirSync(mirror, { recursive: true });
    writeFileSync(join(mirror, "run.json"), JSON.stringify(run));
    const closed = join(repo, ".git/cp/closed", `${id}-1796940000000`);
    mkdirSync(closed, { recursive: true });
    writeFileSync(join(closed, "run.json"), JSON.stringify({ ...run, stage: "closed", status: "closed", ...patch.archive }));
    writeFileSync(join(closed, "events.jsonl"), patch.archiveEvents ?? `${JSON.stringify({ type: "CLOSED", outcome: "merged", pr: 14 })}\n`);
    const dry = cp(repo, "upgrade", "--from", clone, "--dry-run");
    assert.equal(dry.status, 0, dry.stderr);
    assert.deepEqual(dry.out.openAttempts, [id], label);
    assert.equal(dry.out.blocked, true, label);
    t.after(() => rmSync(repo, { recursive: true, force: true }));
  }
});

test("S09-AC-2: when the install fails midway, the previous runner and skills are restored (crash point after the runner is replaced)", () => {
  const crashing = makeClone(join(base, "clone-crash"));
  const setupPath = join(crashing, "setup.mjs");
  const src = readFileSync(setupPath, "utf8");
  const marker = "  // 2. Skills, once per distinct directory.";
  assert.ok(src.includes(marker));
  writeFileSync(setupPath, src.replace(marker, `  if (existsSync(join(top, ".cp/harness/VERSION.json"))) throw new Error("crash after the runner was replaced");\n${marker}`));
  const repo = target("crash");
  const snapshot = (p) => readFileSync(join(repo, p), "utf8");
  const files = [".cp/harness/VERSION.json", ".cp/harness/bin/cp.mjs", ".cp/harness/lib/state.mjs", ".claude/skills/cp-run/SKILL.md", ".claude/skills/cp-groom/SKILL.md"];
  const old = files.map(snapshot);
  const r = cp(repo, "upgrade", "--from", crashing);
  assert.equal(r.status, 13);
  assert.equal(r.out.code, "upgrade-failed");
  assert.deepEqual(files.map(snapshot), old, "the previous harness is back, byte for byte");
  assert.equal(version(repo).version, RUNNER_VERSION);
  assert.equal(sh(repo, "status", "--porcelain"), "", "the working tree is as it was");
  // The restored runner still works.
  assert.equal(cp(repo, "tracker", "status").out.gate, "tracker status");
});

test("a downgrade is refused unless --allow-downgrade is given", () => {
  const repo = target("down", clone);
  assert.equal(version(repo).version, NEW);
  const r = cp(repo, "upgrade", "--from", ROOT);
  assert.equal(r.status, 13);
  assert.equal(r.out.code, "downgrade");
  assert.equal(version(repo).version, NEW);
  const ok = cp(repo, "upgrade", "--from", ROOT, "--allow-downgrade");
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(version(repo).version, RUNNER_VERSION);
});

test("a git address with @tag is cloned and installed", () => {
  const origin = join(base, "origin");
  makeClone(origin);
  sh(origin, "init", "-q", "-b", "main");
  sh(origin, "config", "user.name", "T"); sh(origin, "config", "user.email", "t@example.invalid"); sh(origin, "config", "commit.gpgsign", "false");
  sh(origin, "add", "-A"); sh(origin, "commit", "-q", "-m", "release");
  sh(origin, "tag", `v${NEW}`);
  const repo = target("url");
  const url = `file://${origin}`;
  const r = cp(repo, "upgrade", "--from", `${url}@v${NEW}`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(version(repo).version, NEW);
  assert.deepEqual(version(repo).source, { location: url, tag: `v${NEW}` });
  const bad = cp(repo, "upgrade", "--from", `${url}@v9.9.9`, "--dry-run");
  assert.equal(bad.status, 13);
  assert.equal(bad.out.code, "fetch-failed");
});

test("a folder that is not a harness checkout is refused; so is a repository without the harness", () => {
  const repo = target("invalid");
  const empty = join(base, "empty");
  mkdirSync(empty);
  const r = cp(repo, "upgrade", "--from", empty);
  assert.equal(r.status, 13);
  assert.equal(r.out.code, "source-invalid");
  const bare = join(base, "bare");
  mkdirSync(bare);
  sh(bare, "init", "-q", "-b", "main");
  mkdirSync(join(bare, ".cp"));
  assert.ok(!existsSync(join(bare, ".cp/harness")));
  const n = spawnSync(process.execPath, [join(repo, ".cp/harness/bin/cp.mjs"), "upgrade", "--from", clone, "--json"], { cwd: bare, encoding: "utf8" });
  assert.equal(JSON.parse(n.stdout.trim().split("\n").pop()).code, "not-installed");
});

test("F1: a --from or tag that git could read as an option, or an ext:: transport, is refused without running git", () => {
  for (const bad of ["--upload-pack=touch /tmp/pwn.git", "-x.git", "ext::sh -c touch% /tmp/pwn.git", "https://example.com/r.git@--upload-pack=x"]) {
    assert.throws(() => parseFrom(bad), (e) => e.code === "from-invalid", bad);
  }
  // end to end, with a git that records any call
  const shim = join(base, "shim"); mkdirSync(shim, { recursive: true });
  const marker = join(base, "git-was-run");
  writeFileSync(join(shim, "git"), `#!/bin/sh\nfor a in "$@"; do if [ "$a" = clone ]; then touch ${JSON.stringify(marker)}; exit 1; fi; done\nexec ${JSON.stringify(execFileSync("which", ["git"], { encoding: "utf8" }).trim())} "$@"\n`, { mode: 0o755 });
  const run = (repo, ...args) => {
    const r = spawnSync(process.execPath, [join(repo, ".cp/harness/bin/cp.mjs"), ...args, "--json"], { cwd: repo, encoding: "utf8", env: { ...process.env, PATH: `${shim}:${process.env.PATH}` } });
    return { status: r.status, out: JSON.parse(r.stdout.trim().split("\n").pop()) };
  };
  const repo = target("f1");
  for (const from of ["--upload-pack=touch /tmp/pwn.git", "ext::sh -c touch% /tmp/pwn", "https://example.com/r.git@--upload-pack=x"]) {
    const r = run(repo, "upgrade", "--from", from);
    assert.notEqual(r.status, 0, from);
    // the CLI's own flag parser may refuse a leading-dash value first (usage); either way it is refused
    assert.ok(["from-invalid", "usage"].includes(r.out.code), `${from}: ${r.out.code}`);
  }
  const vf = join(repo, ".cp/harness/VERSION.json");
  const v = JSON.parse(readFileSync(vf, "utf8"));
  for (const source of [{ location: "--upload-pack=touch /tmp/pwn.git" }, { location: "ext::sh -c touch% /tmp/pwn.git" }, { location: "https://example.com/r.git", tag: "--upload-pack=x" }]) {
    writeFileSync(vf, JSON.stringify({ ...v, source }));
    const r = run(repo, "upgrade");
    assert.notEqual(r.status, 0, JSON.stringify(source));
    assert.equal(r.out.code, "from-invalid", JSON.stringify(source));
  }
  assert.equal(existsSync(marker), false, "git must not have been run");
});
