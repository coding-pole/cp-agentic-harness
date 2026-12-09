// cp-tech-stack-selector planning mode (S04): the v2 additions to SKILL.md and its references.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SKILL = join(dirname(fileURLToPath(import.meta.url)), "..");
const text = readFileSync(join(SKILL, "SKILL.md"), "utf8");
const mode = readFileSync(join(SKILL, "references/planning-mode.md"), "utf8");

test("SKILL.md has a planning mode: no change ID, writes context/tech/stack.md, pinned, never accepts", () => {
  assert.match(text, /\*\*Planning mode\*\*/);
  assert.match(text, /context\/tech\/stack\.md/);
  assert.match(text, /prd_revision/);
  assert.match(text, /release_revision/);
  assert.match(text, /--reverse/);
  assert.match(text, /never accept your own output/);
  assert.match(text, /references\/interview\.md/);
});

test("planning-mode.md pins to the accepted PRD and release, and --reverse requires evidence", () => {
  for (const w of ["accepted_revision", "prd_revision", "release_revision", "--reverse", "(evidence: <path or ticket>)", "scripts/evidence-check.mjs", "plan-state question"]) assert.ok(mode.includes(w), w);
});

test("interview.md is the shared file", () => {
  assert.equal(readFileSync(join(SKILL, "references/interview.md"), "utf8"), readFileSync(join(SKILL, "..", "_shared/references/interview.md"), "utf8"));
});
