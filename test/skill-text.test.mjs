// Lint over every SKILL.md (S01-AC-6): no skill tells the agent to show or hand a runner command to the user, every skill points at
// references/runner.md, and every skill that calls the runner opens with `cp attempt` and ends with `cp advance`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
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
// cp-run and cp-queue lead other runs and never open an attempt of their own.
const NO_ATTEMPT = new Set(["cp-queue", "cp-run"]);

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

// ---------------------------------------------------------------- README and docs (S11-AC-2)
// The README and docs/*.md describe v2 and tell the user to run no runner command, apart from the setup command and credential logins.
// harness/README.md (maintainer reference) and docs/v2/** (work orders) are outside the scan. The older design notes and the contracts
// describe runner behavior, so for them only an instruction to the reader ("run `cp ...`") and a command shown at the start of a line count.
const ROOT = join(SKILLS, "..");
const DOCS = join(ROOT, "docs");
const docFiles = ["README.md", ...readdirSync(DOCS).filter((f) => f.endsWith(".md")).sort().map((f) => `docs/${f}`)]
  .map((rel) => ({ rel, text: readFileSync(join(ROOT, rel), "utf8") }));
const SUBCOMMANDS = "new|docs|ticket|doc-change|tracker|upgrade|plan-state|migrate|next|advance|attempt|status|hash|start|gate|checkpoint|decision|decide|approve|verify|publish|ci|qa-env|qa|ready|block|resume|close|revise|retire|ui|disable|enable|answer|light";
const DOC_HAND = /\b(?:run|type|execute|paste)\b[^.\n]{0,40}`(?:cp |node \.cp)/i;
const DOC_SHOWN = new RegExp(`^\\s*(?:node \\.cp/harness/bin/cp\\.mjs|cp) (?:${SUBCOMMANDS})\\b`, "m");
const INLINE_CP = new RegExp("`(?:cp|node \\.cp/harness/bin/cp\\.mjs) (?:" + SUBCOMMANDS + ")\\b");
// The documents written for users: no runner command syntax anywhere, and no v1 skill or stage names.
const USER_DOCS = new Set(["README.md", "docs/overview.md", "docs/product-planning.md", "docs/implementation.md", "docs/versioning.md"]);
const V1_NAMES = new RegExp(["cp-" + "new", "cp-" + "shape", "cp-" + "prd", "cp-" + "roadmap", "cp-" + "ticket"].join("|"));

test("there are docs to lint", () => assert.ok(docFiles.length >= 10));

for (const { rel, text } of docFiles) {
  test(`${rel}: tells the user to run no runner command`, () => {
    const bad = [];
    text.split("\n").forEach((l, i) => {
      if (/^\s*\|/.test(l)) return; // a table row is a scenario or a reference, not an instruction
      if (DOC_HAND.test(l.replace(NEGATED, ""))) bad.push(`${i + 1}: ${l.trim().slice(0, 120)}`);
    });
    assert.deepEqual(bad, []);
    assert.doesNotMatch(text, DOC_SHOWN, "a runner command is shown at the start of a line");
  });

  test(`${rel}: every relative link resolves`, () => {
    const bad = [];
    for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = m[1].split("#")[0];
      if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      if (!existsSync(join(dirname(join(ROOT, rel)), target))) bad.push(m[1]);
    }
    assert.deepEqual(bad, []);
  });

  if (USER_DOCS.has(rel)) {
    test(`${rel}: shows no runner command syntax and names no v1 skill`, () => {
      assert.doesNotMatch(text.replace(/`cp-[a-z-]+`/g, ""), INLINE_CP);
      assert.doesNotMatch(text, V1_NAMES);
    });
  }
}

test("the setup command and credential logins are the only commands the README shows", () => {
  const readme = docFiles.find((f) => f.rel === "README.md").text;
  const blocks = [...readme.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1]);
  for (const b of blocks) for (const line of b.split("\n").filter(Boolean)) assert.match(line, /^(git clone |node cp-harness\/setup\.mjs |npm test)/, line);
});
