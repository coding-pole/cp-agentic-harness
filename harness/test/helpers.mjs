// Test fixture: a throwaway repository in the OS temp dir, the fake adapter, and
// simulated skills that write exactly what a cp- skill would write. Never touches a real remote.
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fileHash } from "../lib/util.mjs";
import { planRevisionHash } from "../lib/markdown.mjs";
import { codeTreeHash } from "../lib/git.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const CP = join(HERE, "..", "bin", "cp.mjs");
export const ID = "order-cancel";

const sh = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s); };

export function profileYaml({ requiredChecks = ["check"], qaPort = 0, qaCommand, qaStatic = false, qaDaemon = false, protectedPaths, targetedTest = false, amendmentsReview } = {}) {
  if (qaStatic) qaCommand = `node scripts/qa-static.mjs ${qaPort}`;
  if (qaDaemon) qaCommand = `node scripts/qa-daemon.mjs ${qaPort}`;
  return `schema_version: 1
repository: { id: acme/app, remote: origin, base_branch: main }
capabilities:
  full_check: { command: "node scripts/check.mjs", timeout_seconds: 60 }${targetedTest ? '\n  targeted_test: { command_template: "node --test ${target}" }' : ""}
paths: { source: ["src/**"], tests: ["tests/**"] }
protected_paths: ${JSON.stringify(protectedPaths || [".cp/**", ".github/workflows/**", "CODEOWNERS"])}
context_commit: { exclude: ["**/*.log", "**/*.png"] }
ci: { provider: github-actions, required_checks: ${JSON.stringify(requiredChecks)} }
publication: { host: github, branch_prefix: "cp/", draft: true, pr_marker: "<!-- cp-run: \${change_id} -->" }
worktree: { root: "../worktrees" }
qa:
  start: { command: "${qaCommand || `node scripts/qa-server.mjs ${qaPort}`}", ready_url: "http://127.0.0.1:${qaPort}/health", timeout_seconds: 5 }
  base_url: "http://127.0.0.1:${qaPort}"
  browser: { tool: playwright-mcp }
${amendmentsReview ? `\namendments: { review: ${amendmentsReview} }` : ""}
`;
}

export function makeFixture(opts = {}) {
  const base = mkdtempSync(join(tmpdir(), "cp-fixture-"));
  const repo = join(base, "app");
  mkdirSync(repo);
  sh(repo, "git", ["init", "-q", "-b", "main"]);
  sh(repo, "git", ["config", "user.name", "Fixture"]);
  sh(repo, "git", ["config", "user.email", "fixture@example.invalid"]);
  sh(repo, "git", ["config", "commit.gpgsign", "false"]);
  const qaPort = 41000 + Math.floor(Math.random() * 9000);
  write(join(repo, "src/orders/cancel.js"), "export const cancel = () => false;\n");
  write(join(repo, "tests/orders.test.js"), "// tests\n");
  write(join(repo, "package.json"), '{ "name": "app" }\n');
  write(join(repo, "CODEOWNERS"), "* @nobody\n");
  write(join(repo, "scripts/check.mjs"), `import { readFileSync, writeFileSync, existsSync } from "node:fs";
const p = process.env.CP_CHECK_CONTROL;
let code = 0;
if (p && existsSync(p)) { const s = JSON.parse(readFileSync(p, "utf8")); code = s.queue.length ? s.queue.shift() : 0; writeFileSync(p, JSON.stringify(s)); }
console.log("full check exit", code);
process.exit(code);
`);
  write(join(repo, "scripts/qa-server.mjs"), `import http from "node:http";
http.createServer((q, r) => { r.writeHead(200); r.end("ok"); }).listen(Number(process.argv[2]), "127.0.0.1");
`);
  // A "built" app: it reads its page once at startup and never again, like a production bundle.
  write(join(repo, "scripts/qa-static.mjs"), `import http from "node:http";
import { readFileSync } from "node:fs";
const page = readFileSync("src/orders/cancel.js", "utf8");
http.createServer((q, r) => { r.writeHead(200); r.end(q.url === "/health" ? "ok" : page); }).listen(Number(process.argv[2]), "127.0.0.1");
`);
  // A start command that daemonizes: it starts the server in its own process group and exits 0 (like docker compose up -d).
  write(join(repo, "scripts/qa-daemon.mjs"), `import { spawn } from "node:child_process";
spawn(process.execPath, ["scripts/qa-server.mjs", process.argv[2]], { detached: true, stdio: "ignore" }).unref();
`);
  write(join(repo, ".cp/repository-profile.yaml"), profileYaml({ qaPort, ...opts.profile }));
  // The product and tech documents a ready ticket points at (release mvp, epic E-1), committed on the base branch.
  const docs = { "prd.md": "context/product/prd.md", "release.md": "context/product/releases/mvp.md", "nfr.md": "context/product/nfr.md", "stack.md": "context/tech/stack.md", "architecture.md": "context/tech/architecture.md", "adr.md": "context/tech/adr/ADR-0001-queue.md" };
  for (const [from, to] of Object.entries(docs)) write(join(repo, to), readFileSync(join(HERE, "fixtures/v2/docs/valid", from), "utf8"));
  sh(repo, "git", ["add", "-A"]);
  sh(repo, "git", ["commit", "-q", "-m", "initial"]);
  const fx = {
    base, repo, qaPort,
    fake: join(base, "fake-remote.json"),
    checkControl: join(base, "check-control.json"),
    dir: join(repo, "context", "changes", ID),
    cleanup: () => {
      // Stop any QA app a test left running, then remove the fixture.
      const evd = join(repo, "context", "changes", ID, "evidence");
      if (existsSync(evd)) for (const f of readdirSync(evd).filter((x) => /^qa-env-.*\.json$/.test(x))) {
        try { process.kill(-JSON.parse(readFileSync(join(evd, f), "utf8")).pid, "SIGTERM"); } catch {}
      }
      rmSync(base, { recursive: true, force: true });
    },
  };
  writeFileSync(fx.checkControl, JSON.stringify({ queue: [] }));
  return fx;
}

/**
 * Run the runner in a fresh process (every call restores state from disk). The first `cp publish` of a run needs the human's
 * recorded `publish` authorization (S01); the helper records it first, as the conversation would, so v1-style tests keep working.
 * cpRaw never does that.
 */
export function cp(fx, args, env = {}) {
  if (args[0] === "publish") {
    const d = cpRaw(fx, ["decision", args[1]], env).out?.decision;
    if (d?.subject === "publish") cpRaw(fx, ["decide", args[1], "--key", d.key, "--response", "approve"], env);
  }
  return cpRaw(fx, args, env);
}

export function cpRaw(fx, args, env = {}) {
  const res = spawnSync(process.execPath, [CP, ...args, "--json"], {
    cwd: fx.repo, encoding: "utf8",
    env: { ...process.env, CP_ADAPTER: "fake", CP_FAKE_STATE: fx.fake, CP_APPROVAL_NONINTERACTIVE: "1", CP_CHECK_CONTROL: fx.checkControl, CP_AGENT_SESSION: "", ...env },
  });
  let out = null;
  const lines = (res.stdout || "").trim().split("\n").filter(Boolean);
  try { out = JSON.parse(lines[lines.length - 1]); } catch {}
  return { code: res.status, out, stdout: res.stdout, stderr: res.stderr };
}

export const run = (fx) => JSON.parse(readFileSync(join(fx.dir, "run.json"), "utf8"));
export const events = (fx) => readFileSync(join(fx.dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
export const fake = (fx) => (existsSync(fx.fake) ? JSON.parse(readFileSync(fx.fake, "utf8")) : { prs: [], checks: [], calls: [], branches: {} });
export const setFake = (fx, s) => writeFileSync(fx.fake, JSON.stringify({ ...fake(fx), ...s }));
export const queueChecks = (fx, codes) => writeFileSync(fx.checkControl, JSON.stringify({ queue: codes }));
export const wt = (fx) => run(fx).worktree.path;
export const head = (fx) => sh(wt(fx), "git", ["rev-parse", "HEAD"]);
export const commitCount = (fx) => Number(sh(wt(fx), "git", ["rev-list", "--count", "HEAD"]));
export const treeOf = (fx, rev) => codeTreeHash(wt(fx), rev, ID);
export const hashOf = (fx, rel) => (rel === "plan.md" ? planRevisionHash(readFileSync(join(fx.dir, rel), "utf8")) : fileHash(rel.startsWith("context/") ? join(fx.repo, rel) : join(fx.dir, rel)));
const SKILL_HASH = "sha256:" + "a".repeat(64);

export function handoff(fx, { step, attempt = 1, skill, inputs = [], outputs = [], status = "completed", blockers = [], questions = [], extra = {} }) {
  const h = {
    schemaVersion: 1, changeId: ID, step, attempt, skill, skillHash: SKILL_HASH,
    inputs: inputs.map((p) => ({ path: p, sha256: hashOf(fx, p) })),
    outputs: outputs.map((p) => ({ path: p, sha256: hashOf(fx, p) })),
    status, summary: `${skill} ${step} ${status}`, blockers, questions, untrustedInstructions: [], ...extra,
  };
  write(join(fx.dir, "handoffs", `${step}-a${attempt}.json`), JSON.stringify(h, null, 2));
  return h;
}

// ---------------------------------------------------------------- simulated skills

export const ACS = { "AC-1": "automated", "AC-2": "manual" };

const VERIFY = { automated: "test", manual: "manual", "ui-qa": "ui-qa" };

/** A ticket in the files backlog (release mvp, epic E-1) with a readiness record, as grooming leaves it. Returns its ref. */
export function readyTicket(fx, opts = {}) {
  const ref = draftTicket(fx, opts);
  const hash = cpRaw(fx, ["ticket", "show", ref]).out.contentHash;
  const r = cpRaw(fx, ["ticket", "ready", ref, "--hash", hash, "--relay", "conversation"]);
  if (r.code !== 0) throw new Error(`ticket ready failed\n${r.stdout}\n${r.stderr}`);
  return ref;
}

/** A ticket that passes the readiness check but has no readiness record yet (before grooming confirms it). */
export function draftTicket(fx, { acs = ACS, deps = [], light = false, title = "Cancel an order", meta = {} } = {}) {
  const input = join(fx.base, `ticket-${Math.random().toString(36).slice(2)}.json`);
  write(input, JSON.stringify({
    title, release: "mvp", epic: "E-1",
    sections: {
      outcome: "Customers can cancel an open order.", scope: "- Cancel action on open orders.", exclusions: "- Refund processing.",
      acceptanceCriteria: Object.entries(acs).map(([ac, t]) => `- **${ac}** criterion ${ac} _(verify: ${VERIFY[t] || t})_`).join("\n"), openQuestions: "None.",
    },
    meta: { dependencies: deps, light_candidate: light, ...meta },
  }));
  const c = cpRaw(fx, ["ticket", "create", "--from", input]);
  if (c.code !== 0) throw new Error(`ticket create failed\n${c.stdout}\n${c.stderr}`);
  const ref = c.out.ref;
  fx.ticket = ref;
  return ref;
}

/** What cp-groom does inside a run: it works on the ticket through the tracker, then reports through its handoff. */
export function groomInRun(fx, { attempt = 1, status = "completed", questions = [], blockers = [] } = {}) {
  ok(cp(fx, ["attempt", ID, "groom"]));
  handoff(fx, { step: "groom", attempt, skill: "cp-groom", status, questions, blockers });
  return cp(fx, ["gate", ID, "groom"]);
}

/** Edit the ticket in the tracker (a human or grooming did) without a new readiness record. */
export function editTicket(fx, sections, ref = fx.ticket) {
  const f = join(fx.base, `edit-${Math.random().toString(36).slice(2)}.json`);
  write(f, JSON.stringify({ sections }));
  const r = cpRaw(fx, ["ticket", "update", ref, "--from", f]);
  if (r.code !== 0) throw new Error(`ticket update failed\n${r.stdout}\n${r.stderr}`);
  return r;
}

/** Start the run from a ready ticket (`cp new --ticket`). */
export function newRun(fx, { ref = fx.ticket, args = [] } = {}) {
  return cp(fx, ["new", "--ticket", ref, "--id", ID, ...args]);
}

export function planMarkdown(fx, { acs = ACS, scope, phases = 2, extra = "", details = {}, skills = {} } = {}) {
  const r = run(fx);
  const map = Object.entries(acs).map(([ac, t], i) => {
    const step = `P${Math.min(i + 1, phases)}`;
    const detail = details[ac] ?? (t === "automated" ? "automated: `npm test`" : t === "ui-qa" ? "ui-qa: /orders/42 cancel dialog; states: confirm" : "manual");
    return `| ${ac} | ${step} | ${detail} | evidence |`;
  }).join("\n");
  let body = "", prog = "";
  for (let n = 1; n <= phases; n++) {
    body += `## Phase ${n}: Step ${n}\n\nSkill: ${skills[n] || "implement"}\n\n### Success Criteria:\n\n#### Automated Verification:\n\n- Tests pass for step ${n}\n\n${n === 1 ? "#### Manual Verification:\n\n- Looks right\n\n" : ""}---\n\n`;
    prog += `### Phase ${n}: Step ${n}\n\n#### Automated\n\n- [ ] ${n}.1 Tests pass for step ${n}\n\n${n === 1 ? "#### Manual\n\n- [ ] 1.2 Looks right\n\n" : ""}`;
  }
  return `---
requirements_sha256: "${r.pins.requirements}"
base_sha: "${r.repository.baseSha}"
research_sha256: null
plan_revision: 1
ticket: "${r.source.ref}"
docs: ${JSON.stringify(r.pins.docs || {})}
---

# Cancel order plan

## Overview

Add cancel.
${extra}
## Scope

\`\`\`yaml
${scope || 'allowed: ["src/orders/**", "tests/**"]\nrequires_approval: ["package.json"]\nprohibited: ["src/billing/**"]'}
\`\`\`

## Acceptance Mapping

| AC ID | Step | Verification | Evidence expected |
| --- | --- | --- | --- |
${map}

${body}## References

- none

## Progress

> Convention: \`- [ ]\` pending, \`- [x]\` done.

${prog}`;
}

export function skillPlan(fx, opts = {}) {
  write(join(fx.dir, "plan.md"), planMarkdown(fx, opts));
  write(join(fx.dir, "plan-brief.md"), "# Brief\n");
  const hd = run(fx).handoffRevision > 1 ? `handoff-r${run(fx).handoffRevision}` : "handoff";
  handoff(fx, { step: "plan", attempt: opts.attempt || 1, skill: "cp-plan", inputs: [`${hd}/requirements.md`], outputs: ["plan.md", "plan-brief.md"], ...(opts.handoff || {}) });
}

export function skillPlanReview(fx, { blocking = false, k = 1, attempt = 1, planHash } = {}) {
  const ph = planHash || hashOf(fx, "plan.md");
  write(join(fx.dir, `reviews/plan-review-r${k}.md`), `<!-- PLAN-REVIEW-REPORT -->
# Plan Review: cancel

- **Plan**: plan.md
- **Plan sha256**: ${ph}
- **Verdict**: ${blocking ? "REVISE" : "SOUND"}

## Findings

### F1 — Something

- **Severity**: ${blocking ? "❌ CRITICAL" : "OBSERVATION"}
- **Decision**: PENDING
`);
  handoff(fx, { step: "plan-review", attempt, skill: "cp-plan-review", inputs: ["plan.md"], outputs: [`reviews/plan-review-r${k}.md`] });
}

/** cp-implement: edit the worktree, flip the step's automated rows, write the handoff. */
export function skillImplement(fx, step, { files = { [`src/orders/${step}.js`]: `// ${step}\n` }, attempt = 1, flip = true, changedFiles, extra = {} } = {}) {
  const w = wt(fx);
  for (const [p, s] of Object.entries(files)) write(join(w, p), s);
  if (flip && /^P\d+$/.test(step)) {
    const n = step.slice(1);
    const plan = readFileSync(join(fx.dir, "plan.md"), "utf8").replace(new RegExp(`^- \\[ \\] (${n}\\.1 .*)$`, "m"), "- [x] $1");
    writeFileSync(join(fx.dir, "plan.md"), plan);
  }
  handoff(fx, { step, attempt, skill: "cp-implement", inputs: ["plan.md"], outputs: ["plan.md"], extra: { changedFiles: changedFiles || Object.keys(files), ...extra } });
}

/** The worktree fingerprint cp-tdd's script records (git add -A; write-tree; unstage). */
export function wtTree(fx) {
  const w = wt(fx);
  sh(w, "git", ["add", "-A"]);
  const t = sh(w, "git", ["write-tree"]);
  sh(w, "git", ["reset", "-q"]);
  return t;
}

/**
 * cp-tdd: write a failing test, record a red run, write the implementation, record a green run, flip the rows, write the handoff.
 * Each flag breaks one thing a gate must catch: red:false (green-only), redExit, testFile (the red run's file), tree (stale green).
 */
export function skillTdd(fx, step, { attempt = 1, red = true, redExit = 1, testFile = `tests/${step}.test.js`, impl = { [`src/orders/${step}.js`]: `// ${step}\n` }, command, nonTestChanges = [], staleGreen = false, claim = {}, noEvidence = false, logTamper = false, writeTest = true, implFirst = false, redTree: redTreeOverride, editTestAfterRed = null, extraRedTest = null, failGreenTest = false, mutateEvidence = null } = {}) {
  const w = wt(fx);
  const cmd = command || `node --test ${testFile}`;
  const logRel = (k, kind) => `evidence/targeted/${step}-a${attempt}-tdd-${k}-${kind}.log`;
  const runs = [];
  const record = (kind, exitCode, extra = {}) => {
    const k = runs.length + 1;
    write(join(fx.dir, logRel(k, kind)), `$ ${cmd}\n# exit ${exitCode}\n${kind} output\n`);
    const r = { run: k, kind, command: cmd, testFiles: [testFile], exitCode, timedOut: false, at: new Date().toISOString(), log: logRel(k, kind), outputHash: hashOf(fx, logRel(k, kind)), worktreeTree: null, nonTestChanges: [], ...extra };
    runs.push(r);
    return r;
  };
  if (writeTest) write(join(w, testFile), `// failing test for ${step}\n`);
  if (implFirst) for (const [p, c] of Object.entries(impl)) write(join(w, p), c);
  const redTreeNow = wtTree(fx);
  if (red) record("red", redExit, { nonTestChanges, redTree: redTreeOverride ?? redTreeNow });
  if (editTestAfterRed !== null) write(join(w, testFile), editTestAfterRed);
  for (const [p, c] of Object.entries(impl)) write(join(w, p), c);
  if (failGreenTest) write(join(w, testFile), "import { test } from 'node:test';\ntest('x', () => { throw new Error('fails'); });\n");
  const g = record("green", 0, { worktreeTree: wtTree(fx) });
  if (staleGreen) write(join(w, "src/orders/late.js"), "// edited after green\n");
  const n = step.slice(1);
  writeFileSync(join(fx.dir, "plan.md"), readFileSync(join(fx.dir, "plan.md"), "utf8").replace(new RegExp(`^- \\[ \\] (${n}\\.1 .*)$`, "m"), "- [x] $1"));
  const evRel = `evidence/targeted/${step}-a${attempt}.json`;
  const evObj = { schemaVersion: 1, changeId: ID, step, attempt, rounds: [], breakChecks: [], tdd: { runs: noEvidence ? [] : runs } };
  if (mutateEvidence) mutateEvidence(evObj);
  write(join(fx.dir, evRel), JSON.stringify(evObj, null, 2));
  if (logTamper) write(join(fx.dir, runs[runs.length - 1].log), "edited after recording\n");
  const cite = (r) => (r ? { run: r.run, exitCode: r.exitCode, outputHash: r.outputHash, log: r.log, ...claim } : undefined);
  const redRun = runs.find((r) => r.kind === "red");
  const tdd = { command: cmd, testFiles: [testFile], evidence: evRel, ...(redRun ? { red: cite(redRun) } : {}), green: cite(g) };
  const changed = [...(writeTest ? [testFile] : []), ...Object.keys(impl), ...(staleGreen ? ["src/orders/late.js"] : [])];
  handoff(fx, { step, attempt, skill: "cp-tdd", inputs: ["plan.md"], outputs: ["plan.md", evRel], extra: { changedFiles: changed, tdd } });
}

/** `feedback`: rows for the `## Feedback Items` section, [{ id, status, evidence }]. */
// `routes`: one CRITICAL finding per entry ("code" | "amendment" | null to omit the Fix route line); implies a REJECTED report.
export function skillImplReview(fx, { blocking = false, headSha, attempt = 1, feedback = null, routes = null } = {}) {
  const r = run(fx);
  const h = headSha || r.pr.headSha;
  const rel = `reviews/impl-review-${h.slice(0, 7)}.md`;
  write(join(fx.dir, rel), `<!-- IMPL-REVIEW-REPORT -->
# Implementation Review

- **Head**: ${h}
- **Base**: ${r.repository.baseSha}
- **Code tree**: ${treeOf(fx, h)}
- **Snapshot**: ${r.pins.requirements}
- **Verdict**: ${blocking || routes ? "REJECTED" : "APPROVED"}

## Findings

${(routes || [blocking ? "code" : "none"]).map((rt, i) => `### F${i + 1} — Finding ${i + 1}

- **Severity**: ${blocking || routes ? "❌ CRITICAL" : "OBSERVATION"}
${rt && rt !== "none" ? `- **Fix route**: ${rt}\n` : ""}- **Decision**: PENDING
`).join("\n")}
${feedback ? `\n## Feedback Items\n\n| ID | Status | Evidence |\n| --- | --- | --- |\n${feedback.map((f) => `| ${f.id} | ${f.status} | ${f.evidence ?? "src/orders/R1.js:1"} |`).join("\n")}\n` : ""}`);
  const hd = r.handoffRevision > 1 ? `handoff-r${r.handoffRevision}` : "handoff";
  handoff(fx, { step: "impl-review", attempt, skill: "cp-impl-review", inputs: ["plan.md", `${hd}/requirements.md`], outputs: [rel] });
}

export function skillQa(fx, { result = "pass", headSha, envHead, attempt = 1, blocked = false, blockerCode = "qa-env-unhealthy", ac = "AC-3", criteria } = {}) {
  const r = run(fx);
  const h = headSha || r.pr.headSha;
  const hd = r.handoffRevision > 1 ? `handoff-r${r.handoffRevision}` : "handoff";
  if (blocked) {
    handoff(fx, { step: "qa", attempt, skill: "cp-qa", inputs: ["plan.md", `${hd}/requirements.md`], status: "blocked", blockers: [{ code: blockerCode, detail: "app not reachable" }] });
    return;
  }
  const envRel = `evidence/qa-env-${(envHead || r.pr.headSha).slice(0, 7)}.json`;
  const dir = `evidence/qa/${h.slice(0, 7)}/a${attempt}`;
  write(join(fx.dir, dir, "step-01-dialog.png"), "PNG");
  const crit = criteria || [{ ac, result: result === "incomplete" ? "not-exercised" : result, reason: result === "pass" ? null : "mismatch", steps: [{ id: "step-01", action: "click cancel", expected: "dialog", observed: result === "pass" ? "dialog" : "nothing", screenshot: "step-01-dialog.png" }] }];
  write(join(fx.dir, dir, "report.json"), JSON.stringify({
    schemaVersion: 1, changeId: ID, headSha: h, qaEnv: { path: envRel, sha256: hashOf(fx, envRel) }, snapshot: r.pins.requirements,
    browserTool: "playwright-mcp", criteria: crit, uncoveredScreens: [], observations: [], result,
  }, null, 2));
  handoff(fx, { step: "qa", attempt, skill: "cp-qa", inputs: ["plan.md", `${hd}/requirements.md`], outputs: [`${dir}/report.json`] });
}

/** A green CI run on the given head. */
export function ciGreen(fx, sha, name = "check", conclusion = "success") {
  const s = fake(fx);
  s.checks.push({ name, status: "completed", conclusion, runId: s.checks.length + 1, headSha: sha });
  setFake(fx, { checks: s.checks });
}


// ---------------------------------------------------------------- discovery

/** Write questions.json from short specs: { id, blocking, status, answer }. */
export function writeLedger(fx, qs) {
  const questions = qs.map((q) => ({
    id: q.id, text: q.text || `Question ${q.id}?`, recommendedAnswer: q.recommendedAnswer === undefined ? "yes" : q.recommendedAnswer,
    blocking: q.blocking !== false, status: q.status || "open", owner: q.owner || "approver", askedAt: "2026-11-26T00:00:00Z",
    answer: q.answer ?? null, resolvedAt: q.status === "resolved" ? "2026-11-26T01:00:00Z" : null,
  }));
  write(join(fx.dir, "questions.json"), JSON.stringify({ schemaVersion: 1, changeId: ID, questions }, null, 2));
}

// ---------------------------------------------------------------- drivers

export function ok(r, expect = 0) {
  if (r.code !== expect) throw new Error(`expected exit ${expect}, got ${r.code}\n${r.stdout}\n${r.stderr}`);
  return r;
}

export function toPlanning(fx, { acs = ACS, light = false, deps = [] } = {}) {
  readyTicket(fx, { acs, light, deps });
  ok(newRun(fx));
  ok(cp(fx, ["gate", ID, "intake"]));
  ok(cp(fx, ["gate", ID, "entry"]));
}

export function toImplementing(fx, opts = {}) {
  toPlanning(fx, opts);
  ok(cp(fx, ["start", ID, "plan"]));
  skillPlan(fx, opts);
  ok(cp(fx, ["gate", ID, "plan"]));
  ok(cp(fx, ["start", ID, "plan-review"]));
  skillPlanReview(fx);
  ok(cp(fx, ["gate", ID, "plan-review"]));
  ok(cp(fx, ["approve", ID, "plan"]));
}

export function implementAll(fx, phases = 2) {
  for (let n = 1; n <= phases; n++) {
    ok(cp(fx, ["start", ID, "implement", `P${n}`]));
    skillImplement(fx, `P${n}`);
    ok(cp(fx, ["gate", ID, "implement"]));
  }
}

export function toPrChecks(fx, opts = {}) {
  toImplementing(fx, opts);
  implementAll(fx);
  ok(cp(fx, ["verify", ID]));
  ok(cp(fx, ["publish", ID]));
}
