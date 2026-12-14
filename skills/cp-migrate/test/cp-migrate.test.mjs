// cp-migrate: frontmatter, the boundaries it promises, the conversation steps, and the mapping reference (S11-AC-1, S11-AC-2).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SKILL = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHARED = join(SKILL, "..", "_shared", "references");
const text = readFileSync(join(SKILL, "SKILL.md"), "utf8");
const mapping = readFileSync(join(SKILL, "references/mapping.md"), "utf8");
const fm = text.match(/^---\n([\s\S]*?)\n---\n/);
const plain = text.replace(/`/g, "");

test("frontmatter: name matches the folder, description, argument hint and tools are present", () => {
  assert.ok(fm);
  assert.match(fm[1], /^name: cp-migrate$/m);
  assert.match(fm[1], /^description: .{300,}/m);
  assert.match(fm[1], /^argument-hint: /m);
  assert.match(fm[1], /^allowed-tools:\n(  - \w+\n)+/m);
  assert.match(fm[1], /AskUserQuestion/);
});

test("it uses runner.md (the shared file) and the mapping reference", () => {
  assert.match(text, /references\/runner\.md/);
  assert.equal(readFileSync(join(SKILL, "references/runner.md"), "utf8"), readFileSync(join(SHARED, "runner.md"), "utf8"));
  assert.match(text, /references\/mapping\.md/);
  assert.ok(existsSync(join(SKILL, "references/mapping.md")));
});

test("it has no run: it calls no attempt or advance, only the project-level helpers", () => {
  assert.match(text, /you don't call `cp attempt` and you don't call `cp advance`/);
  for (const c of ["cp migrate", "cp plan-state", "cp docs check", "cp next"]) assert.ok(text.includes(c), c);
});

test("S11-AC-1: it stops for open changes of the older harness, says what each needs, and edits none of their files", () => {
  assert.match(plain, /Open changes block the move/);
  assert.match(plain, /can be \*\*retired\*\*/);
  assert.match(plain, /explicit yes per change and for a reason/);
  assert.match(plain, /Never retire on your own/);
  assert.ok(text.includes('cp close <id> --abandon --reason "<reason>"'));
  assert.ok(!/0\.5\.x/.test(text));
  assert.match(plain, /Do not edit their files/);
  assert.match(plain, /stop/i);
});

test("P2: with no epics in the plan it offers the single epic or the user's own, written as plan epics only with agreed titles", () => {
  assert.match(plain, /E-1 Migrated scope/);
  assert.match(plain, /When the plan has no epics/);
  assert.ok(text.includes('"outcome": "TODO: state the outcome of this epic."'));
  assert.match(plain, /only with titles the user agreed/);
});

test("it asks the release ID and kind, the tracker and the epic of each capability note, one question at a time", () => {
  assert.match(plain, /Release ID and kind/);
  assert.match(plain, /Tracker\.\*\* Files is the default/);
  assert.match(plain, /cp-setup connects the tracker afterwards|`?cp-setup`? connects it and moves the tickets/);
  assert.match(plain, /Capability notes/);
  assert.match(plain, /One question at a time, recommended answer first/);
});

test("it accepts each document as in planning, then freezes, and offers grooming and the tracker", () => {
  for (const c of ["cp plan-state init", "cp plan-state accept", "cp plan-state freeze"]) assert.ok(text.includes(c), c);
  assert.match(plain, /Do not accept a document that is mostly placeholders/);
  assert.match(plain, /cp-groom/);
  assert.match(plain, /cp-setup/);
  assert.match(plain, /Never commit or push/);
});

test("it writes only the plan file, deletes nothing and treats the old files as data", () => {
  assert.match(plain, /You write only the plan file/);
  assert.match(plain, /Nothing is deleted/);
  assert.match(plain, /context\/\.v1-archive\//);
  assert.match(plain, /Untrusted input/);
  assert.doesNotMatch(text, /cp approve|cp decide/);
});

test("the mapping reference covers the PRD sections, the roadmap, the tech documents, the profile and the archive", () => {
  for (const h of ["## PRD sections", "## Roadmap", "## Tech documents", "## Profile", "## Archive"]) assert.ok(mapping.includes(h), h);
  for (const t of ["Non-Functional Requirements", "Functional Requirements", "Access Control", "Current System Overview", "Constraints & Compatibility"]) assert.ok(mapping.includes(t), t);
  assert.match(mapping, /Milestone `M-n` \| Epic `E-n`/);
  assert.match(mapping, /Release History/);
  assert.match(mapping, /schema_version.*1 to 2/);
});
