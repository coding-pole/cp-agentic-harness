// Ticket v2 model (contracts-v2 §4.6, §4.7): parse, render, canonical form, content hash, readiness check, diff.
// Pure functions over text and plain objects. Tracker and file access arrive through `ctx`.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter } from "./markdown.mjs";
import { parseYaml } from "./yaml.mjs";
import { sha256Hex } from "./util.mjs";
import { DOC_PATHS, parseRelease, resolveDocRef } from "./docs.mjs";

export const SECTION_KEYS = ["outcome", "scope", "exclusions", "acceptanceCriteria", "technicalNotes", "openQuestions"];
export const SECTION_TITLES = {
  outcome: "Outcome", scope: "Scope", exclusions: "Exclusions", acceptanceCriteria: "Acceptance Criteria",
  technicalNotes: "Technical Notes", openQuestions: "Open Questions",
};
const TITLE_TO_KEY = Object.fromEntries(Object.entries(SECTION_TITLES).map(([k, t]) => [t.toLowerCase(), k]));
export const VERIFY_KINDS = ["test", "ui-qa", "manual"];
export const STATUSES = ["draft", "ready", "in-progress", "in-review", "done", "cancelled"];
const META_KEYS = ["epic", "dependencies", "doc_refs", "design_refs", "light_candidate"];

const stripComments = (s) => s.replace(/<!--[\s\S]*?-->/g, "");
/** Trim every line (both ends), collapse blank-line runs, trim the ends, LF only. */
export function normText(s) {
  const lines = stripComments(String(s ?? "")).replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim());
  const out = [];
  for (const l of lines) { if (l === "" && (out.length === 0 || out[out.length - 1] === "")) continue; out.push(l); }
  while (out.length && out[out.length - 1] === "") out.pop();
  return out.join("\n");
}

const arr = (v) => (Array.isArray(v) ? v.map(String) : []);
export function normMeta(m = {}) {
  return {
    epic: m.epic == null || m.epic === "" ? null : String(m.epic),
    dependencies: arr(m.dependencies), doc_refs: arr(m.doc_refs), design_refs: arr(m.design_refs),
    light_candidate: m.light_candidate === true,
  };
}

/** Split markdown (no frontmatter) into the title and the six known sections; also the cp-meta block. */
function splitBody(body) {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  let title = null, cur = null, fence = null;
  const secs = {}, extra = [];
  let meta = null, metaError = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const f = line.match(/^```(\S*)/);
    if (f && fence === null) {
      if (f[1] === "cp-meta") {
        const buf = []; i++;
        while (i < lines.length && !/^```\s*$/.test(lines[i])) buf.push(lines[i++]);
        try { meta = parseYaml(buf.join("\n")) || {}; } catch (e) { metaError = e.message; }
        continue;
      }
      fence = f[1] || "x";
    } else if (/^```\s*$/.test(line) && fence !== null) fence = null;
    if (fence === null) {
      const t = line.match(/^# (.+?)\s*$/);
      if (t && title === null && cur === null) { title = t[1].trim(); continue; }
      const h = line.match(/^## (.+?)\s*$/);
      if (h) {
        const key = TITLE_TO_KEY[h[1].trim().toLowerCase()];
        if (key) { cur = key; secs[key] = []; continue; }
        cur = null; extra.push(h[1].trim()); continue;
      }
    }
    if (cur) secs[cur].push(line);
  }
  const sections = {};
  for (const k of SECTION_KEYS) sections[k] = k in secs ? normText(secs[k].join("\n")) : "";
  return { title, sections, present: Object.keys(secs), extra, meta, metaError };
}

/** Parse one AC line and its continuation lines. */
export function parseAcs(text) {
  const acs = [], bad = [];
  let cur = null;
  for (const raw of String(text || "").split("\n")) {
    if (!raw.trim()) continue;
    const top = !/^\s/.test(raw); // only unindented bullets are ACs; indented lines continue the AC above
    const m = raw.match(/^[-*]\s+(?:\*\*)?(AC-[A-Za-z0-9]+)(?:\*\*)?[\s:.\-–—]*(.*)$/);
    const bullet = top && /^(?:[-*]\s+|#{3,4}\s+)/.test(raw);
    if (m) { cur = { id: m[1], rest: m[2].trim() }; acs.push(cur); }
    else if (bullet) { bad.push(raw.trim()); cur = null; }
    else if (cur) cur.rest += ` ${raw.trim()}`;
  }
  return {
    bad,
    acs: acs.map((a) => {
      const v = a.rest.match(/_?\(verify:\s*([^)]*?)\s*\)_?/i);
      const text = a.rest.replace(/\s*_?\(verify:\s*[^)]*\)_?\s*/i, " ").replace(/\s+/g, " ").trim();
      return { id: a.id, text, verify: v ? v[1].toLowerCase() : null };
    }),
  };
}

/**
 * Parse a ticket from a file (frontmatter present) or from a tracker body (cp-meta block).
 * Returns { id, release, status, cancelled, title, sections, meta, clientId, errors }.
 */
export function parseTicket(text) {
  const t = String(text).replace(/\r\n?/g, "\n");
  const fm = /^---\n/.test(t) ? parseFrontmatter(t) : { data: null, body: t, error: null };
  const b = splitBody(fm.body);
  const errors = [];
  if (fm.error) errors.push(`frontmatter: ${fm.error}`);
  if (b.metaError) errors.push(`cp-meta: ${b.metaError}`);
  if (b.title === null) errors.push("missing title (# Title)");
  const src = { ...(b.meta || {}), ...(fm.data || {}) };
  return {
    id: fm.data?.id ?? null, release: fm.data?.release ?? null, status: fm.data?.status ?? null,
    cancelled: fm.data?.cancelled === true, title: b.title ?? "", sections: b.sections,
    meta: normMeta(src), clientId: b.meta?.client_id ?? null, unknownSections: b.extra, errors,
  };
}

/** Section text for the file or tracker body (no title, no frontmatter). */
export function renderSections(sections = {}) {
  return SECTION_KEYS.map((k) => `## ${SECTION_TITLES[k]}\n\n${normText(sections[k]) || ""}`.trimEnd()).join("\n\n") + "\n";
}

const flow = (v) => JSON.stringify(v);
/**
 * Render a ticket. form "file": frontmatter + title + sections. form "body": title is a tracker field, so the
 * body is the sections plus a cp-meta block (with client_id).
 */
export function renderTicket(t, { form = "file" } = {}) {
  const meta = normMeta(t.meta);
  if (form === "body") {
    const cp = { ...meta, client_id: t.clientId ?? t.meta?.client_id ?? "" };
    const lines = Object.entries(cp).map(([k, v]) => `${k}: ${v === null ? "null" : flow(v)}`);
    return `${renderSections(t.sections)}\n\`\`\`cp-meta\n${lines.join("\n")}\n\`\`\`\n`;
  }
  const fm = [
    `id: ${t.id}`, `release: ${t.release}`, `epic: ${meta.epic ?? "null"}`, `status: ${t.status || "draft"}`,
    `dependencies: ${flow(meta.dependencies)}`, `doc_refs: ${flow(meta.doc_refs)}`, `design_refs: ${flow(meta.design_refs)}`,
    `light_candidate: ${meta.light_candidate}`, ...(t.cancelled ? ["cancelled: true"] : []),
  ];
  return `---\n${fm.join("\n")}\n---\n\n# ${t.title}\n\n${renderSections(t.sections)}`;
}

/**
 * Canonical rendering (the readiness snapshot): title, the six sections in fixed order (a missing optional section
 * renders empty but present), then the sorted meta. Status, id, release and key are excluded.
 */
export function canonical(t) {
  const meta = normMeta(t.meta);
  const sort = (a) => [...a].sort();
  const m = [`epic: ${meta.epic ?? "null"}`, `dependencies: ${flow(sort(meta.dependencies))}`, `doc_refs: ${flow(sort(meta.doc_refs))}`,
    `design_refs: ${flow(sort(meta.design_refs))}`, `light_candidate: ${meta.light_candidate}`];
  const secs = SECTION_KEYS.map((k) => `## ${SECTION_TITLES[k]}\n\n${normText(t.sections?.[k])}`.replace(/\n\n$/, "\n"));
  return `# ${String(t.title ?? "").trim().replace(/\s+/g, " ")}\n\n${secs.join("\n\n")}\n\n\`\`\`cp-meta\n${m.join("\n")}\n\`\`\`\n`;
}

export const contentHash = (t) => `sha256:${sha256Hex(Buffer.from(canonical(t), "utf8"))}`;

/** A readable unified-style line diff (LCS) of two canonical renderings. "" when equal. */
export function diffCanonical(a, b) {
  const x = String(a).split("\n"), y = String(b).split("\n");
  const n = x.length, m = y.length;
  const L = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) { out.push(`  ${x[i]}`); i++; j++; }
    else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) out.push(`+ ${y[j++]}`);
    else out.push(`- ${x[i++]}`);
  }
  if (!out.some((l) => l[0] !== " ")) return "";
  // keep two lines of context around changes
  const keep = out.map((l, k) => l[0] !== " " || out.slice(Math.max(0, k - 2), k + 3).some((c) => c[0] !== " "));
  const res = [];
  out.forEach((l, k) => { if (keep[k]) res.push(l); else if (res[res.length - 1] !== "  ...") res.push("  ..."); });
  return res.join("\n") + "\n";
}

/**
 * Readiness check (architecture §3.3). ctx: { root, ticketExists(key) → bool, previous?: { acs: [{id,text}] } }.
 * Returns { ok, errors: [{ code, say }] }.
 */
export function checkReady(t, ctx = {}) {
  const errors = [];
  const add = (code, say) => errors.push({ code, say });
  if (!String(t.title || "").trim()) add("title-missing", "The ticket has no title.");
  for (const h of t.unknownSections || []) add("section-unknown", `Unknown section "## ${h}": its text is outside the content hash. Use only ${SECTION_KEYS.map((k) => SECTION_TITLES[k]).join(", ")}.`);
  const s = t.sections || {};
  if (!normText(s.outcome)) add("outcome-missing", "The Outcome section is empty.");
  if (!normText(s.scope)) add("scope-missing", "The Scope section is empty.");
  if (!normText(s.exclusions)) add("exclusions-missing", "The Exclusions section is empty.");
  const { acs, bad } = parseAcs(s.acceptanceCriteria);
  if (!acs.length && !bad.length) add("ac-missing", "There are no acceptance criteria.");
  for (const b of bad) add("ac-id-invalid", `Acceptance criterion without a valid AC-n ID: "${b}".`);
  const seen = new Set();
  for (const a of acs) {
    if (!/^AC-[1-9]\d*$/.test(a.id)) add("ac-id-invalid", `"${a.id}" is not a valid acceptance criterion ID (AC-n).`);
    else if (seen.has(a.id)) add("ac-id-duplicate", `${a.id} appears more than once.`);
    seen.add(a.id);
    if (a.verify === null) add("verify-missing", `${a.id} does not say how it is verified (_(verify: test | ui-qa | manual)_).`);
    else if (!VERIFY_KINDS.includes(a.verify)) add("verify-invalid", `${a.id} has an unknown verify kind "${a.verify}".`);
    if (!a.text) add("ac-text-missing", `${a.id} has no text.`);
  }
  if (normText(s.openQuestions).replace(/^[-*]\s+/, "") !== "None.") add("open-questions", "Open Questions must be exactly \"None.\" before the ticket can be ready.");
  const root = ctx.root;
  for (const dep of t.meta?.dependencies || []) {
    let ok = true;
    try { ok = ctx.ticketExists ? ctx.ticketExists(dep) : true; } catch { ok = false; }
    if (!ok) add("dependency-unknown", `Dependency ${dep} does not exist in the backlog.`);
  }
  for (const ref of t.meta?.doc_refs || []) {
    const r = resolveDocRef(ref, root || process.cwd());
    if (!r.ok) add("doc-ref-unresolved", `Document reference ${ref} does not resolve (${r.reason}).`);
  }
  const epic = t.meta?.epic;
  if (epic) {
    const rp = t.release && root ? join(root, DOC_PATHS.release(t.release)) : null;
    const epics = rp && existsSync(rp) ? parseRelease(readFileSync(rp, "utf8")).epics.map((e) => e.id) : null;
    if (!epics) add("epic-unknown", `Epic ${epic} cannot be checked: there is no release document for "${t.release}".`);
    else if (!epics.includes(epic)) add("epic-unknown", `Epic ${epic} is not defined in the ${t.release} release document.`);
  }
  for (const p of ctx.previous?.acs || []) {
    const now = acs.find((a) => a.id === p.id);
    if (now && normText(now.text) !== normText(p.text)) add("ac-renumbered", `${p.id} now has different text than in the ready version. An ID may be retired but never reused for different text.`);
  }
  return { ok: errors.length === 0, errors };
}
