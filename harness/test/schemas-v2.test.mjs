// S00: v2 schemas validate their fixtures, and docs/contracts.md stays consistent with
// docs/v2/architecture.md and with the unchanged v1 transition rows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { validate } from "../lib/schema.mjs";
import { parseFrontmatter } from "../lib/markdown.mjs";
import { parseYaml } from "../lib/yaml.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, "fixtures", "v2");
const DOCS = join(HERE, "..", "..", "docs");
const read = (p) => readFileSync(p, "utf8");

/** Turn a fixture file into the value its schema validates. */
function load(dir, file) {
  const text = read(join(FIX, dir, file));
  if (file.endsWith(".json")) return JSON.parse(text);
  const fm = parseFrontmatter(text);
  assert.equal(fm.error, null, `${dir}/${file}: ${fm.error}`);
  if (dir === "ticket-v2") {
    const m = fm.body.match(/```cp-meta\n([\s\S]*?)\n```/);
    return { frontmatter: fm.data, cpMeta: m ? parseYaml(m[1]) : null };
  }
  return fm.data;
}

// schema name -> fixture directory -> expected error text for each invalid fixture
const CASES = {
  "ticket-v2": { dir: "ticket-v2", invalid: {
    "invalid-bad-status": /status: must be one of/, "invalid-missing-release": /missing required field "release"/,
    "invalid-bad-epic": /epic: does not match|epic: must match/, "invalid-meta-no-client-id": /cpMeta: does not match any allowed shape/ } },
  readiness: { dir: "readiness", invalid: {
    "invalid-short-hash": /contentHash: must match/, "invalid-no-acs": /acIds: needs at least 1/,
    "invalid-bad-ticket-ref": /ticket: must match/, "invalid-missing-snapshot": /missing required field "snapshot"/ } },
  "planning-state": { dir: "planning-state", invalid: {
    "invalid-stage": /stage: must be one of/, "invalid-doc-status": /status: must be one of/, "invalid-question-id": /openQuestions\[0\]: must match/ } },
  "doc-frontmatter": { dir: "doc-frontmatter", invalid: {
    "invalid-doc-kind": /doc: must be one of/, "invalid-version-zero": /version: must be >= 1/,
    "invalid-no-history": /missing required field "history"/, "invalid-bad-prd-revision": /prd_revision: must match/, "invalid-bad-revision": /accepted_revision: does not match any allowed shape/ } },
  "doc-change": { dir: "doc-change", invalid: {
    "invalid-id": /id: must match/, "invalid-target-outside-docs": /target: must match/, "invalid-no-justification": /missing required field "level_justification"/ } },
  action: { dir: "action", invalid: {
    "invalid-kind": /does not match any allowed shape/, "invalid-skill-missing-step": /does not match any allowed shape/,
    "invalid-no-say": /does not match any allowed shape/, "invalid-extra-field": /does not match any allowed shape/ } },
  "repository-profile-v2": { dir: "repository-profile-v2", invalid: {
    "invalid-schema-version": /schema_version: must equal 2/, "invalid-read-only": /unexpected field "read_only"/,
    "invalid-tracker-kind": /tracker.kind: must be one of/, "invalid-parallel": /max_active_runs: must be >= 1/ } },
  "run-v2": { dir: "run-v2", invalid: {
    "invalid-workflow-version": /workflowVersion: must equal "cp-workflow@2"/, "invalid-v1-stage": /stage: must be one of/,
    "invalid-v1-pins": /missing required field "docs"|unexpected field "prd"/, "invalid-source-kind": /source.kind: must equal "ticket"/,
    "invalid-source-ref": /source.ref: must match/ } },
};

for (const [schema, { dir, invalid }] of Object.entries(CASES)) {
  const files = readdirSync(join(FIX, dir)).sort();
  const valid = files.filter((f) => f.startsWith("valid"));
  const bad = files.filter((f) => f.startsWith("invalid"));

  test(`S00-AC-3 ${schema}: at least one valid and two invalid fixtures`, () => {
    assert.ok(valid.length >= 1, `${schema} has no valid fixture`);
    assert.ok(bad.length >= 2, `${schema} needs two invalid fixtures`);
    assert.deepEqual(bad.map((f) => f.replace(/\.(json|md)$/, "")).sort(), Object.keys(invalid).sort(), "every invalid fixture has an expected error");
  });
  for (const f of valid) {
    test(`${schema}: ${f} is valid`, () => assert.deepEqual(validate(schema, load(dir, f)), []));
  }
  for (const f of bad) {
    test(`${schema}: ${f} is invalid for the named reason`, () => {
      const errors = validate(schema, load(dir, f));
      assert.ok(errors.length > 0, `${f} unexpectedly validates`);
      assert.match(errors.join("\n"), invalid[f.replace(/\.(json|md)$/, "")]);
    });
  }
}

// ---- contracts.md (v2) against architecture.md and contracts-v1.md

const v2 = read(join(DOCS, "contracts.md"));
const v1 = read(join(DOCS, "contracts-v1.md"));
const arch = read(join(DOCS, "v2", "architecture.md"));

const cells = (line) => line.replace(/^\|\s*/, "").replace(/\s*\|\s*$/, "").split(/\s*\|\s*/);
const strip = (s) => s.replace(/`/g, "").trim();
/** Table rows (without header and separator) under the first heading that starts with `heading`. */
function tableRows(text, heading) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.startsWith(heading));
  assert.ok(start >= 0, `heading not found: ${heading}`);
  const rows = [];
  let inTable = false;
  for (const l of lines.slice(start + 1)) {
    if (/^#{2,3} /.test(l)) break;
    if (l.startsWith("|")) {
      inTable = true;
      rows.push(l);
    } else if (inTable && l.trim() === "") break;
  }
  return rows.slice(2);
}

test("S00-AC-2 the v2 transition table lists every stage of architecture §6.1, one row per (stage, outcome)", () => {
  const stageLine = arch.split("\n").find((l) => /^`intake → /.test(l));
  assert.ok(stageLine, "architecture §6.1 stage line");
  const stages = stageLine.replace(/`/g, "").split("→").map((s) => s.trim().replace(/\?$/, "").replace(/ ⇄ .*/, ""));
  stages.push("research");
  const rows = tableRows(v2, "## 6 · Transition table").map(cells);
  assert.ok(rows.length >= 40);
  for (const r of rows) assert.equal(r.length, 5, `row needs 5 cells: ${r[0]} | ${r[1]}`);
  const currents = new Set(rows.flatMap((r) => strip(r[0]).split(/\s*[,/]\s*/)));
  const nexts = rows.map((r) => strip(r[2]));
  for (const s of stages) {
    if (s === "closed") assert.ok(nexts.some((n) => n.startsWith("closed")), "closed is a target");
    else assert.ok(currents.has(s), `stage ${s} has a row`);
  }
  const keys = rows.map((r) => `${strip(r[0])}|${r[1]}`);
  assert.equal(new Set(keys).size, keys.length, "duplicate (stage, outcome) row");
  for (const gone of ["baseline", "shaping", "sequencing", "requirements"]) assert.ok(!currents.has(gone), `${gone} is not a v2 stage`);
});

test("S00-AC-2 every v1 row from entry onward is copied verbatim or carries a 'changed in v2' note", () => {
  const v1rows = tableRows(v1, "## 6 · Transition table");
  const from = v1rows.findIndex((l) => l.startsWith("| `entry` | Profile and baseline valid"));
  assert.ok(from > 0);
  const tail = v1rows.slice(from);
  assert.ok(tail.length >= 30);
  const v2rows = tableRows(v2, "## 6 · Transition table");
  let verbatim = 0;
  for (const row of tail) {
    if (v2rows.includes(row)) { verbatim++; continue; }
    const [cur, outcome] = cells(row);
    const changed = v2rows.find((r) => { const c = cells(r); return c[0] === cur && c[1].startsWith(outcome) && /changed in v2/.test(r); });
    assert.ok(changed, `v1 row neither copied nor marked changed: ${cur} | ${outcome}`);
  }
  assert.ok(verbatim >= tail.length - 3, "at most three v1 rows may be changed");
});

test("S00-AC-1 the new blocker codes are defined in §4.2", () => {
  const rows = tableRows(v2, "### 4.2").map((r) => strip(cells(r)[0]));
  for (const code of ["grooming-required", "ready-changed", "doc-change-pending", "dependency-active", "dependency-unmet", "docs-drifted", "tracker-unavailable", "tracker-sync-pending"]) {
    assert.ok(rows.includes(code), `blocker code ${code}`);
  }
});

test("S00-AC-1 the commands and formats named in architecture are defined in contracts-v2", () => {
  for (const c of ["cp next", "cp advance", "cp decide", "cp attempt", "cp docs check", "cp plan-state", "cp ticket", "cp tracker", "cp upgrade", "cp migrate", "cp ui"]) {
    assert.ok(v2.includes(c), `command ${c}`);
  }
  for (const f of ["cp-meta", "readiness", "state.json", "doc-changes/D<n>", "events.jsonl", "pins.docs", "TRACKER_WRITE_INTENDED", "TRACKER_SYNC_PENDING", "doc-change", "status_map", "max_active_runs"]) {
    assert.ok(v2.includes(f), `format or term ${f}`);
  }
  for (const s of ["cp-setup", "cp-product", "cp-vision", "cp-release", "cp-nfr", "cp-architecture", "cp-backlog", "cp-groom", "cp-migrate"]) assert.ok(v2.includes(`\`${s}\``), `skill ${s}`);
});

test("S00-AC-4 AS-v2-1..12 are written as Given / When / Then and mapped to a stage", () => {
  const rows = tableRows(v2, "## 10 · Acceptance scenarios").map(cells);
  for (let n = 1; n <= 12; n++) {
    const r = rows.find((x) => x[0] === `AS-v2-${n}`);
    assert.ok(r, `AS-v2-${n} present`);
    assert.equal(r.length, 6, `AS-v2-${n} has ID | Scenario | Given | When | Then | Stage`);
    for (const c of r) assert.ok(c.length > 0);
    assert.match(r[5], /^S\d\d(, S\d\d)*$/, `AS-v2-${n} maps to stages`);
  }
});

test("S00-AC-5 V2-D5 is confirmed and the confirmation is in the contract", () => {
  const req = read(join(DOCS, "v2", "requirements.md"));
  const row = req.split("\n").find((l) => l.startsWith("| V2-D5"));
  assert.ok(row && /Confirmed/i.test(row) && !/Open for confirmation/i.test(row));
  assert.match(v2, /V2-D5[^\n]*confirmed/i);
});

test("v2 schemas are declared in contracts-v2 §4 and §9", () => {
  for (const s of ["ticket-v2", "readiness", "planning-state", "doc-frontmatter", "doc-change", "action", "repository-profile-v2", "run-v2"]) {
    assert.ok(v2.includes(`${s}.schema.json`), `${s}.schema.json is referenced`);
  }
});
