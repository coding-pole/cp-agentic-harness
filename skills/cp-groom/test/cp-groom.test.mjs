// cp-groom: frontmatter, boundaries, shared references and the self-check script (S05-AC-5).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync, execFileSync } from "node:child_process";
import { copyDocs } from "../../_shared/test/v2-fixture.mjs";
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

// ---------------------------------------------------------------- in-run handoff (S06-AC-3)

test("S06-AC-3: in-run grooming writes its handoff with the helper; the gate accepts it and the readiness decision reaches entry", () => {
  const base = mkdtempSync(join(tmpdir(), "cp-groom-run-"));
  const repo = join(base, "app");
  const ID = "cancel-order";
  const sh = (cmd, a) => execFileSync(cmd, a, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "NODE_TEST_CONTEXT")), CP_APPROVAL_NONINTERACTIVE: "1", CP_AGENT_SESSION: "", CP_ADAPTER: "fake", CP_FAKE_STATE: join(base, "fake.json") };
  const cp = (...a) => {
    const r = spawnSync("node", [".cp/harness/bin/cp.mjs", ...a, "--json"], { cwd: repo, encoding: "utf8", env });
    let out = null;
    try { out = JSON.parse((r.stdout || "").trim().split("\n").filter(Boolean).pop()); } catch { /* keep null */ }
    return { code: r.status, out };
  };
  const tool = (...a) => {
    const r = spawnSync("node", [join(SKILL, "scripts", "cp-groom.mjs"), ...a], { cwd: repo, encoding: "utf8", env });
    let out = null;
    try { out = JSON.parse(r.stdout); } catch { /* keep null */ }
    return { code: r.status, out };
  };
  try {
    mkdirSync(repo, { recursive: true });
    sh("git", ["init", "-q", "-b", "main"]);
    sh("git", ["config", "user.name", "Fixture"]); sh("git", ["config", "user.email", "fixture@example.invalid"]); sh("git", ["config", "commit.gpgsign", "false"]);
    writeFileSync(join(repo, "README.md"), "# app\n");
    mkdirSync(join(repo, "scripts"), { recursive: true });
    writeFileSync(join(repo, ".gitignore"), "");
    copyDocs(repo);
    mkdirSync(join(repo, ".cp"), { recursive: true });
    writeFileSync(join(repo, ".cp/repository-profile.yaml"), `schema_version: 1
repository: { id: acme/app, remote: origin, base_branch: main }
capabilities:
  full_check: { command: "node -e 0", timeout_seconds: 60 }
  targeted_test: { command_template: "node --test \${target}" }
paths: { source: ["src/**"], tests: ["tests/**"] }
protected_paths: [".cp/**"]
context_commit: { exclude: ["**/*.log"] }
ci: { provider: none, required_checks: [] }
publication: { host: github, branch_prefix: "cp/", draft: true, pr_marker: "<!-- cp-run: \${change_id} -->" }
worktree: { root: "../worktrees" }
`);
    execFileSync("node", [join(SKILL, "..", "..", "harness", "install.mjs"), repo], { encoding: "utf8" });
    sh("git", ["add", "-A"]); sh("git", ["commit", "-q", "-m", "initial"]);
    const input = join(base, "t.json");
    writeFileSync(input, JSON.stringify({ title: "Cancel an order", release: "mvp", epic: "E-1", sections: { outcome: "Customers can cancel an open order.", scope: "- The cancel action.", exclusions: "- Refunds.", acceptanceCriteria: "- **AC-1** The order is cancelled. _(verify: test)_", openQuestions: "None." }, meta: { dependencies: [] } }));
    const ref = cp("ticket", "create", "--from", input).out.ref;
    assert.equal(cp("new", "--ticket", ref, "--id", ID).code, 0);
    assert.equal(cp("gate", ID, "intake").out.code, "grooming-required");
    // outside an open groom attempt the helper refuses
    assert.equal(tool("handoff", "--id", ID, "--status", "completed", "--summary", "x").code, 3);
    assert.equal(cp("attempt", ID, "groom").code, 0);
    // bad input
    assert.equal(tool("handoff", "--id", "../x", "--status", "completed", "--summary", "x").code, 2);
    assert.equal(tool("handoff", "--id", ID, "--status", "completed").code, 2);
    assert.equal(tool("handoff", "--id", ID, "--status", "blocked", "--summary", "x").code, 2);
    const w = tool("handoff", "--id", ID, "--status", "completed", "--summary", "groomed the ticket with the user");
    assert.equal(w.code, 0, JSON.stringify(w.out));
    assert.equal(w.out.file, "handoffs/groom-a1.json");
    const g = cp("gate", ID, "groom");
    assert.equal(g.code, 10, JSON.stringify(g.out));
    const d = cp("decision", ID).out.decision;
    assert.equal(d.subject, "requirements");
    assert.equal(cp("decide", ID, "--key", d.key, "--response", "approve").code, 0);
    assert.equal(JSON.parse(readFileSync(join(repo, "context/changes", ID, "run.json"), "utf8")).stage, "entry");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
