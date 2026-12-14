// The shared runner reference exists and every cp-* skill carries it (S01). The skills/*/ loop of `npm run test:skills` visits this folder too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SKILLS = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const shared = readFileSync(join(SKILLS, "_shared", "references", "runner.md"), "utf8");

test("runner.md covers the three verbs, the action kinds and the conversation rules", () => {
  for (const w of ["cp attempt", "cp advance", "cp next", "`skill`", "`decision`", "`wait`", "`operator`", "`done`", "Never show the user a command"]) assert.ok(shared.includes(w), w);
});

test("every cp-* skill has references/runner.md, identical to the shared file", () => {
  for (const n of readdirSync(SKILLS).filter((d) => d.startsWith("cp-"))) {
    const p = join(SKILLS, n, "references", "runner.md");
    assert.ok(existsSync(p), n);
    assert.equal(readFileSync(p, "utf8"), shared, n);
  }
});
