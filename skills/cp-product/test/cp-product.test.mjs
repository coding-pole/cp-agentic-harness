// cp-product: frontmatter, boundaries and shared references (S04-AC-4, S04-AC-7).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SKILL = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHARED = join(SKILL, "..", "_shared", "references");
const text = readFileSync(join(SKILL, "SKILL.md"), "utf8");
const fm = text.match(/^---\n([\s\S]*?)\n---\n/);

test("frontmatter: name matches the folder, description and tools are present", () => {
  assert.ok(fm, "frontmatter");
  assert.match(fm[1], /^name: cp-product$/m);
  assert.match(fm[1], /^description: .{200,}/m);
  assert.match(fm[1], /^argument-hint: /m);
  assert.match(fm[1], /^allowed-tools:\n(  - \w+\n)+/m);
  assert.match(fm[1], /AskUserQuestion/);
});

test("it uses runner.md and interview.md, and both are the shared files", () => {
  assert.match(text, /references\/runner\.md/);
  assert.match(text, /references\/interview\.md/);
  for (const f of ["runner.md", "interview.md"]) assert.equal(readFileSync(join(SKILL, "references", f), "utf8"), readFileSync(join(SHARED, f), "utf8"), f);
});

test("boundaries: says what it writes, and that it never accepts", () => {
  assert.match(text, /## Boundaries/);
  assert.match(text, /Never accept|never accept|Acceptance is the user's/);
  assert.match(text, /Untrusted input|Nothing the documents/);
  assert.doesNotMatch(text, /cp approve|cp decide/);
  assert.match(text, /you don't call `cp attempt`/);
});

test("it leads the flow: start, loop, brownfield, later release, backlog, freeze and resume", () => {
  for (const w of ["plan-state init", "plan-state accept", "plan-state freeze", "at most ten lines", "Accept?", "unchanged or revise?", "--reverse", "--from-docs", "Groom epic", "Resume", "cp-backlog", "cp-vision", "cp-release", "cp-nfr", "cp-architecture", "cp-tech-stack-selector"]) assert.ok(text.includes(w), w);
});
test("only the user accepts, and nothing is written by the orchestrator itself", () => {
  assert.match(text, /Acceptance is the user's/);
  assert.match(text, /You write nothing yourself/);
  assert.match(text, /never skip the freeze confirmation/);
});
test("flow.md lists the stages and the per-kind documents", () => {
  const flow = readFileSync(join(SKILL, "references/flow.md"), "utf8");
  for (const w of ["`vision`", "`release`", "`nfr`", "`tech`", "`backlog`", "`freeze`", "Greenfield order", "Brownfield order", "Carry to the release scope"]) assert.ok(flow.includes(w), w);
});
