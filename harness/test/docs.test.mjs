import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseRelease, epicCycle, validateDoc, requiredSet, docRevisionOfText, docRevision, changedSinceAccepted, resolveDocRef, DOC_PATHS } from "../lib/docs.mjs";
import { cmdDocsCheck } from "../lib/commands/docs.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FX = join(HERE, "fixtures/v2/docs");
const TPL = join(HERE, "../templates/docs");
const CP = join(HERE, "../bin/cp.mjs");
const read = (...p) => readFileSync(join(...p), "utf8");
const codes = (r) => r.errors.map((e) => e.code);

const KIND = { "prd": "prd", "prd-poc": "prd", "release": "release", "nfr": "nfr", "stack": "stack", "architecture": "architecture", "adr": "adr" };

test("S02-AC-1: every template validates as written", () => {
  for (const [f, kind] of Object.entries(KIND)) {
    const r = validateDoc(kind, read(TPL, `${f}.md`), f === "prd-poc" ? { releaseKind: "poc" } : {});
    assert.deepEqual(r.errors, [], f);
  }
});

test("S02-AC-1: filled fixtures validate with no errors", () => {
  for (const [f, kind] of Object.entries(KIND)) {
    const r = validateDoc(kind, read(FX, "valid", `${f}.md`), f === "prd-poc" ? { releaseKind: "poc" } : {});
    assert.deepEqual(r.errors, [], f);
  }
});

const INVALID = [
  ["prd-missing-section", "prd", ["section-missing"]],
  ["prd-out-of-order", "prd", ["section-order"]],
  ["prd-forbidden", "prd", ["forbidden-heading"]],
  ["prd-forbidden-access", "prd", ["forbidden-heading"]],
  ["prd-accepted-no-revision", "prd", ["accepted-revision-missing"]],
  ["release-dup-epic", "release", ["epic-id-duplicate"]],
  ["release-cycle", "release", ["epic-cycle"]],
  ["release-unknown-dep", "release", ["epic-dependency-unknown"]],
  ["release-no-outcome", "release", ["epic-outcome-missing"]],
  ["release-bad-order", "release", ["epic-order-invalid"]],
  ["nfr-no-target", "nfr", ["nfr-target-missing"]],
  ["nfr-dup", "nfr", ["nfr-id-duplicate"]],
  ["stack-bad-prd-revision", "stack", ["frontmatter-invalid"]],
  ["stack-bad-history-date", "stack", ["frontmatter-invalid"]],
  ["stack-why-empty", "stack", ["why-empty"]],
  ["stack-why-long", "stack", ["why-too-long"]],
];
for (const [f, kind, want] of INVALID) {
  test(`S02-AC-1: invalid fixture ${f} gives exactly ${want}`, () => {
    assert.deepEqual(codes(validateDoc(kind, read(FX, "invalid", `${f}.md`))), want);
  });
}

test("S02-AC-2: forbidden PRD headings name the target document", () => {
  const a = validateDoc("prd", read(FX, "invalid", "prd-forbidden.md")).errors[0];
  assert.match(a.say, /release document \(capabilities per epic\) or a ticket/);
  const b = validateDoc("prd", read(FX, "invalid", "prd-forbidden-access.md")).errors[0];
  assert.match(b.say, /architecture\.md/);
  const c = validateDoc("prd", read(FX, "valid", "prd.md").replace("## Goals", "## Non-Functional Requirements\nx\n\n## Goals"));
  assert.ok(!codes(c).includes("forbidden-heading"));
});

test("PRD warnings: over 200 lines; TODO-only section in an accepted doc", () => {
  const long = read(FX, "valid", "prd.md") + "x\n".repeat(210);
  assert.deepEqual(validateDoc("prd", long).warnings.map((w) => w.code), ["prd-too-long"]);
  const draft = read(FX, "valid", "prd.md").replace("Cut handling time by half.", "# TODO");
  assert.deepEqual(validateDoc("prd", draft).warnings, []);
  const acc = draft.replace("status: draft", "status: accepted").replace("accepted_revision: null", `accepted_revision: "sha256:${"a".repeat(64)}"`);
  assert.deepEqual(validateDoc("prd", acc).warnings.map((w) => w.code), ["section-todo-only"]);
});

test("S02-AC-3: epic parsing returns IDs, order and dependencies", () => {
  const p = parseRelease(read(FX, "valid", "release.md"));
  assert.deepEqual(p.epics.map((e) => [e.id, e.order, e.dependsOn]), [["E-1", 1, []], ["E-2", 2, ["E-1"]]]);
  assert.equal(p.epics[0].title, "Order intake");
  assert.equal(p.epics[1].outcome, "staff can cancel an order");
  assert.deepEqual(p.epics[0].capabilities, ["create an order", "list orders"]);
  assert.equal(epicCycle(p), null);
});

test("S02-AC-3: cycle, unknown reference and renumbered ID are detected", () => {
  assert.ok(epicCycle(parseRelease(read(FX, "invalid", "release-cycle.md"))));
  assert.deepEqual(codes(validateDoc("release", read(FX, "invalid", "release-unknown-dep.md"))), ["epic-dependency-unknown"]);
  const r = validateDoc("release", read(FX, "invalid", "release-renumbered.md"), { previous: read(FX, "valid", "release.md") });
  assert.deepEqual(codes(r), ["epic-id-renumbered"]);
  assert.deepEqual(codes(validateDoc("release", read(FX, "valid", "release.md"), { previous: read(FX, "valid", "release.md") })), []);
});

test("S02-AC-4: requiredSet follows the table", () => {
  assert.deepEqual(requiredSet("poc"), { prd: "required", release: "required", nfr: "optional", stack: "required", architecture: "optional" });
  assert.equal(requiredSet("mvp").architecture, "required");
  assert.equal(requiredSet("release").nfr, "reuse");
});

function project(t, kind, { arch = false, nfr = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cp-docs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (rel, text) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };
  put(DOC_PATHS.prd, read(FX, "valid", kind === "poc" ? "prd-poc.md" : "prd.md"));
  put(DOC_PATHS.release("rel"), read(FX, "valid", "release.md").replace("release: mvp", "release: rel").replace("kind: mvp", `kind: ${kind}`));
  put(DOC_PATHS.stack, read(FX, "valid", "stack.md"));
  if (nfr) put(DOC_PATHS.nfr, read(FX, "valid", "nfr.md"));
  if (arch) put(DOC_PATHS.architecture, read(FX, "valid", "architecture.md"));
  return { root, put };
}

test("S02-AC-4: a poc without architecture passes, an mvp without it fails", (t) => {
  const poc = cmdDocsCheck(project(t, "poc", { nfr: false }).root, { release: "rel" });
  assert.equal(poc.result, "pass", JSON.stringify(poc.reasons));
  assert.deepEqual(poc.missing, []);
  const mvp = cmdDocsCheck(project(t, "mvp").root, { release: "rel" });
  assert.equal(mvp.result, "reject");
  assert.deepEqual(mvp.missing.map((m) => m.doc), ["architecture"]);
  const done = cmdDocsCheck(project(t, "mvp", { arch: true }).root, { release: "rel" });
  assert.equal(done.result, "pass", JSON.stringify(done.reasons));
  assert.ok(done.notAccepted.length > 0);
});

test("cp docs check --release --json from the CLI, and a missing release document", (t) => {
  const { root } = project(t, "mvp", { arch: true });
  spawnSync("git", ["init", "-q"], { cwd: root });
  const r = spawnSync(process.execPath, [CP, "docs", "check", "--release", "rel", "--json"], { cwd: root, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.result, "pass");
  assert.ok(out.docs.every((d) => "changedSinceAccepted" in d && Array.isArray(d.errors) && Array.isArray(d.warnings)));
  const r2 = spawnSync(process.execPath, [CP, "docs", "check", "--release", "nope", "--json"], { cwd: root, encoding: "utf8" });
  assert.equal(r2.status, 13);
  assert.ok(JSON.parse(r2.stderr || r2.stdout).missing.some((m) => m.doc === "release"));
});

test("ADR numbering must be sequential", (t) => {
  const { root, put } = project(t, "mvp", { arch: true });
  put("context/tech/adr/ADR-0001-a.md", read(FX, "valid", "adr.md"));
  put("context/tech/adr/ADR-0003-b.md", read(FX, "valid", "adr.md"));
  const r = cmdDocsCheck(root, { release: "rel" });
  assert.ok(r.docs.some((d) => d.errors.some((e) => e.code === "adr-numbering")));
});

test("S02-AC-5: editing an accepted document flips changedSinceAccepted; editing status does not", (t) => {
  const { root, put } = project(t, "mvp", { arch: true });
  const base = read(FX, "valid", "architecture.md");
  const rev = docRevisionOfText(base);
  const accepted = base.replace("status: draft", "status: accepted").replace("accepted_revision: null", `accepted_revision: "${rev}"`);
  put(DOC_PATHS.architecture, accepted);
  assert.equal(docRevision(join(root, DOC_PATHS.architecture)), rev);
  assert.equal(changedSinceAccepted(accepted), false);
  assert.equal(cmdDocsCheck(root, { release: "rel" }).docs.find((d) => d.doc === "architecture").changedSinceAccepted, false);
  assert.equal(changedSinceAccepted(accepted.replace("status: accepted", "status: draft")), false);
  const edited = accepted.replace("Components", "Components and more");
  assert.equal(changedSinceAccepted(edited), true);
  put(DOC_PATHS.architecture, edited);
  const d = cmdDocsCheck(root, { release: "rel" });
  assert.equal(d.docs.find((x) => x.doc === "architecture").changedSinceAccepted, true);
  assert.ok(d.notAccepted.some((n) => n.reason === "changed-since-accepted"));
});

test("S02-AC-6: resolveDocRef resolves slugs and IDs and reports misses", (t) => {
  const { root } = project(t, "mvp", { arch: true });
  assert.equal(resolveDocRef("releases/rel.md#e-2", root).ok, true);
  assert.equal(resolveDocRef("releases/rel.md#e-2--cancellation", root).ok, true);
  assert.equal(resolveDocRef("releases/rel.md#success-criteria", root).ok, true);
  assert.equal(resolveDocRef("nfr.md#nfr-1", root).ok, true);
  assert.equal(resolveDocRef("tech/architecture.md#cross-cutting-concerns", root).ok, true);
  assert.equal(resolveDocRef("tech/architecture.md", root).ok, true);
  const miss = resolveDocRef("releases/rel.md#e-9", root);
  assert.equal(miss.ok, false);
  assert.match(miss.reason, /no section/);
  assert.equal(resolveDocRef("releases/none.md#e-1", root).ok, false);
  assert.equal(resolveDocRef("../secret.md", root).ok, false);
});

test("F1: stack fields are valid in a stack only; schema errors name the field", () => {
  assert.match(validateDoc("stack", read(FX, "invalid", "stack-bad-prd-revision.md")).errors[0].say, /prd_revision/);
  assert.match(validateDoc("stack", read(FX, "invalid", "stack-bad-history-date.md")).errors[0].say, /history\[0\]\.date/);
  const prd = read(FX, "valid", "prd.md").replace("status: draft", "status: draft\nstarter_id: custom");
  assert.deepEqual(codes(validateDoc("prd", prd)), ["frontmatter-invalid"]);
});

test("an ADR directory README.md index raises no adr-numbering error; a misnamed file still does", (t) => {
  const { root, put } = project(t, "mvp", { arch: true });
  put("context/tech/adr/ADR-0001-a.md", read(FX, "valid", "adr.md"));
  put("context/tech/adr/README.md", "# ADR index\n");
  let r = cmdDocsCheck(root, { release: "rel" });
  assert.ok(!r.docs.some((d) => d.errors.some((e) => e.code === "adr-numbering")));
  put("context/tech/adr/notes.md", "x");
  r = cmdDocsCheck(root, { release: "rel" });
  assert.ok(r.docs.some((d) => d.path.endsWith("notes.md") && d.errors.some((e) => e.code === "adr-numbering")));
});

test("F3: a stray .md in the ADR directory is reported as adr-numbering", (t) => {
  const { root, put } = project(t, "mvp", { arch: true });
  put("context/tech/adr/ADR-0001-a.md", read(FX, "valid", "adr.md"));
  put("context/tech/adr/notes.md", "x");
  const r = cmdDocsCheck(root, { release: "rel" });
  assert.ok(r.docs.some((d) => d.path.endsWith("notes.md") && d.errors.some((e) => e.code === "adr-numbering")));
  assert.equal(r.result, "reject");
});
