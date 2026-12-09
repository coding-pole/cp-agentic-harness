// Reverse mode self-check (S04-AC-6): every list item in a "Current State" section ends with (evidence: …).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SKILL = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(SKILL, "scripts", "evidence-check.mjs");

function repo(files = {}) {
  const root = mkdtempSync(join(tmpdir(), "cp-evidence-"));
  for (const [p, c] of Object.entries({ "src/app.ts": "export {};\n", "package.json": "{}\n", ...files })) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), c); }
  return root;
}
function check(root, doc) {
  writeFileSync(join(root, "doc.md"), doc);
  const r = spawnSync(process.execPath, [SCRIPT, join(root, "doc.md"), "--root", root], { encoding: "utf8" });
  return { code: r.status, out: JSON.parse(r.stdout.trim().split("\n").pop()) };
}
const doc = (items) => `---\ndoc: x\n---\n\n# X\n\n## Current State\n${items}\n\n## Later\n- not checked\n`;

test("S04-AC-6: items that end with an existing path or a ticket reference pass", () => {
  const root = repo();
  const r = check(root, doc("- Uses TypeScript (evidence: package.json)\n- Entry point (evidence: src/app.ts:1, linear:ENG-12)\n1. Orders ticket (evidence: github:42)\n- Wrapped statement that\n  continues here (evidence: files:MVP-001)"));
  assert.equal(r.code, 0, JSON.stringify(r.out));
  assert.equal(r.out.items, 4);
  rmSync(root, { recursive: true, force: true });
});

test("S04-AC-6: an item without evidence, with a missing path, or with prose fails", () => {
  const root = repo();
  for (const [items, needle] of [
    ["- No evidence here", "no (evidence"],
    ["- Missing file (evidence: src/gone.ts)", "does not exist"],
    ["- Empty (evidence: )", "empty evidence"],
    ["Some prose, not a list", "list item"],
    ["- Bad ref (evidence: not a ref!)", "not a repository path"],
  ]) {
    const r = check(root, doc(items));
    assert.equal(r.code, 1, items);
    assert.ok(r.out.errors.some((e) => e.includes(needle)), `${items}: ${r.out.errors}`);
  }
  rmSync(root, { recursive: true, force: true });
});

test("S04-AC-6: untrusted evidence paths cannot leave the repository", () => {
  const outside = mkdtempSync(join(tmpdir(), "cp-outside-"));
  writeFileSync(join(outside, "secret.txt"), "x");
  const root = repo();
  symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
  for (const ref of ["../secret.txt", "/etc/passwd", "src/../../x", "link.txt"]) {
    const r = check(root, doc(`- Sneaky (evidence: ${ref})`));
    assert.equal(r.code, 1, ref);
  }
  rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true });
});

test("S04-AC-6: a document with no Current State section, or an empty one, fails", () => {
  const root = repo();
  assert.equal(check(root, "# X\n\n## Stack\n- a (evidence: package.json)\n").code, 1);
  assert.equal(check(root, doc("")).code, 1);
  rmSync(root, { recursive: true, force: true });
});

test("the script is identical in every reverse-capable skill", () => {
  const mine = readFileSync(SCRIPT, "utf8");
  for (const s of ["cp-vision", "cp-nfr", "cp-architecture", "cp-tech-stack-selector"]) assert.equal(readFileSync(join(SKILL, "..", s, "scripts", "evidence-check.mjs"), "utf8"), mine, s);
});
