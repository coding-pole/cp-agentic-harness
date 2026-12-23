// setup.mjs: runner + skills + agent guard for each supported agent, in throwaway repositories. No network.
// Run: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, lstatSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { RUNNER_VERSION, WORKFLOW } from "../harness/lib/state.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SETUP = join(ROOT, "setup.mjs");
const SKILLS = readdirSync(join(ROOT, "skills")).filter((n) => n.startsWith("cp-")).sort();

function withRepo(fn) {
  return () => {
    const repo = mkdtempSync(join(tmpdir(), "cp-setup-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repo });
      fn(repo);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  };
}
const write = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s); };
const setup = (...args) => spawnSync(process.execPath, [SETUP, ...args], { encoding: "utf8", env: { ...process.env, CP_AGENT_SESSION: "" } });

test("--agent claude,codex vendors the runner and installs skills for both, with no agent guard", withRepo((repo) => {
  const r = setup(repo, "--agent", "claude,codex");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(repo, ".cp/harness/bin/cp.mjs")));
  const metadata = JSON.parse(readFileSync(join(repo, ".cp/harness/VERSION.json"), "utf8"));
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.equal(metadata.version, RUNNER_VERSION);
  assert.equal(metadata.version, pkg.version);
  assert.equal(metadata.workflow, WORKFLOW);
  assert.ok(existsSync(join(repo, ".cp/repository-profile.yaml")));
  for (const dir of [".claude/skills", ".agents/skills"]) {
    assert.deepEqual(readdirSync(join(repo, dir)).sort(), SKILLS);
    assert.ok(existsSync(join(repo, dir, "cp-run/SKILL.md")));
    assert.ok(!existsSync(join(repo, dir, "cp-run/test")), "skill tests are not installed");
  }
  assert.ok(!existsSync(join(repo, ".claude/settings.local.json")), "no agent guard is written (decisions are relayed with cp decide)");
  assert.ok(!existsSync(join(repo, ".codex/config.toml")));
  // An installed skill script finds the vendored runner.
  const ins = spawnSync(process.execPath, [join(repo, ".agents/skills/cp-plan/scripts/cp-plan.mjs"), "inspect", "--id", "demo"], { cwd: repo, encoding: "utf8" });
  assert.doesNotMatch(ins.stdout + ins.stderr, /runner-missing/);
}));

test("a repeat setup repairs stale version metadata with matching content hashes", withRepo((repo) => {
  const first = setup(repo, "--agent", "claude");
  assert.equal(first.status, 0, first.stderr);
  const file = join(repo, ".cp/harness/VERSION.json");
  const original = JSON.parse(readFileSync(file, "utf8"));
  write(file, JSON.stringify({ ...original, version: "0.5.0", workflow: "cp-workflow@1" }));
  const again = setup(repo, "--agent", "claude");
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), original);
}));

test("agents are detected from the repository; none detected is an error", withRepo((repo) => {
  const none = setup(repo);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /no agent detected/);
  assert.ok(!existsSync(join(repo, ".cp")), "nothing is installed when no agent is chosen");
  write(join(repo, "AGENTS.md"), "# Agents\n");
  const r = setup(repo);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(repo, ".agents/skills/cp-plan/SKILL.md")));
  assert.ok(!existsSync(join(repo, ".claude/skills")), "Claude Code was not detected");
}));

test("a re-run is idempotent; changed skills are kept unless --force", withRepo((repo) => {
  assert.equal(setup(repo, "--agent", "claude").status, 0);
  const again = setup(repo, "--agent", "claude");
  assert.equal(again.status, 0);
  assert.match(again.stdout, new RegExp(`${SKILLS.length} unchanged`));
  appendFileSync(join(repo, ".claude/skills/cp-run/SKILL.md"), "local edit\n");
  const conflict = setup(repo, "--agent", "claude");
  assert.equal(conflict.status, 3);
  assert.match(conflict.stdout, /left cp-run as is/);
  assert.match(readFileSync(join(repo, ".claude/skills/cp-run/SKILL.md"), "utf8"), /local edit/);
  const forced = setup(repo, "--agent", "claude", "--force");
  assert.equal(forced.status, 0, forced.stderr);
  assert.doesNotMatch(readFileSync(join(repo, ".claude/skills/cp-run/SKILL.md"), "utf8"), /local edit/);
}));

test("existing Codex config is left untouched", withRepo((repo) => {
  write(join(repo, ".codex/config.toml"), 'model = "x"\n');
  assert.equal(setup(repo, "--agent", "codex").status, 0);
  assert.equal(readFileSync(join(repo, ".codex/config.toml"), "utf8"), 'model = "x"\n');
}));

test("--link, --skills-dir, and the retired --no-agent-guard flag is accepted", withRepo((repo) => {
  const r = setup(repo, "--agent", "cursor,copilot", "--skills-dir", "tools/skills", "--link", "--no-agent-guard");
  assert.equal(r.status, 0, r.stderr);
  for (const dir of [".cursor/skills", ".github/skills", "tools/skills"]) assert.ok(lstatSync(join(repo, dir, "cp-run")).isSymbolicLink(), dir);
  assert.ok(!existsSync(join(repo, ".claude/settings.local.json")));
  assert.doesNotMatch(r.stdout, /CP_AGENT_SESSION/);
}));

test("bad input is rejected before anything is written", withRepo((repo) => {
  assert.match(setup(repo, "--agent", "nope").stderr, /unknown agent nope/);
  assert.match(setup(repo, "--agent", "claude", "--skills-dir", "../out").stderr, /must be inside the target repository/);
  assert.match(setup(repo, "--agent", "claude", "--skills-dir", ".cp/skills").stderr, /protected path/);
  assert.ok(!existsSync(join(repo, ".cp")));
  assert.match(setup(join(repo, "missing"), "--agent", "claude").stderr, /does not exist/);
}));

// ---------------------------------------------------------------- S09: one command, one next step

const NEXT_LINE = "Open your agent here and say: set up the harness";
const SHARED = join(ROOT, "skills", "_shared", "references");
const SHARED_FILES = readdirSync(SHARED).filter((f) => f.endsWith(".md")).sort();

test("S09-AC-1: a fresh repository gets a short success block that ends with exactly one next-step line", withRepo((repo) => {
  const r = setup(repo, "--agent", "claude");
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trimEnd().split("\n");
  assert.equal(lines[lines.length - 1], NEXT_LINE);
  assert.equal(r.stdout.split(NEXT_LINE).length - 1, 1, "the next step is said once");
  assert.equal(lines.filter((l) => /\bsay:|^next:/.test(l)).length, 1, "no other next-step line");
  assert.ok(lines.length <= 8, `a short block, got ${lines.length} lines`);
  assert.doesNotMatch(r.stdout, /cp-onboard|cp start|alias|cp\.mjs/, "no runner command is shown");
  // A re-run says the same single line.
  const again = setup(repo, "--agent", "claude");
  assert.equal(again.stdout.trimEnd().split("\n").pop(), NEXT_LINE);
  assert.equal(again.stdout.split(NEXT_LINE).length - 1, 1);
}));

test("S09-AC-1: a conflict replaces the next step with the one re-run line", withRepo((repo) => {
  assert.equal(setup(repo, "--agent", "claude").status, 0);
  appendFileSync(join(repo, ".claude/skills/cp-run/SKILL.md"), "local edit\n");
  const r = setup(repo, "--agent", "claude");
  assert.equal(r.status, 3);
  assert.doesNotMatch(r.stdout, new RegExp(NEXT_LINE));
  assert.match(r.stdout.trimEnd().split("\n").pop(), /--force/);
}));

test("S09-AC-1: the shared references are installed into every skill, and cp-setup is installed", withRepo((repo) => {
  assert.equal(setup(repo, "--agent", "claude,codex").status, 0);
  assert.ok(SKILLS.includes("cp-setup"));
  for (const dir of [".claude/skills", ".agents/skills"]) {
    for (const skill of SKILLS) {
      for (const f of SHARED_FILES) {
        const p = join(repo, dir, skill, "references", f);
        assert.ok(existsSync(p), `${dir}/${skill} has no references/${f}`);
        assert.equal(readFileSync(p, "utf8"), readFileSync(join(SHARED, f), "utf8"), `${dir}/${skill}/references/${f}`);
        assert.ok(!lstatSync(p).isSymbolicLink(), "a copy, not a link, in an installed skill");
      }
    }
    for (const f of ["tracker-linear.md", "tracker-github.md"]) assert.ok(existsSync(join(repo, dir, "cp-setup/references", f)), f);
  }
  assert.ok(!existsSync(join(repo, ".claude/skills/cp-setup/test")), "skill tests are not installed");
}));

test("S09: context/tracker-cache/ is added to .gitignore once, keeping what was there", withRepo((repo) => {
  write(join(repo, ".gitignore"), "node_modules/");
  assert.equal(setup(repo, "--agent", "claude").status, 0);
  assert.equal(setup(repo, "--agent", "claude").status, 0);
  const lines = readFileSync(join(repo, ".gitignore"), "utf8").split("\n").filter(Boolean);
  assert.deepEqual(lines, ["node_modules/", "context/tracker-cache/"]);
}));

test("S09: a fresh repository without a .gitignore gets one, and VERSION.json records where the runner came from", withRepo((repo) => {
  assert.equal(setup(repo, "--agent", "claude").status, 0);
  assert.equal(readFileSync(join(repo, ".gitignore"), "utf8"), "context/tracker-cache/\n");
  const v = JSON.parse(readFileSync(join(repo, ".cp/harness/VERSION.json"), "utf8"));
  assert.equal(v.source.location, ROOT);
  assert.equal(v.source.tag, null);
}));

// Greenfield detection (#19): the installed cp-* skills are not application code, other files in a skills directory still are.
const { codeFiles } = await import("../harness/lib/commands/onboard.mjs");
const AGENT_DIRS = setup("--list-agents").stdout.trim().split("\n").map((l) => l.trim().split(/\s+/)).map((c) => [c[0], c[c.length - 1]]);
const gitIn = (repo, ...a) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false", ...a], { cwd: repo, stdio: "pipe" });

for (const [agent, dir] of AGENT_DIRS) {
  test(`codeFiles ignores the cp-* skills installed for ${agent}, not other scripts in ${dir}`, withRepo((repo) => {
    write(join(repo, "README.md"), "# x\n");
    const r = setup(repo, "--agent", agent);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(codeFiles(repo), []);
    gitIn(repo, "add", "-A");
    gitIn(repo, "commit", "-q", "-m", "setup");
    assert.deepEqual(codeFiles(repo), []);
    write(join(repo, dir, "demo/scripts/x.mjs"), "export {};\n");
    assert.deepEqual(codeFiles(repo), [`${dir}/demo/scripts/x.mjs`]);
  }));
}

test("codeFiles ignores skills installed with --link (symlinks have no path below the folder)", withRepo((repo) => {
  write(join(repo, "README.md"), "# x\n");
  const r = setup(repo, "--agent", "claude", "--link");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(lstatSync(join(repo, ".claude/skills", SKILLS[0])).isSymbolicLink());
  assert.deepEqual(codeFiles(repo), []);
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-q", "-m", "setup");
  assert.deepEqual(codeFiles(repo), []);
}));
