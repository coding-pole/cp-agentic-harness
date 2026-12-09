// cp plan-state (S04): init, accept, ledger, set-stage, freeze guards. Runs the real runner in a throwaway git repository.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseFrontmatter } from "../lib/markdown.mjs";
import { docRevisionOfText } from "../lib/docs.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// Registered only when this file is the test entry point, so planning-flow.test.mjs can import the helpers without re-running it.
const MAIN = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
const T = (name, fn) => { if (MAIN) test(name, fn); };
export const CP = join(HERE, "..", "bin", "cp.mjs");
export const FIX = join(HERE, "fixtures/v2/docs");

export const DRAFT = `# Backlog draft: mvp

## E-1 · Order intake

### mvp-create-order · Create an order
Outcome: staff can create an order
Scope: a form with customer and items
Depends on: none
Light candidate: no

### mvp-list-orders · List orders
Outcome: staff can see all orders
Scope:
- a table with filters
Depends on: mvp-create-order
Light candidate: yes

## E-2 · Cancellation

### mvp-cancel-order · Cancel an order
Outcome: staff can cancel an order
Scope: a cancel action on the order page
Depends on: mvp-create-order

### mvp-cancel-confirm · Confirm before cancelling
Outcome: staff confirm a cancellation
Scope: a confirmation dialog
Depends on: mvp-cancel-order
`;

const sh = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
export const write = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s); };

/** A git repository with the valid fixture documents written as drafts. */
export function repoWithDocs() {
  const base = mkdtempSync(join(tmpdir(), "cp-plan-"));
  const repo = join(base, "app");
  mkdirSync(repo);
  sh(repo, ["init", "-q", "-b", "main"]);
  sh(repo, ["config", "user.name", "Fixture"]); sh(repo, ["config", "user.email", "fixture@example.invalid"]); sh(repo, ["config", "commit.gpgsign", "false"]);
  write(join(repo, "README.md"), "# app\n");
  const map = { "prd.md": "context/product/prd.md", "release.md": "context/product/releases/mvp.md", "nfr.md": "context/product/nfr.md", "stack.md": "context/tech/stack.md", "architecture.md": "context/tech/architecture.md", "adr.md": "context/tech/adr/ADR-0001-queue.md" };
  for (const [from, to] of Object.entries(map)) { mkdirSync(dirname(join(repo, to)), { recursive: true }); copyFileSync(join(FIX, "valid", from), join(repo, to)); }
  sh(repo, ["add", "-A"]); sh(repo, ["commit", "-q", "-m", "initial"]);
  return repo;
}

export function cp(repo, args, env = {}) {
  const r = spawnSync(process.execPath, [CP, ...args, "--json"], { cwd: repo, encoding: "utf8", env: { ...process.env, CP_TRACKER: "", CP_TRACKER_STATE: "", CP_CRASH_AT: "", ...env } });
  let out = null;
  try { out = JSON.parse(r.stdout.trim().split("\n").pop()); } catch { try { out = JSON.parse(r.stderr.trim().split("\n").pop()); } catch { /* keep null */ } }
  return { code: r.status, out, stdout: r.stdout, stderr: r.stderr };
}

export const accept = (repo, doc, rel = "mvp") => cp(repo, ["plan-state", "accept", rel, doc]);
export const freezeCommits = (repo, rel = "mvp") => sh(repo, ["log", "--format=%H%n%B", "--fixed-strings", `--grep=CP-Freeze: ${rel}`]).split("\n").filter((l) => l.startsWith("CP-Freeze:")).length;
export const gitOut = sh;

export function acceptAll(repo, kind = "mvp") {
  const docs = kind === "poc" ? ["prd", "release", "stack"] : ["prd", "release", "nfr", "stack", "architecture"];
  for (const d of docs) assert.equal(accept(repo, d).code, 0, d);
  write(join(repo, "context/planning/mvp/backlog-draft.md"), DRAFT);
  assert.equal(accept(repo, "backlog").code, 0);
}

const init = (repo, kind = "mvp", extra = []) => cp(repo, ["plan-state", "init", "mvp", "--kind", kind, "--context", "greenfield", ...extra]);

T("S04-AC-1: init returns the required documents per kind, and refuses an existing release unless --resume", () => {
  const repo = repoWithDocs();
  const a = init(repo, "poc");
  assert.equal(a.code, 0, a.stderr);
  const req = Object.fromEntries(a.out.required.map((r) => [r.doc, r.required]));
  assert.deepEqual(req, { prd: "required", release: "required", nfr: "optional", stack: "required", architecture: "optional" });
  const again = init(repo, "poc");
  assert.equal(again.code, 13); assert.equal(again.out.code, "release-exists");
  const resumed = init(repo, "poc", ["--resume"]);
  assert.equal(resumed.code, 0); assert.equal(resumed.out.resumed, true);
  assert.equal(init(repo, "mvp", ["--resume"]).out.code, "release-mismatch");
  const r2 = cp(repo, ["plan-state", "init", "r2", "--kind", "release", "--context", "brownfield"]);
  assert.equal(r2.out.required.find((d) => d.doc === "nfr").required, "reuse");
  assert.equal(cp(repo, ["plan-state", "init", "mvp2", "--kind", "mvp", "--context", "greenfield"]).out.required.find((d) => d.doc === "nfr").required, "required");
});

T("untrusted release IDs, kinds and contexts are refused before any path is built", () => {
  const repo = repoWithDocs();
  for (const bad of ["../../esc", "a/b", "Mvp", "..", "-x"]) {
    const r = cp(repo, ["plan-state", "init", bad, "--kind", "mvp", "--context", "greenfield"]);
    assert.equal(r.out.code, "release-invalid", bad);
    assert.equal(cp(repo, ["plan-state", "show", bad]).out.code, "release-invalid", bad);
  }
  assert.equal(init(repo, "alpha").code, 2);
  assert.equal(cp(repo, ["plan-state", "init", "mvp", "--kind", "mvp", "--context", "x"]).code, 2);
  assert.equal(cp(repo, ["plan-state", "accept", "mvp", "prd"]).out.code, "planning-not-started");
  assert.equal(existsSync(join(repo, "context/planning/esc")), false);
});

T("S04-AC-2: accept refuses a document with validator errors and changes nothing", () => {
  const repo = repoWithDocs(); init(repo);
  const bad = readFileSync(join(FIX, "invalid/prd-forbidden.md"), "utf8");
  write(join(repo, "context/product/prd.md"), bad);
  const r = accept(repo, "prd");
  assert.equal(r.code, 13); assert.equal(r.out.code, "doc-invalid");
  assert.ok(r.out.reasons.some((x) => x.includes("forbidden-heading")));
  assert.equal(readFileSync(join(repo, "context/product/prd.md"), "utf8"), bad);
  assert.equal(JSON.parse(readFileSync(join(repo, "context/planning/mvp/state.json"), "utf8")).documents.prd, undefined);
});

T("S04-AC-2: accept records version, history and hash; an edit shows as changed since accepted; re-accept bumps the version", () => {
  const repo = repoWithDocs(); init(repo);
  const r = accept(repo, "prd");
  assert.equal(r.code, 0, r.stderr);
  const path = join(repo, "context/product/prd.md");
  let text = readFileSync(path, "utf8");
  let fm = parseFrontmatter(text).data;
  assert.equal(fm.status, "accepted"); assert.equal(fm.version, 1);
  assert.equal(fm.accepted_revision, docRevisionOfText(text));
  assert.equal(fm.history.length, 1);
  const st = JSON.parse(readFileSync(join(repo, "context/planning/mvp/state.json"), "utf8"));
  assert.deepEqual(st.documents.prd, { path: "context/product/prd.md", status: "accepted", revision: fm.accepted_revision });
  // idempotent
  const again = accept(repo, "prd");
  assert.equal(again.out.changed, false); assert.equal(readFileSync(path, "utf8"), text);
  // an edit
  writeFileSync(path, text.replace("Support staff.", "Support staff and managers."));
  const shown = cp(repo, ["plan-state", "show", "mvp"]).out;
  assert.equal(shown.documents.find((d) => d.doc === "prd").state, "changed-since-accepted");
  assert.deepEqual(shown.changedSinceAccepted, ["prd"]);
  const re = accept(repo, "prd");
  assert.equal(re.out.version, 2);
  text = readFileSync(path, "utf8"); fm = parseFrontmatter(text).data;
  assert.equal(fm.version, 2); assert.equal(fm.history.length, 2); assert.equal(fm.history[1].version, 2);
  assert.equal(fm.accepted_revision, docRevisionOfText(text));
  assert.equal(cp(repo, ["plan-state", "show", "mvp"]).out.documents.find((d) => d.doc === "prd").state, "accepted");
});

T("accepting the architecture accepts its proposed ADRs; the release must match the planning", () => {
  const repo = repoWithDocs(); init(repo);
  const r = accept(repo, "architecture");
  assert.equal(r.code, 0, JSON.stringify(r.out));
  assert.deepEqual(r.out.adrs, ["ADR-0001"]);
  const adr = parseFrontmatter(readFileSync(join(repo, "context/tech/adr/ADR-0001-queue.md"), "utf8")).data;
  assert.equal(adr.status, "accepted"); assert.equal(adr.adr_status, "accepted");
  // release kind mismatch
  const other = cp(repo, ["plan-state", "init", "r2", "--kind", "release", "--context", "greenfield"]);
  assert.equal(other.code, 0);
  assert.equal(cp(repo, ["plan-state", "accept", "r2", "release"]).out.code, "doc-missing");
  const m = cp(repo, ["plan-state", "init", "poc", "--kind", "poc", "--context", "greenfield"]);
  assert.equal(m.code, 0);
  write(join(repo, "context/product/releases/poc.md"), readFileSync(join(repo, "context/product/releases/mvp.md"), "utf8"));
  const mm = cp(repo, ["plan-state", "accept", "poc", "release"]);
  assert.equal(mm.out.code, "doc-invalid");
  assert.ok(mm.out.reasons.some((x) => x.includes("release-mismatch")));
});

T("the planning ledger: PQ ids are never reused, answers are recorded, open ones are in the state", () => {
  const repo = repoWithDocs(); init(repo);
  const q1 = cp(repo, ["plan-state", "question", "mvp", "--text", "Who pays?", "--recommended", "The buyer", "--blocking"]);
  assert.equal(q1.out.id, "PQ-1");
  const q2 = cp(repo, ["plan-state", "question", "mvp", "--text", "Which region?"]);
  assert.equal(q2.out.id, "PQ-2");
  assert.deepEqual(q2.out.openQuestions, ["PQ-1", "PQ-2"]);
  assert.equal(cp(repo, ["plan-state", "answer", "mvp", "PQ-1", "--text", "The buyer"]).code, 0);
  assert.equal(cp(repo, ["plan-state", "answer", "mvp", "PQ-1", "--text", "again"]).out.code, "question-closed");
  assert.equal(cp(repo, ["plan-state", "answer", "mvp", "PQ-9", "--text", "x"]).out.code, "question-unknown");
  assert.equal(cp(repo, ["plan-state", "answer", "mvp", "../x", "--text", "x"]).code, 2);
  assert.equal(cp(repo, ["plan-state", "answer", "mvp", "PQ-2", "--withdraw"]).out.status, "withdrawn");
  assert.equal(cp(repo, ["plan-state", "question", "mvp", "--text", "Another?"]).out.id, "PQ-3");
  const ledger = JSON.parse(readFileSync(join(repo, "context/planning/mvp/questions.json"), "utf8"));
  assert.equal(ledger.questions[0].answer, "The buyer"); assert.equal(ledger.questions[0].status, "resolved");
  assert.deepEqual(cp(repo, ["plan-state", "show", "mvp"]).out.openQuestions.map((q) => q.id), ["PQ-3"]);
});

T("set-stage moves the stage but never to frozen", () => {
  const repo = repoWithDocs(); init(repo);
  assert.equal(cp(repo, ["plan-state", "set-stage", "mvp", "nfr"]).out.stage, "nfr");
  assert.equal(cp(repo, ["plan-state", "set-stage", "mvp", "frozen"]).out.code, "use-freeze");
  assert.equal(cp(repo, ["plan-state", "set-stage", "mvp", "bogus"]).code, 2);
});

T("the backlog draft is validated on accept (unknown epic, missing fields, bad dependencies, cycles)", () => {
  const repo = repoWithDocs(); init(repo); accept(repo, "release");
  const draftPath = join(repo, "context/planning/mvp/backlog-draft.md");
  const bad = (text, needle) => { write(draftPath, text); const r = accept(repo, "backlog"); assert.equal(r.out.code, "backlog-invalid", needle); assert.ok(r.out.reasons.some((x) => x.includes(needle)), `${needle}: ${r.out.reasons}`); };
  bad(DRAFT.replace("## E-2 · Cancellation", "## E-9 · Nope"), "E-9");
  bad(DRAFT.replace("Depends on: mvp-create-order\nLight", "Depends on: ghost\nLight"), "unknown ticket");
  bad(DRAFT.replace("Scope: a form with customer and items\n", ""), "no Scope");
  bad(DRAFT.replace("### mvp-list-orders", "### mvp-create-order"), "more than once");
  bad(DRAFT.replace("### mvp-create-order · Create an order\nOutcome: staff can create an order\nScope: a form with customer and items\nDepends on: none", "### mvp-create-order · Create an order\nOutcome: x\nScope: y\nDepends on: mvp-list-orders"), "cycle");
  bad(DRAFT.replace("### mvp-create-order ·", "### ../../x ·"), "must be letters");
  bad(DRAFT.slice(0, DRAFT.indexOf("## E-2")), "E-2");
  write(draftPath, DRAFT);
  const ok = accept(repo, "backlog");
  assert.equal(ok.code, 0); assert.equal(ok.out.tickets, 4);
  write(draftPath, DRAFT + "\n");
  assert.equal(cp(repo, ["plan-state", "show", "mvp"]).out.backlog.state, "changed-since-accepted");
});

T("S04-AC-1: freeze refuses while a required document is draft, changed since accepted, or a blocking question is open", () => {
  const repo = repoWithDocs(); init(repo);
  // nothing accepted
  let r = cp(repo, ["plan-state", "freeze", "mvp"]);
  assert.equal(r.code, 13); assert.equal(r.out.code, "doc-not-accepted");
  assert.ok(r.out.reasons.some((x) => x.includes("prd.md: draft")));
  acceptAll(repo);
  // changed since accepted
  const p = join(repo, "context/product/nfr.md");
  writeFileSync(p, readFileSync(p, "utf8") + "\nExtra.\n");
  r = cp(repo, ["plan-state", "freeze", "mvp"]);
  assert.equal(r.out.code, "doc-not-accepted");
  assert.ok(r.out.reasons.some((x) => x.includes("nfr.md: changed-since-accepted")));
  accept(repo, "nfr");
  // an accepted flag forged into the frontmatter is not an acceptance in this planning
  // blocking question
  cp(repo, ["plan-state", "question", "mvp", "--text", "Auth?", "--blocking"]);
  r = cp(repo, ["plan-state", "freeze", "mvp"]);
  assert.equal(r.out.code, "questions-open");
  cp(repo, ["plan-state", "answer", "mvp", "PQ-1", "--text", "SSO"]);
  // backlog changed after acceptance
  write(join(repo, "context/planning/mvp/backlog-draft.md"), DRAFT + "\n");
  assert.equal(cp(repo, ["plan-state", "freeze", "mvp"]).out.code, "backlog-not-accepted");
  assert.equal(accept(repo, "backlog").code, 0);
  assert.equal(JSON.parse(readFileSync(join(repo, "context/planning/mvp/state.json"), "utf8")).stage, "vision");
  assert.equal(freezeCommits(repo), 0);
});

T("a hand-written acceptance that plan-state never recorded does not pass the freeze", () => {
  const repo = repoWithDocs(); init(repo);
  acceptAll(repo);
  const st = join(repo, "context/planning/mvp/state.json");
  const s = JSON.parse(readFileSync(st, "utf8")); delete s.documents.prd; writeFileSync(st, JSON.stringify(s));
  const r = cp(repo, ["plan-state", "freeze", "mvp"]);
  assert.equal(r.out.code, "doc-not-accepted");
  assert.ok(r.out.reasons.some((x) => x.includes("not-accepted-in-this-planning")));
});

T("freeze with the files tracker publishes the draft tickets, in dependency order, with one local commit and no push", () => {
  const repo = repoWithDocs(); init(repo); acceptAll(repo);
  const r = cp(repo, ["plan-state", "freeze", "mvp"]);
  assert.equal(r.code, 0, r.stderr + JSON.stringify(r.out));
  assert.equal(r.out.created, 4); assert.deepEqual(r.out.perEpic, { "E-1": 2, "E-2": 2 });
  assert.deepEqual(r.out.published.map((p) => p.ref), ["files:MVP-001", "files:MVP-002", "files:MVP-003", "files:MVP-004"]);
  const st = JSON.parse(readFileSync(join(repo, "context/planning/mvp/state.json"), "utf8"));
  assert.equal(st.stage, "frozen");
  const t = readFileSync(join(repo, "context/backlog/mvp/MVP-002.md"), "utf8");
  assert.match(t, /epic: E-1/); assert.match(t, /dependencies: \["MVP-001"\]/); assert.match(t, /light_candidate: true/); assert.match(t, /doc_refs: \["releases\/mvp.md#e-1"\]/);
  assert.equal(freezeCommits(repo), 1);
  assert.equal(gitOut(repo, ["log", "-1", "--format=%s"]), "cp: freeze mvp planning package");
  const files = gitOut(repo, ["show", "--name-only", "--format=", "HEAD"]).split("\n");
  for (const f of ["context/planning/mvp/state.json", "context/planning/mvp/events.jsonl", "context/backlog/mvp/MVP-001.md", "context/product/prd.md", "context/tech/adr/ADR-0001-queue.md"]) assert.ok(files.includes(f), f);
  assert.equal(gitOut(repo, ["status", "--porcelain"]), "");
  const events = readFileSync(join(repo, "context/planning/mvp/events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(events.filter((e) => e.type === "TRACKER_WRITE_INTENDED" && e.op === "createTicket").length, 4);
  assert.equal(events.filter((e) => e.type === "TRACKER_WRITE_COMPLETED" && e.op === "createTicket").length, 4);
  // a re-run is a no-op
  const again = cp(repo, ["plan-state", "freeze", "mvp"]);
  assert.equal(again.out.already, true); assert.equal(freezeCommits(repo), 1);
  assert.equal(readdirSync(join(repo, "context/backlog/mvp")).filter((f) => /^MVP-\d+\.md$/.test(f)).length, 4);
});

T("freeze leaves unrelated staged files alone and refuses when a planning file is already staged", () => {
  const repo = repoWithDocs(); init(repo); acceptAll(repo);
  write(join(repo, "notes.txt"), "mine\n"); gitOut(repo, ["add", "notes.txt"]);
  assert.equal(cp(repo, ["plan-state", "freeze", "mvp"]).code, 0);
  assert.equal(gitOut(repo, ["diff", "--cached", "--name-only"]), "notes.txt");
  assert.ok(!gitOut(repo, ["show", "--name-only", "--format=", "HEAD"]).includes("notes.txt"));
  const repo2 = repoWithDocs(); init(repo2); acceptAll(repo2);
  writeFileSync(join(repo2, "context/planning/mvp/extra.md"), "x\n"); gitOut(repo2, ["add", "context/planning/mvp/extra.md"]);
  const r = cp(repo2, ["plan-state", "freeze", "mvp"]);
  assert.equal(r.out.code, "staged-changes");
  assert.equal(JSON.parse(readFileSync(join(repo2, "context/planning/mvp/state.json"), "utf8")).stage, "vision");
});
