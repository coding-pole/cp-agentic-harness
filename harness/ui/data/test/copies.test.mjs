import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("roadmap-candidates.mjs copy matches the cp-queue skill copy", () => {
  const ui = readFileSync(new URL("../roadmap-candidates.mjs", import.meta.url));
  const skill = readFileSync(new URL("../../../../skills/cp-queue/scripts/roadmap-candidates.mjs", import.meta.url));
  assert.ok(ui.equals(skill), "harness/ui/data/roadmap-candidates.mjs and skills/cp-queue/scripts/roadmap-candidates.mjs must be byte-identical: update both copies together");
});
