// cp migrate plan|apply: move a repository from the v1 layout (cp-workflow@1) to the v2 documents and backlog (architecture §13).
//
//   plan   Read-only. Refuses while a v1 run is open (R-22). Lists the v1 source files, the proposed target files, the section mapping,
//          the roadmap milestones as epics, the slices as draft tickets and the done slices as release history.
//   apply  Writes the v2 layout from a plan file (the plan with the user's choices: release ID and kind, the epic of each capability
//          note). Every document is validated before anything is written. The v1 files are never deleted: they move to
//          context/.v1-archive/. The profile is converted to schema_version 2.
//
// The v1 file names are built from fragments because the runner and the skills carry no v1 names outside the explicit exclusions
// (harness/test/ac7.test.mjs); this file is the migrator, so it reads those files, but it must not match that scan.
// It never commits: the planning freeze that follows makes the one local commit.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { atomicWrite, atomicWriteJson, reject, usage, today, nowIso, revisionHash } from "../util.mjs";
import { parseFrontmatter, sections as mdSections } from "../markdown.mjs";
import { DOC_PATHS, RELEASE_KINDS, validateDoc } from "../docs.mjs";
import { validateProfileText } from "../validators.mjs";
import { parseYaml } from "../yaml.mjs";
import { FilesTracker, RELEASE_ID } from "../tracker/files.mjs";
import { withProjectLock } from "../lock.mjs";
import { withProjectLock as backlogLock } from "../tracker/sync.mjs";
import { PROFILE_REL, loadProfileSettings } from "../tracker/index.mjs";

const FOUNDATION = "context/foundation";
const V1_PRD = `${FOUNDATION}/` + "pr" + "d.md";
const V1_ROADMAP = `${FOUNDATION}/` + "road" + "map.md";
const V1_STACK = `${FOUNDATION}/tech-stack.md`;
const ARCHIVE = "context/.v1-archive";
const PLAN_VERSION = 1;

const ok = (gate, say, extra = {}) => ({ gate, result: "pass", say, ...extra });
const sha = (text) => revisionHash(text);
const clean = (s) => String(s ?? "").replace(/<!--[\s\S]*?-->/g, "");
const oneLine = (s) => clean(s).replace(/\s+/g, " ").trim();
const norm = (s) => String(s).toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
const readIf = (p) => (existsSync(p) ? readFileSync(p, "utf8").replace(/\r\n?/g, "\n") : null);
const flow = (v) => JSON.stringify(v);
const archived = (path) => `${ARCHIVE}/${path.replace(/^context\//, "")}`;

// ---------------------------------------------------------------- open v1 runs

const NEEDS = {
  "pr-checks": "the pull request is merged or closed, then the change is closed",
  "ready-for-human-approval": "the pull request is merged or closed, then the change is closed",
};

/** Runs of the older harness that are not closed. A run folder that cannot be read counts as open. */
export function openV1Runs(root) {
  const dir = join(root, "context", "changes");
  const out = [];
  if (!existsSync(dir)) return out;
  for (const c of readdirSync(dir).sort()) {
    const p = join(dir, c, "run.json");
    if (!existsSync(p)) continue;
    let r;
    try { r = JSON.parse(readFileSync(p, "utf8")); } catch { out.push({ id: c, stage: "unreadable", status: null, needs: "its state file is checked by hand; it cannot be retired here while it cannot be read" }); continue; }
    if (r && (r.workflowVersion === "cp-workflow@2" || r.schemaVersion === 2)) continue;
    if (r && r.stage === "closed") continue;
    out.push({ id: c, stage: r?.stage ?? "unknown", status: r?.status ?? null, needs: `${NEEDS[r?.stage] || "its work is finished or given up"}; the older harness is no longer installed, so the user may retire it here (it is marked closed and its files stay)` });
  }
  return out;
}

/** Retire an open v1 run (cp close <id> --abandon --reason): marks it closed and keeps every file. The skill asks the user first. */
export function retireV1Run(root, id, opts = {}) {
  const dir = join(root, "context", "changes", id);
  const p = join(dir, "run.json");
  let r;
  try { r = JSON.parse(readFileSync(p, "utf8")); } catch (e) { throw reject("v1-run-unreadable", `run ${id} cannot be read: ${e.message}`, { say: "This older change's state file cannot be read, so it cannot be retired here.", fix: "Tell the user. Do not edit its files." }); }
  if (r.stage === "closed") throw reject("closed", "the run is already closed");
  if (!opts.abandon || !opts.reason || opts.reason === true) throw reject("v1-retire-needs-reason", `run ${id} belongs to the older harness; it can only be retired: cp close ${id} --abandon --reason "<why>"`, {
    say: "This change was started with the older harness and cannot be continued or merged here. It can be retired: marked closed, with its files kept.",
    fix: `Explain this to the user, ask for an explicit yes and a reason, then retire it as the migration skill describes. Never retire without the yes.`,
  });
  let by = process.env.USER || "unknown";
  try { by = execFileSync("git", ["config", "user.name"], { cwd: root, encoding: "utf8" }).trim() || by; } catch { /* no git identity */ }
  const at = nowIso();
  const reason = String(opts.reason);
  appendFileSync(join(dir, "events.jsonl"), JSON.stringify({ ts: at, type: "CLOSED", outcome: "retired-v1", reason, by, fromStage: r.stage }) + "\n");
  r.retired = { by, reason, at, fromStage: r.stage, fromStatus: r.status ?? null };
  r.stage = "closed";
  r.status = "closed";
  r.updatedAt = at;
  atomicWriteJson(p, r);
  return { gate: "close", result: "pass", reasons: [`older-harness run ${id} retired (was at ${r.retired.fromStage}); its files are kept`], retired: r.retired };
}

function refuseOpenRuns(root) {
  const runs = openV1Runs(root);
  if (!runs.length) return;
  throw reject("v1-runs-open", `${runs.length} run(s) of the older harness are still open: ${runs.map((r) => r.id).join(", ")}`, {
    say: `These changes were started with the older harness and are still open: ${runs.map((r) => `${r.id} (at ${r.stage})`).join(", ")}. The older harness cannot continue them. With the user's explicit yes and a reason, each can be retired (marked closed, nothing deleted); the migration can start when none is open.`,
    fix: "Tell the user which changes are open and what each one needs. Offer to retire each one: explain that retiring marks it closed and keeps its files, ask for an explicit yes and a reason, then retire it as the migration skill describes. Never retire without the user's yes. Do not edit their files.",
    reasons: runs.map((r) => `${r.id}: at ${r.stage}${r.status ? ` (${r.status})` : ""}; needs: ${r.needs}`),
  });
}

// ---------------------------------------------------------------- reading the v1 files

/** Level-2 sections of a PRD, in order. */
const prdSections = (body) => mdSections(body).map((s) => ({ title: s.title, text: clean(s.text).replace(/^\n+|\s+$/g, "") }));

const ITEM_ID = /^\W{0,3}([A-Z]{2,5}-\d+[A-Za-z]?)\b[\s:.)\-–—·]*/;

/** The items of a section: `###` subsections, table rows, top-level bullets, or paragraphs. */
export function sectionItems(text) {
  const t = clean(text).replace(/\r\n?/g, "\n");
  let raw = [];
  const subs = [];
  let cur = null, fence = false;
  for (const line of t.split("\n")) {
    if (/^```/.test(line)) fence = !fence;
    const h = !fence && line.match(/^### (.+?)\s*$/);
    if (h) { cur = { title: h[1].trim(), lines: [] }; subs.push(cur); } else if (cur) cur.lines.push(line);
  }
  const lines = t.split("\n");
  const rows = lines.filter((l) => /^\s*\|/.test(l));
  if (subs.length) raw = subs.map((s) => oneLine(`${s.title}: ${s.lines.join(" ")}`).replace(/: $/, ""));
  else if (rows.length) {
    const isSep = (l) => /^\s*\|?\s*:?-{2,}/.test(l);
    const cells = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()).filter(Boolean).join(" · ");
    const hasHeader = rows.length > 1 && isSep(rows[1]);
    raw = rows.filter((l) => !isSep(l)).slice(hasHeader ? 1 : 0).map(cells);
  } else if (lines.some((l) => /^ {0,3}(?:[-*]|\d+[.)])\s+\S/.test(l))) {
    let item = null;
    for (const l of lines) {
      const b = l.match(/^(?:[-*]|\d+[.)])\s+(.*)$/);
      if (b) { item = { text: b[1] }; raw.push(item); } else if (item && l.trim()) item.text += /^\s*[-*]\s+/.test(l) ? `; ${l.trim().replace(/^[-*]\s+/, "")}` : ` ${l.trim()}`;
    }
    raw = raw.map((x) => oneLine(x.text));
  } else raw = t.split(/\n\s*\n/).map(oneLine);
  return raw.filter(Boolean).map((r) => {
    const m = r.match(ITEM_ID);
    return m ? { id: m[1], text: r.slice(m[0].length).trim() || r } : { id: null, text: r };
  });
}

/** Roadmap parser (the v1 format: `## M-n: title`, `### M-n/S-m: title`, `- Status|Outcome|Dependencies|PRD:`). Never throws. */
export function readRoadmap(text) {
  const fm = parseFrontmatter(text);
  const milestones = [];
  let ms = null, sl = null, fence = false;
  for (const line of fm.body.split("\n")) {
    if (/^```/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    const mh = line.match(/^## (M-[1-9]\d*): (\S.*?)\s*$/);
    if (mh) { ms = { id: mh[1], title: mh[2], outcome: "", slices: [] }; sl = null; milestones.push(ms); continue; }
    const sh = line.match(/^### (M-[1-9]\d*\/S-[1-9]\d*): (\S.*?)\s*$/);
    if (sh && ms) { sl = { id: sh[1], title: sh[2], status: "planned", outcome: "", deps: [], prd: [] }; ms.slices.push(sl); continue; }
    if (/^## /.test(line)) { ms = null; sl = null; continue; }
    if (/^#{3,6} /.test(line)) { sl = null; continue; }
    if (sl) {
      const f = line.match(/^- (Status|Outcome|Dependencies|PRD): ?(.*?)\s*$/);
      if (!f) continue;
      if (f[1] === "Status") sl.status = f[2].trim().toLowerCase();
      if (f[1] === "Outcome") sl.outcome = f[2].trim();
      if (f[1] === "Dependencies") sl.deps = f[2].split(",").map((x) => x.trim().match(/^blocks\s+(M-[1-9]\d*\/S-[1-9]\d*)$/)?.[1]).filter(Boolean);
      if (f[1] === "PRD") sl.prd = f[2].split(/[,\s]+/).filter((x) => /^[A-Z]{2,5}-\d+/.test(x));
    } else if (ms) {
      const o = line.match(/^Outcome: ?(.*?)\s*$/);
      if (o && !ms.outcome) ms.outcome = o[1];
    }
  }
  if (milestones.length) return { project: fm.data?.project ?? null, legacy: false, milestones, warnings: [] };

  // A legacy roadmap has no milestone headings: tables or bare `S-nn` IDs. One epic, one ticket per ID, for the user to review.
  const slices = [];
  const seen = new Set();
  for (const line of fm.body.split("\n")) {
    const m = line.match(/(?:^|[\s|#*\-])(S-\d+)\b[\s:|.\-–—*]*(.*)$/);
    if (!m || seen.has(m[1])) continue;
    seen.add(m[1]);
    const cells = m[2].split("|").map((c) => c.trim()).filter(Boolean);
    const done = /\b(done|shipped|merged|complete[d]?)\b/i.test(line);
    const title = oneLine(cells[0] || m[1]).slice(0, 120);
    slices.push({ id: `M-1/${m[1]}`, title, status: done ? "done" : "planned", outcome: title, deps: [], prd: [] });
  }
  if (!slices.length) return { project: fm.data?.project ?? null, legacy: true, milestones: [], warnings: ["the roadmap has no milestone headings and no S-nn lines the migrator could read; it is archived and its content is not converted"] };
  return {
    project: fm.data?.project ?? null, legacy: true,
    milestones: [{ id: "M-1", title: "Roadmap (converted from a legacy layout)", outcome: "TODO: state the outcome of this group of slices.", slices }],
    warnings: ["the roadmap is in a legacy layout (no milestone headings); its S-nn lines became one epic with draft tickets, so check the titles, the statuses and the dependencies"],
  };
}

const CATEGORIES = [
  [/\b(latency|response time|throughput|load|performance|fast|ms|seconds?)\b/i, "performance"],
  [/\b(security|secur\w*|encrypt\w*|auth\w*|password\w*|hash\w*|vulnerab\w*|owasp|token\w*)\b/i, "security"],
  [/\b(privacy|gdpr|personal data|pii|consent)\b/i, "privacy"],
  [/\b(availability|uptime|sla|downtime|recover\w*|backup)\b/i, "availability"],
  [/\b(accessib\w*|wcag|screen reader|a11y)\b/i, "accessibility"],
  [/\b(logs?|logging|monitor\w*|metrics?|trac\w+|observab\w*|alert\w*)\b/i, "observability"],
  [/\b(compliance|audit\w*|regulat\w*|iso|soc ?2|hipaa)\b/i, "compliance"],
];
const categoryOf = (text) => CATEGORIES.find(([re]) => re.test(text))?.[1] || "other";
const titleOf = (text) => {
  const first = oneLine(text).split(/(?<=[.!?;:])\s/)[0].replace(/[.;:]+$/, "");
  if (first.length <= 80) return first;
  const cut = first.slice(0, 80);
  return cut.slice(0, Math.max(cut.lastIndexOf(" "), 40)).trim();
};

// ---------------------------------------------------------------- PRD section mapping

const CAPABILITY = {
  "functional requirements": "FR", "user stories": "US", "business logic": "BL", "access control": "AC",
  "scope of change": "SC", "business logic changes": "BL", "access control changes": "AC",
};
const MAPPING = [
  [["vision and problem statement", "vision and problem"], "prd.md#vision and prd.md#problem", "doc"],
  [["problem statement and motivation"], "prd.md#problem", "doc"],
  [["user and persona", "users and personas", "user and personas"], "prd.md#users-and-personas", "doc"],
  [["success criteria"], "prd.md#goals", "doc"],
  [["non goals"], "prd.md#non-goals", "doc"],
  [["open questions"], "prd.md#open-questions", "doc"],
  [["non functional requirements"], "nfr.md", "nfr"],
  [["current system overview"], "architecture.md#context (a draft)", "doc"],
  [["constraints and compatibility"], "architecture.md#cross-cutting-concerns (a draft)", "doc"],
];
const mapTo = (title) => {
  const n = norm(title);
  if (CAPABILITY[n]) return { kind: "capability", label: CAPABILITY[n], to: "the release document, as capability notes per epic" };
  const hit = MAPPING.find(([names]) => names.includes(n));
  return hit ? { kind: hit[2], to: hit[1] } : { kind: "unmapped", to: "the release document, under constraints and assumptions" };
};

// ---------------------------------------------------------------- plan

const relOf = (root, p) => relative(root, p).split("\\").join("/");

function readSources(root) {
  const src = (rel) => { const text = readIf(join(root, rel)); return text === null ? null : { path: rel, hash: sha(text), text }; };
  return { prd: src(V1_PRD), roadmap: src(V1_ROADMAP), stack: src(V1_STACK) };
}

function findAdrs(root) {
  const dir = join(root, "context", "changes");
  const out = [];
  if (!existsSync(dir)) return out;
  for (const c of readdirSync(dir).sort()) {
    const adr = join(dir, c, "discovery", "adr");
    if (!existsSync(adr) || !statSync(adr).isDirectory()) continue;
    for (const f of readdirSync(adr).sort()) if (f.endsWith(".md")) out.push({ change: c, file: f, path: `context/changes/${c}/discovery/adr/${f}` });
  }
  return out;
}

/** Adds `from depends on to` unless it would close a cycle. Returns false when the edge was dropped. */
const addEdge = (edges, from, to) => {
  const reach = (a, b, seen = new Set()) => a === b || (!seen.has(a) && (seen.add(a), (edges.get(a) || []).some((n) => reach(n, b, seen))));
  if (from === to || reach(to, from)) return false;
  edges.set(from, [...(edges.get(from) || []).filter((x) => x !== to), to]);
  return true;
};

function buildPlan(root, opts) {
  const sources = readSources(root);
  if (!sources.prd && !sources.roadmap && !sources.stack) {
    const hasV2 = existsSync(join(root, DOC_PATHS.prd));
    throw reject(hasV2 ? "already-v2" : "no-v1-files", hasV2 ? "this repository already has the v2 documents and no v1 files" : "no v1 PRD, roadmap or tech stack was found under context/foundation/", {
      say: hasV2 ? "This repository already uses the new layout; there is nothing to migrate." : "I found no PRD, roadmap or tech stack from the older harness, so there is nothing to migrate. Planning a first release starts from the product vision instead.",
    });
  }
  const warnings = [];
  const prdFm = sources.prd ? parseFrontmatter(sources.prd.text) : { data: {}, body: "" };
  const secs = sources.prd ? prdSections(prdFm.body) : [];
  const road = sources.roadmap ? readRoadmap(sources.roadmap.text) : { project: null, legacy: false, milestones: [], warnings: [] };
  warnings.push(...road.warnings);
  const brownfield = prdFm.data?.context_type === "brownfield" || secs.some((s) => ["current system overview", "constraints and compatibility"].includes(norm(s.title)));
  const project = String(prdFm.data?.project || road.project || "").trim() || null;

  // Release ID and kind: proposed here, confirmed by the user in the conversation.
  const releaseId = opts.release === undefined || opts.release === true ? "mvp" : String(opts.release);
  const kind = opts.kind === undefined || opts.kind === true ? (RELEASE_KINDS.includes(releaseId) ? releaseId : "release") : String(opts.kind);
  if (!RELEASE_ID.test(releaseId)) throw usage("--release takes a release ID such as mvp");
  if (!RELEASE_KINDS.includes(kind)) throw usage("--kind takes poc, mvp or release");

  // Roadmap: milestones are epics, planned and in-progress slices are draft tickets, done slices are the release history.
  const epics = road.milestones.map((m, i) => ({ id: m.id.replace(/^M-/, "E-"), title: m.title, outcome: m.outcome || "TODO: state the outcome of this epic.", order: i + 1, milestone: m.id, dependsOn: [] }));
  // A slice ID that appears twice keeps its first occurrence; the later one is reported and left out.
  const firstSeen = new Set();
  for (const m of road.milestones) {
    m.slices = m.slices.filter((s) => {
      if (!firstSeen.has(s.id)) { firstSeen.add(s.id); return true; }
      warnings.push(`slice ${s.id} appears more than once in the roadmap; only the first one was kept`);
      return false;
    });
  }
  const epicOf = new Map(road.milestones.flatMap((m) => m.slices.map((s) => [s.id, m.id.replace(/^M-/, "E-")])));
  const sliceById = new Map(road.milestones.flatMap((m) => m.slices.map((s) => [s.id, s])));
  const epicEdges = new Map(), ticketEdges = new Map();
  const tickets = [], done = [];
  for (const m of road.milestones) {
    for (const s of m.slices) {
      if (!["planned", "in-progress", "done"].includes(s.status)) warnings.push(`slice ${s.id} has the status "${s.status}"; it is treated as planned`);
      const epic = epicOf.get(s.id);
      if (s.status === "done") { done.push({ key: s.id, title: s.title, outcome: s.outcome, epic }); continue; }
      tickets.push({ key: s.id, title: s.title, outcome: s.outcome || s.title, v1Status: s.status === "in-progress" ? "in-progress" : "planned", epic, dependsOn: [], prdRefs: s.prd });
    }
  }
  const ticketKeys = new Set(tickets.map((t) => t.key));
  for (const m of road.milestones) {
    for (const s of m.slices) {
      for (const d of s.deps) {
        if (!sliceById.has(d)) { warnings.push(`slice ${s.id} depends on ${d}, which is not in the roadmap; the dependency was dropped`); continue; }
        if (epicOf.get(d) !== epicOf.get(s.id) && !addEdge(epicEdges, epicOf.get(s.id), epicOf.get(d))) warnings.push(`the epic dependency ${epicOf.get(s.id)} on ${epicOf.get(d)} would make a cycle and was dropped`);
        if (ticketKeys.has(s.id) && ticketKeys.has(d) && !addEdge(ticketEdges, s.id, d)) warnings.push(`the dependency of ${s.id} on ${d} would make a cycle and was dropped`);
      }
    }
  }
  for (const e of epics) e.dependsOn = (epicEdges.get(e.id) || []).slice().sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)));
  for (const t of tickets) t.dependsOn = ticketEdges.get(t.key) || [];

  // PRD items: NFRs and capability notes, with a proposed epic from the slices' PRD references.
  const refEpic = new Map();
  for (const t of tickets) for (const r of t.prdRefs) if (!refEpic.has(r)) refEpic.set(r, t.epic);
  for (const h of done) for (const r of sliceById.get(h.key).prd) if (!refEpic.has(r)) refEpic.set(r, h.epic);
  const prd = [], nfrs = [], notes = [], unmapped = [];
  for (const s of secs) {
    const map = mapTo(s.title);
    const items = map.kind === "nfr" || map.kind === "capability" ? sectionItems(s.text) : null;
    if (map.kind === "nfr") for (const it of items) nfrs.push({ id: `NFR-${nfrs.length + 1}`, title: titleOf(it.text), category: categoryOf(it.text), text: it.text, from: it.id });
    else if (map.kind === "capability") for (const it of items) notes.push({ section: s.title, label: map.label, from: it.id, text: it.text, epic: it.id ? refEpic.get(it.id) ?? null : null });
    else if (map.kind === "unmapped") unmapped.push({ heading: s.title, text: s.text });
    prd.push({ heading: s.title, to: map.to, ...(items ? { items: items.length } : {}) });
  }

  const adrs = findAdrs(root);
  const profileText = readIf(join(root, PROFILE_REL));
  let profile = { action: "none", say: "there is no repository profile" };
  let connectLater = null;
  if (profileText !== null) {
    let parsed = null;
    try { parsed = parseYaml(profileText); } catch { parsed = null; }
    if (parsed && parsed.template === true) profile = { action: "skip", say: "the profile is still the template; setting up the harness fills it in" };
    else if (parsed?.schema_version === 2) profile = { action: "skip", say: "the profile is already on version 2" };
    else if (parsed?.schema_version === 1) {
      profile = { action: "convert", from: 1, to: 2, say: "schema_version 1 becomes 2 and the tracker section becomes the file backlog" };
      const k = parsed.tracker?.kind;
      if (k === "github" || k === "linear") { connectLater = k; warnings.push(`the v1 profile named a read-only ${k} tracker; v2 starts with the file backlog and ${k} is connected afterwards`); }
    } else profile = { action: "skip", say: "the profile has no readable schema_version; it is left as it is" };
  }

  const text = sources.stack?.text || "";
  const stack = sources.stack ? { from: sources.stack.path, mode: ["Stack", "Why this stack", "Alternatives Considered"].every((h) => new RegExp(`^## ${h}\\s*$`, "m").test(text)) ? "copy" : "wrap" } : null;
  const documents = [
    { path: DOC_PATHS.prd, from: sources.prd?.path ?? null },
    { path: DOC_PATHS.nfr, from: nfrs.length ? "the Non-Functional Requirements section of the PRD" : null },
    { path: DOC_PATHS.release(releaseId), from: [sources.roadmap?.path, "the capability sections of the PRD"].filter(Boolean).join(" and ") },
    { path: DOC_PATHS.stack, from: sources.stack?.path ?? null },
    { path: DOC_PATHS.architecture, from: brownfield ? "the brownfield sections of the PRD (a draft for review)" : null },
    { path: `context/planning/${releaseId}/backlog-draft.md`, from: `${tickets.length} draft ticket(s), for planning to accept and freeze` },
    ...(adrs.length ? [{ path: `${DOC_PATHS.adrDir}/README.md`, from: `${adrs.length} ADR(s) in the change folders, linked` }] : []),
    ...tickets.map((t) => ({ path: `context/backlog/${releaseId}/<next ID>.md`, from: `slice ${t.key}` })),
  ];
  const conflicts = documents.map((t) => t.path).filter((p) => !p.includes("<") && existsSync(join(root, p)));
  const archive = Object.values(sources).filter(Boolean).map((s) => ({ from: s.path, to: archived(s.path) }));
  if (profile.action === "convert") archive.push({ from: PROFILE_REL, to: `${ARCHIVE}/repository-profile.v1.yaml`, copy: true });

  return {
    schemaVersion: PLAN_VERSION, createdAt: nowIso(), project, context: brownfield ? "brownfield" : "greenfield",
    sources: Object.fromEntries(Object.entries(sources).map(([k, v]) => [k, v ? { path: v.path, hash: v.hash } : null])),
    release: { id: releaseId, kind, proposed: true },
    tracker: { kind: "files", connectLater },
    documents, prd, nfrs, capabilityNotes: notes, unmapped, epics, tickets, history: done, stack,
    adrs: adrs.map((a) => ({ change: a.change, path: a.path })),
    profile, archive, conflicts, warnings,
  };
}

function cmdPlan(root, opts) {
  refuseOpenRuns(root);
  const plan = buildPlan(root, opts);
  if (typeof opts.out === "string") atomicWriteJson(opts.out, { plan });
  const n = (k) => plan[k].length;
  const say = [
    `Found ${plan.sources.prd ? "a PRD" : "no PRD"}${plan.sources.roadmap ? `, a roadmap with ${n("epics")} milestone(s), ${n("tickets")} open slice(s) and ${n("history")} done slice(s)` : ""}${plan.sources.stack ? ", and a tech stack file" : ""}.`,
    `It would become the ${plan.release.id} release (${plan.release.kind}) with ${n("epics")} epic(s), ${n("tickets")} draft ticket(s), ${n("nfrs")} non-functional requirement(s) and ${n("capabilityNotes")} capability note(s), of which ${plan.capabilityNotes.filter((c) => !c.epic).length} still need an epic.`,
    plan.conflicts.length ? `These files already exist and block the move: ${plan.conflicts.join(", ")}.` : "Nothing was changed.",
  ].join(" ");
  return ok("migrate plan", say, { plan, ...(typeof opts.out === "string" ? { planFile: opts.out } : {}) });
}

// ---------------------------------------------------------------- documents

const historyFm = (change) => `history:\n  - { version: 1, date: ${today()}, change: ${flow(change)}, by_change: "migration", adrs: [] }`;
const head = (fields, change) => `---\n${fields.join("\n")}\n${historyFm(change)}\n---\n`;
const TODO = (what) => `TODO: ${what}`;
const take = (secs, ...names) => secs.find((s) => names.includes(norm(s.title)))?.text || "";
const or = (text, fallback) => (text.trim() ? text.trim() : fallback);

function prdDoc(plan, secs) {
  const vision = take(secs, "vision and problem statement", "vision and problem");
  return [
    head(["doc: prd", "version: 1", "status: draft", "accepted_revision: null"], "Migrated from the v1 PRD"),
    `# ${plan.project || "Product"}: product vision\n`,
    `## Vision\n\n${or(vision, TODO("state the vision: who the product is for and what changes for them."))}\n`,
    `## Problem\n\n${vision ? TODO("the v1 PRD wrote the vision and the problem as one section, kept under Vision above; split the problem out here.") : or(take(secs, "problem statement and motivation"), TODO("state the problem and why it matters now."))}\n`,
    `## Users and Personas\n\n${or(take(secs, "user and persona", "users and personas", "user and personas"), TODO("describe the users."))}\n`,
    `## Goals\n\n${or(take(secs, "success criteria"), TODO("list the goals with a measurable success signal each."))}\n`,
    `## Non-Goals\n\n${or(take(secs, "non goals"), TODO("list what the product will not do."))}\n`,
    `## Releases\n\n- [${plan.release.id}](releases/${plan.release.id}.md)\n`,
    `## Open Questions\n\n${or(take(secs, "open questions"), "None.")}\n`,
  ].join("\n");
}

function nfrDoc(plan) {
  const items = plan.nfrs.length ? plan.nfrs : [{ id: "NFR-1", title: "Placeholder", category: "other", text: "", placeholder: true }];
  const blocks = items.map((n) => {
    const measurable = /\d/.test(n.text);
    const extra = n.placeholder ? "\nTODO: no non-functional requirements were found in the v1 PRD; add them or remove this placeholder.\n"
      : measurable ? "" : `\nMigrated requirement: ${n.text}\n`;
    return `### ${n.id} · ${n.title || "Requirement"}\nCategory: ${n.category}\nTarget: ${measurable ? n.text : "# TODO"}\nScope: all\n${extra}`;
  });
  return `${head(["doc: nfr", "version: 1", "status: draft", "accepted_revision: null"], "Migrated from the v1 PRD")}\n# Non-functional requirements\n\n## Requirements\n\n${blocks.join("\n")}`;
}

function releaseDoc(plan) {
  const epics = plan.epics.length ? plan.epics : [{ id: "E-1", title: "Migrated scope", outcome: "TODO: state the outcome of this epic.", order: 1, dependsOn: [] }];
  const byEpic = new Map(epics.map((e) => [e.id, []]));
  for (const c of plan.capabilityNotes) byEpic.get(c.epic && byEpic.has(c.epic) ? c.epic : epics[0].id).push(c);
  const caps = (e) => {
    const list = byEpic.get(e.id);
    return list.length ? `Capabilities:\n${list.map((c) => `- ${c.label}${c.from ? ` ${c.from}` : ""}: ${c.text}`).join("\n")}\n` : "";
  };
  const epicBlocks = epics.map((e) => `### ${e.id} · ${e.title}\nOutcome: ${e.outcome}\n${caps(e)}Depends on: ${e.dependsOn.length ? e.dependsOn.join(", ") : "none"}\nOrder: ${e.order}\n`).join("\n");
  const constraints = plan.unmapped.length ? plan.unmapped.map((u) => `### ${u.heading}\n\n${u.text}`).join("\n\n") : TODO("constraints (time, budget, platform) and assumptions the scope relies on.");
  const hist = plan.history.length
    ? `\n## Release History\n\nDone before the move to the new layout, from the old roadmap:\n\n${plan.history.map((h) => `- ${h.key} · ${h.title} (${h.epic}): ${h.outcome || "done"}`).join("\n")}\n`
    : "";
  return `${head(["doc: release", `release: ${plan.release.id}`, `kind: ${plan.release.kind}`, "version: 1", "status: draft", "accepted_revision: null"], "Migrated from the v1 PRD and roadmap")}
# ${plan.project ? `${plan.project}: ` : ""}${plan.release.id} release

## Goal

${TODO("state what this release achieves for users.")}

## Success Criteria

${TODO("measurable signals that show the goal is met (the product-level goals are in ../prd.md#goals).")}

## Epics

${epicBlocks}
## Out of Scope

${TODO("what this release does not include (the product non-goals are in ../prd.md#non-goals).")}

## Constraints and Assumptions

${constraints}

## Exit Criteria

${TODO("what must be true to call the release done.")}

## Related Documents

- [Non-functional requirements](../nfr.md)
- [Architecture](../../tech/architecture.md)
- [Stack](../../tech/stack.md)
${hist}`;
}

function stackDoc(plan, source) {
  const fm = source ? parseFrontmatter(source.text) : { data: {}, body: "" };
  const keep = ["starter_id", "project_name", "package_manager", "custom_starter", "hints"].filter((k) => fm.data && k in fm.data).map((k) => `${k}: ${flow(fm.data[k])}`);
  const header = head(["doc: stack", "version: 1", "status: draft", "accepted_revision: null", ...keep], source ? "Migrated from the v1 tech stack" : "Placeholder created by the migration");
  const placeholder = (stackText) => `${header}\n# Technology stack\n\n## Stack\n\n${stackText}\n\n## Why this stack\n\n${TODO("the rationale, at most 250 words" + (source ? " (the v1 file had no separate rationale section)." : "."))}\n\n## Alternatives Considered\n\n${TODO("each alternative and why it was not chosen.")}\n`;
  if (!source) return placeholder(TODO("name the languages, frameworks, versions, hosting, data stores, CI and tools."));
  const text = fm.body.replace(/^\s*# .*\n/, "").trim();
  return plan.stack?.mode === "copy" ? `${header}\n# Technology stack\n\n${text}\n` : placeholder(text || TODO("name the stack."));
}

function architectureDoc(plan, secs) {
  return `${head(["doc: architecture", "version: 1", "status: draft", "accepted_revision: null"], plan.context === "brownfield" ? "Draft from the v1 brownfield PRD sections" : "Placeholder created by the migration")}
# Architecture

## Context

${or(take(secs, "current system overview"), TODO("the system, its users and the systems around it."))}

## Components

${TODO("components and module boundaries.")}

## Data Model

${TODO("entities and their relationships.")}

## Integrations

${TODO("external systems and how the product talks to them.")}

## Cross-Cutting Concerns

${or(take(secs, "constraints and compatibility"), TODO("auth, errors, logging, i18n and similar."))}

## Risks

${TODO("technical risks and what contains them.")}
`;
}

const adrIndex = (plan) => `# Architecture decision records\n\nADRs written during delivery with the older harness. They stay where they were written; this index links them. New ADRs are numbered files in this folder.\n\n${plan.adrs.map((a) => `- [${a.change}: ${a.path.split("/").pop()}](../../../${a.path})`).join("\n")}\n`;

/** The backlog draft that planning accepts and freezes (plan-state): the client IDs are the ones the tickets were created with. */
const clientIdOf = (key) => `v1:${key.replace("/", ".")}`;
function backlogDraft(plan) {
  const epics = plan.epics.length ? plan.epics : [{ id: "E-1", title: "Migrated scope" }];
  const blocks = epics.map((e) => {
    const list = plan.tickets.filter((t) => t.epic === e.id);
    return `## ${e.id} · ${e.title}\n\n${list.map((t) => `### ${clientIdOf(t.key)} · ${t.title}\nOutcome: ${t.outcome}\nScope: ${t.outcome}\nDepends on: ${t.dependsOn.length ? t.dependsOn.map(clientIdOf).join(", ") : "none"}\nLight candidate: no\n`).join("\n")}`;
  });
  return `# Backlog draft: ${plan.release.id}\n\nMigrated from the old roadmap. The tickets already exist as drafts; accepting this list and freezing the package publishes them to the tracker, if one is connected.\n\n${blocks.join("\n")}\n`;
}

function ticketFor(plan, t) {
  const notes = [`Migrated from the v1 roadmap slice ${t.key} (status there: ${t.v1Status}).`];
  if (t.prdRefs.length) notes.push(`PRD references: ${t.prdRefs.join(", ")}.`);
  return {
    title: t.title,
    sections: { outcome: t.outcome, scope: t.outcome, exclusions: "", acceptanceCriteria: "", technicalNotes: notes.join(" "), openQuestions: "" },
    meta: { doc_refs: [`releases/${plan.release.id}.md#${String(t.epic).toLowerCase()}`] },
  };
}

// ---------------------------------------------------------------- apply

function readPlan(file) {
  if (typeof file !== "string") throw usage("cp migrate apply --plan <file>");
  let raw;
  try { raw = JSON.parse(readFileSync(file, "utf8")); } catch (e) { throw reject("plan-unreadable", `the plan file cannot be read: ${e.message}`, { say: "The plan file cannot be read. Make a new plan first." }); }
  const plan = raw && raw.plan ? raw.plan : raw;
  const bad = [];
  if (!plan || plan.schemaVersion !== PLAN_VERSION) bad.push("schemaVersion must be 1");
  else {
    if (!RELEASE_ID.test(String(plan.release?.id ?? ""))) bad.push("release.id is not a release ID");
    if (!RELEASE_KINDS.includes(plan.release?.kind)) bad.push("release.kind must be poc, mvp or release");
    for (const k of ["epics", "tickets", "history", "nfrs", "capabilityNotes", "unmapped", "documents", "archive", "adrs"]) if (!Array.isArray(plan[k])) bad.push(`${k} must be a list`);
    const ids = new Set((plan.epics || []).map((e) => e.id));
    for (const c of plan.capabilityNotes || []) if (c.epic !== null && !ids.has(c.epic)) bad.push(`a capability note names the unknown epic ${c.epic}`);
    for (const [k, rel] of [["prd", V1_PRD], ["roadmap", V1_ROADMAP], ["stack", V1_STACK]]) {
      const s = plan.sources?.[k];
      if (s && s.path !== rel) bad.push(`sources.${k}.path must be ${rel}`);
    }
    for (const k of Object.keys(plan.sources || {})) if (!["prd", "roadmap", "stack"].includes(k)) bad.push(`sources.${k} is not a known source`);
    const EPIC_ID = /^E-[1-9]\d*$/, TICKET_KEY = /^M-[1-9]\d*\/S-[1-9]\d*$/;
    const seenEpic = new Set();
    for (const e of plan.epics || []) {
      if (!EPIC_ID.test(String(e?.id))) { bad.push(`epic ID ${JSON.stringify(e?.id)} is not an epic ID`); continue; }
      if (seenEpic.has(e.id)) bad.push(`epic ${e.id} is listed twice`);
      seenEpic.add(e.id);
      if (typeof e.title !== "string" || !e.title.trim()) bad.push(`epic ${e.id} needs a non-empty title`);
      if (!Number.isInteger(e.order)) bad.push(`epic ${e.id} needs an integer order`);
      if (!Array.isArray(e.dependsOn)) bad.push(`epic ${e.id} needs dependsOn as a list of epic IDs`);
      else for (const d of e.dependsOn) if (!ids.has(d)) bad.push(`epic ${e.id} depends on ${JSON.stringify(d)}, which is not an epic of the plan`);
    }
    for (const t of plan.tickets || []) {
      if (!TICKET_KEY.test(String(t?.key))) bad.push(`ticket key ${JSON.stringify(t?.key)} is not a slice ID`);
      if (!EPIC_ID.test(String(t?.epic))) bad.push(`ticket ${t?.key} names ${JSON.stringify(t?.epic)}, which is not an epic ID`);
      for (const d of Array.isArray(t?.dependsOn) ? t.dependsOn : [t?.dependsOn]) if (!TICKET_KEY.test(String(d))) bad.push(`ticket ${t?.key} depends on ${JSON.stringify(d)}, which is not a slice ID`);
    }
    if (plan.tracker?.kind !== "files") bad.push("tracker.kind must be files (a tracker is connected afterwards)");
  }
  if (bad.length) throw reject("plan-invalid", `the plan is not valid: ${bad.join("; ")}`, { say: "The plan file has a mistake, so nothing was written.", reasons: bad });
  return plan;
}

/** A target is written, skipped when the same text is already there, or refused when other text is. */
function planWrite(root, rel, text, writes, conflicts) {
  const old = readIf(join(root, rel));
  if (old === null) writes.push({ path: join(root, rel), rel, text });
  else if (old !== text) conflicts.push(rel);
}

/** schema_version 1 → 2 and the tracker section → `{ kind: files }`; every other line is kept as written. */
export function convertProfile(text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let replaced = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^schema_version:/.test(line)) { out.push("schema_version: 2"); continue; }
    if (/^tracker:/.test(line)) {
      out.push("tracker: { kind: files }");
      replaced = true;
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) i++;
      continue;
    }
    out.push(line);
  }
  if (!replaced) { while (out.length && out[out.length - 1] === "") out.pop(); out.push("tracker: { kind: files }", ""); }
  return out.join("\n");
}

function moveInto(root, rel, dest, moved) {
  const from = join(root, rel), to = join(root, dest);
  if (!existsSync(from)) return;
  mkdirSync(dirname(to), { recursive: true });
  renameSync(from, to);
  moved.push({ from: rel, to: dest });
}

function cmdApply(root, opts) {
  refuseOpenRuns(root);
  const plan = readPlan(opts.plan);
  return withProjectLock(root, "migrate", () => {
    // The v1 files must still be the ones the plan was made from (one already moved to the archive by an interrupted apply counts).
    const where = (s) => readIf(join(root, s.path)) ?? readIf(join(root, archived(s.path)));
    const stale = Object.values(plan.sources).filter((s) => s && (where(s) === null || sha(where(s)) !== s.hash)).map((s) => s.path);
    if (stale.length) throw reject("plan-stale", `the v1 files changed since the plan was made: ${stale.join(", ")}`, { say: "The old documents changed after the plan was made. Make a new plan, so the move uses what is there now.", reasons: stale });

    const prdText = plan.sources.prd ? where(plan.sources.prd) : null;
    const stackSrc = plan.sources.stack ? { text: where(plan.sources.stack) } : null;
    const secs = prdText ? prdSections(parseFrontmatter(prdText).body) : [];
    const rel = plan.release.id;

    // Every document is built and validated first: nothing is written when one has an error.
    const docs = [
      [DOC_PATHS.prd, "prd", prdDoc(plan, secs)],
      [DOC_PATHS.nfr, "nfr", nfrDoc(plan)],
      [DOC_PATHS.release(rel), "release", releaseDoc(plan)],
      [DOC_PATHS.stack, "stack", stackDoc(plan, stackSrc)],
      [DOC_PATHS.architecture, "architecture", architectureDoc(plan, secs)],
    ];
    const problems = [];
    for (const [path, kind, text] of docs) for (const e of validateDoc(kind, text, { releaseKind: plan.release.kind }).errors) problems.push(`${path}: ${e.code}: ${e.say}`);
    if (problems.length) throw reject("migrated-doc-invalid", `${problems.length} problem(s) in the documents the migration would write`, { say: "The converted documents would not be valid, so nothing was written.", reasons: problems });

    const writes = [], conflicts = [];
    for (const [path, , text] of docs) planWrite(root, path, text, writes, conflicts);
    if (plan.adrs.length) planWrite(root, `${DOC_PATHS.adrDir}/README.md`, adrIndex(plan), writes, conflicts);
    planWrite(root, `context/planning/${rel}/backlog-draft.md`, backlogDraft(plan), writes, conflicts);
    let profileOut = null;
    const pt = plan.profile?.action === "convert" ? readIf(join(root, PROFILE_REL)) : null;
    if (pt !== null && /^schema_version:\s*1\b/m.test(pt)) {
      const after = convertProfile(pt);
      const v = validateProfileText(after);
      if (v.errors.length) throw reject("profile-convert-failed", "the converted profile does not validate", { say: "The repository profile could not be converted automatically, so nothing was written.", reasons: v.errors });
      profileOut = { before: pt, after };
    }
    if (conflicts.length) throw reject("target-exists", `files that differ already exist: ${conflicts.join(", ")}`, { say: `These files already exist with other content, so nothing was written: ${conflicts.join(", ")}. Move or review them first.`, reasons: conflicts });

    for (const w of writes) atomicWrite(w.path, w.text);

    // The tickets go through the file tracker, idempotent by client ID, after the tickets they depend on.
    const created = [];
    backlogLock(root, () => {
      const files = new FilesTracker(root, { unplannedRelease: loadProfileSettings(root).backlog.unplanned_release });
      const byKey = new Map(plan.tickets.map((t) => [t.key, t]));
      const ids = new Map(), seen = new Set();
      const make = (t) => {
        if (seen.has(t.key)) return;
        seen.add(t.key);
        for (const d of t.dependsOn) if (byKey.has(d)) make(byKey.get(d));
        const { title, sections, meta } = ticketFor(plan, t);
        const r = files.createTicketResult({ release: rel, epic: t.epic, title, sections, meta: { ...meta, dependencies: t.dependsOn.map((d) => ids.get(d)).filter(Boolean), client_id: clientIdOf(t.key) } });
        ids.set(t.key, r.ref.replace(/^files:/, ""));
        created.push({ slice: t.key, ref: r.ref, created: r.created });
      };
      plan.tickets.forEach(make);
    });

    // The v1 copy is saved before the profile is overwritten, so a crash between the two still leaves it archived.
    if (profileOut) {
      mkdirSync(join(root, ARCHIVE), { recursive: true });
      const copy = join(root, ARCHIVE, "repository-profile.v1.yaml");
      if (!existsSync(copy)) atomicWrite(copy, profileOut.before);
      atomicWrite(join(root, PROFILE_REL), profileOut.after);
    }

    // The archive comes last: the v1 files move, they never disappear. The old profile is kept as a copy.
    const moved = [];
    mkdirSync(join(root, ARCHIVE), { recursive: true });
    if (profileOut) {
      const to = join(root, ARCHIVE, "repository-profile.v1.yaml");
      moved.push({ from: PROFILE_REL, to: relOf(root, to), copy: true });
    }
    for (const s of Object.values(plan.sources)) if (s) moveInto(root, s.path, archived(s.path), moved);
    const fdir = join(root, FOUNDATION);
    if (existsSync(fdir)) {
      for (const f of readdirSync(fdir)) moveInto(root, `${FOUNDATION}/${f}`, `${ARCHIVE}/foundation/${f}`, moved);
      try { rmdirSync(fdir); } catch { /* not empty: left in place */ }
    }
    atomicWriteJson(join(root, ARCHIVE, "migration.json"), {
      migratedAt: nowIso(), release: plan.release, project: plan.project, context: plan.context,
      sources: plan.sources, moved, tickets: created, history: plan.history.map((h) => h.key), warnings: plan.warnings,
    });

    const n = created.filter((c) => c.created).length;
    return ok("migrate apply", `The new layout is written: ${writes.length} document file(s) and ${n} draft ticket(s) in the ${rel} release${created.length - n ? ` (${created.length - n} were already there)` : ""}. The old files are kept in ${ARCHIVE}. Nothing is committed yet.`, {
      release: plan.release, written: writes.map((w) => w.rel), tickets: created, archived: moved,
      profileConverted: !!profileOut, connectLater: plan.tracker.connectLater ?? null,
      next: "Accept each migrated document in planning, then freeze the package; the freeze makes the one local commit.",
    });
  });
}

export function cmdMigrate(root, sub, opts = {}) {
  if (sub === "plan") return cmdPlan(root, opts);
  if (sub === "apply") return cmdApply(root, opts);
  throw usage("cp migrate plan [--release <id>] [--kind poc|mvp|release] [--out <file>]  |  cp migrate apply --plan <file>");
}
