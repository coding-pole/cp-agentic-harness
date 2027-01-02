#!/usr/bin/env node
// cp-qa helper. Three subcommands, all run from the repository's primary checkout:
//
//   inspect  --id <id>        READ-ONLY. Where the QA attempt stands: the exact PR head and code tree under
//                             test, the QA environment record the runner wrote for that tree (checked against
//                             the runner's own events and probed over HTTP), the browser tool and test-account
//                             variables the profile names, one scenario per ui-qa acceptance criterion (AC text,
//                             mapping row, route, states, design references), the touched UI files from the
//                             diff, and earlier QA records.
//   check    --id <id>        READ-ONLY. Validates the drafted report.json and report.md against the runner's
//                             own QA validator (§4.1) and freshness rules (§7.3), plus the skill's rules:
//                             every ui-qa AC listed, every named state checked, screenshots that are real PNGs
//                             taken during this attempt, design references compared, no secrets.
//   handoff  --id <id> --status completed|blocked --summary … [--blocker code=detail]…
//            [--untrusted "source=>text"]… [--repair]
//                             Writes handoffs/qa-a<n>.json with computed hashes, pre-validated with the
//                             runner's own handoff validator.
//
// It reuses the vendored runner (.cp/harness/lib) so its verdicts match `cp gate <id> qa` and `cp ready <id>`.
// It never changes run.json, events.jsonl, plan.md, the ledger, the PR, the code, or either worktree, never
// starts or stops the app, and never runs a runner command. Prints one JSON object.
// Exit codes: 0 ok · 3 stop/refused · 4 check failed · 2 usage.
import { existsSync, readFileSync, readdirSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { join, dirname, relative, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SKILL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKILL = "cp-qa";
const PLAN = "plan.md";
const LEDGER = "questions.json";
const PUBLICATION = "evidence/publication.json";
const PROFILE = ".cp/repository-profile.yaml";
const VALUE_FLAGS = new Set(["id", "status", "summary", "blocker", "untrusted"]);
const STEP_ID = /^step-(\d{2,3})$/;
const SHOT_NAME = /^step-(\d{2,3})-[a-z0-9]+(?:-[a-z0-9]+)*\.png$/;
const OBS_ID = /^QA-O\d+$/;
const STATE_TAG = /^\[([a-z][a-z0-9 -]*)\]\s+\S/i;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MD_MARKER = "<!-- CP-QA-REPORT -->";
const MD_SECTIONS = ["Criteria", "Not exercised", "Design comparison", "Uncovered screens", "Observations"];
// Blocker codes the runner accepts from cp-qa; environment codes are re-checked at the gate.
const ENV_BLOCKERS = ["qa-env-missing", "qa-env-stopped", "qa-env-other-tree", "qa-env-unhealthy", "qa-env-other-profile", "qa-env-mismatch", "qa-env-unreachable", "no-qa-profile", "profile-drift"];
const BLOCKERS = [...ENV_BLOCKERS, "browser-unavailable"];
// Files that render a screen. Only used to list touched screens; scenarios come from the spec, never the diff.
const UI_FILE = /\.(tsx|jsx|vue|svelte|astro|html?|erb|haml|slim|hbs|handlebars|njk|liquid|twig|blade\.php|cshtml|razor|css|scss|sass|less)$/i;
const UI_DIR = /(^|\/)(pages|app|routes|views|components|templates|layouts|screens|ui|public|static|styles)\//i;
// Token shapes that must never appear in a report (Shared Contracts §1; adapted from Open Mercato's QA secrets hygiene).
const SECRET_PATTERNS = [
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/, "GitHub token"],
  [/\bsk-[A-Za-z0-9_-]{20,}/, "API key (sk-…)"],
  [/\bAKIA[0-9A-Z]{16}\b/, "AWS access key"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, "Slack token"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/, "JWT"],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{16,}/i, "bearer token"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "private key"],
  // A credential-looking value: 12+ characters mixing letters and digits ("token: expired-session" is not one).
  [/\b(password|passwd|secret|api[_-]?key|token)\s*[:=]\s*["']?(?=[^\s"'<>]*\d)(?=[^\s"'<>]*[A-Za-z])[^\s"'<>]{12,}/i, "credential assignment"],
];

// ---------------------------------------------------------------- args and output

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { o._.push(a); continue; }
    const [k, inline] = a.slice(2).split(/=(.*)/s);
    const takesValue = VALUE_FLAGS.has(k);
    const v = inline !== undefined ? inline : argv[i + 1] !== undefined && (takesValue || !argv[i + 1].startsWith("--")) ? argv[++i] : true;
    if (k === "blocker" || k === "untrusted") (o[k] ||= []).push(v);
    else o[k] = v;
  }
  return o;
}

function out(obj, code = 0) {
  process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
  process.exit(code);
}
const stop = (caseName, detail, clearedBy, extra = {}) => out({ case: caseName, action: "stop", detail, clearedBy, ...extra }, 3);
const usage = (msg) => out({ case: "usage", detail: msg }, 2);
const short = (h) => (h ? String(h).replace("sha256:", "").slice(0, 12) : String(h));
const sha7 = (s) => String(s || "").slice(0, 7);

function git(cwd, args) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 }).trim();
  } catch {
    return null;
  }
}

const args = parseArgs(process.argv.slice(2));
const sub = args._[0];
if (!["inspect", "check", "handoff"].includes(sub)) usage("usage: cp-qa.mjs <inspect|check|handoff> --id <change-id> …");
const id = typeof args.id === "string" ? args.id.replace(/^@/, "").replace(/\/+$/, "").split("/").pop() : null;
if (!id) usage(`usage: cp-qa.mjs ${sub} --id <change-id> …`);

// ---------------------------------------------------------------- repository, runner, run

const cwd = process.cwd();
const top = git(cwd, ["rev-parse", "--show-toplevel"]);
if (!top) stop("not-a-repo", `${cwd} is not inside a git repository`, "cd into the target repository's primary checkout");
const gitDir = git(cwd, ["rev-parse", "--path-format=absolute", "--git-dir"]);
const commonDir = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
if (gitDir !== commonDir) stop("not-primary", `${top} is a linked worktree (probably the run or QA worktree); the run folder lives in the primary checkout`, `cd ${resolve(commonDir, "..")}`);
const root = top;
if (!existsSync(join(root, ".cp/harness/bin/cp.mjs"))) stop("runner-missing", ".cp/harness/ not found", `node "<harness source>/install.mjs" ${root}`);

const lib = (p) => import(pathToFileURL(join(root, ".cp/harness/lib", p)).href);
const util = await lib("util.mjs");
const state = await lib("state.mjs");
const validators = await lib("validators.mjs");
const { profileMatchesPin } = await lib("profile-pin.mjs");
const markdown = await lib("markdown.mjs");
const G = await lib("git.mjs");
const pr = await lib("commands/pr.mjs");

if (!util.KEBAB.test(id)) stop("bad-id", `change ID "${id}" is not kebab-case`, "use the change ID of the run you were given");
const ctx = new state.RunCtx(root, id);
if (!ctx.exists()) stop("no-run", `context/changes/${id}/run.json does not exist`, "start the run from a ready ticket first");
try {
  ctx.load();
} catch (e) {
  stop("run-unreadable", e.message, "inspect run.json; only the runner writes it");
}
const run = ctx.run;
const ks = state.killSwitch(root);
const disabled = Boolean(ks && (ks.global || (ks.changes && ks.changes[id])));

const abs = (rel) => ctx.abs(rel);
const read = (rel) => readFileSync(abs(rel), "utf8");
const readJsonRel = (rel) => { try { return JSON.parse(read(rel)); } catch { return null; } };
/** The runner's revision of a path (README decision 7; plan.md uses the normalized hash, G2). */
const hashOf = (rel) => {
  if (!existsSync(abs(rel))) return null;
  return rel === PLAN ? markdown.planRevisionHash(read(rel)) : util.fileHash(abs(rel));
};
const attempt = ctx.openAttempt();
const qaAttempt = attempt && attempt.kind === "skill" && attempt.skill === SKILL ? attempt : null;
const handoffFile = qaAttempt ? `handoffs/${qaAttempt.step}-a${qaAttempt.number}.json` : null;
const hd = ctx.handoffDirName();
const wtPath = run.worktree?.path || null;
const wtExists = Boolean(wtPath && existsSync(wtPath));
const head = run.pr?.headSha || null;
// One folder per attempt: a re-run never overwrites a report the runner accepted.
const reportDir = head && qaAttempt ? `evidence/qa/${sha7(head)}/a${qaAttempt.number}` : null;
const reportJson = reportDir ? `${reportDir}/report.json` : null;
const reportMd = reportDir ? `${reportDir}/report.md` : null;
const prefix = `context/changes/${id}/`;

/** Code tree hash of a revision (§3.1): the tree listing without this change's folder. */
function treeOf(rev) {
  if (!wtExists || !rev) return null;
  try { return G.codeTreeHash(wtPath, rev, id); } catch { return null; }
}

// ---------------------------------------------------------------- facts

function profileFacts() {
  const p = join(root, PROFILE);
  if (!existsSync(p)) return { exists: false, profile: null, qa: null };
  const v = validators.validateProfileText(readFileSync(p, "utf8"));
  return { exists: true, sha256: v.hash, pinned: run.repository.profileHash, matchesPin: profileMatchesPin(root, run, v), profile: v.profile, qa: v.profile?.qa ?? null };
}

function planText() {
  return existsSync(abs(PLAN)) ? read(PLAN) : null;
}

/** ui-qa rows: `ui-qa: <route or screen> — <what>; states: a, b` (cp-plan references/plan-format.md). */
function uiQaRows(text) {
  return markdown.parseAcceptanceMapping(text).rows.filter((r) => r.type === "ui-qa").map((r) => {
    const [main] = r.detail.split(/;\s*states?\s*:\s*/i);
    const [where, ...what] = main.split(/\s+[—–]\s+|\s+-\s+/);
    // The runner's parser (D-8): commas only; a trailing (…) is a note, not a state; "." or "/" outside (…) is an error.
    const { states, errors: stateErrors } = markdown.parseQaStates(r.detail);
    const routes = (main.match(/(?:^|\s)(\/[^\s,;)]*)/g) || []).map((x) => x.trim());
    return { ac: r.ac, step: r.step, detail: r.detail, screen: where.trim(), what: what.join(" — ").trim() || null, routes, states, stateErrors, evidence: r.evidence };
  });
}

function snapshotFacts() {
  const reqRel = `${hd}/requirements.md`;
  const reqText = existsSync(abs(reqRel)) ? read(reqRel) : null;
  const t = reqText ? markdown.parseTicket(reqText) : null;
  const acs = [];
  if (t) {
    for (const line of (t.sections["acceptance criteria"] || "").split("\n")) {
      const m = line.match(markdown.AC_LINE);
      if (m) acs.push({ id: m[1], ui: /\(UI\)|verify:\s*ui-qa/i.test(line), text: line.replace(/^\s*[-*#]+\s*/, "").replace(/\*\*/g, "").trim() });
    }
  }
  // The frozen requirements carry the ticket's design references in the closing cp-meta block (a JSON array on a `design_refs:` line).
  let refs = [];
  try {
    const m = reqText?.match(/^design_refs:\s*(\[.*\])\s*$/m);
    const v = m ? JSON.parse(m[1]) : [];
    refs = Array.isArray(v) ? v.map(String) : [];
  } catch { refs = []; }
  const designRefs = refs.map((ref) => {
    if (/^https?:\/\//i.test(ref)) return { ref, kind: "url", path: null, exists: null };
    const p = ref.replace(/^\.\//, "");
    const ok = p.startsWith("context/") && !p.includes("..");
    return { ref, kind: "file", path: ok ? p : null, exists: ok ? existsSync(join(root, p)) : false, outsideContext: !ok };
  });
  return {
    dir: hd, requirements: reqRel, pinned: run.pins.requirements, current: hashOf(reqRel),
    matches: Boolean(run.pins.requirements) && hashOf(reqRel) === run.pins.requirements,
    prd: existsSync(abs(`${hd}/prd.md`)) ? `${hd}/prd.md` : null,
    acs, designRefs, outcome: (t?.sections.outcome || "").trim() || null,
  };
}

/**
 * The QA environment record for this code tree, as the runner wrote it. Several records can exist (one per
 * head the operator started the app at); the right one is the runner's latest `cp qa-env up` event, and it
 * must carry the current code tree. A later `down` event means the app was stopped.
 */
function envFacts(tree) {
  const evs = ctx.events().filter((e) => e.type === "QA_ENV_RECORDED");
  const last = evs[evs.length - 1] || null;
  const d = abs("evidence");
  const records = existsSync(d) ? readdirSync(d).filter((f) => /^qa-env-[0-9a-f]{7}\.json$/.test(f)).map((f) => ({ path: `evidence/${f}`, data: readJsonRel(`evidence/${f}`) })).filter((x) => x.data) : [];
  const base = { lastEvent: last ? { action: last.action, head: sha7(last.head), health: last.health ?? null, at: last.at } : null, records: records.map((r) => ({ path: r.path, head: sha7(r.data.headSha), tree: short(r.data.codeTreeHash), health: r.data.health, checkedAt: r.data.checkedAt })) };
  if (!last) return { ...base, problem: ["qa-env-missing", "no QA environment was started for this run"] };
  if (last.action === "down") return { ...base, problem: ["qa-env-stopped", `the QA environment was stopped (cp qa-env down at ${last.at}) after it was last started`] };
  const rec = records.find((r) => r.data.headSha === last.head);
  if (!rec) return { ...base, problem: ["qa-env-missing", `the runner's latest cp qa-env up (head ${sha7(last.head)}) has no evidence/qa-env-${sha7(last.head)}.json`] };
  const env = rec.data;
  const facts = {
    ...base, path: rec.path, sha256: util.fileHash(abs(rec.path)), headSha: env.headSha, codeTree: env.codeTreeHash,
    baseUrl: env.baseUrl, port: env.port ?? null, readyUrl: env.readyUrl, health: env.health, worktree: env.worktree, checkedAt: env.checkedAt, detail: env.detail,
  };
  if (env.codeTreeHash !== tree) return { ...facts, problem: ["qa-env-other-tree", `the app runs code tree ${short(env.codeTreeHash)} (head ${sha7(env.headSha)}), not the PR head's ${short(tree)}`] };
  if (env.health !== "pass" || last.health !== "pass") return { ...facts, problem: ["qa-env-unhealthy", `the app did not become healthy: ${env.detail || "health fail"}`] };
  if (env.profileHash !== run.repository.profileHash) return { ...facts, problem: ["qa-env-other-profile", "the QA environment was started under another profile"] };
  return { ...facts, problem: null };
}

/** The runner's own readiness probe, so the skill and `cp gate qa` judge reachability alike. */
const probe = (url) => pr.probeUrl(url);

/** Touched files that render a screen (base..head, without the change folder). Used only to report uncovered screens. */
function touchedScreens() {
  const b = run.repository.syncedBaseSha || run.repository.baseSha; // without the changes a base sync brought in
  if (!wtExists || !b || !head) return [];
  const ns = git(wtPath, ["diff", "--name-status", "--no-renames", b, head]) || "";
  return ns.split("\n").filter(Boolean).map((l) => { const [status, ...p] = l.split("\t"); return { status, path: p.join("\t") }; })
    .filter((f) => !f.path.startsWith(prefix) && (UI_FILE.test(f.path) || (UI_DIR.test(f.path) && /\.(m?[jt]sx?|py|rb|php)$/.test(f.path))));
}

/** cp-qa reports the runner accepted at I8 that still count (after the last invalidation, same plan), in order. */
function acceptedReports() {
  return pr.acceptedQaEvents(ctx).filter((e) => !e.manual && e.report)
    .map((e) => ({ report: e.report, sha256: e.sha256 ?? null, result: e.result, tree: e.tree, at: e.at }));
}

function attemptInfo() {
  return { id: qaAttempt.id, number: qaAttempt.number, step: qaAttempt.step, startedAt: qaAttempt.startedAt, headAtStart: qaAttempt.details?.headSha ?? null, handoffFile, handoffRepairs: qaAttempt.handoffRepairs || 0 };
}

function accountFacts(qa) {
  return (qa?.test_accounts_env || []).map((name) => ({ name, set: typeof process.env[name] === "string" && process.env[name].length > 0 }));
}

// ---------------------------------------------------------------- common preconditions

/** Stop cases shared by inspect and handoff. Returns nothing; exits on a stop. */
function preconditions({ forHandoff = false } = {}) {
  if (disabled) stop("disabled", "the kill switch is on", "a human runs cp enable");
  if (run.stage !== "pr-checks") stop("wrong-stage", `cp-qa runs in stage pr-checks; the run is in ${run.stage}`, `cp status ${id}`);
  if (!qaAttempt) stop("no-attempt", "no open cp-qa attempt", `cp start ${id} qa`);
  if (!forHandoff && existsSync(abs(handoffFile))) {
    if (qaAttempt.handoffRepairs > 0) return "handoff-repair";
    stop("handoff-written", `${handoffFile} already exists; one handoff per attempt`, `cp gate ${id} qa, or if the gate rejected it: cp resume ${id} --abandon, then cp start ${id} qa and re-run cp-qa in a fresh session`);
  }
  if (!head) stop("no-pr", "no published PR head is recorded", `cp publish ${id}`);
  const text = planText();
  if (!text) stop("plan-missing", "plan.md does not exist", `cp status ${id}`);
  if (markdown.planRevisionHash(text) !== run.pins.plan) stop("plan-changed", "plan.md no longer matches the approved revision", `restore plan.md (cp hash ${id} plan.md must print ${run.pins.plan})`);
  const reqRel = `${hd}/requirements.md`;
  if (!existsSync(abs(reqRel))) stop("snapshot-missing", `${reqRel} does not exist`, `cp status ${id}`);
  if (hashOf(reqRel) !== run.pins.requirements) stop("snapshot-tampered", `${reqRel} no longer matches the frozen requirements pin`, "restore the frozen snapshot from Git; only the runner writes handoff/");
  if (!uiQaRows(text).length) stop("no-ui-qa", "the plan maps no acceptance criterion to ui-qa; this run needs no cp-qa (D-7)", `cp resume ${id} --abandon; manual ACs use cp qa --manual`);
  if (qaAttempt.details?.headSha && qaAttempt.details.headSha !== head) stop("head-moved", `the attempt started at ${sha7(qaAttempt.details.headSha)} but the PR head is now ${sha7(head)}`, `cp resume ${id} --abandon; cp qa-env ${id} down; cp qa-env ${id} up; cp start ${id} qa`);
  return null;
}

// ---------------------------------------------------------------- inspect

async function inspect() {
  const pre = preconditions();
  const base = { changeId: id, stage: run.stage, status: run.status, blocker: run.blocker };
  if (pre === "handoff-repair") {
    const errs = existsSync(abs(handoffFile.replace(/\.json$/, ".errors.json"))) ? readJsonRel(handoffFile.replace(/\.json$/, ".errors.json")) : null;
    return out({ ...base, case: "handoff-repair", action: "repair-handoff", attempt: attemptInfo(), errors: errs?.errors ?? null, detail: "the runner rejected the handoff once; fix only the handoff with `handoff … --repair`" });
  }
  const tree = treeOf(head);
  const prof = profileFacts();
  const text = planText();
  const rows = uiQaRows(text);
  const snap = snapshotFacts();

  // Already done for this code tree: the latest accepted report is a pass and still fresh.
  const accepted = acceptedReports();
  const latest = accepted.filter((r) => r.tree === tree).pop();
  const envNow = envFacts(tree);
  if (latest && latest.result === "pass" && existsSync(abs(latest.report)) && (!latest.sha256 || hashOf(latest.report) === latest.sha256)) {
    const rep = readJsonRel(latest.report);
    if (rep && rep.qaEnv && hashOf(rep.qaEnv.path) === rep.qaEnv.sha256) {
      stop("already-passed", `${latest.report} already passed for code tree ${short(tree)} and the runner accepted it; a context-only commit does not change the code (AS-24)`, `cp resume ${id} --abandon; then cp ready ${id}`, base);
    }
  }

  const blocked = (code, detail, extra = {}) => out({
    ...base, case: code, action: "blocked-handoff", attempt: attemptInfo(), blocker: { code, detail },
    head: { sha: head, sha7: sha7(head), codeTree: tree }, pr: { number: run.pr.number, url: run.pr.url ?? null },
    browser: { tool: prof.qa?.browser?.tool ?? null }, env: envNow, ...extra,
  });
  if (!prof.exists || !prof.qa) return blocked("no-qa-profile", "the repository profile has no qa section");
  if (!prof.matchesPin) return blocked("profile-drift", `${PROFILE} changed since entry (pinned ${short(run.repository.profileHash)}, now ${short(prof.sha256)})`);
  if (envNow.problem) return blocked(envNow.problem[0], envNow.problem[1]);
  const expectedUrl = pr.qaBaseUrl(prof.profile, envNow);
  if (envNow.baseUrl !== expectedUrl) return blocked("qa-env-mismatch", `the QA environment serves ${envNow.baseUrl}, but the profile's qa.base_url is ${expectedUrl}`);
  const live = await probe(envNow.readyUrl);
  if (!live.ok) return blocked("qa-env-unreachable", `${envNow.readyUrl} is not reachable now (${live.detail}); the app stopped after cp qa-env up`, { probe: live });

  const acsById = new Map(snap.acs.map((a) => [a.id, a]));
  const scenarios = rows.map((r) => ({
    ac: r.ac, text: acsById.get(r.ac)?.text ?? null, uiMarked: acsById.get(r.ac)?.ui ?? false, planStep: r.step,
    screen: r.screen, routes: r.routes, what: r.what, states: r.states, mapping: r.detail, evidenceExpected: r.evidence,
  }));
  const prevForTree = accepted.filter((r) => r.tree === tree);
  const draft = existsSync(abs(reportJson));
  const facts = {
    ...base,
    attempt: attemptInfo(),
    head: { sha: head, sha7: sha7(head), codeTree: tree },
    pr: { number: run.pr.number, url: run.pr.url ?? null },
    env: { ...envNow, probe: live },
    browser: { tool: prof.qa.browser?.tool ?? null },
    accounts: accountFacts(prof.qa),
    snapshot: { dir: snap.dir, requirements: snap.requirements, sha256: run.pins.requirements, prd: snap.prd, outcome: snap.outcome, designRefs: snap.designRefs },
    scenarios,
    otherAcs: snap.acs.filter((a) => !rows.some((r) => r.ac === a.id)).map((a) => a.id),
    touchedScreens: touchedScreens(),
    report: {
      dir: reportDir, json: reportJson, md: reportMd, rewritesDraft: draft,
      previous: accepted.map((r) => ({ path: r.report, result: r.result, sameTree: r.tree === tree })),
      shotPattern: "step-NN-<slug>.png", stateTag: "[<state>] <action>",
    },
  };
  return out({ ...facts, case: "ready", action: prevForTree.length ? "re-qa" : "qa" });
}

// ---------------------------------------------------------------- check

function isPng(p) {
  try {
    const st = statSync(p);
    if (!st.isFile() || st.size < 67) return { ok: false, why: `${st.size} bytes is not a screenshot` };
    const fd = openSync(p, "r");
    const b = Buffer.alloc(8);
    readSync(fd, b, 0, 8, 0);
    closeSync(fd);
    if (!b.equals(PNG_SIG)) return { ok: false, why: "not a PNG file" };
    return { ok: true, mtimeMs: st.mtimeMs };
  } catch (e) {
    return { ok: false, why: e.code === "ENOENT" ? "not found" : e.message };
  }
}

function mdHeader(text) {
  const h = {};
  for (const l of text.split("\n")) {
    const m = l.match(/^- \*\*(.+?)\*\*:\s*(.*)$/);
    if (m && !(m[1].toLowerCase() in h)) h[m[1].toLowerCase()] = m[2].trim().replace(/^`|`$/g, "");
    if (/^## /.test(l)) break;
  }
  return h;
}

function mdSections(text) {
  const s = {};
  let cur = null;
  for (const l of text.split("\n")) {
    const m = l.match(/^## (.+?)\s*$/);
    if (m) { cur = m[1]; s[cur] = ""; continue; }
    if (cur) s[cur] += l + "\n";
  }
  return s;
}

function tableRows(sectionText) {
  const ls = (sectionText || "").split("\n").filter((l) => /^\s*\|/.test(l));
  return ls.slice(2).map((l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
}

function secretsIn(label, text, accountValues) {
  const errs = [];
  for (const [re, what] of SECRET_PATTERNS) if (re.test(text)) errs.push(`${label}: contains what looks like a ${what}; redact it`);
  for (const { name, value } of accountValues) if (value && value.length >= 4 && text.includes(value)) errs.push(`${label}: contains the value of ${name}; never write test-account values into the report`);
  return errs;
}

function check() {
  const errors = [], warnings = [];
  const tree = treeOf(head);
  const prof = profileFacts();
  const text = planText();
  const rows = uiQaRows(text);
  const uiAcs = rows.map((r) => r.ac);
  const env = envFacts(tree);
  const snap = snapshotFacts();
  if (markdown.planRevisionHash(text) !== run.pins.plan) errors.push("plan.md changed since approval");
  if (!snap.matches) errors.push(`${snap.requirements} does not match the frozen requirements pin`);
  if (env.problem) errors.push(`QA environment: ${env.problem[1]}`);
  if (!existsSync(abs(reportJson))) return { ok: false, errors: [...errors, `${reportJson} does not exist`], warnings };
  let rep;
  try { rep = JSON.parse(read(reportJson)); } catch (e) { return { ok: false, errors: [...errors, `${reportJson} is not JSON: ${e.message}`], warnings }; }

  // The runner's own validator and freshness bindings (§4.1, §7.3), so check and cp gate agree.
  const dirAbs = abs(reportDir);
  for (const e of validators.validateQaReport(rep, { uiQaAcs: uiAcs, reportDir: dirAbs })) errors.push(`runner: ${e}`);
  if (!Array.isArray(rep.criteria)) return { ok: false, errors, warnings };
  if (rep.changeId !== id) errors.push(`changeId is ${rep.changeId}, not ${id}`);
  if (rep.headSha !== head) errors.push(`headSha ${sha7(rep.headSha)} is not the PR head ${sha7(head)}`);
  if (!env.problem && (rep.qaEnv?.path !== env.path || rep.qaEnv?.sha256 !== env.sha256)) errors.push(`qaEnv must be { path: "${env.path}", sha256: "${env.sha256}" }, the runner's current environment record`);
  if (rep.snapshot !== run.pins.requirements) errors.push("snapshot is not the frozen requirements hash (run.json pins.requirements)");
  const tool = prof.qa?.browser?.tool;
  if (rep.browserTool !== tool) errors.push(`browserTool "${rep.browserTool}" is not the profile's qa.browser.tool "${tool}"`);

  const criteria = Array.isArray(rep.criteria) ? rep.criteria : [];
  const started = Date.parse(qaAttempt.startedAt || "") || 0;
  const stepIds = new Set(), shots = new Set();
  for (const ac of uiAcs) if (!criteria.some((c) => c.ac === ac)) errors.push(`${ac}: missing; list every ui-qa criterion with pass, fail, or not-exercised and a reason`);
  const checkShot = (label, name, required, allowReuse = false) => {
    if (!name) { if (required) errors.push(`${label}: needs a screenshot (one per assertion)`); return; }
    if (name.includes("/") || name.includes("\\")) { errors.push(`${label}: screenshot ${name} must be a file name inside ${reportDir}/`); return; }
    if (shots.has(name)) { if (!allowReuse) errors.push(`${label}: screenshot ${name} is used twice; take one per assertion`); return; }
    shots.add(name);
    const p = isPng(join(dirAbs, name));
    if (!p.ok) errors.push(`${label}: screenshot ${name}: ${p.why}`);
    else if (p.mtimeMs + 2000 < started) errors.push(`${label}: screenshot ${name} predates this attempt (${qaAttempt.startedAt}); capture it again at this head`);
  };
  for (const c of criteria) {
    const row = rows.find((r) => r.ac === c.ac);
    const steps = Array.isArray(c.steps) ? c.steps : [];
    for (const s of steps) {
      const label = `${c.ac} ${s.id}`;
      const m = String(s.id || "").match(STEP_ID);
      if (!m) errors.push(`${label}: step id must be step-NN`);
      if (stepIds.has(s.id)) errors.push(`${label}: step id used twice in the report`);
      stepIds.add(s.id);
      if (s.screenshot) {
        const sm = String(s.screenshot).match(SHOT_NAME);
        if (!sm) errors.push(`${label}: screenshot ${s.screenshot} must be named step-NN-<slug>.png`);
        else if (m && sm[1] !== m[1]) errors.push(`${label}: screenshot ${s.screenshot} does not carry the step number ${m[1]}`);
      }
      checkShot(label, s.screenshot, c.result === "pass");
    }
    if (c.result === "fail" && !steps.some((s) => s.screenshot)) errors.push(`${c.ac}: a fail needs the failing state's screenshot`);
    if (c.result === "pass" && row) {
      const tagged = new Set(steps.map((s) => (String(s.action || "").match(STATE_TAG) || [])[1]?.toLowerCase()).filter(Boolean));
      for (const e of row.stateErrors) errors.push(`${c.ac}: the mapping row's states do not parse (${e}); re-plan the row`);
      for (const st of row.states) if (!tagged.has(st)) errors.push(`${c.ac}: pass needs a step for the mapped state "${st}" (action starting with "[${st}] ")`);
    }
  }
  const obsIds = new Set();
  for (const o of Array.isArray(rep.observations) ? rep.observations : []) {
    if (!OBS_ID.test(o.id || "")) errors.push(`observation ${o.id}: id must be QA-O<n>`);
    if (obsIds.has(o.id)) errors.push(`observation ${o.id}: id used twice`);
    obsIds.add(o.id);
    if (o.screenshot) checkShot(`observation ${o.id}`, o.screenshot, false, true);
  }

  // report.md: the human projection of report.json, with the same bindings.
  const accountValues = (prof.qa?.test_accounts_env || []).map((name) => ({ name, value: process.env[name] || null }));
  for (const e of secretsIn("report.json", read(reportJson), accountValues)) errors.push(e);
  if (!existsSync(abs(reportMd))) errors.push(`${reportMd} does not exist`);
  else {
    const md = read(reportMd);
    for (const e of secretsIn("report.md", md, accountValues)) errors.push(e);
    if (!md.startsWith(MD_MARKER)) errors.push(`report.md must start with ${MD_MARKER}`);
    const h = mdHeader(md);
    const want = [["Head", head], ["Code tree", tree], ["QA environment", env.path ? `${env.path} (${env.sha256})` : null], ["Snapshot", run.pins.requirements], ["Base URL", env.baseUrl ?? null], ["Browser", tool], ["Result", rep.result]];
    for (const [k, v] of want) if (v && h[k.toLowerCase()] !== v) errors.push(`report.md header - **${k}**: must be ${v}${h[k.toLowerCase()] ? ` (found ${h[k.toLowerCase()]})` : ""}`);
    const secs = mdSections(md);
    for (const s of MD_SECTIONS) if (!(s in secs)) errors.push(`report.md is missing ## ${s}`);
    const crit = tableRows(secs.Criteria);
    for (const c of criteria) {
      const r = crit.find((x) => x[0] === c.ac);
      if (!r) errors.push(`report.md ## Criteria has no row for ${c.ac}`);
      else if (!r.some((cell) => cell.toLowerCase() === c.result)) errors.push(`report.md ## Criteria row ${c.ac} must state ${c.result}`);
    }
    for (const c of criteria.filter((x) => x.result !== "pass")) if (!(secs["Not exercised"] || "").includes(c.ac) && c.result === "not-exercised") errors.push(`report.md ## Not exercised must name ${c.ac} and why`);
    const dc = secs["Design comparison"] || "";
    for (const d of snap.designRefs) if (!dc.includes(d.ref)) errors.push(`report.md ## Design comparison must compare ${d.ref}`);
    for (const o of rep.observations || []) if (!(secs.Observations || "").includes(o.id)) errors.push(`report.md ## Observations must list ${o.id}`);
  }
  for (const d of snap.designRefs) {
    if (d.kind === "file" && !d.exists) warnings.push(`design reference ${d.ref} is not a readable file under context/; say so in ## Design comparison`);
  }

  // Touched screens no criterion covers are reported, never failed (§4.1 step 2).
  const ts = touchedScreens();
  const mentioned = JSON.stringify(rep.criteria || []) + JSON.stringify(rep.uncoveredScreens || []) + JSON.stringify(rep.observations || []);
  for (const f of ts) if (!mentioned.includes(f.path)) warnings.push(`touched UI file ${f.path} is in no step and not in uncoveredScreens; list it in uncoveredScreens if no criterion covers its screen`);

  // Read-only: the QA worktree is the runner's, at the environment's head, with no tracked change.
  if (env.worktree && existsSync(env.worktree)) {
    const at = git(env.worktree, ["rev-parse", "HEAD"]);
    if (env.headSha && at !== env.headSha) errors.push(`the QA worktree is at ${sha7(at)}, not the environment head ${sha7(env.headSha)}`);
    const dirty = (git(env.worktree, ["status", "--porcelain", "--untracked-files=no"]) || "").split("\n").filter(Boolean);
    if (dirty.length) errors.push(`the QA worktree has tracked changes (${dirty.slice(0, 5).join(", ")}); cp-qa is read-only on source`);
  }
  if (wtExists) {
    const dirty = (git(wtPath, ["status", "--porcelain", "--untracked-files=no"]) || "").split("\n").filter(Boolean);
    if (dirty.length) errors.push(`the run worktree has tracked changes (${dirty.slice(0, 5).join(", ")}); cp-qa never edits code`);
  }

  const recomputed = validators.recomputeQaResult(criteria, uiAcs);
  return {
    ok: errors.length === 0, errors, warnings, result: rep.result, recomputed,
    criteria: criteria.map((c) => `${c.ac} ${c.result}`),
    screenshots: [...shots], observations: (rep.observations || []).length, uncoveredScreens: rep.uncoveredScreens || [],
  };
}

// ---------------------------------------------------------------- handoff

function skillHash() {
  const files = [];
  const walk = (d) => {
    for (const f of readdirSync(d).sort()) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  };
  files.push(join(SKILL_DIR, "SKILL.md"));
  for (const d of ["references", "scripts"]) if (existsSync(join(SKILL_DIR, d))) walk(join(SKILL_DIR, d));
  const parts = files.map((p) => `--- ${relative(SKILL_DIR, p).split(sep).join("/")}\n${util.normalizeBytes(readFileSync(p)).toString("utf8")}`);
  return util.revisionHash(parts.join("\n"));
}

function handoff() {
  const status = args.status;
  if (!["completed", "blocked"].includes(status)) usage("--status completed|blocked (cp-qa asks no questions; needs-input is not used)");
  const summary = typeof args.summary === "string" ? args.summary.trim() : "";
  if (!summary) usage("--summary is required");
  const repair = args.repair === true;
  if (disabled) stop("disabled", "the kill switch is on", "a human runs cp enable");
  if (!qaAttempt) stop("no-attempt", "no open cp-qa attempt", `cp start ${id} qa`);
  if (existsSync(abs(handoffFile)) && !(repair && qaAttempt.handoffRepairs > 0)) stop("handoff-written", `${handoffFile} already exists; one handoff per attempt`, `cp gate ${id} qa`);
  if (repair && qaAttempt.handoffRepairs <= 0) stop("no-repair-pending", "the runner has not opened a handoff repair pass", `cp gate ${id} qa`);
  preconditions({ forHandoff: true });
  const blockers = (args.blocker || []).map((b) => {
    const [code, ...rest] = String(b).split("=");
    return { code: code.trim(), detail: rest.join("=").trim() };
  });
  if (blockers.some((b) => !b.code || !b.detail)) usage("--blocker code=detail");
  if (status === "completed" && blockers.length) usage("completed takes no --blocker");
  if (status === "blocked" && !blockers.length) usage("blocked needs at least one --blocker code=detail");
  const unknown = blockers.filter((b) => !BLOCKERS.includes(b.code)).map((b) => b.code);
  if (unknown.length) usage(`unknown blocker ${unknown.join(", ")}: use one of ${BLOCKERS.join(", ")}. A criterion that fails on screen is a fail in the report, not a blocker`);
  const untrusted = (args.untrusted || []).map((u) => {
    const [source, ...rest] = String(u).split("=>");
    return { source: source.trim(), text: rest.join("=>").trim() };
  });
  if (untrusted.some((u) => !u.source || !u.text)) usage('--untrusted "source=>text"');

  let checkResult = null;
  if (status === "completed") {
    checkResult = check();
    if (!checkResult.ok) out({ case: "check-failed", action: "fix-report", ...checkResult }, 4);
  }

  const inputs = [];
  const push = (arr, rel) => { const h = hashOf(rel); if (h && !arr.some((x) => x.path === rel)) arr.push({ path: rel, sha256: h }); };
  push(inputs, PLAN);
  push(inputs, `${hd}/requirements.md`);
  push(inputs, `${hd}/handoff.json`);
  push(inputs, PUBLICATION);
  const env = envFacts(treeOf(head));
  if (env.path) push(inputs, env.path);
  for (const d of snapshotFacts().designRefs) if (d.kind === "file" && d.exists) push(inputs, d.path);

  const outputs = [];
  if (status === "completed") {
    const rep = JSON.parse(read(reportJson));
    push(outputs, reportJson);
    push(outputs, reportMd);
    const shots = new Set();
    for (const c of rep.criteria) for (const s of c.steps) if (s.screenshot) shots.add(s.screenshot);
    for (const o of rep.observations || []) if (o.screenshot) shots.add(o.screenshot);
    for (const s of [...shots].sort()) push(outputs, `${reportDir}/${s}`);
  }

  const h = {
    schemaVersion: 1, changeId: id, step: qaAttempt.step, attempt: qaAttempt.number,
    skill: SKILL, skillHash: skillHash(),
    inputs, outputs, status, summary,
    blockers: status === "blocked" ? blockers : [],
    questions: [],
    untrustedInstructions: untrusted,
  };
  const p = run.pins, pinned = {};
  if (p.requirements) pinned[`${hd}/requirements.md`] = p.requirements;
  if (p.plan) pinned[PLAN] = p.plan;
  const errors = validators.validateHandoff(h, {
    run, attempt: qaAttempt, expectedSkill: SKILL,
    ledgerIds: new Set(ctx.ledger().questions.map((q) => q.id)),
    revisionOf: (rel) => hashOf(rel), pinned, requiredInputs: [PLAN, `${hd}/requirements.md`],
  });
  if (errors.length) out({ case: "handoff-invalid", action: "stop", errors, handoff: h }, 4);
  util.atomicWriteJson(abs(handoffFile), h);
  const rb = run.budgets.qaRepairs;
  const res = checkResult?.result;
  const expect = status === "blocked"
    ? (blockers.every((b) => ENV_BLOCKERS.includes(b.code))
      ? "I8 wait qa-env-unavailable if the runner confirms the environment problem (it rejects the blocker when the app is healthy): no budget used; the operator runs cp qa-env down, cp qa-env up, then cp start qa again (AS-22)"
      : "I8 wait browser-unavailable: no budget used; the operator makes the profile's browser tool available, then cp start qa again")
    : res === "pass" ? "I8 pass → the ui-qa criteria count for cp ready on this code tree"
      : res === "incomplete" ? "I8 wait qa-incomplete: no budget used; the operator makes the missing criteria exercisable, then cp start qa again"
        : rb.used < rb.max ? `I8 return → QA repair R${run.repairCount + 1} (fix-review) for the failed criteria; qaRepairs ${rb.used + 1}/${rb.max} (AS-21)`
          : `blocked budget-exhausted (qaRepairs ${rb.used}/${rb.max}); only a human budget-override continues`;
  out({ case: "written", file: handoffFile, handoff: h, report: status === "completed" ? reportJson : null, result: res ?? null, operatorRunsNext: `node .cp/harness/bin/cp.mjs gate ${id} qa`, expect });
}

// ---------------------------------------------------------------- dispatch

if (sub === "inspect") await inspect();
else if (sub === "check") {
  if (run.stage !== "pr-checks") stop("wrong-stage", `check validates a report drafted in stage pr-checks; the run is in ${run.stage}`, `cp status ${id}`);
  if (!qaAttempt) stop("no-attempt", "no open cp-qa attempt", `cp start ${id} qa`);
  if (!head) stop("no-pr", "no published PR head is recorded", `cp publish ${id}`);
  const r = check();
  out({ case: r.ok ? "pass" : "fail", ...r }, r.ok ? 0 : 4);
} else handoff();
