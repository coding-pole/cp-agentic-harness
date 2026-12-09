// S06-AC-7: the cp-workflow@1 names are gone from the runner, the skills and the installer.
// The pattern is built from fragments so this file does not match itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const V1 = new RegExp(["foundation/prd" + "\\.md", "roadmap" + "\\.md", "cp-" + "new", "cp-" + "shape", "cp-" + "prd", "cp-" + "roadmap", "cp-" + "ticket"].join("|"));

// Narrowly scoped exclusions: each is a functional dependency that S08 (UI) or S10 (queue) replaces, so it stays working until then.
// Nothing else may match. Add to this list only with a reason and the stage that removes the dependency.
const EXCLUDED = new Map([
  ["harness/lib/roadmap.mjs", "the UI data layer and cp-queue still read the v1 roadmap through it (S08, S10)"],
  ["harness/ui/data/index.mjs", "UI data layer reads context/foundation (S08)"],
  ["harness/ui/data/roadmap-candidates.mjs", "UI roadmap candidates (S08)"],
  ["harness/ui/adapters/index.mjs", "UI adapters (S08)"],
  ["harness/ui/adapters/test/adapters.test.mjs", "tests of the UI adapters (S08)"],
  ["harness/ui/sample/fixture.mjs", "UI sample data (S08)"],
  ["harness/ui/test/fingerprint.test.mjs", "UI fingerprint test (S08)"],
  ["harness/ui/test/server.test.mjs", "UI server test (S08)"],
  ["skills/cp-queue/scripts/candidates.mjs", "queue candidate source (S10)"],
  ["skills/cp-queue/scripts/roadmap-candidates.mjs", "queue roadmap candidates (S10)"],
  ["skills/cp-queue/test/candidates.test.mjs", "tests of the queue candidates (S10)"],
]);

function* walk(dir) {
  for (const n of readdirSync(dir)) {
    if (n === "node_modules" || n === ".git") continue;
    const p = join(dir, n);
    const st = statSync(p);
    if (st.isDirectory()) yield* walk(p);
    else if (st.isFile()) yield p;
  }
}

test("S06-AC-7: no cp-workflow@1 name outside the narrow, listed exclusions", () => {
  const hits = [];
  for (const top of ["harness", "skills", "setup.mjs"]) {
    const p = join(ROOT, top);
    for (const f of top === "setup.mjs" ? [p] : walk(p)) {
      const rel = relative(ROOT, f).split(sep).join("/");
      if (EXCLUDED.has(rel)) continue;
      if (V1.test(readFileSync(f, "utf8"))) hits.push(rel);
    }
  }
  assert.deepEqual(hits, []);
});

test("S06-AC-7: every exclusion still exists and still needs to be excluded", () => {
  for (const [rel] of EXCLUDED) assert.ok(V1.test(readFileSync(join(ROOT, rel), "utf8")), `${rel} no longer matches: drop it from the list`);
});
