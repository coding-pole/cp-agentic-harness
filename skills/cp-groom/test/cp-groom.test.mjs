// cp-groom: frontmatter, boundaries, shared references and the self-check script (S05-AC-5).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SKILL = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHARED = join(SKILL, "..", "_shared", "references");
const text = readFileSync(join(SKILL, "SKILL.md"), "utf8");
const fm = text.match(/^---\n([\s\S]*?)\n---\n/);
const plain = text.replace(/`/g, "");

test("frontmatter: name matches the folder, description and tools are present", () => {
  assert.ok(fm);
  assert.match(fm[1], /^name: cp-groom$/m);
  assert.match(fm[1], /^description: .{200,}/m);
  assert.match(fm[1], /^argument-hint: /m);
  assert.match(fm[1], /^allowed-tools:\n(  - \w+\n)+/m);
  assert.match(fm[1], /AskUserQuestion/);
});

test("it uses runner.md and interview.md, and both are the shared files", () => {
  assert.match(text, /references\/runner\.md/);
  assert.match(text, /references\/interview\.md/);
  for (const f of ["runner.md", "interview.md"]) assert.equal(readFileSync(join(SKILL, "references", f), "utf8"), readFileSync(join(SHARED, f), "utf8"), f);
  for (const f of ["definition-of-ready.md", "ac-writing.md", "doc-change.md"]) assert.ok(existsSync(join(SKILL, "references", f)), f);
});

test("S05-AC-5: never ready without the user's reply, batch questions once, a change above ticket level goes through a doc-change proposal", () => {
  assert.match(text, /Never mark a ticket ready without the user's reply/);
  assert.match(text, /Batch questions are asked once/);
  assert.match(text, /A change above ticket level goes through a doc-change proposal/);
  assert.doesNotMatch(text, /cp approve|cp decide/);
  assert.match(text, /you don't call `cp attempt`/);
});

test("it covers the invocation forms, the readiness confirmation and ad-hoc intake", () => {
  for (const w of ["epic <release>/E-n", "release <release>", "--new", "--in-run", "Ready?", "all except", "--relay conversation", "stale", "unplanned release", "light-candidate", "cp ticket create", "cp ticket update", "cp ticket check"]) assert.ok(plain.includes(w), w);
});

test("the self-check script is read-only and refuses bad input", () => {
  const script = join(SKILL, "scripts", "cp-groom.mjs");
  assert.equal(spawnSync(process.execPath, [script, "check"], { encoding: "utf8" }).status, 2);
  assert.equal(spawnSync(process.execPath, [script, "check", "a b;rm"], { encoding: "utf8" }).status, 2);
  const dir = mkdtempSync(join(tmpdir(), "cp-groom-"));
  const fake = join(dir, "cp.mjs");
  writeFileSync(fake, `const ref = process.argv[4]; if (ref === "ok") { console.log(JSON.stringify({ result: "pass" })); } else { console.error(JSON.stringify({ result: "reject", reasons: ["exclusions-missing: empty"] })); process.exit(13); }`);
  const r = spawnSync(process.execPath, [script, "check", "ok", "bad"], { encoding: "utf8", env: { ...process.env, CP_BIN: fake } });
  assert.equal(r.status, 4);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.tickets.map((t) => t.ok), [true, false]);
  assert.deepEqual(out.tickets[1].reasons, ["exclusions-missing: empty"]);
});
