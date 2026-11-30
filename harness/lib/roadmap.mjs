// Roadmap parsing and validation. The format is fixed by skills/cp-roadmap/references/roadmap-format.md:
//
//   frontmatter: project, version, status (draft), created, prd_revision (sha256 of the PRD it was built from), history[]
//   ## M-<n>: <milestone title>            milestone: an outcome, with a stable ID
//   Outcome: <one sentence>                the milestone's observable outcome
//   ### M-<n>/S-<m>: <slice title>         slice: independently deliverable vertical slice, with a stable ID
//   - Status: planned | in-progress | done      runner-owned; a skill writes `planned` for a new slice and never changes it
//   - Outcome: <what a user can do or see>
//   - Dependencies: none | blocks M-1/S-1, relates M-1/S-2     (to-tickets edges: `blocks` gates the slice, `relates` does not)
//
// Markdown never drives a transition except through this fixed format (D-6), as with the plan and review formats.
import { parseFrontmatter } from "./markdown.mjs";
import { revisionHash } from "./util.mjs";

export const SLICE_STATUSES = ["planned", "in-progress", "done"];
/** Forward order of the slice statuses. The runner only ever moves a slice to a higher rank. */
export const statusRank = (s) => SLICE_STATUSES.indexOf(s);
export const MILESTONE_ID = /^M-[1-9]\d*$/;
export const SLICE_ID = /^M-([1-9]\d*)\/S-([1-9]\d*)$/;
const SHA = /^sha256:[0-9a-f]{64}$/;
const MS_HEAD = /^## (M-[1-9]\d*): (\S.*?)\s*$/;
const SL_HEAD = /^### (M-[1-9]\d*\/S-[1-9]\d*): (\S.*?)\s*$/;
const FIELD = /^- (Status|Outcome|Dependencies): ?(.*?)\s*$/;
const KNOWN_FIELDS = ["Status", "Outcome", "Dependencies"];

/** Parse a roadmap. Never throws: structural problems are returned in `errors`. */
export function parseRoadmap(text) {
  const fm = parseFrontmatter(text);
  const errors = [];
  if (fm.error) errors.push(`frontmatter: ${fm.error}`);
  const milestones = [];
  const slices = new Map();
  let ms = null, sl = null, fence = false;
  const lines = fm.body.split("\n");
  lines.forEach((line, i) => {
    if (/^```/.test(line)) { fence = !fence; return; }
    if (fence) return;
    const lineNo = i + 1;
    const mh = line.match(MS_HEAD);
    if (mh) {
      if (milestones.some((m) => m.id === mh[1])) errors.push(`milestone ${mh[1]} is listed twice`);
      ms = { id: mh[1], title: mh[2], outcome: null, slices: [], line: lineNo };
      sl = null;
      milestones.push(ms);
      return;
    }
    // The parser, the status mask and the status edit must agree on where a slice ends, so a heading other than `##` or `###` is refused
    // inside a milestone or slice (an `#`, `####` or deeper heading would end it for one scanner and not for another).
    if ((ms || sl) && /^(#|#{4,6}) /.test(line)) { errors.push(`line ${lineNo}: a "${line.split(" ")[0]}" heading inside a milestone or slice is not allowed; use "##" for milestones and "###" for slices`); return; }
    if (/^## /.test(line)) { ms = null; sl = null; return; } // any other section (notes, open questions) ends the milestone
    const sh = line.match(SL_HEAD);
    if (sh) {
      if (!ms) { errors.push(`slice ${sh[1]} is not under a milestone heading`); sl = null; return; }
      if (sh[1].split("/")[0] !== ms.id) errors.push(`slice ${sh[1]} is under milestone ${ms.id}; its ID must start with ${ms.id}/`);
      if (slices.has(sh[1])) errors.push(`slice ${sh[1]} is listed twice`);
      sl = { id: sh[1], milestone: ms.id, title: sh[2], status: null, outcome: null, dependencies: null, depsRaw: null, line: lineNo, errors: [] };
      ms.slices.push(sl);
      if (!slices.has(sh[1])) slices.set(sh[1], sl);
      return;
    }
    if (/^### /.test(line)) { sl = null; return; }
    if (sl) {
      const f = line.match(FIELD);
      if (f) {
        const key = f[1];
        if (key === "Status") { if (sl.status !== null) sl.errors.push("Status is listed twice"); sl.status = f[2]; }
        if (key === "Outcome") { if (sl.outcome !== null) sl.errors.push("Outcome is listed twice"); sl.outcome = f[2]; }
        if (key === "Dependencies") { if (sl.depsRaw !== null) sl.errors.push("Dependencies is listed twice"); sl.depsRaw = f[2]; }
      }
    } else if (ms) {
      const o = line.match(/^Outcome: ?(.*?)\s*$/);
      if (o) { if (ms.outcome !== null) errors.push(`milestone ${ms.id}: Outcome is listed twice`); ms.outcome = o[1]; }
    }
  });
  for (const m of milestones) {
    for (const s of m.slices) {
      const depErr = [];
      s.dependencies = parseDependencies(s.depsRaw, depErr);
      s.errors.push(...depErr);
    }
  }
  return { frontmatter: fm.data, body: fm.body, milestones, slices, errors };
}

/** `none` or a comma-separated list of `blocks <ref>` / `relates <ref>`. */
function parseDependencies(raw, errs) {
  if (raw === null) return null;
  const t = raw.trim();
  if (t.toLowerCase() === "none") return [];
  const out = [];
  for (const part of t.split(",").map((x) => x.trim()).filter(Boolean)) {
    const m = part.match(/^(blocks|relates)\s+(M-[1-9]\d*\/S-[1-9]\d*)$/);
    if (!m) { errs.push(`dependency "${part.slice(0, 40)}" must be "blocks M-<n>/S-<m>" or "relates M-<n>/S-<m>"`); continue; }
    if (out.some((d) => d.ref === m[2])) errs.push(`dependency ${m[2]} is listed twice`);
    else out.push({ ref: m[2], kind: m[1] });
  }
  if (!out.length && !errs.length) errs.push('Dependencies must be "none" or a list such as "blocks M-1/S-1, relates M-1/S-2"');
  return out;
}

/** The slice with this ID, if `milestone` is its milestone. */
export function resolveSlice(parsed, milestone, slice) {
  if (!parsed) return null;
  const s = parsed.slices.get(slice);
  return s && s.milestone === milestone && MILESTONE_ID.test(milestone) ? s : null;
}

export const LEGACY_MESSAGE = "legacy format: this roadmap is not in cp-roadmap format (no \"## M-<n>: <title>\" milestone headings, or `S-nn` IDs and table rows outside the milestones), so a skill cannot revise it and keep its IDs and statuses; a human converts it by hand (cp-roadmap references/roadmap-format.md)";
/** A non-empty roadmap with no cp-format milestone heading at all. */
export function isLegacyRoadmap(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  const p = parseRoadmap(text);
  if (p.milestones.length === 0) return true;
  // A table row or bare `S-nn` ID before the first milestone still signals a legacy roadmap (docs/contracts.md §4.6).
  // After it they are content (an Outcome that says "replaces S-3", a table inside a milestone) and the roadmap is cp format.
  let fence = false;
  for (const line of p.body.split("\n")) {
    if (/^```/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    if (/^## M-[1-9]\d*: /.test(line)) break;
    if (/^\s*\|.*\|\s*$/.test(line) || /(^|[^\/\w-])S-\d+\b/.test(line)) return true;
  }
  return false;
}

/** A snapshot of a roadmap on disk, kept in the attempt so the gate can check versions, IDs and statuses against it. */
export function roadmapSnapshot(text) {
  const sha = revisionHash(text);
  const p = parseRoadmap(text);
  const f = p.frontmatter || {};
  const structural = [...p.errors];
  // A roadmap without a cp milestone heading uses the legacy path (docs/contracts.md §4.6). It is never revised by a
  // skill and never rewritten: the snapshot is malformed with a first error that says so, so every gate that compares against it refuses.
  const legacy = isLegacyRoadmap(text);
  if (legacy) structural.unshift(LEGACY_MESSAGE);
  if (!Number.isInteger(f.version)) structural.push("frontmatter version is not an integer");
  const statuses = {};
  for (const s of p.slices.values()) statuses[s.id] = s.status;
  return {
    sha256: sha, version: Number.isInteger(f.version) ? f.version : null, status: f.status ?? null,
    ids: [...p.slices.keys()], milestoneIds: p.milestones.map((m) => m.id), statuses,
    historyVersions: Array.isArray(f.history) ? f.history.map((e) => e?.version).filter(Number.isInteger) : [],
    malformed: structural.length > 0, errors: structural.slice(0, 5), ...(legacy ? { legacy: true } : {}),
  };
}

/** Is there a cycle among the `blocks` edges? Returns one cycle as a list of IDs (first = last), or null. */
export function blocksCycle(parsed) {
  const edges = new Map();
  for (const s of parsed.slices.values()) edges.set(s.id, (s.dependencies || []).filter((d) => d.kind === "blocks").map((d) => d.ref));
  const color = new Map(), stack = [];
  let found = null;
  const visit = (id) => {
    color.set(id, 1);
    stack.push(id);
    for (const to of edges.get(id) || []) {
      if (!edges.has(to)) continue;
      if (color.get(to) === 1) { found = [...stack.slice(stack.indexOf(to)), to]; return true; }
      if (!color.has(to) && visit(to)) return true;
    }
    stack.pop();
    color.set(id, 2);
    return false;
  };
  for (const id of edges.keys()) if (!color.has(id) && visit(id)) break;
  return found;
}

/**
 * The roadmap gate (D3). ctx: { prdHash, before: roadmapSnapshot | null, currentSha, foundationFiles }.
 * Structure, IDs that never disappear, dependencies that resolve and do not cycle, statuses the skill must not touch,
 * the PRD link, and the version and history rules (like cp-prd's).
 */
export function validateRoadmapText(text, ctx) {
  const errors = [];
  const p = parseRoadmap(text);
  errors.push(...p.errors);
  const f = p.frontmatter;
  if (!f) return { errors: errors.length ? errors : ["frontmatter is missing"], parsed: p, frontmatter: null };
  for (const k of ["project", "version", "status", "created", "prd_revision", "history"]) if (!(k in f)) errors.push(`frontmatter is missing ${k}`);
  if (!Number.isInteger(f.version) || f.version < 1) errors.push("frontmatter version must be an integer >= 1");
  if (f.status !== "draft") errors.push(`frontmatter status must be draft (it is "${f.status ?? "missing"}"): cp-roadmap never sets reviewed or locked; approval is the recorded requirements approval`);
  if (typeof f.prd_revision !== "string" || !SHA.test(f.prd_revision)) errors.push("frontmatter prd_revision must be a sha256:<64 hex> PRD revision");
  else if (ctx.prdHash && f.prd_revision !== ctx.prdHash) errors.push(`frontmatter prd_revision must be the run's pinned PRD revision ${ctx.prdHash}: a roadmap links the PRD it was built from`);
  // History: the revision log, like the PRD's.
  const h = f.history;
  if (!Array.isArray(h) || h.length === 0) errors.push("frontmatter history must list the revision log (at least the entry for this version)");
  else {
    let prev = 0;
    for (const e of h) {
      if (!e || typeof e !== "object") { errors.push("history entries must be maps {version, date, change, summary, prd_revision}"); continue; }
      if (!Number.isInteger(e.version)) errors.push("history entry without an integer version");
      else if (e.version <= prev) errors.push(`history versions must increase (${e.version} after ${prev})`);
      else prev = e.version;
      for (const k of ["date", "change", "summary"]) if (typeof e[k] !== "string" || !e[k].trim()) errors.push(`history entry ${e.version}: ${k} must be a non-empty string`);
      if (typeof e.summary === "string" && (/\n/.test(e.summary) || e.summary.length > 300)) errors.push(`history entry ${e.version}: summary must be one line of at most 300 characters`);
      if (typeof e.prd_revision !== "string" || !SHA.test(e.prd_revision)) errors.push(`history entry ${e.version}: prd_revision must be a sha256:<64 hex> PRD revision`);
    }
    if (Number.isInteger(f.version) && h[h.length - 1]?.version !== f.version) errors.push(`the last history entry must be version ${f.version}`);
    for (const v of ctx.before?.historyVersions || []) if (!h.some((e) => e && e.version === v)) errors.push(`history entry for version ${v} was removed; the log only grows`);
  }
  // Version: a changed file is the next revision, an unchanged one is not a revision.
  const b = ctx.before;
  const changed = !b || b.sha256 !== ctx.currentSha;
  if (b && Number.isInteger(b.version) && Number.isInteger(f.version)) {
    if (changed && f.version !== b.version + 1) errors.push(`a changed roadmap is the next revision: it was version ${b.version}, so this must be ${b.version + 1} with a history entry`);
    if (!changed && f.version !== b.version) errors.push("the roadmap is unchanged, so its version must not change");
  } else if (!b && Number.isInteger(f.version) && f.version !== 1) errors.push("a first roadmap is version 1");
  // Structure.
  if (!p.milestones.length) errors.push("the roadmap has no milestone: add a \"## M-1: <outcome title>\" section");
  for (const m of p.milestones) {
    if (!m.outcome || !m.outcome.trim()) errors.push(`milestone ${m.id} has no "Outcome: <one sentence>" line`);
    if (!m.slices.length) errors.push(`milestone ${m.id} has no slice`);
  }
  for (const s of p.slices.values()) {
    for (const e of s.errors) errors.push(`slice ${s.id}: ${e}`);
    if (s.status === null) errors.push(`slice ${s.id} has no "- Status:" line`);
    else if (!SLICE_STATUSES.includes(s.status)) errors.push(`slice ${s.id}: Status must be one of ${SLICE_STATUSES.join(" | ")} (it is "${s.status.slice(0, 20)}")`);
    if (s.outcome === null || !s.outcome.trim()) errors.push(`slice ${s.id} has no "- Outcome:" line`);
    if (s.dependencies === null) errors.push(`slice ${s.id} has no "- Dependencies:" line (use "none" when there is nothing)`);
    for (const d of s.dependencies || []) {
      if (d.ref === s.id) errors.push(`slice ${s.id} depends on itself`);
      else if (!p.slices.has(d.ref)) errors.push(`slice ${s.id}: dependency ${d.ref} does not resolve in this roadmap`);
    }
  }
  const cyc = blocksCycle(p);
  if (cyc) errors.push(`the blocks dependencies form a cycle: ${cyc.join(" → ")}`);
  // IDs are stable and statuses are runner-owned.
  if (b?.legacy) {
    // The baseline is not cp format. Whatever the attempt wrote, D3 refuses it; the file stays as the human has it until a human converts it.
    errors.push(`roadmap-invalid: ${LEGACY_MESSAGE}`);
  } else if (b?.malformed) {
    // A malformed baseline is never repaired by a skill: IDs, statuses and versions cannot be checked against it.
    errors.push(`the existing roadmap did not parse (${(b.errors || [])[0] || "unreadable"}), so a revision cannot keep its IDs and statuses; a human repairs the file by hand`);
  } else if (b) {
    for (const id of b.ids) if (!p.slices.has(id)) errors.push(`slice ${id} from the previous revision is missing: IDs are never removed or reused`);
    for (const id of b.milestoneIds || []) if (!p.milestones.some((m) => m.id === id)) errors.push(`milestone ${id} from the previous revision is missing: IDs are never removed or reused`);
    for (const s of p.slices.values()) {
      if (id_in(b.ids, s.id)) { if (s.status !== b.statuses[s.id]) errors.push(`slice ${s.id}: Status is "${s.status}" but it was "${b.statuses[s.id]}"; only the runner moves a slice status (forward only)`); }
      else if (s.status !== "planned") errors.push(`slice ${s.id} is new, so its Status must be planned (it is "${s.status}")`);
    }
  } else {
    for (const s of p.slices.values()) if (s.status !== "planned") errors.push(`slice ${s.id}: a skill writes Status planned only (it is "${s.status}"); the runner moves it forward`);
  }
  // A copy of the roadmap (roadmap-v2.md, "old roadmap.md") is refused, as for the PRD.
  for (const n of ctx.foundationFiles || []) if (n !== "roadmap.md" && /(^|[^a-z])roadmap([^a-z]|$)/i.test(n)) errors.push(`context/foundation/${n} is a copy of the roadmap; the roadmap is revised in place`);
  return { errors, parsed: p, frontmatter: f };
}
const id_in = (list, id) => list.includes(id);

/**
 * Move one slice's status forward in the roadmap text. Only that slice's `- Status:` line changes.
 * Returns { text, from, to, changed } and never lowers a status: a target at or below the current rank changes nothing.
 */
export function setSliceStatus(text, sliceId, target) {
  const t = text.replace(/\r\n?/g, "\n");
  const lines = t.split("\n");
  let inSlice = false, fence = false, from = null, idx = -1;
  const fmEnd = t.startsWith("---\n") ? lines.indexOf("---", 1) : -1;
  for (let i = fmEnd + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^```/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    const sh = line.match(SL_HEAD);
    if (sh) { inSlice = sh[1] === sliceId; continue; }
    if (/^#{1,3} /.test(line)) { inSlice = false; continue; }
    if (inSlice) {
      const m = line.match(/^- Status: ?(.*?)\s*$/);
      if (m) { from = m[1]; idx = i; break; }
    }
  }
  if (idx < 0 || !SLICE_STATUSES.includes(from) || !SLICE_STATUSES.includes(target)) return { text: t, from, to: from, changed: false };
  if (statusRank(target) <= statusRank(from)) return { text: t, from, to: from, changed: false };
  lines[idx] = `- Status: ${target}`;
  return { text: lines.join("\n"), from, to: target, changed: true };
}

/** The blocking dependencies of a slice, each with the status the roadmap gives the slice it names. */
export function sliceDependencies(parsed, sliceId) {
  const s = parsed?.slices.get(sliceId);
  if (!s) return [];
  return (s.dependencies || []).map((d) => ({ ref: d.ref, kind: d.kind, status: parsed.slices.get(d.ref)?.status ?? null }));
}

/** The roadmap text with the Status value of each parsed slice masked (and nothing else): the content a runner status move cannot change. */
export function maskSliceStatuses(text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const fmEnd = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  let inSlice = false, done = false, fence = false;
  for (let i = fmEnd + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^```/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    if (SL_HEAD.test(line)) { inSlice = true; done = false; continue; }
    if (/^#{1,3} /.test(line)) { inSlice = false; continue; }
    if (inSlice && !done && /^- Status: ?/.test(line)) { lines[i] = "- Status: *"; done = true; }
  }
  return lines.join("\n");
}

/** A digest of a roadmap that ignores slice Status values (runner-owned bookkeeping). Two texts with the same digest differ only in slice statuses. */
export function roadmapDigest(text) {
  return revisionHash(maskSliceStatuses(text));
}

/** The slices whose status differs between two roadmap texts: [{id, from, to}]. */
export function movedStatuses(fromText, toText) {
  const a = parseRoadmap(fromText), b = parseRoadmap(toText);
  const out = [];
  for (const [id, s] of a.slices) { const c = b.slices.get(id); if (c && c.status !== s.status) out.push({ id, from: s.status, to: c.status }); }
  return out;
}

/** Does `current` differ from the `frozen` roadmap in more than forward status moves? True when content changed, a slice vanished, or a status went backward. */
export function roadmapChangedBeyondStatus(frozenText, currentText) {
  if (roadmapDigest(frozenText) !== roadmapDigest(currentText)) return true;
  const a = parseRoadmap(frozenText), b = parseRoadmap(currentText);
  for (const [id, s] of a.slices) {
    const c = b.slices.get(id);
    if (!c || statusRank(c.status) < statusRank(s.status)) return true;
  }
  return false;
}
