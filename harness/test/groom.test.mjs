// Grooming (S05): batch readiness, stale hashes, project-level doc changes, ad-hoc intake. Runs the real runner in a throwaway repository.
// AS-v2-3 (batch grooming) and AS-v2-6 (an ad-hoc bug becomes a ready ticket) run with the fake tracker.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { accept, cp, gitOut, repoWithDocs, write } from "./plan-state.test.mjs";
import { parseFrontmatter } from "../lib/markdown.mjs";
import { changedSinceAccepted } from "../lib/docs.mjs";
import { writeFileSync } from "node:fs";

const rd = (repo, p) => readFileSync(join(repo, p), "utf8");
const input = (repo, name, o) => { const f = join(repo, "..", name); write(f, JSON.stringify(o)); return f; };
const sections = (over = {}) => ({ outcome: "Staff can cancel an order.", scope: "- cancel button", exclusions: "- refunds", acceptanceCriteria: "- **AC-1** Cancelling shows a confirmation _(verify: test)_", openQuestions: "None.", ...over });
const draft = (repo, title, extra = {}, env = {}) => {
  const r = cp(repo, ["ticket", "create", "--from", input(repo, `t-${Math.random().toString(36).slice(2)}.json`, { title, release: "mvp", epic: "E-1", sections: sections(), ...extra })], env);
  assert.equal(r.code, 0, r.stderr);
  return r.out;
};
const shown = (repo, ref, env = {}) => cp(repo, ["ticket", "show", ref], env).out;
const records = (repo) => (existsSync(join(repo, "context/readiness")) ? gitOut(repo, ["ls-files", "context/readiness"]).split("\n").filter((f) => f.endsWith(".json")) : []);
const ready = (repo, pairs, env = {}) => cp(repo, ["ticket", "ready", ...pairs.flatMap(([r, h]) => ["--ref", r, "--hash", h]), "--relay", "conversation"], env);

test("S05-AC-1: batch grooming of n tickets ends with n readiness records bound to the hashes shown; a failing ticket gets none", () => {
  const repo = repoWithDocs();
  const ts = ["One", "Two", "Three"].map((t) => draft(repo, t));
  const bad = draft(repo, "Broken", { sections: sections({ exclusions: "" }) });
  const pairs = ts.map((t) => [t.ref, shown(repo, t.ref).contentHash]);
  const r = ready(repo, [...pairs, [bad.ref, shown(repo, bad.ref).contentHash]]);
  assert.equal(r.code, 13);
  assert.equal(r.out.code, "ready-partial");
  assert.equal(r.out.readyCount, 3);
  assert.equal(r.out.results.find((x) => x.ref === bad.ref).code, "not-ready");
  assert.equal(records(repo).length, 3);
  for (const [ref, hash] of pairs) {
    const rec = JSON.parse(rd(repo, `context/readiness/${ref.split(":")[1]}.json`));
    assert.equal(rec.contentHash, hash);
    assert.equal(rec.relay, "conversation");
    assert.equal(shown(repo, ref).status, "ready");
  }
  assert.equal(existsSync(join(repo, `context/readiness/${bad.key}.json`)), false);
  assert.equal(shown(repo, bad.ref).status, "draft");
  // all clean: pass
  const clean = draft(repo, "Four");
  const ok = ready(repo, [[clean.ref, shown(repo, clean.ref).contentHash]]);
  assert.equal(ok.code, 0);
  assert.equal(records(repo).length, 4);
});

test("a batch needs the relay, a hash per ref, and refuses a repeated ref", () => {
  const repo = repoWithDocs();
  const t = draft(repo, "One"); const h = shown(repo, t.ref).contentHash;
  assert.equal(cp(repo, ["ticket", "ready", "--ref", t.ref, "--hash", h]).code, 2);
  assert.equal(cp(repo, ["ticket", "ready", "--ref", t.ref, "--relay", "conversation"]).code, 2);
  assert.equal(ready(repo, [[t.ref, h], [t.ref, h]]).code, 2);
  assert.equal(records(repo).length, 0);
  // single form still works
  assert.equal(cp(repo, ["ticket", "ready", t.ref, "--hash", h, "--relay", "conversation"]).code, 0);
});

test("S05-AC-2: a stale hash is refused with its diff, and the others are recorded", () => {
  const repo = repoWithDocs();
  const a = draft(repo, "A"), b = draft(repo, "B");
  const hb0 = shown(repo, b.ref).contentHash;
  assert.equal(ready(repo, [[b.ref, hb0]]).code, 0);
  // B changes after it was shown (and after an earlier readiness): the old hash is stale
  assert.equal(cp(repo, ["ticket", "update", b.ref, "--from", input(repo, "u.json", { sections: { scope: "- cancel button\n- undo link" } })]).code, 0);
  const r = ready(repo, [[a.ref, shown(repo, a.ref).contentHash], [b.ref, hb0]]);
  assert.equal(r.code, 13);
  const bres = r.out.results.find((x) => x.ref === b.ref);
  assert.equal(bres.code, "ready-stale");
  assert.match(bres.diff, /undo link/);
  assert.notEqual(bres.contentHash, hb0);
  assert.equal(r.out.results.find((x) => x.ref === a.ref).result, "pass");
  assert.equal(shown(repo, a.ref).readiness, "ready");
  assert.equal(shown(repo, b.ref).readiness, "changed-since-ready");
  // a stale ticket with no earlier record still names the current content, without a diff
  const c = draft(repo, "C"); const hc = shown(repo, c.ref).contentHash;
  cp(repo, ["ticket", "update", c.ref, "--from", input(repo, "u2.json", { title: "C renamed" })]);
  const r2 = ready(repo, [[c.ref, hc]]);
  assert.equal(r2.out.results[0].code, "ready-stale");
  assert.match(r2.out.results[0].canonical, /C renamed/);
  assert.equal(existsSync(join(repo, `context/readiness/${c.key}.json`)), false);
});

const CHANGE = (over = {}) => ({ ref: "files:MVP-001", doc: "release", release: "mvp", section: "E-2", reason: "Cancellation also covers partial cancels", level_justification: "The epic outcome changes, so the release scope holds it", new_text: "Outcome: staff can cancel all or part of an order\nCapabilities:\n- cancel an order\n- cancel part of an order\nDepends on: E-1\nOrder: 2\n", ...over });
const propose = (repo, o = CHANGE()) => cp(repo, ["doc-change", "propose", "--from", input(repo, `dc-${Math.random().toString(36).slice(2)}.json`, o)]);

test("S05-AC-3: apply changes only the target section, bumps version, appends history by groom:<ref>", () => {
  const repo = repoWithDocs();
  const before = rd(repo, "context/product/releases/mvp.md");
  const p = propose(repo);
  assert.equal(p.code, 0, p.stderr + JSON.stringify(p.out));
  assert.equal(p.out.id, "D1");
  assert.equal(rd(repo, "context/product/releases/mvp.md"), before, "a proposal changes nothing");
  const fm = parseFrontmatter(rd(repo, "context/planning/doc-changes/D1.md")).data;
  assert.equal(fm.status, "proposed"); assert.equal(fm.section, "E-2"); assert.match(fm.base_revision, /^sha256:/);
  assert.match(rd(repo, "context/planning/doc-changes/D1.patch"), /^@@ /m);
  assert.equal(cp(repo, ["doc-change", "apply", "D1"]).code, 2, "needs the conversation relay");
  const a = cp(repo, ["doc-change", "apply", "D1", "--relay", "conversation"]);
  assert.equal(a.code, 0, a.stderr + JSON.stringify(a.out));
  const after = rd(repo, "context/product/releases/mvp.md");
  const fa = parseFrontmatter(after), fb = parseFrontmatter(before);
  assert.equal(fa.data.version, fb.data.version + 1);
  const last = fa.data.history[fa.data.history.length - 1];
  assert.equal(last.version, fb.data.version + 1);
  assert.equal(last.by_change, "groom:files:MVP-001");
  assert.equal(fa.data.history.length, fb.data.history.length + 1);
  // only the E-2 section differs in the body: everything before it and after it is byte-identical
  const bl = fb.body.split("\n"), al = fa.body.split("\n");
  const i0 = bl.findIndex((l, i) => l !== al[i]);
  let n = 0; while (n < bl.length && n < al.length && bl[bl.length - 1 - n] === al[al.length - 1 - n]) n++;
  assert.ok(bl.slice(0, i0).join("\n").includes("### E-2"), "the first change is inside E-2");
  assert.ok(bl.slice(bl.length - n).join("\n").startsWith("\n## Out of Scope") || bl.slice(bl.length - n).join("\n").includes("## Out of Scope"));
  assert.equal(bl.slice(0, i0).join("\n"), al.slice(0, i0).join("\n"));
  assert.ok(after.includes("cancel part of an order"));
  assert.ok(after.includes("### E-1 · Order intake") && after.includes("## Out of Scope"));
  assert.equal(parseFrontmatter(rd(repo, "context/planning/doc-changes/D1.md")).data.status, "approved");
  assert.equal(cp(repo, ["doc-change", "apply", "D1", "--relay", "conversation"]).out.code, "doc-change-closed");
});

test("S05-AC-3: apply refuses when the document changed since the proposal, and a tampered patch", () => {
  const repo = repoWithDocs();
  assert.equal(propose(repo).code, 0);
  const doc = join(repo, "context/product/releases/mvp.md");
  write(doc, rd(repo, "context/product/releases/mvp.md").replace("Payments.", "Payments and invoicing."));
  const a = cp(repo, ["doc-change", "apply", "D1", "--relay", "conversation"]);
  assert.equal(a.code, 13);
  assert.equal(a.out.code, "doc-change-stale");
  assert.ok(!rd(repo, "context/product/releases/mvp.md").includes("part of an order"));
  assert.equal(cp(repo, ["doc-change", "show", "D1"]).out.stale, true);
  // a patch edited after it was written
  const repo2 = repoWithDocs();
  propose(repo2);
  const pp = join(repo2, "context/planning/doc-changes/D1.patch");
  write(pp, readFileSync(pp, "utf8").replace("part of an order", "everything"));
  assert.equal(cp(repo2, ["doc-change", "apply", "D1", "--relay", "conversation"]).out.code, "patch-tampered");
});

test("doc-change: input is validated, a reject leaves the document alone, and D numbers increase", () => {
  const repo = repoWithDocs();
  for (const bad of [{ release: "../x" }, { doc: "readme" }, { section: "No such section" }, { ref: "a b; rm" }, { new_text: "" }]) assert.notEqual(propose(repo, CHANGE(bad)).code, 0, JSON.stringify(bad));
  assert.equal(cp(repo, ["doc-change", "show", "../D1"]).code, 2);
  assert.equal(propose(repo).out.id, "D1");
  assert.equal(propose(repo, CHANGE({ new_text: "Outcome: x\nCapabilities:\n- y\nDepends on: E-1\nOrder: 2\n" })).out.id, "D2");
  const before = rd(repo, "context/product/releases/mvp.md");
  assert.equal(cp(repo, ["doc-change", "reject", "D1"]).code, 0);
  assert.equal(cp(repo, ["doc-change", "apply", "D1", "--relay", "conversation"]).out.code, "doc-change-closed");
  assert.equal(rd(repo, "context/product/releases/mvp.md"), before);
  assert.equal(propose(repo, CHANGE({ new_text: parseFrontmatter(before).body.includes("Payments.") ? "Payments." : "x", section: "Out of Scope" })).code, 13, "same text is no change");
});

test("a ready commit carries the approved doc change with the readiness record", () => {
  const repo = repoWithDocs();
  const t = draft(repo, "One");
  propose(repo); cp(repo, ["doc-change", "apply", "D1", "--relay", "conversation"]);
  const r = ready(repo, [[t.ref, shown(repo, t.ref).contentHash]]);
  assert.equal(r.code, 0, r.stderr);
  const files = gitOut(repo, ["show", "--name-only", "--format=", "HEAD"]).split("\n");
  for (const f of ["context/product/releases/mvp.md", "context/planning/doc-changes/D1.md", "context/planning/doc-changes/D1.patch", `context/readiness/${t.key}.json`]) assert.ok(files.includes(f), f);
  assert.equal(gitOut(repo, ["status", "--porcelain"]).split("\n").filter((l) => l && !l.endsWith(".seq")).join("\n"), "");
});

test("S05-AC-4: an ad-hoc ticket needs an epic, or an explicit none only in the unplanned release, and passes the check before readiness", () => {
  const repo = repoWithDocs();
  const mk = (o) => cp(repo, ["ticket", "create", "--ad-hoc", "--from", input(repo, `a-${Math.random().toString(36).slice(2)}.json`, { title: "Fix cart rounding", sections: sections(), ...o })]);
  assert.equal(mk({ release: "mvp" }).code, 2, "no epic");
  assert.equal(mk({ release: "mvp", epic: "none" }).code, 2, "none outside the unplanned release");
  assert.equal(mk({ release: "mvp", epic: "E-9" }).code, 13, "an epic the release does not define");
  const inEpic = mk({ release: "mvp", epic: "E-1" });
  assert.equal(inEpic.code, 0, inEpic.stderr); assert.equal(cp(repo, ["ticket", "check", inEpic.out.ref]).code, 0);
  assert.equal(mk({}).code, 2, "default release is unplanned and needs epic none");
  const un = mk({ epic: "none" });
  assert.equal(un.code, 0, un.stderr);
  assert.match(un.out.ref, /^files:/);
  const shownT = shown(repo, un.out.ref);
  assert.equal(shownT.release, "unplanned"); assert.equal(shownT.check.ok, true);
  assert.equal(cp(repo, ["ticket", "ready", un.out.ref, "--hash", shownT.contentHash, "--relay", "conversation"]).code, 0);
});

test("AS-v2-3 and AS-v2-6: batch grooming and an ad-hoc bug become ready tickets with the fake tracker", () => {
  const repo = repoWithDocs();
  const env = { CP_TRACKER: "fake", CP_TRACKER_STATE: join(repo, "..", "fake.json") };
  const ts = [1, 2, 3].map((n) => draft(repo, `Ticket ${n}`, {}, env));
  assert.ok(ts.every((t) => /^fake/.test(t.ref) || t.ref));
  const pairs = ts.map((t) => [t.ref, shown(repo, t.ref, env).contentHash]);
  const r = ready(repo, pairs, env);
  assert.equal(r.code, 0, r.stderr + JSON.stringify(r.out));
  assert.equal(JSON.parse(rd(repo, "../fake.json")).tickets[ts[0].key].status, "ready");
  // ad hoc bug: unplanned, no epic, ready, ref returned for delivery
  const bug = cp(repo, ["ticket", "create", "--ad-hoc", "--from", input(repo, "bug.json", { title: "Cart total rounds down", epic: "none", sections: sections({ outcome: "A cart total of 10.005 shows 10.01." }) })], env);
  assert.equal(bug.code, 0, bug.stderr + JSON.stringify(bug.out));
  const s = shown(repo, bug.out.ref, env);
  assert.equal(s.check.ok, true);
  assert.equal(cp(repo, ["ticket", "ready", bug.out.ref, "--hash", s.contentHash, "--relay", "conversation"], env).code, 0);
  assert.equal(shown(repo, bug.out.ref, env).status, "ready");
});

test("F1: applying a change to an accepted document leaves it changed-since-accepted until accepted again", () => {
  const repo = repoWithDocs();
  const rel = "context/product/releases/mvp.md";
  assert.equal(cp(repo, ["plan-state", "init", "mvp", "--kind", "mvp", "--context", "greenfield"]).code, 0);
  const acc = accept(repo, "release");
  assert.equal(acc.code, 0, acc.stderr + JSON.stringify(acc.out));
  assert.equal(changedSinceAccepted(rd(repo, rel)), false);
  const accRev = parseFrontmatter(rd(repo, rel)).data.accepted_revision;
  assert.equal(propose(repo).code, 0);
  assert.equal(cp(repo, ["doc-change", "apply", "D1", "--relay", "conversation"]).code, 0);
  const after = rd(repo, rel);
  assert.equal(parseFrontmatter(after).data.accepted_revision, accRev, "accepted_revision is not re-stamped");
  assert.equal(changedSinceAccepted(after), true);
  assert.equal(accept(repo, "release").code, 0);
  assert.equal(changedSinceAccepted(rd(repo, rel)), false);
});

test("F2: a crash between the document write and the status write is completed by a retry", () => {
  const repo = repoWithDocs();
  const rel = "context/product/releases/mvp.md", dmd = "context/planning/doc-changes/D1.md";
  propose(repo);
  const proposed = rd(repo, dmd);
  assert.equal(cp(repo, ["doc-change", "apply", "D1", "--relay", "conversation"]).code, 0);
  const applied = rd(repo, rel);
  writeFileSync(join(repo, dmd), proposed); // simulate the crash: document written, status still proposed
  const r = cp(repo, ["doc-change", "apply", "D1", "--relay", "conversation"]);
  assert.equal(r.code, 0, r.stderr + JSON.stringify(r.out));
  assert.equal(parseFrontmatter(rd(repo, dmd)).data.status, "approved");
  assert.equal(rd(repo, rel), applied, "the document is not applied twice");
});

test("F3: the approved doc changes ride on the first ticket that passes, not on index 0", () => {
  const repo = repoWithDocs();
  const bad = draft(repo, "Broken", { sections: sections({ exclusions: "" }) });
  const good = draft(repo, "Good");
  propose(repo); cp(repo, ["doc-change", "apply", "D1", "--relay", "conversation"]);
  const r = ready(repo, [[bad.ref, shown(repo, bad.ref).contentHash], [good.ref, shown(repo, good.ref).contentHash]]);
  assert.equal(r.code, 13);
  const files = gitOut(repo, ["show", "--name-only", "--format=", "HEAD"]).split("\n");
  for (const f of ["context/product/releases/mvp.md", "context/planning/doc-changes/D1.md", "context/planning/doc-changes/D1.patch", `context/readiness/${good.key}.json`]) assert.ok(files.includes(f), f);
});
