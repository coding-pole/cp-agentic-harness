// cp plan-state show|init|set-stage|accept|question|answer|freeze <release> (docs/contracts-v2.md §4.8, architecture §4).
// Project-level (no change ID). No gates: only validation and atomic writes. Planning skills write the planning
// state and the document frontmatter only through this command.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CpError, appendLine, atomicWrite, atomicWriteJson, crashPoint, nowIso, reject, revisionHash, today, usage } from "../util.mjs";
import { git, trailers } from "../git.mjs";
import { parseFrontmatter, setFrontmatterScalars } from "../markdown.mjs";
import { validate } from "../schema.mjs";
import { DOC_PATHS, RELEASE_KINDS, changedSinceAccepted, docRevisionOfText, listAdrs, parseRelease, requiredSet, resolveDocRef, validateDoc } from "../docs.mjs";
import { cmdDocsCheck } from "./docs.mjs";
import { renderSections } from "../ticket.mjs";
import { refKey } from "../readiness.mjs";
import { CLIENT_ID, assertRelease } from "../tracker/files.mjs";
import { getTracker, loadProfileSettings } from "../tracker/index.mjs";
import { withProjectLock } from "../tracker/sync.mjs";

const DOCS = ["prd", "release", "nfr", "stack", "architecture"];
const STAGES = ["vision", "release", "nfr", "tech", "backlog", "freeze", "frozen"];
const CONTEXTS = ["greenfield", "brownfield"];
const PQ_ID = /^PQ-[1-9][0-9]*$/;
const DOC_FOR_STAGE = { vision: ["prd"], release: ["release"], nfr: ["nfr"], tech: ["stack", "architecture"] };

const ok = (gate, say, extra = {}) => ({ gate, result: "pass", say, ...extra });
const need = (v, what) => { if (v === undefined || v === true || v === "") throw usage(what); return String(v); };

// ---------------------------------------------------------------- paths and files

const planDir = (rel) => `context/planning/${rel}`;
const statePath = (root, rel) => join(root, planDir(rel), "state.json");
const questionsPath = (root, rel) => join(root, planDir(rel), "questions.json");
const eventsPath = (root, rel) => join(root, planDir(rel), "events.jsonl");
const draftRel = (rel) => `${planDir(rel)}/backlog-draft.md`;
const docRel = (rel, doc) => (doc === "release" ? DOC_PATHS.release(rel) : DOC_PATHS[doc]);

function event(root, rel, type, extra = {}) {
  appendLine(eventsPath(root, rel), JSON.stringify({ type, at: nowIso(), release: rel, ...extra }));
}

function readJsonFile(path, what) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch (e) { throw new CpError("error", "planning-file-invalid", `${what} is not valid JSON: ${e.message}`); }
}

function loadState(root, rel) {
  assertRelease(rel);
  const p = statePath(root, rel);
  if (!existsSync(p)) throw reject("planning-not-started", `planning for "${rel}" has not been started`, { fix: "Start planning this release first." });
  const st = readJsonFile(p, `${planDir(rel)}/state.json`);
  const errs = validate("planning-state", st);
  if (errs.length) throw new CpError("error", "state-invalid", `${planDir(rel)}/state.json is invalid: ${errs.join("; ")}`);
  if (st.release !== rel) throw new CpError("error", "state-invalid", `state.json belongs to "${st.release}", not "${rel}"`);
  return st;
}

function saveState(root, st) {
  st.updatedAt = nowIso();
  atomicWriteJson(statePath(root, st.release), st);
}

// The planning question ledger: the v1 ledger shape (`questions[]` with id, text, recommendedAnswer, blocking, status, owner,
// askedAt, answer, answeredBy, resolvedAt), scoped to a release instead of a change, with PQ-<n> IDs. There is no schema file yet.
function loadLedger(root, rel) {
  const p = questionsPath(root, rel);
  if (!existsSync(p)) return { schemaVersion: 1, release: rel, questions: [] };
  const l = readJsonFile(p, `${planDir(rel)}/questions.json`);
  const bad = !l || l.schemaVersion !== 1 || l.release !== rel || !Array.isArray(l.questions)
    || l.questions.some((q) => !q || !PQ_ID.test(String(q.id)) || typeof q.text !== "string" || !["open", "resolved", "withdrawn"].includes(q.status) || typeof q.blocking !== "boolean");
  if (bad) throw new CpError("error", "ledger-invalid", `${planDir(rel)}/questions.json is not a valid planning ledger`);
  return l;
}

function saveLedger(root, st, l) {
  atomicWriteJson(questionsPath(root, st.release), l);
  st.openQuestions = l.questions.filter((q) => q.status === "open").map((q) => q.id);
  saveState(root, st);
}

// ---------------------------------------------------------------- document helpers

/** Append one history entry line after the last entry of the block-form `history:` list in the frontmatter. */
function appendHistory(text, entry) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) throw reject("doc-invalid", "the document has no frontmatter");
  const lines = m[1].split("\n");
  const at = lines.findIndex((l) => /^history:\s*$/.test(l));
  if (at < 0) throw reject("history-unsupported", "the document's history must be a block list (`history:` followed by `  - { … }` lines)");
  let end = at;
  while (end + 1 < lines.length && /^\s+\S/.test(lines[end + 1])) end++;
  const line = `  - { version: ${entry.version}, date: ${entry.date}, change: ${JSON.stringify(entry.change)}, by_change: ${JSON.stringify(entry.by_change)}, adrs: ${JSON.stringify(entry.adrs)} }`;
  lines.splice(end + 1, 0, line);
  return `---\n${lines.join("\n")}\n---\n` + text.slice(m[0].length);
}

const hasHistoryFor = (fm, version) => Array.isArray(fm.history) && fm.history.some((h) => h && h.version === version);

/** Rewrite the body of `## Status` in an ADR so it keeps step with adr_status. */
function setAdrStatusSection(text, status) {
  const m = text.match(/^## Status[ \t]*\n[\s\S]*?(?=^## |(?![\s\S]))/m);
  if (!m) return text;
  return text.slice(0, m.index) + `## Status\n${status}\n\n` + text.slice(m.index + m[0].length).replace(/^\n+/, "");
}

/** Accept one document text: version, history, status and accepted_revision. Returns { text, changed, version, revision }. */
function acceptedText(text, { rel, note, adr = false }) {
  const fm = parseFrontmatter(text).data;
  const before = docRevisionOfText(text);
  if (fm.status === "accepted" && fm.accepted_revision === before) return { text, changed: false, version: fm.version, revision: before };
  const prior = typeof fm.accepted_revision === "string";
  let t = text;
  let version = fm.version;
  if (prior) {
    version = fm.version + 1;
    t = setFrontmatterScalars(t, { version });
    t = appendHistory(t, { version, date: today(), change: note || "Revised", by_change: `planning:${rel}`, adrs: [] });
  } else if (!hasHistoryFor(fm, version)) {
    t = appendHistory(t, { version, date: today(), change: note || "Accepted", by_change: `planning:${rel}`, adrs: [] });
  }
  if (adr) { t = setFrontmatterScalars(t, { adr_status: "accepted" }); t = setAdrStatusSection(t, "accepted"); }
  const revision = docRevisionOfText(t);
  t = setFrontmatterScalars(t, { status: "accepted", accepted_revision: JSON.stringify(revision) });
  return { text: t, changed: true, version, revision };
}

// ---------------------------------------------------------------- backlog draft

/**
 * `## E-n · <title>` per epic, `### <clientId> · <title>` per ticket, then labelled lines:
 * Outcome, Scope (may continue on following lines or bullets), Depends on (client IDs or none), Light candidate (yes or no).
 */
export function parseBacklogDraft(text, releaseText) {
  const errors = [];
  const epics = [];
  let epic = null, tk = null, field = null;
  const known = new Map();
  const epicDefs = releaseText ? parseRelease(releaseText).epics : [];
  const defined = new Map(epicDefs.map((e) => [e.id, e]));
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let fence = false;
  for (const line of lines) {
    if (/^```/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    const e = line.match(/^## (E-[1-9]\d*)\s*(?:[·:\-–—])\s*(.+?)\s*$/);
    if (e) {
      if (epics.some((x) => x.id === e[1])) errors.push(`epic ${e[1]} appears more than once`);
      if (releaseText && !defined.has(e[1])) errors.push(`epic ${e[1]} is not defined in the release document`);
      epic = { id: e[1], title: e[2], tickets: [] }; epics.push(epic); tk = null; field = null;
      continue;
    }
    if (/^## /.test(line)) { errors.push(`heading "${line.slice(3).trim()}" must be "E-n · <title>"`); epic = null; tk = null; field = null; continue; }
    const t = line.match(/^### (\S+)\s*(?:[·:\-–—])\s*(.+?)\s*$/);
    if (t) {
      if (!epic) { errors.push(`ticket "${t[1]}" is outside an epic section`); tk = null; continue; }
      if (!CLIENT_ID.test(t[1])) errors.push(`ticket ID "${t[1]}" must be letters, digits, '.', '_', ':' or '-'`);
      if (known.has(t[1])) errors.push(`ticket ID "${t[1]}" appears more than once`);
      tk = { clientId: t[1], title: t[2], epic: epic.id, outcome: "", scope: "", dependsOn: [], light: false, depsRaw: "" };
      known.set(t[1], tk); epic.tickets.push(tk); field = null;
      continue;
    }
    if (/^### /.test(line)) { errors.push(`ticket heading "${line.slice(4).trim()}" must be "<id> · <title>"`); tk = null; field = null; continue; }
    if (!tk) continue;
    const f = line.match(/^\s*(?:\*\*)?(Outcome|Scope|Depends on|Light candidate):(?:\*\*)?[ \t]*(.*)$/i);
    if (f) {
      field = { outcome: "outcome", scope: "scope", "depends on": "depsRaw", "light candidate": "lightRaw" }[f[1].toLowerCase()];
      tk[field] = f[2].trim();
      continue;
    }
    if (field && line.trim() !== "") tk[field] = `${tk[field]}\n${line.trim()}`.trim();
  }
  for (const x of epics) for (const k of x.tickets) {
    if (!k.title) errors.push(`${k.clientId} has no title`);
    if (!k.outcome) errors.push(`${k.clientId} has no Outcome`);
    if (!k.scope) errors.push(`${k.clientId} has no Scope`);
    const raw = k.depsRaw.trim();
    k.dependsOn = !raw || /^none$/i.test(raw) ? [] : raw.split(/[,\s]+/).filter(Boolean);
    for (const d of k.dependsOn) {
      if (d === k.clientId) errors.push(`${k.clientId} depends on itself`);
      else if (!known.has(d)) errors.push(`${k.clientId} depends on unknown ticket "${d}"`);
    }
    const lr = (k.lightRaw ?? "no").trim().toLowerCase();
    if (!["yes", "no", "true", "false", ""].includes(lr)) errors.push(`${k.clientId}: "Light candidate" must be yes or no`);
    k.light = lr === "yes" || lr === "true";
    delete k.depsRaw; delete k.lightRaw;
  }
  if (releaseText) for (const e of epicDefs) if (!epics.some((x) => x.id === e.id)) errors.push(`epic ${e.id} has no section in the backlog draft`);
  const cycle = ticketCycle(epics);
  if (cycle) errors.push(`ticket dependency cycle: ${cycle.join(" -> ")}`);
  return { epics, errors, count: known.size };
}

function ticketCycle(epics) {
  const deps = new Map(epics.flatMap((e) => e.tickets).map((t) => [t.clientId, t.dependsOn.filter((d) => d !== t.clientId)]));
  const state = new Map();
  const visit = (id, path) => {
    if (state.get(id) === 2) return null;
    if (state.get(id) === 1) return [...path.slice(path.indexOf(id)), id];
    state.set(id, 1);
    for (const d of deps.get(id) || []) { if (!deps.has(d)) continue; const c = visit(d, [...path, id]); if (c) return c; }
    state.set(id, 2);
    return null;
  };
  for (const id of deps.keys()) { const c = visit(id, []); if (c) return c; }
  return null;
}

/** Publish order: epic order from the release document, then draft order, with dependencies first. */
function publishOrder(epics, releaseText) {
  const order = new Map((releaseText ? parseRelease(releaseText).epics : []).map((e) => [e.id, e.order ?? 0]));
  const sorted = [...epics].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  const all = sorted.flatMap((e) => e.tickets);
  const byId = new Map(all.map((t) => [t.clientId, t]));
  const out = [], seen = new Set();
  const visit = (t) => { if (seen.has(t.clientId)) return; seen.add(t.clientId); for (const d of t.dependsOn) if (byId.has(d)) visit(byId.get(d)); out.push(t); };
  for (const t of all) visit(t);
  return out;
}

// ---------------------------------------------------------------- views

const read = (root, rel) => { const p = join(root, rel); return existsSync(p) ? readFileSync(p, "utf8") : null; };

function docView(root, st, doc, req) {
  const path = docRel(st.release, doc);
  const text = read(root, path);
  const rec = Object.hasOwn(st.documents, doc) ? st.documents[doc] : null;
  if (text === null) return { doc, path, required: req[doc] || "optional", state: "missing", version: null, recorded: rec?.revision ?? null };
  const fm = parseFrontmatter(text).data || {};
  const changed = changedSinceAccepted(text) || (rec && rec.revision !== docRevisionOfText(text));
  const state = fm.status === "accepted" ? (changed ? "changed-since-accepted" : "accepted") : "draft";
  return { doc, path, required: req[doc] || "optional", state, version: Number.isInteger(fm.version) ? fm.version : null, recorded: rec?.revision ?? null };
}

function backlogView(root, st) {
  const text = read(root, draftRel(st.release));
  if (text === null) return { path: draftRel(st.release), state: "missing", tickets: 0, accepted: st.backlog.accepted };
  const state = !st.backlog.accepted ? "draft" : st.backlog.accepted === revisionHash(text) ? "accepted" : "changed-since-accepted";
  const parsed = parseBacklogDraft(text, read(root, DOC_PATHS.release(st.release)));
  return { path: draftRel(st.release), state, tickets: parsed.count, accepted: st.backlog.accepted };
}

function cmdShow(root, rel) {
  const st = loadState(root, rel);
  const req = requiredSet(st.kind);
  const docs = DOCS.map((d) => docView(root, st, d, req));
  const backlog = backlogView(root, st);
  const l = loadLedger(root, rel);
  const open = l.questions.filter((q) => q.status === "open");
  const pending = [
    ...docs.filter((d) => d.required === "required" && d.state !== "accepted").map((d) => `${d.doc}: ${d.state}`),
    ...(backlog.state === "accepted" ? [] : [`backlog: ${backlog.state}`]),
  ];
  const changed = docs.filter((d) => d.state === "changed-since-accepted").map((d) => d.doc);
  const say = st.stage === "frozen" ? `The ${rel} package is frozen.`
    : `Planning ${rel} (${st.kind}, ${st.context}) is at the ${st.stage} stage. ${pending.length ? `Still to accept: ${pending.join(", ")}.` : "Everything required is accepted."}${changed.length ? ` Changed since accepted: ${changed.join(", ")}.` : ""}`;
  return ok("plan-state show", say, {
    release: rel, kind: st.kind, context: st.context, stage: st.stage, documents: docs, backlog, pending, changedSinceAccepted: changed,
    openQuestions: open.map((q) => ({ id: q.id, text: q.text, recommendedAnswer: q.recommendedAnswer, blocking: q.blocking })),
    published: st.backlog.published, updatedAt: st.updatedAt,
  });
}

// ---------------------------------------------------------------- init, set-stage

function cmdInit(root, rel, opts) {
  assertRelease(rel);
  const kind = need(opts.kind, "cp plan-state init <release> --kind poc|mvp|release --context greenfield|brownfield");
  const context = need(opts.context, "cp plan-state init <release> --kind poc|mvp|release --context greenfield|brownfield");
  if (!RELEASE_KINDS.includes(kind)) throw usage(`--kind must be one of ${RELEASE_KINDS.join(", ")}`);
  if (!CONTEXTS.includes(context)) throw usage(`--context must be one of ${CONTEXTS.join(", ")}`);
  const requiredDocs = () => {
    const req = requiredSet(kind);
    return DOCS.map((d) => ({ doc: d, path: docRel(rel, d), required: req[d] }));
  };
  if (existsSync(statePath(root, rel))) {
    if (!opts.resume) throw reject("release-exists", `planning for "${rel}" already exists`, { fix: "Continue the existing planning, or pick another release ID." });
    const st = loadState(root, rel);
    if (st.kind !== kind || st.context !== context) throw reject("release-mismatch", `planning for "${rel}" is ${st.kind}/${st.context}, not ${kind}/${context}`);
    return { ...cmdShow(root, rel), gate: "plan-state init", required: requiredDocs(), resumed: true };
  }
  const st = { schemaVersion: 1, release: rel, kind, context, stage: "vision", documents: {}, backlog: { drafted: null, accepted: null, published: [] }, openQuestions: [], updatedAt: nowIso() };
  saveLedgerFile(root, rel);
  saveState(root, st);
  event(root, rel, "PLANNING_STARTED", { kind, context });
  return ok("plan-state init", `Planning for ${rel} (${kind}, ${context}) has started.`, { release: rel, kind, context, stage: st.stage, required: requiredDocs(), resumed: false });
}

function saveLedgerFile(root, rel) {
  atomicWriteJson(questionsPath(root, rel), { schemaVersion: 1, release: rel, questions: [] });
}

function cmdSetStage(root, rel, stage) {
  const st = loadState(root, rel);
  need(stage, `cp plan-state set-stage <release> ${STAGES.slice(0, -1).join("|")}`);
  if (!STAGES.includes(stage)) throw usage(`the stage must be one of ${STAGES.slice(0, -1).join(", ")}`);
  if (stage === "frozen") throw reject("use-freeze", "a package is frozen only by the freeze action");
  if (st.stage === "frozen") throw reject("already-frozen", `the ${rel} package is already frozen`);
  st.stage = stage;
  saveState(root, st);
  event(root, rel, "STAGE_SET", { stage });
  return ok("plan-state set-stage", `Planning ${rel} moved to the ${stage} stage.`, { release: rel, stage });
}

// ---------------------------------------------------------------- accept

function cmdAccept(root, rel, doc, opts) {
  const st = loadState(root, rel);
  need(doc, "cp plan-state accept <release> prd|release|nfr|stack|architecture|backlog");
  if (doc === "backlog") return acceptBacklog(root, st);
  if (!DOCS.includes(doc)) throw usage(`the document must be one of ${[...DOCS, "backlog"].join(", ")}`);
  const path = docRel(rel, doc);
  const text = read(root, path);
  if (text === null) throw reject("doc-missing", `${path} does not exist`, { fix: "Write the document first." });
  const { errors } = validateDoc(doc, text, { releaseKind: st.kind });
  const fm = parseFrontmatter(text).data || {};
  const reasons = errors.map((e) => `${e.code}: ${e.say}`);
  if (doc === "release") {
    if (fm.release !== rel) reasons.push(`release-mismatch: the document says release "${fm.release}", planning is for "${rel}"`);
    if (fm.kind !== st.kind) reasons.push(`release-mismatch: the document says kind "${fm.kind}", planning is ${st.kind}`);
  }
  // ADRs that go with the architecture are accepted with it (status `accepted` on document acceptance).
  const adrs = [];
  if (doc === "architecture") {
    for (const f of listAdrs(root)) {
      const p = `${DOC_PATHS.adrDir}/${f}`;
      const t = read(root, p);
      const afm = parseFrontmatter(t).data || {};
      const v = validateDoc("adr", t);
      for (const e of v.errors) reasons.push(`${p}: ${e.code}: ${e.say}`);
      if (afm.status !== "accepted" && afm.adr_status === "proposed") adrs.push({ path: p, text: t });
    }
  }
  if (reasons.length) throw reject("doc-invalid", `${path} has ${reasons.length} problem(s)`, { reasons, say: "The document has problems that need fixing before it can be accepted.", fix: "Fix the listed problems, then accept again." });

  const res = acceptedText(text, { rel, note: opts.note === true ? undefined : opts.note });
  const adrIds = [];
  const adrWrites = adrs.map((a) => ({ path: a.path, ...acceptedText(a.text, { rel, adr: true, note: "Accepted with the architecture" }) }));
  for (const a of adrWrites) adrIds.push(a.path.match(/ADR-\d{4}/)[0]);
  if (res.changed) atomicWrite(join(root, path), res.text);
  for (const a of adrWrites) if (a.changed) atomicWrite(join(root, a.path), a.text);
  st.documents[doc] = { path, status: "accepted", revision: res.revision };
  saveState(root, st);
  event(root, rel, "DOC_ACCEPTED", { doc, path, version: res.version, revision: res.revision, adrs: adrIds });
  return ok("plan-state accept", res.changed ? `Accepted ${doc} (version ${res.version}).` : `${doc} was already accepted and is unchanged (version ${res.version}).`,
    { release: rel, doc, path, version: res.version, revision: res.revision, changed: res.changed, adrs: adrIds });
}

function acceptBacklog(root, st) {
  const text = read(root, draftRel(st.release));
  if (text === null) throw reject("backlog-missing", `${draftRel(st.release)} does not exist`, { fix: "Write the backlog draft first." });
  const releaseText = read(root, DOC_PATHS.release(st.release));
  if (releaseText === null) throw reject("doc-missing", `${DOC_PATHS.release(st.release)} does not exist`, { fix: "Accept the release document first." });
  const { errors, count } = parseBacklogDraft(text, releaseText);
  if (!count) errors.push("the backlog draft has no tickets");
  if (errors.length) throw reject("backlog-invalid", `the backlog draft has ${errors.length} problem(s)`, { reasons: errors, say: "The backlog draft has problems that need fixing before it can be accepted.", fix: "Fix the listed problems, then accept again." });
  st.backlog.drafted = draftRel(st.release);
  st.backlog.accepted = revisionHash(text);
  saveState(root, st);
  event(root, st.release, "BACKLOG_ACCEPTED", { revision: st.backlog.accepted, tickets: count });
  return ok("plan-state accept", `Accepted the backlog draft (${count} tickets).`, { release: st.release, doc: "backlog", path: draftRel(st.release), revision: st.backlog.accepted, tickets: count });
}

// ---------------------------------------------------------------- questions

function cmdQuestion(root, rel, opts) {
  const st = loadState(root, rel);
  const text = need(opts.text, "cp plan-state question <release> --text <question> [--recommended <answer>] [--blocking]").trim();
  const l = loadLedger(root, rel);
  const n = l.questions.reduce((m, q) => Math.max(m, Number(q.id.slice(3))), 0) + 1; // IDs are never reused
  const id = `PQ-${n}`;
  l.questions.push({
    id, text, recommendedAnswer: opts.recommended && opts.recommended !== true ? String(opts.recommended) : null, blocking: opts.blocking === true,
    status: "open", owner: opts.owner && opts.owner !== true ? String(opts.owner) : null, askedAt: nowIso(), answer: null, answeredBy: null, resolvedAt: null,
  });
  saveLedger(root, st, l);
  event(root, rel, "QUESTION_RECORDED", { id, blocking: opts.blocking === true });
  return ok("plan-state question", `Saved question ${id}.`, { release: rel, id, openQuestions: st.openQuestions });
}

function cmdAnswer(root, rel, id, opts) {
  const st = loadState(root, rel);
  if (!PQ_ID.test(String(id))) throw usage("cp plan-state answer <release> PQ-<n> --text <answer> | --withdraw");
  const l = loadLedger(root, rel);
  const q = l.questions.find((x) => x.id === id);
  if (!q) throw reject("question-unknown", `there is no question ${id} for ${rel}`);
  if (q.status !== "open") throw reject("question-closed", `question ${id} is already ${q.status}`);
  if (opts.withdraw) { q.status = "withdrawn"; q.answer = null; }
  else { q.status = "resolved"; q.answer = need(opts.text, "cp plan-state answer <release> PQ-<n> --text <answer> | --withdraw").trim(); q.answeredBy = opts.by && opts.by !== true ? String(opts.by) : "user"; }
  q.resolvedAt = nowIso();
  saveLedger(root, st, l);
  event(root, rel, "QUESTION_ANSWERED", { id, status: q.status });
  return ok("plan-state answer", `Recorded the answer to ${id}.`, { release: rel, id, status: q.status, openQuestions: st.openQuestions });
}

// ---------------------------------------------------------------- freeze

function frozenCommit(root, rel) {
  const out = git(root, ["log", "--format=%H", "--fixed-strings", `--grep=CP-Freeze: ${rel}`], { allowFail: true });
  for (const sha of (out || "").split("\n").filter(Boolean)) if (trailers(root, sha)["CP-Freeze"] === rel) return sha;
  return null;
}

function checkFreezable(root, st) {
  const rel = st.release;
  const docs = cmdDocsCheck(root, { release: rel });
  if (docs.result !== "pass") throw reject("docs-invalid", docs.message, { reasons: docs.reasons, say: docs.say, fix: "Fix the document problems, then accept the documents again." });
  const reasons = docs.notAccepted.map((n) => `${n.path}: ${n.reason}`);
  const req = requiredSet(st.kind);
  for (const d of DOCS) {
    if (req[d] !== "required" && d !== "release") continue;
    const rec = Object.hasOwn(st.documents, d) ? st.documents[d] : null;
    const text = read(root, docRel(rel, d));
    if (text === null) continue;
    if (rec) { if (rec.revision !== docRevisionOfText(text) && !reasons.some((r) => r.startsWith(docRel(rel, d)))) reasons.push(`${docRel(rel, d)}: changed-since-accepted`); }
    else if (d === "release" || st.kind !== "release") reasons.push(`${docRel(rel, d)}: not-accepted-in-this-planning`);
  }
  if (reasons.length) throw reject("doc-not-accepted", "some required documents are not accepted", { reasons, say: "Every required document must be accepted, and unchanged since, before the package is frozen.", fix: "Ask the user to accept the listed documents." });
  const draft = read(root, draftRel(rel));
  if (!st.backlog.accepted || draft === null) throw reject("backlog-not-accepted", "the backlog draft is not accepted", { say: "The backlog draft needs the user's acceptance before the package is frozen." });
  if (revisionHash(draft) !== st.backlog.accepted) throw reject("backlog-not-accepted", "the backlog draft changed since it was accepted", { say: "The backlog draft changed after it was accepted; it needs accepting again." });
  const blocking = loadLedger(root, rel).questions.filter((q) => q.status === "open" && q.blocking);
  if (blocking.length) throw reject("questions-open", `${blocking.length} blocking question(s) are open`, { reasons: blocking.map((q) => `${q.id}: ${q.text}`), say: "A blocking question is still open.", fix: "Get the answers first." });
}

const guard = (root, rel, paths) => {
  if (git(root, ["rev-parse", "--is-inside-work-tree"], { allowFail: true }) !== "true") throw reject("git-unavailable", "the project is not a git repository", { say: "Freezing needs the project to be in a git repository." });
  const staged = git(root, ["diff", "--cached", "--name-only", "--", ...paths]);
  if (staged) throw reject("staged-changes", "files the freeze commits are already staged", { reasons: staged.split("\n"), say: "Some of the planning files are already staged for another commit.", fix: "Unstage them, or commit them first." });
};

function freezePaths(root, st, tracker) {
  const rel = st.release;
  const set = new Set([planDir(rel)]);
  for (const d of DOCS) if (Object.hasOwn(st.documents, d)) set.add(st.documents[d].path);
  for (const f of listAdrs(root)) set.add(`${DOC_PATHS.adrDir}/${f}`);
  if (tracker.kind === "files") { set.add(`context/backlog/${rel}`); set.add("context/backlog/.clients.json"); }
  return [...set].filter((p) => existsSync(join(root, p)));
}

function commitFreeze(root, st, tracker) {
  const rel = st.release;
  const paths = freezePaths(root, st, tracker);
  guard(root, rel, paths);
  crashPoint("plan-freeze-before-commit");
  git(root, ["add", "--", ...paths]);
  try {
    git(root, ["-c", "core.hooksPath=/dev/null", "commit", "-q", "--no-verify", "--allow-empty", "-F", "-", "--", ...paths], { input: `cp: freeze ${rel} planning package\n\nCP-Freeze: ${rel}\n` });
  } catch (e) {
    git(root, ["reset", "-q", "--", ...paths], { allowFail: true });
    throw e;
  }
  const sha = git(root, ["rev-parse", "HEAD"]);
  return sha;
}

function cmdFreeze(root, rel) {
  const st = loadState(root, rel);
  const settings = loadProfileSettings(root);
  const tracker = getTracker(settings, root);
  const summary = (extra) => {
    const perEpic = {};
    const draft = read(root, draftRel(rel));
    if (draft) for (const e of parseBacklogDraft(draft, null).epics) perEpic[e.id] = e.tickets.length;
    return { release: rel, tracker: tracker.kind, published: st.backlog.published, perEpic, ...extra };
  };

  if (st.stage === "frozen") {
    let sha = frozenCommit(root, rel);
    if (!sha) sha = commitFreeze(root, st, tracker); // crashed between `frozen` and the commit: finish it
    return ok("plan-state freeze", `The ${rel} package was already frozen.`, summary({ already: true, commit: sha, created: 0 }));
  }

  checkFreezable(root, st);
  const releaseText = read(root, DOC_PATHS.release(rel));
  const { epics, errors } = parseBacklogDraft(read(root, draftRel(rel)), releaseText);
  if (errors.length) throw reject("backlog-invalid", "the backlog draft has problems", { reasons: errors });
  const title = (releaseText.match(/^# (.+?)\s*$/m) || [null, rel])[1];
  const order = publishOrder(epics, releaseText);
  guard(root, rel, freezePaths(root, st, tracker));

  st.stage = "freeze";
  saveState(root, st);
  event(root, rel, "FREEZE_STARTED", { tickets: order.length, already: st.backlog.published.length });

  let created = 0;
  // The freeze's tracker writes are serialized with every other backlog writer of this repository.
  withProjectLock(root, () => {
    event(root, rel, "TRACKER_WRITE_INTENDED", { op: "ensureRelease", id: rel });
    tracker.ensureRelease({ id: rel, title });
    event(root, rel, "TRACKER_WRITE_COMPLETED", { op: "ensureRelease", id: rel });
    for (const e of epics) {
      event(root, rel, "TRACKER_WRITE_INTENDED", { op: "ensureEpic", epicId: e.id });
      tracker.ensureEpic({ release: rel, epicId: e.id, title: e.title });
      event(root, rel, "TRACKER_WRITE_COMPLETED", { op: "ensureEpic", epicId: e.id });
    }

    const done = new Map(st.backlog.published.map((p) => [p.clientId, p.ref]));
    for (const t of order) {
      if (done.has(t.clientId)) continue;
      const sections = { outcome: t.outcome, scope: t.scope, exclusions: "", acceptanceCriteria: "", technicalNotes: "", openQuestions: "" };
      const args = {
        release: rel, epic: t.epic, title: t.title, body: renderSections(sections), sections, status: "draft",
        meta: { client_id: t.clientId, dependencies: t.dependsOn.map((d) => refKey(done.get(d))), doc_refs: docRefsFor(root, rel, t.epic), light_candidate: t.light },
      };
      event(root, rel, "TRACKER_WRITE_INTENDED", { op: "createTicket", clientId: t.clientId });
      const r = tracker.createTicketResult ? tracker.createTicketResult(args) : { ref: tracker.createTicket(args), created: true };
      event(root, rel, "TRACKER_WRITE_COMPLETED", { op: "createTicket", clientId: t.clientId, ref: r.ref, created: r.created });
      st.backlog.published.push({ clientId: t.clientId, ref: r.ref });
      done.set(t.clientId, r.ref);
      created++;
      saveState(root, st);
      crashPoint(`plan-freeze-after-${st.backlog.published.length}`);
    }
  });

  st.stage = "frozen";
  saveState(root, st);
  event(root, rel, "FREEZE_PUBLISHED", { tickets: st.backlog.published.length });
  const sha = commitFreeze(root, st, tracker);
  return ok("plan-state freeze", `The ${rel} package is frozen: ${st.backlog.published.length} draft ticket(s) published (${created} new) and committed locally.`, summary({ already: false, commit: sha, created }));
}

function docRefsFor(root, rel, epic) {
  const ref = `releases/${rel}.md#${epic.toLowerCase()}`;
  return resolveDocRef(ref, root).ok ? [ref] : [];
}

// ---------------------------------------------------------------- entry

export function cmdPlanState(root, sub, args, opts) {
  const usageLine = "cp plan-state show|init|set-stage|accept|question|answer|freeze <release> …";
  if (!sub) throw usage(usageLine);
  const rel = args[0];
  if (rel === undefined) throw usage(usageLine);
  switch (sub) {
    case "show": return cmdShow(root, rel);
    case "init": return cmdInit(root, rel, opts);
    case "set-stage": return cmdSetStage(root, rel, args[1]);
    case "accept": return cmdAccept(root, rel, args[1], opts);
    case "question": return cmdQuestion(root, rel, opts);
    case "answer": return cmdAnswer(root, rel, args[1], opts);
    case "freeze": return cmdFreeze(root, rel);
    default: throw usage(usageLine);
  }
}
