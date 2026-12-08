// Lint over every SKILL.md (S01-AC-6): no skill tells the agent to show or hand a runner command to the user, every skill points at
// references/runner.md, and every skill that calls the runner opens with `cp attempt` and ends with `cp advance`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SKILLS = join(dirname(fileURLToPath(import.meta.url)), "..", "skills");
const files = readdirSync(SKILLS).filter((d) => d.startsWith("cp-")).sort().map((d) => ({ name: d, text: readFileSync(join(SKILLS, d, "SKILL.md"), "utf8") }));

// "run `cp start`", "type `cp ...`", "paste ... `cp ...`", and handing the user a block that starts with a node command.
// A prohibition ("never run `cp approve`") tells the agent what not to do, so negated phrases are removed before matching.
const HAND_A_COMMAND = /\b(?:run|runs|type|execute|paste)\b[^.\n]{0,40}`cp /i;
const NEGATED = /\b(?:don't|do not|never|not|doesn't|can't)\s+(?:\w+\s+){0,2}?(?:run|execute|paste|type)\b/gi;
const OPERATOR_RUNS = /the operator runs|operator runs next/i;
const SHOWN_COMMAND = /^\s*(node \.cp\/harness\/bin\/cp\.mjs|cp) \w+/m;
// cp-new is the one skill that never touches an attempt (it runs before a run exists); cp-queue only leads other runs.
const NO_ATTEMPT = new Set(["cp-new", "cp-queue", "cp-run"]);

test("there are skills to lint", () => assert.ok(files.length >= 17));

for (const { name, text } of files) {
  test(`${name}: references references/runner.md`, () => assert.match(text, /references\/runner\.md/));

  test(`${name}: never tells the agent to show or hand a command to the user`, () => {
    const bad = [];
    text.split("\n").forEach((l, i) => {
      if (HAND_A_COMMAND.test(l.replace(NEGATED, "")) || OPERATOR_RUNS.test(l)) bad.push(`${i + 1}: ${l.trim().slice(0, 120)}`);
    });
    assert.deepEqual(bad, []);
    assert.doesNotMatch(text, SHOWN_COMMAND, "a report or example block shows a runner command to the user");
  });

  if (!NO_ATTEMPT.has(name)) {
    test(`${name}: opens with cp attempt and ends with cp advance`, () => {
      assert.match(text, /cp attempt/);
      assert.match(text, /cp advance/);
      assert.ok(text.indexOf("cp attempt") < text.indexOf("cp advance"), "attempt comes before advance");
    });
  }
}

test("cp-run drives the loop with advance and switches on the action kind", () => {
  const run = files.find((f) => f.name === "cp-run").text;
  assert.match(run, /cp advance/);
  for (const k of ["skill", "decision", "wait", "operator", "done"]) assert.match(run, new RegExp("`" + k + "`"));
});

test("setup installs references/runner.md into every installed skill, and a second setup finds them unchanged", async () => {
  const { mkdtempSync, existsSync, rmSync, readFileSync: read } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { execFileSync, spawnSync } = await import("node:child_process");
  const repo = mkdtempSync(join(tmpdir(), "cp-skilltext-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const setup = () => spawnSync(process.execPath, [join(SKILLS, "..", "setup.mjs"), repo, "--agent", "claude"], { encoding: "utf8", env: { ...process.env, CP_AGENT_SESSION: "" } });
    const first = setup();
    assert.equal(first.status, 0, first.stderr);
    const shared = read(join(SKILLS, "_shared", "references", "runner.md"), "utf8");
    for (const { name } of files) {
      const p = join(repo, ".claude", "skills", name, "references", "runner.md");
      assert.ok(existsSync(p), `${name} has no runner.md`);
      assert.equal(read(p, "utf8"), shared);
    }
    assert.ok(!existsSync(join(repo, ".claude", "skills", "_shared")), "_shared is not a skill");
    const second = setup();
    assert.equal(second.status, 0, second.stderr);
    assert.doesNotMatch(second.stdout + second.stderr, /conflict/i);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
