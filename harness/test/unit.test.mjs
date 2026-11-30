// Unit tests: YAML subset, schemas, and the semantic validators.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseYaml } from "../lib/yaml.mjs";
import { validate, listSchemas, loadSchema } from "../lib/schema.mjs";
import { validateProfileText, validateHandoff, recomputeQaResult, validateQaReport, validateProgress, validateLedger, isBoundedGlob, globsOverlap, validatePlan } from "../lib/validators.mjs";
import { parseProgress, planRevisionHash, appendProgressSha, parseReview, parseTicket, parseQaStates, qaStatesLine, parseAcceptanceMapping } from "../lib/markdown.mjs";
import { globToRegExp, revisionHash } from "../lib/util.mjs";

const T = join(dirname(fileURLToPath(import.meta.url)), "..", "templates");
const read = (f) => readFileSync(join(T, f), "utf8");

test("YAML subset parses flow maps, block sequences, comments, and quoted strings", () => {
  const y = parseYaml(`a: { b: 1, c: [x, "y z"] } # c\nlist:\n  - one\n  - k: v\n    k2: 'q''s'\nempty:\nflag: true\n`);
  assert.deepEqual(y, { a: { b: 1, c: ["x", "y z"] }, list: ["one", { k: "v", k2: "q's" }], empty: null, flag: true });
  assert.throws(() => parseYaml("a: |\n  text\n"), /block scalars/);
  assert.throws(() => parseYaml("a: 1\na: 2\n"), /duplicate key/);
});

test("every schema file is valid JSON with a title and resolvable refs", () => {
  for (const name of listSchemas()) {
    const s = loadSchema(name);
    assert.ok(s.title, name);
    for (const m of JSON.stringify(s).matchAll(/"\$ref":"#\/definitions\/(\w+)"/g)) assert.ok(s.definitions?.[m[1]], `${name} → ${m[1]}`);
  }
});

test("repository profile template validates; required fields are enforced (§9)", () => {
  assert.deepEqual(validateProfileText(read("repository-profile.yaml")).errors, []);
  const bad = validateProfileText("schema_version: 1\nrepository: { id: a/b, remote: origin, base_branch: main }\ncapabilities: {}\nprotected_paths: []\nci: { provider: github-actions }\npublication: { host: github, branch_prefix: 'cp/', draft: true, pr_marker: 'x' }\n");
  const msgs = bad.errors.join("\n");
  assert.match(msgs, /full_check/);
  assert.match(msgs, /required_checks may be empty only/);
  assert.match(msgs, /protected_paths must list/);
  assert.match(msgs, /pr_marker/);
  assert.deepEqual(validateProfileText(read("repository-profile.yaml").replace('ci: { provider: github-actions, required_checks: ["check"] }', "ci: { provider: none }")).errors, []);
});

test("template ledger, handoff, and QA report match their schemas", () => {
  const q = JSON.parse(read("questions.json"));
  q.changeId = "order-cancel";
  assert.deepEqual(validateLedger(q), []);
  const h = JSON.parse(read("handoff.json").replace(/sha256:<[^"]*>/g, "sha256:" + "0".repeat(64)));
  h.changeId = "order-cancel";
  assert.deepEqual(validate("handoff", h), []);
  const r = JSON.parse(read("qa-report.json").replace(/sha256:<[^"]*>/g, "sha256:" + "0".repeat(64)).replace("<40-hex PR head>", "a".repeat(40)));
  r.changeId = "order-cancel";
  assert.deepEqual(validate("qa-report", r), []);
});

test("plan template passes the Progress format and criteria ↔ rows check", () => {
  const v = validateProgress(read("plan.md"));
  assert.deepEqual(v.errors, []);
  assert.deepEqual(v.progress.phases.map((p) => p.id), ["P1", "P2"]);
});

test("Progress: malformed rows and criteria/row count mismatch are reported", () => {
  const plan = read("plan.md").replace("- [ ] 2.1 Check response types with the full typecheck", "- [ ] 2.1 Type check passes\n- [ ] 2.2 Extra row");
  assert.match(validateProgress(plan).errors.join("\n"), /Phase 2: 1 automated success criteria but 2 automated Progress rows/);
  const bad = parseProgress("## Progress\n\n### Phase 1: A\n\n#### Automated\n\n- [ ] 1.1 ok — abc1234\n* stray\n");
  assert.match(bad.errors.join("\n"), /pending row 1.1 must not carry a SHA/);
  assert.match(bad.errors.join("\n"), /unexpected content/);
});

test("plan revision hash ignores Progress flips and SHAs, nothing else (decision G2)", () => {
  const plan = read("plan.md");
  const flipped = plan.replace("- [ ] 1.1", "- [x] 1.1");
  const withSha = appendProgressSha(flipped, 1, "abcdef1234567890");
  assert.match(withSha, /- \[x\] 1\.1 .* — abcdef1$/m);
  assert.equal(planRevisionHash(plan), planRevisionHash(flipped));
  assert.equal(planRevisionHash(plan), planRevisionHash(withSha));
  assert.notEqual(planRevisionHash(plan), planRevisionHash(plan.replace("1.1 Cover authorized and denied receipt lookups", "1.1 Check receipt authorization")));
  assert.notEqual(planRevisionHash(plan), revisionHash(withSha));
});

test("revision hash normalizes CRLF to LF (§3)", () => {
  assert.equal(revisionHash("a\r\nb\n"), revisionHash("a\nb\n"));
});

const run = { changeId: "order-cancel" };
const attempt = { step: "P1", number: 1 };
const H = (o = {}) => ({ schemaVersion: 1, changeId: "order-cancel", step: "P1", attempt: 1, skill: "cp-implement", skillHash: "sha256:" + "a".repeat(64), inputs: [{ path: "plan.md", sha256: "sha256:" + "1".repeat(64) }], outputs: [], status: "completed", summary: "s", blockers: [], questions: [], untrustedInstructions: [], changedFiles: ["src/a.js"], ...o });
const hctx = (o = {}) => ({ run, attempt, expectedSkill: "cp-implement", ledgerIds: new Set(["Q-1"]), revisionOf: () => null, pinned: { "plan.md": "sha256:" + "1".repeat(64) }, requiredInputs: ["plan.md"], actualDiff: ["src/a.js"], ...o });

test("handoff semantic rules: status vs blockers, step, attempt, input pins, changedFiles (Shared Contracts §4)", () => {
  assert.deepEqual(validateHandoff(H(), hctx()), []);
  assert.match(validateHandoff(H({ blockers: [{ code: "x", detail: "y" }] }), hctx()).join(), /completed requires empty blockers/);
  assert.match(validateHandoff(H({ status: "blocked" }), hctx()).join(), /blocked requires at least one blocker/);
  assert.match(validateHandoff(H({ step: "P2" }), hctx()).join(), /does not match the started attempt "P1"/);
  assert.match(validateHandoff(H({ attempt: 2 }), hctx()).join(), /attempt 2 does not match/);
  assert.match(validateHandoff(H({ inputs: [{ path: "plan.md", sha256: "sha256:" + "2".repeat(64) }] }), hctx()).join(), /does not match the pinned revision/);
  assert.match(validateHandoff(H({ changedFiles: ["src/b.js"] }), hctx()).join(), /omits files in the actual diff: src\/a.js/);
  assert.match(validateHandoff(H({ questions: ["Q-9"] }), hctx()).join(), /Q-9 is not in/);
  assert.match(validateHandoff(H({ status: "nope" }), hctx()).join(), /must be one of/);
});

test("QA result recomputation (§4.1)", () => {
  const c = (ac, result) => ({ ac, result, reason: result === "pass" ? null : "r", steps: [{ id: "s1", action: "a", expected: "e", observed: "o", screenshot: "s.png" }] });
  assert.equal(recomputeQaResult([c("AC-1", "pass"), c("AC-2", "pass")], ["AC-1", "AC-2"]), "pass");
  assert.equal(recomputeQaResult([c("AC-1", "pass"), c("AC-2", "fail")], ["AC-1", "AC-2"]), "fail");
  assert.equal(recomputeQaResult([c("AC-1", "pass"), c("AC-2", "not-exercised")], ["AC-1", "AC-2"]), "incomplete");
  assert.equal(recomputeQaResult([c("AC-1", "pass")], ["AC-1", "AC-2"]), "incomplete");
  const report = { schemaVersion: 1, changeId: "order-cancel", headSha: "a".repeat(40), qaEnv: { path: "e.json", sha256: "sha256:" + "0".repeat(64) }, snapshot: "sha256:" + "0".repeat(64), browserTool: "playwright-mcp", criteria: [c("AC-1", "pass"), c("AC-2", "fail")], uncoveredScreens: [], observations: [], result: "pass" };
  assert.match(validateQaReport(report, { uiQaAcs: ["AC-1", "AC-2"] }).join(), /does not match the recomputed result "fail"/);
  const noShot = { ...report, criteria: [{ ...c("AC-1", "pass"), steps: [{ id: "s1", action: "a", expected: "e", observed: "o", screenshot: null }] }], result: "pass" };
  assert.match(validateQaReport(noShot, { uiQaAcs: ["AC-1"] }).join(), /pass without a screenshot/);
});

test("review reports: fixed-line parse and blocking rule (decision G3)", () => {
  const r = parseReview(read("plan-review.md"), "plan");
  assert.deepEqual(r.errors, []);
  assert.equal(r.blocking.length, 1, "a PENDING WARNING blocks");
  const decided = parseReview(read("plan-review.md").replace("Decision**: PENDING", "Decision**: ACCEPTED"), "plan");
  assert.equal(decided.blocking.length, 0);
  const crit = parseReview(read("impl-review.md").replace("OBSERVATION", "❌ CRITICAL"), "impl");
  assert.equal(crit.blocking.length, 1, "CRITICAL always blocks");
  assert.match(parseReview("no marker", "impl").errors.join(), /IMPL-REVIEW-REPORT/);
});

test("ticket template parses ACs; scope globs are bounded and avoid protected paths", () => {
  assert.deepEqual(parseTicket(read("ticket.md")).acs, ["AC-1", "AC-2"]);
  assert.ok(isBoundedGlob("src/**"));
  assert.ok(!isBoundedGlob("**/*.js"));
  assert.ok(!isBoundedGlob("../x/**"));
  assert.ok(globsOverlap(".cp/**", ".cp/**"));
  assert.ok(globsOverlap("context/**", "context/changes/**"));
  assert.ok(!globsOverlap("src/**", ".cp/**"));
  assert.ok(globToRegExp("src/**").test("src/a/b.js"));
  assert.ok(globToRegExp("**/*.log").test("evidence/x.log"));
  assert.ok(!globToRegExp("src/*.js").test("src/a/b.js"));
});

test("D-8: ui-qa states split on commas only; a trailing (…) is the only note; '.' and '/' are actionable errors", () => {
  const table = (rows) => `## Acceptance Mapping\n\n| AC ID | Step | Verification | Evidence expected |\n| --- | --- | --- | --- |\n${rows.join("\n")}\n`;
  // The two V01 rows, through the same table parser the runner and cp-qa use (backticks are stripped there).
  const rows = parseAcceptanceMapping(table([
    "| AC-2 | P2 | ui-qa: /cv/:id — refine form; states: refine form open, narrow (no submission: the shared QA database lacks the migration) | shots |",
    "| AC-9 | P3 | ui-qa: /cv/:id — refine limit; states: rejected with 0 of 3 slots, narrow. Server refusal is covered by the P1 check `npx tsx --test tests/db/refine-contribution.test.ts` | shots |",
  ])).rows;
  assert.deepEqual(parseQaStates(rows[0].detail), { states: ["refine form open", "narrow"], errors: [] });
  // the V01 sentence note no longer parses; it fails closed with an actionable message.
  assert.deepEqual(parseQaStates(rows[1].detail), { states: [], errors: ['"narrow. Server…" contains "." — separate states with commas; put notes in (…)'] });
  const ok = (d, states) => assert.deepEqual(parseQaStates(d), { states, errors: [] }, d);
  ok("/orders/:id — dialog; states: confirm, error, narrow", ["confirm", "error", "narrow"]);
  ok("x; States: Default (happy path, logged in), Narrow", ["default", "narrow"]);
  ok("x; states: default (a (b)), narrow (note. with a period, and a comma)", ["default", "narrow"]);
  ok("x; state: empty-list", ["empty-list"]);
  ok("x; states: default, default", ["default"]);
  const bad = (d, re) => {
    const r = parseQaStates(d);
    assert.deepEqual(r.states, [], d);
    assert.ok(r.errors.length && r.errors.some((e) => re.test(e)), `${d}: ${JSON.stringify(r.errors)}`);
  };
  bad("x; states: a/b", /^"a\/b" contains "\/" — separate states with commas, not \/$/);
  bad("x; states: default / narrow", /separate states with commas, not \//);
  bad("x; states: Default (happy path), Narrow.", /^"Narrow\." contains "\." — separate states with commas; put notes in \(…\)$/);
  bad("x; states: confirm, , narrow", /empty state in "confirm, , narrow"/);
  bad("x; states: confirm,", /empty state/);
  bad("x; states:   ", /list is empty/);
  bad("x; states: 1st try", /state "1st try"/);
  bad("x; states: open (draft", /unbalanced "\("/);
  bad("x; states: a; states: b", /more than one "states:" list/);
  bad("/orders/42 dialog", /no "; states: <list>"/);
  // I2 reports each bad row by AC and exposes the parsed states per ui-qa row.
  const fm = '---\nrequirements_sha256: "x"\nbase_sha: "y"\nresearch_sha256: null\nplan_revision: 1\n---\n';
  const v = validatePlan(fm + table([
    "| AC-1 | P1 | ui-qa: /a — x; states: a/b | s |",
    "| AC-2 | P1 | ui-qa: /a — x; states: open (no submission: no migration. a/b, c), narrow | s |",
    "| AC-3 | P1 | ui-qa: /a — x; states: confirm, error. narrow, dark | s |",
  ]), { requirementsHash: "x", baseSha: "y", researchHash: null, acs: ["AC-1", "AC-2", "AC-3"], profile: { qa: {} } });
  assert.ok(v.errors.some((e) => /^mapping AC-1: ui-qa states: "a\/b" contains "\/"/.test(e)), JSON.stringify(v.errors));
  assert.ok(!v.errors.some((e) => /AC-2: ui-qa states/.test(e)), JSON.stringify(v.errors));
  assert.ok(v.errors.some((e) => /^mapping AC-3: ui-qa states: "error\. narrow" contains "\."/.test(e)), JSON.stringify(v.errors));
  assert.deepEqual(v.qaStates.map((q) => [q.ac, q.states, q.errors.length]), [["AC-1", [], 1], ["AC-2", ["open", "narrow"], 0], ["AC-3", [], 1]]);
  assert.equal(qaStatesLine(v.qaStates[1]), "AC-2 states: [open, narrow]");
  assert.match(qaStatesLine(v.qaStates[0]), /^AC-1 states: \(does not parse: "a\/b" contains "\/"/);
});

// Adversarial parser probes, kept as regressions (no silent drops).
test("adversarial parser probes fail closed instead of dropping states", () => {
  const p = (s) => parseQaStates("/orders/42 — dialog; states: " + s);
  const err = (s, re) => { const r = p(s); assert.deepEqual(r.states, [], s); assert.ok(r.errors.some((e) => re.test(e)), `${s}: ${JSON.stringify(r.errors)}`); };
  err("default, narrow vs. wide", /^"narrow vs\. wide" contains "\."/);
  err("confirm, error. narrow, dark", /^"error\. narrow" contains "\."/);
  err("default/narrow", /not \/$/);
  err("default. narrow", /contains "\."/);
  err("e.g. default, narrow", /contains "\."/);
  err("default, v2.0 dialog", /contains "\."/);
  err("default, narrow (no submission: db). Server refusal; see x", /^"narrow \(no submission: db\)\. Server…" contains "\."/);
  // Parenthetical notes are notes by definition (documented syntax); the reviewer compares them with the AC.
  assert.deepEqual(p("default, narrow (and empty list)"), { states: ["default", "narrow"], errors: [] });
  // A note after a comma is a state: the charset can't tell prose from a state name; visible at I2 and in cp-plan-review.
  assert.deepEqual(p("default, narrow, dark mode is out of scope"), { states: ["default", "narrow", "dark mode is out of scope"], errors: [] });
  assert.deepEqual(p("default (desktop, 1280px), narrow"), { states: ["default", "narrow"], errors: [] });
});
