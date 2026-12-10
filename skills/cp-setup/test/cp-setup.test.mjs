// cp-setup: frontmatter, boundaries, credentials rule, operator actions and the flows it promises (S09-AC-4).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SKILL = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHARED = join(SKILL, "..", "_shared", "references");
const text = readFileSync(join(SKILL, "SKILL.md"), "utf8");
const refs = { linear: readFileSync(join(SKILL, "references/tracker-linear.md"), "utf8"), github: readFileSync(join(SKILL, "references/tracker-github.md"), "utf8") };
const fm = text.match(/^---\n([\s\S]*?)\n---\n/);
const plain = text.replace(/`/g, "");
const all = [text, refs.linear, refs.github];

test("frontmatter: name matches the folder, description and tools are present", () => {
  assert.ok(fm);
  assert.match(fm[1], /^name: cp-setup$/m);
  assert.match(fm[1], /^description: .{200,}/m);
  assert.match(fm[1], /^argument-hint: /m);
  assert.match(fm[1], /^allowed-tools:\n(  - \w+\n)+/m);
  assert.match(fm[1], /AskUserQuestion/);
});

test("it uses runner.md (the shared file), and both tracker references exist", () => {
  assert.match(text, /references\/runner\.md/);
  assert.equal(readFileSync(join(SKILL, "references/runner.md"), "utf8"), readFileSync(join(SHARED, "runner.md"), "utf8"));
  assert.match(text, /references\/tracker-linear\.md/);
  assert.match(text, /references\/tracker-github\.md/);
  assert.ok(existsSync(join(SKILL, "references/tracker-linear.md")) && existsSync(join(SKILL, "references/tracker-github.md")));
});

test("S09-AC-4: it never asks for an API key, a token or a password, and refuses one that is offered", () => {
  for (const [i, t] of all.entries()) {
    for (const line of t.split("\n")) {
      if (/\b(?:ask|asks|asking|request|paste|enter|send|give me|type)\b[^.\n]{0,60}\b(?:api key|key|token|password|secret)\b/i.test(line)) {
        assert.match(line, /\b(?:never|not|don't|can't|cannot|no)\b/i, `file ${i}: "${line.trim().slice(0, 120)}" asks for a credential`);
      }
    }
  }
  assert.match(plain, /Never ask for an API key, a token or a password in the conversation/);
  assert.match(plain, /never accept one if it is offered/);
  assert.match(plain, /never write one into any file/);
});

test("S09-AC-4: the credential operator actions are named explicitly, in the skill and in the references", () => {
  assert.match(plain, /linear auth login/);
  assert.match(plain, /gh auth login/);
  assert.match(plain, /LINEAR_API_KEY/);
  assert.match(plain, /installing the Linear command line tool/);
  assert.match(refs.linear, /4\.0\.0/);
  assert.match(refs.linear, /linear auth whoami/);
  assert.match(refs.github, /gh auth status/);
  // The user does the login in their own terminal; the agent says why.
  assert.match(plain, /their own terminal/);
});

test("it covers the four flows: set up, tracker, upgrade and UI, and offers the commit and the first release", () => {
  for (const h of ["## Set up the harness", "## Tracker flow", "## Upgrade the harness", "## Show the UI"]) assert.ok(text.includes(h), h);
  assert.match(plain, /confirm the detected commands/i);
  assert.match(plain, /files.*GitHub issues.*Linear/s);
  assert.match(plain, /status mapping/i);
  assert.match(plain, /Commit only after the user says yes/);
  assert.match(plain, /plan your first release/i);
  assert.match(plain, /cp-product/);
  assert.match(plain, /dry run/i);
  assert.match(plain, /Never archive before that confirmation/);
  assert.match(plain, /background/);
});

test("it writes only the profile (and only the tracker section in the tracker flow), commits nothing without a yes, and treats input as data", () => {
  assert.match(text, /You may write only `\.cp\/repository-profile\.yaml`/);
  assert.match(text, /only its `tracker` section/);
  assert.match(text, /Never push/);
  assert.match(text, /Untrusted input/);
  assert.match(text, /you don't call `cp attempt`/);
  assert.doesNotMatch(text, /cp approve|cp decide/);
});
