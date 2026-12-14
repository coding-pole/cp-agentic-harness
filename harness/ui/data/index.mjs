import { lstat, readdir, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { parseAcceptance, parseDependencies, parseFrontmatter, parsePlanMapping, section, text, json, exists } from "./parse.mjs";
import { worktreeId as makeWorktreeId } from "../adapters/index.mjs";
import { readProjectFile, listProjectDirectory } from "../files.mjs";
import { execFileSync } from "node:child_process";
import { revisionHash } from "../../lib/util.mjs";
import { planRevisionHash, parseReview } from "../../lib/markdown.mjs";
import { parseYaml } from "../../lib/yaml.mjs";
import { DOC_PATHS, changedSinceAccepted, docRevisionOfText, parseDoc, parseRelease, validateDoc } from "../../lib/docs.mjs";
import { parseTicket as parseTicketV2 } from "../../lib/ticket.mjs";
import { readRecord, readinessState } from "../../lib/readiness.mjs";
import { FilesTracker } from "../../lib/tracker/files.mjs";
import { loadProfileSettings } from "../../lib/tracker/index.mjs";
import { TICKET_REF, assertEligible, isActiveRun, isClosedRun, mergedTickets } from "../../lib/commands/intake.mjs";
import { qualifyRef, refId } from "../../lib/refs.mjs";
import { validate as validateSchema } from "../../lib/schema.mjs";

const CHANGES = "context/changes";
const safeId = (id) => typeof id === "string" && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id);
const canonical = async (root) => realpath(root);
const abs = (root, path) => resolve(root, path);
const nullable = (v) => typeof v === "string" && v.trim() ? v : null;
const identity = (kind, ref) => `${kind}:${ref}`;

// Which of several runs for one key a link should open: active first, then parked, then open, then closed.
const isActive = (run) => run?.status === "active" || run?.stage === "ready-for-human-approval";
const isParked = (run) => ["waiting", "blocked"].includes(run?.status);
const isArchived = (run) => run?.archived || run?.stage === "closed";
const runPriority = (run) => (isActive(run) ? 0 : isParked(run) ? 1 : !isArchived(run) ? 2 : 3);
function chooseRun(matches, preferMerged = false) {
  return [...matches].sort((a, b) => {
    if (preferMerged && Boolean(a.merged) !== Boolean(b.merged)) return a.merged ? -1 : 1;
    return runPriority(a) - runPriority(b);
  })[0] ?? null;
}

async function dirs(root, base = CHANGES) {
  try { return (await listProjectDirectory(root, base)).filter(e => e.isDirectory()).map(e => e.name).sort(); }
  catch { return []; }
}
function parseChangeMarkdown(source, fallback) {
  const fm = parseFrontmatter(source);
  const title = nullable(fm.data.title) ?? source.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? fallback;
  return { id: nullable(fm.data.change_id) ?? nullable(fm.data.id) ?? fallback, title };
}
function archiveDirectory(root) {
  try {
    const common = safeGit(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const relation = relative(root, common);
    if (!relation || isAbsolute(relation) || relation === ".." || relation.startsWith(`..${sep}`)) return null;
    return `${relation.split(sep).join("/")}/cp/closed`;
  } catch {
    return null;
  }
}

async function loadRuns(root) {
  const records = [], diagnostics = [];
  const liveDirectories = (await dirs(root)).map(name => ({ id: name, runPath: `${CHANGES}/${name}`, archived: false }));
  const archive = archiveDirectory(root);
  const closedDirectories = archive ? (await dirs(root, archive)).reverse().map(name => ({
    id: name.replace(/-\d{13}$/, ""), runPath: `${archive}/${name}`, archived: true,
  })) : [];
  const seen = new Set();
  for (const { id, runPath, archived } of [...liveDirectories, ...closedDirectories]) {
    if (!safeId(id)) { diagnostics.push(`Skipped change directory with invalid ID: ${id}`); continue; }
    if (seen.has(id)) continue;
    const hasRun = await exists(root, `${runPath}/run.json`);
    if (archived && !hasRun) continue;
    let run = null;
    let malformed = false;
    const itemDiagnostics = [];
    if (hasRun) {
      try {
        run = await json(root, abs(root, `${runPath}/run.json`));
        if (!run || typeof run !== "object" || Array.isArray(run)) throw new Error("run.json must contain an object");
        if (run.changeId && run.changeId !== id) itemDiagnostics.push(`${id}: run.json changeId is ${String(run.changeId)}; using directory identity`);
        if (run.source !== undefined && (!run.source || typeof run.source !== "object" || !["ticket", "spec", "idea"].includes(run.source.kind) || typeof run.source.ref !== "string")) {
          itemDiagnostics.push(`${id}: run.json source must have a supported kind and string ref`); run.source = null; malformed = true;
        }
        for (const key of ["title", "stage", "status", "updatedAt"]) if (run[key] != null && typeof run[key] !== "string") {
          itemDiagnostics.push(`${id}: run.json ${key} must be a string`); run[key] = null; malformed = true;
        }
        if (run.blocker != null && (typeof run.blocker !== "object" || typeof run.blocker.code !== "string" || typeof run.blocker.detail !== "string")) {
          itemDiagnostics.push(`${id}: run.json blocker must include string code and detail`); run.blocker = null; malformed = true;
        }
        if (run.worktree != null && typeof run.worktree !== "object") {
          itemDiagnostics.push(`${id}: run.json worktree must be an object`); run.worktree = {}; malformed = true;
        }
        if (run.pr != null && typeof run.pr !== "object") {
          itemDiagnostics.push(`${id}: run.json pr must be an object`); run.pr = {}; malformed = true;
        }
      } catch (e) {
        itemDiagnostics.push(`${id}: could not read run.json (${e.message})`);
        malformed = true;
        run = null;
      }
    }
    let doc = { id, title: id };
    try { if (await exists(root, `${runPath}/change.md`)) doc = parseChangeMarkdown(await text(root, abs(root, `${runPath}/change.md`)), id); }
    catch (e) { itemDiagnostics.push(`${id}: could not read change.md (${e.message})`); }
    let worktreePath = nullable(run?.worktree?.path);
    if (worktreePath) worktreePath = resolve(root, worktreePath);
    const worktreeBranch = typeof run?.worktree?.branch === "string" ? nullable(run.worktree.branch) : null;
    records.push({ id, runPath, run, title: nullable(run?.title) ?? doc.title, source: run?.source ?? null, _diagnostics: itemDiagnostics,
      worktreePath, worktreeBranch, hasRun, malformed: hasRun && (!run || malformed),
      archived });
    seen.add(id);
    diagnostics.push(...itemDiagnostics);
  }
  return { records, diagnostics };
}
function summary(rec, diagnostics = []) {
  const run = rec.run ?? {};
  const blocker = run.blocker ? {
    code: run.blocker.code ?? "unknown", owner: run.blocker.owner ?? null,
    detail: run.blocker.detail ?? "No blocker detail was recorded.",
    resolution: run.blocker.clearedBy ?? null,
  } : null;
  return {
    id: rec.id, title: rec.title, source: rec.source,
    stage: rec.malformed ? null : run.stage ?? null, status: rec.malformed ? "malformed" : run.status ?? (rec.hasRun ? "malformed" : "new"),
    blocker: rec.malformed ? null : blocker, decision: null, updatedAt: rec.malformed ? null : run.updatedAt ?? null, diagnostics: [...(rec._diagnostics ?? []), ...diagnostics],
  };
}
async function requirements(root, rec) {
  const revision = rec.run?.handoffRevision ?? 1;
  const dir = revision === 1 ? "handoff" : `handoff-r${revision}`;
  if (Number.isInteger(revision) && revision > 0 && rec.run?.pins?.requirements) {
    const path = `${rec.runPath}/${dir}/requirements.md`;
    try {
      const source = await text(root, path);
      if (revisionHash(source) === rec.run.pins.requirements) return { source, frozen: true };
    } catch { /* the draft remains visible when the frozen artifact is missing */ }
    rec._diagnostics.push(`${rec.id}: approved requirements are unavailable or differ from the run pin`);
  }
  try {
    return { source: await text(root, `${rec.runPath}/requirements/ticket.md`), frozen: false };
  } catch { /* no ticket yet */ }
  return null;
}
// A v2 snapshot is the canonical ticket (no frontmatter); its blocking dependencies are recorded in handoff.json.
async function handoffDependencies(root, rec) {
  const revision = rec.run?.handoffRevision;
  if (!Number.isInteger(revision) || revision < 1) return [];
  try {
    const handoff = await json(root, `${rec.runPath}/${revision === 1 ? "handoff" : `handoff-r${revision}`}/handoff.json`);
    return Array.isArray(handoff.dependencies) ? handoff.dependencies.filter(ref => typeof ref === "string").map(ref => ({ ref, kind: "blocks" })) : [];
  } catch { return []; }
}
async function decisionFor(root, rec) {
  try {
    const path = `${rec.runPath}/discovery/questions.json`;
    const data = await exists(root, path) ? await json(root, path) : null;
    const questions = Array.isArray(data) ? data : data?.questions;
    const open = Array.isArray(questions) ? questions.filter(item => item?.status === "open") : [];
    const q = open.find(item => item.blocking) ?? (rec.run?.worktree?.lastCheckpoint ? null : open[0]);
    if (q) return { question: String(q.text ?? q.id ?? "Open blocking question"), owner: q.owner ?? null, resolution: "Record an answer in the question ledger." };
  } catch (error) {
    rec._diagnostics.push(`${rec.id}: could not read question ledger (${error.message})`);
  }
  const blocker = rec.run?.blocker;
  if (blocker?.owner === "approver") {
    return { question: blocker.detail, owner: blocker.owner, resolution: blocker.clearedBy ?? null };
  }
  return null;
}
async function readEvents(root, rec, diagnostics = []) {
  const p = `${rec.runPath}/events.jsonl`;
  try {
    if (!(await exists(root, p))) return [];
    const { buffer, truncated } = await readProjectFile(root, p);
    const source = buffer.toString("utf8");
    if (truncated) diagnostics.push(`${rec.id}: event history truncated at 1 MiB`);
    const lines = source.split(/\r?\n/); const events = [];
    if (truncated) lines.pop();
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]; if (!line.trim()) continue;
      try { const event = JSON.parse(line); if (event && typeof event === "object" && typeof event.type === "string") events.push({ ...event, _line: i }); else throw new Error("event must be an object with a type"); }
      catch (e) { diagnostics.push(`${rec.id}: skipped malformed event line ${i + 1} (${e.message})`); }
    }
    return events;
  } catch (e) { diagnostics.push(`${rec.id}: could not read events.jsonl (${e.message})`); return []; }
}
// A dependency is listed as the planning wrote it (a bare tracker key) or qualified; a run is found by either (refs.mjs).
const lookupDep = (lookup, ref, trackerKind) => lookup.get(ref) ?? lookup.get(refId(ref, trackerKind));
function edgeFor(dep, lookup, trackerKind = null) {
  const ref = String(dep?.ref ?? "(unresolved reference)");
  const match = lookupDep(lookup, ref, trackerKind);
  const kind = dep?.kind ?? "blocks";
  const evidence = nullable(dep?.evidence) ?? (match?.merged ? "Runner recorded a merged close" : null);
  const status = match?.merged || (dep?.satisfied === true && evidence) ? "satisfied"
    : !match ? "unresolved" : kind === "relates" ? "related" : "pending";
  return { label: ref, changeId: match?.id ?? null, kind, status, evidence };
}
function lookupRuns(records) {
  const map = new Map();
  for (const record of records) {
    const run = {
      id: record.id, stage: record.run?.stage, status: record.run?.status,
      archived: record.archived, merged: record._events?.some(event => event.type === "CLOSED" && event.outcome === "merged"),
    };
    const source = record.source;
    const keys = [record.id, `change:${record.id}`];
    if (source?.kind && typeof source.ref === "string") {
      keys.push(identity(source.kind, source.ref), source.ref, refId(source.ref));
    }
    for (const key of keys) {
      const other = map.get(key);
      map.set(key, other ? chooseRun([other, run], true) : run);
    }
  }
  return map;
}
function safeArtifactPath(path) {
  return typeof path === "string" && path.length > 0 && !path.startsWith("/") && !path.includes("\\") && !path.includes("\0") && !path.split("/").some(s => !s || s === "." || s === "..");
}
function safeGit(root, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, { GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_NO_REPLACE_OBJECTS: "1" });
  return execFileSync("git", ["-c", "protocol.allow=never", "--no-optional-locks", ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10000, maxBuffer: 8 * 1024 * 1024, env }).trim();
}
function primaryGit(root) {
  try { return safeGit(root, ["rev-parse", "--absolute-git-dir"]) === safeGit(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]); }
  catch { return false; }
}
function gitHasCommit(root, sha) {
  if (!/^[0-9a-f]{40}$/.test(String(sha))) return false;
  try { return safeGit(root, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]) === sha; } catch { return false; }
}
function codeTree(root, sha, id) {
  if (!primaryGit(root) || !gitHasCommit(root, sha)) return null;
  try {
    const listing = safeGit(root, ["ls-tree", "-r", "--full-tree", sha]).split("\n")
      .filter(line => line && !line.split("\t")[1].startsWith(`context/changes/${id}/`)).join("\n");
    return revisionHash(listing + "\n");
  } catch { return null; }
}
function verifiedTree(root, rec) {
  const run = rec.run ?? {};
  const sha = run.pr?.finalSha ?? run.pr?.headSha ?? run.worktree?.lastCheckpoint ?? run.worktree?.verifiedSha;
  const tree = codeTree(root, sha, rec.id);
  if (!tree) return null;
  // If the runner recorded a verified tree for this candidate, it must agree.
  if (run.worktree?.verifiedTree && run.worktree?.verifiedSha === sha && run.worktree.verifiedTree !== tree) return null;
  return tree;
}
async function artifact(root, rec, rel) {
  if (!safeArtifactPath(rel)) return null;
  const path = `${rec.runPath}/${rel}`;
  try {
    const body = await text(root, abs(root, path), 512 * 1024);
    const data = JSON.parse(body);
    return data && typeof data === "object" ? { data, id: path, hash: revisionHash(body) } : null;
  } catch { return null; }
}
async function profileState(root, rec) {
  try {
    const raw = await text(root, abs(root, ".cp/repository-profile.yaml"));
    return { profile: parseYaml(raw), hash: revisionHash(raw), current: revisionHash(raw) === rec.run?.repository?.profileHash };
  } catch { return { profile: null, hash: null, current: false }; }
}
function eventsSinceInvalidation(events, kinds) {
  let start = 0;
  events.forEach((e, i) => { if (e.type === "INVALIDATED" && Array.isArray(e.what) && e.what.some(w => kinds.includes(w))) start = i + 1; });
  return events.slice(start);
}
async function evidenceRows(root, rec, acs, mappings) {
  const verification = [];
  const rows = new Map(acs.map(ac => [ac.id, []]));
  const add = (ac, row) => { if (rows.has(ac)) rows.get(ac).push(row); };
  const events = rec._events ?? [];
  const currentTree = verifiedTree(root, rec);
  const currentHead = rec.run?.pr?.finalSha ?? rec.run?.pr?.headSha ?? null;
  const pinnedProfile = await profileState(root, rec);
  const currentProfile = rec.run?.repository?.profileHash ?? null;
  const currentPlan = rec.run?.pins?.plan ?? null;
  // Only runner accepted events authorize evidence. Arbitrary JSON files in evidence/ are ignored.
  const qaEvents = eventsSinceInvalidation(events, ["qa", "evidence"]).filter(e => e.type === "QA_RECORDED" && !e.manual && (!currentPlan || e.plan === currentPlan));
  const qaEvent = qaEvents.at(-1);
  if (qaEvent) {
    const report = await artifact(root, rec, qaEvent.report);
    let status = currentTree && qaEvent.tree === currentTree ? (qaEvent.result === "pass" ? "passing" : qaEvent.result === "fail" ? "failing" : "missing") : "stale";
    if (!report || report.hash !== qaEvent.sha256 || report.data.changeId !== rec.id || report.data.headSha !== qaEvent.headSha || report.data.snapshot !== rec.run?.pins?.requirements) status = "stale";
    let env = null;
    if (report?.data?.qaEnv?.path) env = await artifact(root, rec, report.data.qaEnv.path);
    if (!pinnedProfile.current || !env || env.hash !== report?.data?.qaEnv?.sha256 || env.data.changeId !== rec.id || env.data.headSha !== qaEvent.headSha || env.data.codeTreeHash !== currentTree || env.data.profileHash !== currentProfile || env.data.health !== "pass" || (env.data.baseUrl && pinnedProfile.profile?.qa?.base_url && env.data.baseUrl !== pinnedProfile.profile.qa.base_url)) status = "stale";
    const reportHeadTree = codeTree(root, report?.data?.headSha, rec.id);
    if (reportHeadTree !== currentTree) status = "stale";
    for (const criterion of Array.isArray(report?.data.criteria) ? report.data.criteria : []) {
      const ac = criterion?.ac; if (!rows.has(ac)) continue;
      const acStatus = status === "passing" ? criterion.result === "pass" ? "passing" : criterion.result === "fail" ? "failing" : "missing" : status;
      const doc = `${rec.runPath}/${qaEvent.report}`;
      add(ac, { label: "QA", status: acStatus, detail: `${qaEvent.report} · ${nullable(qaEvent.headSha)?.slice(0, 7) ?? "unknown head"}`, documentId: doc });
      const steps = Array.isArray(criterion.steps) ? criterion.steps : [];
      if (acStatus === "passing" && !steps.length) {
        add(ac, { label: "Screenshot", status: "missing-screenshot", detail: "No screenshots were recorded.", documentId: null });
      }
      for (const shot of steps) {
        if (!safeArtifactPath(shot?.screenshot) || shot.screenshot.includes("/")) {
          add(ac, { label: "Screenshot", status: "missing-screenshot", detail: "No usable screenshot was recorded for this step.", documentId: null });
          continue;
        }
        const shotRel = `${qaEvent.report.split("/").slice(0, -1).join("/")}/${shot.screenshot}`;
        const shotId = `${rec.runPath}/${shotRel}`;
        const present = await exists(root, shotId);
        add(ac, { label: `Screenshot ${shot.id ?? ""}`.trim(), status: present ? acStatus : "missing-screenshot",
          detail: `${shot.expected ?? ""}${shot.observed ? ` · observed: ${shot.observed}` : ""}${present ? "" : " · screenshot is unavailable"}`, documentId: present ? shotId : null });
      }
    }
    for (const mapping of mappings.filter(m => /ui-qa/i.test(m.check))) {
      if (!rows.get(mapping.id)?.some(row => row.label === "QA")) add(mapping.id, { label: "QA", status: "stale", detail: `${qaEvent.report ?? "accepted QA report"} is missing, changed, or does not bind to the current tree.`, documentId: qaEvent.report ? `${rec.runPath}/${qaEvent.report}` : null });
    }
  }
  const manualEvents = eventsSinceInvalidation(events, ["qa", "evidence"]).filter(e => e.type === "QA_RECORDED" && e.manual && (!currentPlan || e.plan === currentPlan));
  for (const ac of acs) {
    const forAc = manualEvents.filter(e => e.ac === ac.id);
    const e = forAc.findLast(e => currentTree && e.tree === currentTree) ?? forAc.at(-1);
    if (!e) continue;
    const status = !e.tree || !currentTree || e.tree !== currentTree ? "stale" : e.result === "pass" ? "passing" : e.result === "fail" ? "failing" : "missing";
    add(e.ac, { label: "Manual QA", status, detail: `Runner recorded ${e.result ?? "unknown"}${e.at ? ` · ${e.at}` : ""}${e.tree ? ` · tree ${String(e.tree).slice(-7)}` : ""}`, documentId: null });
  }
  const localEvents = events.filter(e => e.type === "CHECK_FINISHED" && e.evidence);
  const localEvent = localEvents.at(-1);
  if (localEvent) {
    const evidence = await artifact(root, rec, localEvent.evidence);
    const d = evidence?.data;
    const tree = codeTree(root, d?.commitSha, rec.id);
    const expectedCommand = pinnedProfile.profile?.capabilities?.full_check?.command;
    const valid = d && tree && pinnedProfile.current && d.changeId === rec.id && d.commitSha === localEvent.candidate &&
      d.capability === "repository.full_check" && d.profileHash === currentProfile &&
      d.resolvedCommand === expectedCommand && d.codeTreeHash === tree;
    const status = !d ? "missing" : !valid || tree !== currentTree ? "stale"
      : d.exitCode === 0 && d.result === "passed" ? "passing" : "failing";
    const row = { label: "Local check", status, detail: d?.resolvedCommand ?? localEvent.evidence, documentId: evidence?.id ?? null };
    verification.push(row);
    for (const mapping of mappings) if (mapping.type === "automated" && mapping.detail === expectedCommand) add(mapping.id, row);
  }

  const review = eventsSinceInvalidation(events, ["review", "reviews", "evidence"]).findLast(event =>
    event.type === "GUARD_RESULT" && event.gate === "I8-review" && safeArtifactPath(event.report) &&
    (!event.plan || event.plan === currentPlan));
  if (review) {
    const documentId = `${rec.runPath}/${review.report}`;
    let status = "missing";
    let available = false;
    try {
      const source = await text(root, documentId);
      available = true;
      const parsed = parseReview(source, "impl");
      const fresh = currentTree && review.tree === currentTree && codeTree(root, parsed.header.head, rec.id) === currentTree &&
        parsed.header["code tree"] === currentTree && parsed.header.snapshot === rec.run?.pins?.requirements && parsed.header.base === rec.run?.repository?.baseSha &&
        (!review.sha256 || revisionHash(source) === review.sha256);
      status = !fresh ? "stale" : parsed.errors.length || review.result !== "pass" || parsed.blocking.length ? "failing" : "passing";
    } catch { /* the report itself is missing */ }
    verification.push({ label: "Implementation review", status, detail: review.report, documentId: available ? documentId : null });
  }

  const ciEvents = events.filter(e => e.type === "CI_RECORDED");
  const ciEvent = ciEvents.findLast(e => currentHead && e.head === currentHead) ?? ciEvents.at(-1);
  if (ciEvent) {
    const sha = ciEvent.head;
    const rel = `evidence/ci-${String(sha ?? "").slice(0, 7)}.json`;
    const ci = await artifact(root, rec, rel);
    const d = ci?.data;
    const required = pinnedProfile.profile?.ci?.required_checks;
    const passing = d?.changeId === rec.id && d.headSha === sha && d.result === "passed" && ciEvent.result === "passed" &&
      Array.isArray(d.missing) && !d.missing.length && Array.isArray(d.requiredChecks) &&
      Array.isArray(required) && required.length === d.requiredChecks.length &&
      required.every(name => d.requiredChecks.includes(name) && Array.isArray(d.checks) &&
        d.checks.some(check => check?.name === name && check.headSha === sha && check.status === "completed" && check.conclusion === "success"));
    const status = sha !== currentHead || (d && !pinnedProfile.current) ? "stale"
      : passing ? "passing" : ciEvent.result === "failed" ? "failing" : "missing";
    const row = { label: "CI", status, detail: `${ciEvent.result ?? "unknown"} · head ${String(sha ?? "").slice(0, 7)}`, documentId: ci?.id ?? null };
    verification.push(row);
  }
  for (const [id, evidence] of rows) {
    const mapping = mappings.find(m => m.id === id);
    if (!evidence.length) rows.set(id, [{ label: mapping?.check ?? "Acceptance evidence", status: "missing", detail: "No matching evidence artifact was recorded.", documentId: null }]);
  }
  return { rows, verification };
}
async function acceptance(root, rec, req, diagnostics) {
  const acs = req ? parseAcceptance(req.source) : [];
  let mapping = [];
  if (req?.frozen && rec.run?.pins?.plan) {
    try {
      const planText = await text(root, `${rec.runPath}/plan.md`);
      if (planRevisionHash(planText) === rec.run.pins.plan) mapping = parsePlanMapping(planText);
      else diagnostics.push(`${rec.id}: plan differs from the run pin`);
    } catch (e) { diagnostics.push(`${rec.id}: could not read plan.md (${e.message})`); }
  }
  const { rows, verification } = await evidenceRows(root, rec, req?.frozen ? acs : [], mapping);
  const acceptance = acs.map(ac => {
    const plan = mapping.find(row => row.id === ac.id);
    const evidence = rows.get(ac.id) ?? [];
    const status = ["failing", "missing-screenshot", "passing", "stale"].find(value =>
      evidence.some(item => item.status === value)) ?? "missing";
    return { ...ac, plan: plan ? { step: plan.step, check: plan.check, expected: plan.expected } : null, status, evidence };
  });
  return { acceptance, verification };
}

function attemptsFrom(events, run) {
  const attempts = [], byId = new Map();
  for (const e of events) {
    const id = e.attempt;
    if (e.type === "ATTEMPT_STARTED" && id) {
      const item = { id, step: e.step ?? String(e.intent ?? id).match(/\bP[1-9]\d*\b/)?.[0] ?? null, status: "running", summary: e.intent ?? e.kind ?? "Attempt started", timestamp: e.at ?? null, _line: e._line };
      attempts.push(item); byId.set(id, item);
    } else if (e.type === "ATTEMPT_FINISHED" && id && byId.has(id)) {
      const item = byId.get(id); item.status = e.outcome ?? "finished"; item.timestamp = e.at ?? item.timestamp;
    } else if (e.type === "ATTEMPT_ABANDONED" && id && byId.has(id)) {
      const item = byId.get(id); item.status = "abandoned"; item.summary = e.why ?? item.summary;
    } else if (e.type === "HANDOFF_VALIDATED" && byId.has(id)) {
      const item = byId.get(id);
      item.summary += ` · Handoff ${e.status ?? "validated"}${e.file ? ` (${e.file})` : ""}`;
    } else if (e.type === "GUARD_RESULT" && e.result && e.result !== "pass") {
      const active = [...attempts].reverse().find(a => a.status === "running");
      if (active) {
        const reasons = Array.isArray(e.reasons) ? e.reasons.filter(reason => typeof reason === "string") : [];
        active.summary += [`${e.gate ?? "guard"}: ${e.result}`, e.code, ...reasons].filter(Boolean).map(part => ` · ${part}`).join("");
      }
    } else if (e.type === "COMMIT_COMPLETED") {
      const active = [...attempts].reverse().find(a => a.status === "running");
      if (active) active.summary += ` · checkpoint ${String(e.sha ?? "").slice(0, 7)}`;
    }
  }
  if (run?.attempt?.id && !byId.has(run.attempt.id)) attempts.push({ id: run.attempt.id, step: run.attempt.step ?? null, status: run.attempt.finishedAt ? "finished" : "running", summary: run.attempt.intent ?? run.attempt.skill ?? run.attempt.kind ?? "Current attempt", timestamp: run.attempt.startedAt ?? null });
  return attempts.map(({ _line, ...a }) => a);
}
function parseCheckpoint(events, run) {
  const commit = [...events].reverse().find(e => e.type === "COMMIT_COMPLETED" && e.kind === "checkpoint" && typeof e.sha === "string");
  return commit?.sha ?? run?.worktree?.lastCheckpoint ?? null;
}
function downstreamFor(rec, all, lookup, trackerKind = null) {
  const out = [];
  const sourceKeys = new Set([`change:${rec.id}`, rec.source?.kind && `${rec.source.kind}:${rec.source.ref}`].filter(Boolean));
  for (const candidate of all) {
    if (candidate.id === rec.id) continue;
    const deps = candidate._dependencies ?? [];
    for (const dep of deps) {
      const resolved = lookupDep(lookup, String(dep?.ref), trackerKind)?.id;
      if (resolved === rec.id || sourceKeys.has(String(dep?.ref))) {
        out.push({ ...edgeFor(dep, lookup, trackerKind), label: candidate.source?.ref ?? candidate.id, changeId: candidate.id });
      }
    }
  }
  return out;
}
export async function listChanges(rootArg) {
  const root = await canonical(rootArg); const { records, diagnostics } = await loadRuns(root);
  for (const rec of records) {
    const notes = [];
    await readEvents(root, rec, notes);
    rec._diagnostics.push(...notes);
    diagnostics.push(...notes);
  }
  const changes = [];
  for (const rec of records) {
    const decision = await decisionFor(root, rec);
    const s = { ...summary(rec), decision };
    changes.push(s);
  }
  return { changes, diagnostics, records: records.map(({ id, runPath, worktreePath, worktreeBranch }) => ({ id, runPath, worktreePath, worktreeBranch })) };
}
export async function readChange(rootArg, id) {
  const root = await canonical(rootArg);
  if (!safeId(id)) return null;
  const { records } = await loadRuns(root); const rec = records.find(r => r.id === id);
  if (!rec) return null;
  const all = records;
  const localDiagnostics = [];
  for (const item of all) {
    item._requirements = await requirements(root, item);
    item._dependencies = item._requirements ? parseDependencies(item._requirements.source) : [];
    if (!item._dependencies.length) item._dependencies = await handoffDependencies(root, item);
    const itemDiagnostics = [];
    const itemEvents = await readEvents(root, item, itemDiagnostics);
    item._events = itemEvents;
    item._diagnostics.push(...itemDiagnostics);
  }
  const lookup = lookupRuns(all);
  const events = rec._events;
  const trackerKind = loadProfileSettings(root).tracker.kind;
  const prerequisites = rec._dependencies.map(dep => edgeFor(dep, lookup, trackerKind));
  const evidence = await acceptance(root, rec, rec._requirements, localDiagnostics);
  const attempts = attemptsFrom(events, rec.run);
  const decision = await decisionFor(root, rec);
  return { ...summary(rec), decision, outcome: rec._requirements ? section(rec._requirements.source, "Outcome").trim() : null,
    prerequisites, dependents: downstreamFor(rec, all, lookup, trackerKind), ...evidence, attempts,
    checkpoint: parseCheckpoint(events, rec.run),
    worktreeId: rec.worktreePath ? makeWorktreeId(rec.worktreePath) : null,
    runPath: rec.runPath, worktreePath: rec.worktreePath, worktreeBranch: rec.worktreeBranch,
    diagnostics: [...rec._diagnostics, ...localDiagnostics] };
}
// Cheap change marker for GET /api/version: stat (path, mtime, size) of exactly
// what loadRuns and the v2 loaders read. Keep next to those readers so they cannot drift.
async function statLine(label, path) {
  try { const s = await lstat(path); return `${label}:${s.mtimeMs}:${s.size}`; }
  catch { return `${label}:missing`; }
}
async function walkLines(base, label, out, depth = 0) {
  out.push(await statLine(label, base));
  if (depth > 8) return;
  let entries;
  try { entries = await readdir(base, { withFileTypes: true }); } catch { return; }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const child = resolve(base, entry.name);
    if (entry.isDirectory()) await walkLines(child, `${label}/${entry.name}`, out, depth + 1);
    else out.push(await statLine(`${label}/${entry.name}`, child));
  }
}
/** Stat lines (path, mtime, size) of whole directory trees, for the v2 documents, backlog, readiness, planning and tracker cache. */
export async function treeFingerprint(rootArg, bases) {
  const root = await canonical(rootArg);
  const lines = [];
  for (const base of bases) await walkLines(abs(root, base), base, lines);
  return lines.join("\n");
}
export async function dataFingerprint(rootArg) {
  const root = await canonical(rootArg);
  const lines = [];
  const bases = [CHANGES];
  const archive = archiveDirectory(root);
  if (archive) bases.push(archive);
  for (const base of bases) {
    lines.push(await statLine(`dir:${base}`, abs(root, base)));
    for (const name of await dirs(root, base)) await walkLines(abs(root, `${base}/${name}`), `${base}/${name}`, lines);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------------------------------
// v2 loaders: documents, releases, backlog, planning. They read files (and the tracker cache) only, never a tracker.
// ---------------------------------------------------------------------------------------------------------------------

const PRODUCT_DOCS = [["prd", DOC_PATHS.prd], ["nfr", DOC_PATHS.nfr], ["stack", DOC_PATHS.stack], ["architecture", DOC_PATHS.architecture]];
const TICKET_FILE = /^[A-Z][A-Z0-9]*-\d+\.md$/;
const RELEASE_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const stripComments = (value) => String(value ?? "").replace(/<!--[\s\S]*?-->/g, "");
const names = async (root, dir, keep) => {
  try { return (await listProjectDirectory(root, dir)).filter(keep).map(entry => entry.name).sort(); } catch { return []; }
};

async function documentPaths(root) {
  const out = [];
  for (const [kind, path] of PRODUCT_DOCS) if (await exists(root, path)) out.push({ kind, path });
  for (const name of await names(root, DOC_PATHS.releasesDir, e => e.isFile() && e.name.endsWith(".md"))) out.push({ kind: "release", path: `${DOC_PATHS.releasesDir}/${name}` });
  for (const name of await names(root, DOC_PATHS.adrDir, e => e.isFile() && e.name.endsWith(".md"))) out.push({ kind: "adr", path: `${DOC_PATHS.adrDir}/${name}` });
  return out;
}

function documentSummary(kind, path, source) {
  const fm = parseFrontmatter(source).data;
  const { errors, warnings } = validateDoc(kind, source);
  return {
    path, kind, version: Number.isInteger(fm.version) ? fm.version : null, status: typeof fm.status === "string" ? fm.status : null,
    changedSinceAccepted: changedSinceAccepted(source), warnings: [...errors, ...warnings].map(problem => problem.say),
  };
}

export async function loadDocuments(rootArg) {
  const root = await canonical(rootArg); const diagnostics = [], documents = [];
  for (const { kind, path } of await documentPaths(root)) {
    try { documents.push(documentSummary(kind, path, await text(root, path))); }
    catch (e) { diagnostics.push(`Could not read ${path}: ${e.message}`); }
  }
  return { documents, diagnostics };
}

/** One v2 document with its rendered source: the Markdown body without frontmatter, and the version history. Null for a path that is not a v2 document. */
export async function readProductDocument(rootArg, id) {
  const root = await canonical(rootArg);
  if (typeof id !== "string") return null;
  const hit = (await documentPaths(root)).find(doc => doc.path === id);
  if (!hit) return null;
  let source;
  try { source = await text(root, hit.path); } catch { return null; }
  const doc = parseDoc(source);
  const history = Array.isArray(doc.frontmatter?.history) ? doc.frontmatter.history.filter(entry => entry && typeof entry === "object")
    .map(entry => ({ version: entry.version ?? null, date: entry.date == null ? null : String(entry.date), change: entry.change ?? null, byChange: entry.by_change ?? null, adrs: Array.isArray(entry.adrs) ? entry.adrs.map(String) : [] })) : [];
  return {
    ...documentSummary(hit.kind, hit.path, source), title: doc.body.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? hit.path,
    revision: docRevisionOfText(source), acceptedRevision: typeof doc.frontmatter?.accepted_revision === "string" ? doc.frontmatter.accepted_revision : null,
    content: doc.body.replace(/^\n+/, ""), truncated: false, mediaType: "text/markdown", history,
  };
}

// ---- backlog

const CACHE_SAY = "No cache yet: ask the agent to refresh the backlog.";
const CACHE_KINDS = /^[a-z]+$/;

async function fileTickets(root, tracker, merged, diagnostics) {
  const out = [];
  const releases = await names(root, "context/backlog", e => e.isDirectory());
  for (const release of releases) {
    for (const name of await names(root, `context/backlog/${release}`, e => e.isFile() && TICKET_FILE.test(e.name))) {
      const key = name.slice(0, -3), path = `context/backlog/${release}/${name}`;
      try {
        const parsed = parseTicketV2(await text(root, path));
        if (parsed.errors.length) diagnostics.push(`${key}: ${parsed.errors.join("; ")}`);
        const ticket = { ...parsed, id: key, release, ref: `files:${key}` };
        let status = tracker.derivedStatus(ticket, merged);
        if (merged.has(refId(ticket.ref)) && status !== "cancelled") status = "done";
        const readiness = readinessState(root, ticket);
        out.push({
          ref: ticket.ref, key, title: ticket.title || key, release, epic: ticket.meta.epic ?? null, status,
          readiness: { state: readiness.state, approvedAt: readiness.record?.approvedAt ?? null },
          dependencies: ticket.meta.dependencies ?? [], dependenciesKnown: true, lightCandidate: ticket.meta.light_candidate === true,
        });
      } catch (e) { diagnostics.push(`${key}: could not read ticket (${e.message})`); }
    }
  }
  return out;
}

async function cachedTickets(root, kind, diagnostics) {
  const path = `context/tracker-cache/${kind}.json`;
  const info = { kind, source: "cache", fetchedAt: null, missing: true, say: CACHE_SAY };
  if (!CACHE_KINDS.test(kind) || !(await exists(root, path))) return { tickets: [], info };
  let cache;
  try { cache = await json(root, path); } catch (e) { diagnostics.push(`Could not read ${path}: ${e.message}`); return { tickets: [], info }; }
  if (!cache || typeof cache !== "object" || !Array.isArray(cache.tickets)) { diagnostics.push(`${path} has no tickets list`); return { tickets: [], info }; }
  const usable = cache.tickets.filter(t => {
    if (!t || typeof t.ref !== "string") return false;
    if (!TICKET_REF.test(t.ref)) { diagnostics.push(`${path}: ignored a ticket with an invalid reference (${JSON.stringify(t.ref.slice(0, 60))})`); return false; }
    return true;
  });
  const tickets = usable.map(t => {
    let record = null;
    try { record = readRecord(root, t.ref)?.record ?? null; } catch (e) { diagnostics.push(`${t.ref}: could not read readiness record (${e.message})`); }
    return {
      ref: t.ref, key: String(t.key ?? t.ref), title: nullable(t.title) ?? t.ref, release: nullable(t.release), epic: nullable(t.epic),
      status: nullable(t.status) ?? "draft",
      // A cached summary has no ticket text, so "changed since ready" cannot be told: a readiness record only shows as recorded.
      readiness: { state: record ? "recorded" : "no-record", approvedAt: record?.approvedAt ?? null },
      dependencies: [], dependenciesKnown: false, lightCandidate: false,
    };
  });
  return { tickets, info: { ...info, fetchedAt: nullable(cache.fetchedAt), missing: false, say: null } };
}

function eligibilityOf(root, runs, ticket, settings) {
  if (ticket.status !== "ready") return { eligible: false, code: "not-ready", reasons: [`The ticket is ${String(ticket.status).replaceAll("-", " ")}, not ready.`] };
  if (ticket.blocked) return { eligible: false, code: "dependency-unmet", reasons: [`Waiting for ${ticket.blockedBy.join(", ")} to be done.`] };
  try {
    assertEligible(root, runs, ticket.ref, { meta: { dependencies: ticket.dependencies.map(dep => dep.ref) } }, settings);
    return { eligible: true, code: null, reasons: [] };
  } catch (e) {
    if (!e?.code) throw e;
    return { eligible: false, code: e.code, reasons: [e.extra?.say ?? e.message] };
  }
}

export async function loadBacklog(rootArg) {
  const root = await canonical(rootArg); const diagnostics = [];
  const settings = loadProfileSettings(root);
  const kind = settings.tracker.kind;
  let merged = new Set();
  try { merged = mergedTickets(root); } catch { /* no git history: nothing is known to be merged */ }
  let tickets, tracker;
  if (kind === "files") {
    tickets = await fileTickets(root, new FilesTracker(root, { unplannedRelease: settings.backlog.unplanned_release }), merged, diagnostics);
    tracker = { kind, source: "files", fetchedAt: null, missing: false, say: null };
  } else {
    const cached = await cachedTickets(root, kind, diagnostics);
    tickets = cached.tickets; tracker = cached.info;
  }
  const { records, diagnostics: runDiagnostics } = await loadRuns(root);
  diagnostics.push(...runDiagnostics);
  const live = records.filter(rec => rec.run && !rec.archived).map(rec => ({ id: rec.id, run: rec.run }));
  const statusOf = new Map(tickets.map(t => [refId(t.ref), t.status]));
  for (const id of merged) if (statusOf.has(id) && statusOf.get(id) !== "cancelled") statusOf.set(id, "done");
  const entries = tickets.map(ticket => {
    // A ticket lists its dependencies as the planning wrote them (bare keys); the backlog shows and looks them up by their reference.
    const dependencies = ticket.dependencies.map(dep => { const ref = qualifyRef(dep, kind) ?? dep; return { ref, status: statusOf.get(refId(ref)) ?? "unknown" }; });
    const blockedBy = dependencies.filter(dep => dep.status !== "done").map(dep => dep.ref);
    const runs = records.filter(rec => typeof rec.source?.ref === "string" && refId(rec.source.ref) === refId(ticket.ref)).map(rec => ({
      changeId: rec.id, stage: rec.run?.stage ?? null, status: rec.run?.status ?? null, archived: rec.archived,
    }));
    const run = chooseRun(runs.map(r => ({ ...r, merged: false }))) ?? null;
    const entry = { ...ticket, dependencies, blocked: blockedBy.length > 0, blockedBy,
      run: run && { changeId: run.changeId, stage: run.stage, status: run.status }, runs: runs.map(({ changeId, stage, status }) => ({ changeId, stage, status })) };
    return { ...entry, eligibility: eligibilityOf(root, live, entry, settings) };
  });
  const active = live.filter(item => isActiveRun(item.run) && !isClosedRun(root, item.id, item.run));
  return { tickets: entries, tracker, parallel: { maxActiveRuns: settings.parallel.max_active_runs, activeRuns: active.length }, diagnostics };
}

// ---- releases

const bullets = (source) => stripComments(source).split("\n").map(line => line.trim()).filter(Boolean).map(line => line.replace(/^[-*]\s+/, ""));
const progressOf = (tickets) => {
  const counted = tickets.filter(t => t.status !== "cancelled");
  const count = (status) => counted.filter(t => t.status === status).length;
  const done = count("done");
  return { total: counted.length, done, inProgress: count("in-progress"), inReview: count("in-review"), ready: count("ready"), draft: count("draft"),
    percent: counted.length ? Math.round(done / counted.length * 100) : null };
};
const epicStatus = (tickets) => {
  const counted = tickets.filter(t => t.status !== "cancelled");
  if (!counted.length) return "empty";
  if (counted.every(t => t.status === "done")) return "done";
  return counted.some(t => ["in-progress", "in-review", "done"].includes(t.status)) ? "in-progress" : counted.every(t => t.status === "draft") ? "draft" : "ready";
};

export async function loadReleases(rootArg) {
  const root = await canonical(rootArg); const diagnostics = [];
  const backlog = await loadBacklog(root);
  diagnostics.push(...backlog.diagnostics);
  const planning = await loadPlanning(root);
  const byRelease = new Map();
  for (const ticket of backlog.tickets) {
    const id = ticket.release ?? "unplanned";
    if (!byRelease.has(id)) byRelease.set(id, []);
    byRelease.get(id).push(ticket);
  }
  const docs = new Map();
  for (const name of await names(root, DOC_PATHS.releasesDir, e => e.isFile() && e.name.endsWith(".md"))) {
    const id = name.slice(0, -3);
    if (!RELEASE_ID.test(id)) { diagnostics.push(`Skipped release document with invalid ID: ${name}`); continue; }
    try { docs.set(id, await text(root, `${DOC_PATHS.releasesDir}/${name}`)); } catch (e) { diagnostics.push(`Could not read release ${id}: ${e.message}`); }
  }
  const ids = [...new Set([...docs.keys(), ...byRelease.keys(), ...planning.planning.map(p => p.release)])].sort();
  const releases = ids.map(id => {
    const source = docs.get(id) ?? null;
    const tickets = byRelease.get(id) ?? [];
    const parsed = source ? parseRelease(source) : { epics: [], errors: [], frontmatter: {} };
    const doc = source ? parseDoc(source) : null;
    const section = (title) => bullets(doc?.sections.find(s => s.title.toLowerCase() === title)?.text ?? "");
    const epics = parsed.epics.map(epic => ({ ...epic })).sort((a, b) => (a.order ?? 1e9) - (b.order ?? 1e9) || a.id.localeCompare(b.id)).map(epic => {
      const own = tickets.filter(t => t.epic === epic.id);
      return { id: epic.id, title: epic.title, outcome: epic.outcome, order: epic.order, dependsOn: epic.dependsOn ?? [], capabilities: epic.capabilities,
        status: epicStatus(own), progress: progressOf(own), tickets: own };
    });
    const known = new Set(epics.map(e => e.id));
    const unassigned = tickets.filter(t => !t.epic || !known.has(t.epic));
    const fm = doc?.frontmatter ?? {};
    return {
      id, title: doc?.body.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? id, kind: typeof fm.kind === "string" ? fm.kind : null,
      path: source ? `${DOC_PATHS.releasesDir}/${id}.md` : null, status: typeof fm.status === "string" ? fm.status : null,
      version: Number.isInteger(fm.version) ? fm.version : null, changedSinceAccepted: source ? changedSinceAccepted(source) : false,
      goal: section("goal").join(" "), successCriteria: section("success criteria"), exitCriteria: section("exit criteria"),
      planningStage: planning.planning.find(p => p.release === id)?.stage ?? null,
      epics, unassigned, progress: progressOf(tickets), tracker: backlog.tracker,
    };
  });
  return { releases, tracker: backlog.tracker, diagnostics };
}

// ---- planning

const PLAN_DOCS = ["prd", "release", "nfr", "stack", "architecture"];

async function planningDocument(root, release, entry, doc) {
  const path = entry?.path ?? (doc === "release" ? DOC_PATHS.release(release) : DOC_PATHS[doc]);
  let source = null;
  try { source = await text(root, path); } catch { /* missing */ }
  if (source === null) return { doc, path, state: "missing", recordedRevision: entry?.revision ?? null };
  const fm = parseFrontmatter(source).data;
  const changed = changedSinceAccepted(source) || Boolean(entry && entry.revision && entry.revision !== docRevisionOfText(source));
  return { doc, path, state: fm.status === "accepted" ? (changed ? "changed-since-accepted" : "accepted") : "draft", recordedRevision: entry?.revision ?? null };
}

async function planningQuestions(root, release, diagnostics) {
  const path = `context/planning/${release}/questions.json`;
  if (!(await exists(root, path))) return [];
  try {
    const ledger = await json(root, path);
    const questions = Array.isArray(ledger?.questions) ? ledger.questions.filter(q => q && typeof q.id === "string") : [];
    const seen = new Set();
    for (const q of questions) {
      if (seen.has(q.id)) diagnostics.push(`${path}: question ${q.id} appears more than once`);
      seen.add(q.id);
    }
    return questions.map(q => ({ id: q.id, text: String(q.text ?? ""), status: q.status ?? "open", blocking: q.blocking === true, owner: nullable(q.owner),
      recommendedAnswer: nullable(q.recommendedAnswer), answer: nullable(q.answer) }));
  } catch (e) { diagnostics.push(`Could not read ${path}: ${e.message}`); return []; }
}

async function docChanges(root, diagnostics) {
  const out = [];
  for (const name of await names(root, "context/planning/doc-changes", e => e.isFile() && /^D[1-9][0-9]*\.md$/.test(e.name))) {
    try {
      const fm = parseFrontmatter(await text(root, `context/planning/doc-changes/${name}`)).data;
      out.push({ id: fm.id ?? name.slice(0, -3), doc: fm.doc ?? null, target: fm.target ?? null, section: fm.section ?? null, level: fm.level ?? null,
        status: fm.status ?? "proposed", reason: fm.reason ?? null, changeId: fm.change_id ?? null });
    } catch (e) { diagnostics.push(`Could not read doc change ${name}: ${e.message}`); }
  }
  return out.sort((a, b) => Number(String(a.id).slice(1)) - Number(String(b.id).slice(1)));
}

export async function loadPlanning(rootArg) {
  const root = await canonical(rootArg); const diagnostics = [], planning = [];
  for (const release of await names(root, "context/planning", e => e.isDirectory() && RELEASE_ID.test(e.name))) {
    const path = `context/planning/${release}/state.json`;
    if (!(await exists(root, path))) continue;
    try {
      const state = await json(root, path);
      const problems = validateSchema("planning-state", state);
      if (problems.length || state.release !== release) { diagnostics.push(`${path} is invalid: ${(problems[0] ?? "release does not match its folder")}`); continue; }
      const questions = await planningQuestions(root, release, diagnostics);
      const documents = [];
      for (const doc of PLAN_DOCS) documents.push(await planningDocument(root, release, state.documents?.[doc], doc));
      let draftState = "missing";
      const draft = `context/planning/${release}/backlog-draft.md`;
      try {
        const source = await text(root, draft);
        draftState = !state.backlog.accepted ? "draft" : state.backlog.accepted === revisionHash(source) ? "accepted" : "changed-since-accepted";
      } catch { /* no draft yet */ }
      planning.push({
        release, kind: state.kind, context: state.context, stage: state.stage, updatedAt: state.updatedAt, documents,
        backlog: { state: draftState, published: state.backlog.published.length },
        questions, openQuestions: questions.filter(q => q.status === "open"),
      });
    } catch (e) { diagnostics.push(`Could not read ${path}: ${e.message}`); }
  }
  return { planning, docChanges: await docChanges(root, diagnostics), diagnostics };
}
