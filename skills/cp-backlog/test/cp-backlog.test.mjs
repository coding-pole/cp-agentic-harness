// cp-backlog: frontmatter, boundaries and shared references (S04-AC-4, S04-AC-7).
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
  assert.match(fm[1], /^name: cp-backlog$/m);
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

test("it writes the one draft file in the format plan-state accepts, and never publishes", () => {
  const plain = text.replace(/`/g, "");
  for (const w of ["backlog-draft.md", "## E-n", "### <ticket-id>", "Outcome:", "Scope:", "Depends on:", "Light candidate:", "vertical-slice", "never create, update or publish", "Acceptance criteria are optional"]) assert.ok(plain.includes(w), w);
  assert.ok(existsSync(join(SKILL, "references/ticket-slicing.md")));
});
