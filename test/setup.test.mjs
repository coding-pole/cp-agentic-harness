// setup.mjs: runner + skills + agent guard for each supported agent, in throwaway repositories. No network.
// Run: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, lstatSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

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
