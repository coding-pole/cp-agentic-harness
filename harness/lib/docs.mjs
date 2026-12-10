// Document model v2 (docs/contracts-v2.md §4.3, architecture §2): paths, parser, validators, required set,
// epic parsing and cycle check, revision with status masked, and document references.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter, sections } from "./markdown.mjs";
import { revisionHash } from "./util.mjs";
import { validate as validateSchema } from "./schema.mjs";

export const DOC_KINDS = ["prd", "release", "nfr", "stack", "architecture", "adr"];
const STACK_FIELDS = ["starter_id", "project_name", "package_manager", "custom_starter", "hints", "prd_revision", "release_revision"];
export const RELEASE_KINDS = ["poc", "mvp", "release"];

export const DOC_PATHS = {
  prd: "context/product/prd.md",
  nfr: "context/product/nfr.md",
  stack: "context/tech/stack.md",
  architecture: "context/tech/architecture.md",
  releasesDir: "context/product/releases",
  adrDir: "context/tech/adr",
  release: (rel) => `context/product/releases/${rel}.md`,
};

// Required sections in order. `optional` ones may be absent but, when present, keep their place.
const PRD_SECTIONS = [
  ["Vision", true], ["Problem", true], ["Users and Personas", true], ["Goals", true],
  ["Product Principles", false], ["Non-Goals", true], ["Releases", false], ["Open Questions", false],
];
const SECTIONS = {
  prd: PRD_SECTIONS,
  release: [["Goal", true], ["Success Criteria", true], ["Epics", true], ["Out of Scope", true],
    ["Constraints and Assumptions", false], ["Exit Criteria", true], ["Related Documents", false]],
  nfr: [["Requirements", true]],
  stack: [["Stack", true], ["Why this stack", true], ["Alternatives Considered", true]],
  architecture: [["Context", true], ["Components", true], ["Data Model", true], ["Integrations", true],
    ["Cross-Cutting Concerns", true], ["Conventions", false], ["Risks", true]],
  adr: [["Context", true], ["Options", true], ["Decision", true], ["Consequences", true], ["Status", true]],
};
const POC_PRD = new Set(["Vision", "Problem", "Users and Personas", "Goals", "Non-Goals"]);

const FORBIDDEN_PRD = [
  [/^functional requirements\b/i, "move this to the release document (capabilities per epic) or a ticket"],
  [/^business logic\b/i, "move this to the release document or a ticket"],
  [/^access control\b/i, "move this to architecture.md (cross-cutting concerns) or a ticket"],
  [/^user stories\b/i, "move this to the release document or a ticket"],
];

const err = (code, say, extra = {}) => ({ code, say, ...extra });
const stripComments = (s) => s.replace(/<!--[\s\S]*?-->/g, "");
const norm = (s) => s.trim().replace(/\s+/g, " ").toLowerCase();

// ---------------------------------------------------------------- parse

/** Split text into `### ` sub-sections (fence-aware). */
function subsections(text) {
  const out = [];
  let cur = null, fence = false;
  for (const line of text.split("\n")) {
    if (/^```/.test(line)) fence = !fence;
    const h = !fence && line.match(/^### (.+?)\s*$/);
    if (h) { cur = { title: h[1].trim(), lines: [] }; out.push(cur); } else if (cur) cur.lines.push(line);
  }
  return out.map((s) => ({ title: s.title, text: s.lines.join("\n") }));
}

/** Every heading of any level, outside fences. */
function headings(body) {
  const out = [];
  let fence = false;
  for (const line of body.split("\n")) {
    if (/^```/.test(line)) fence = !fence;
    const h = !fence && line.match(/^(#{1,6}) (.+?)\s*$/);
    if (h) out.push({ level: h[1].length, title: h[2].trim() });
  }
  return out;
}

/** Frontmatter, level-2 sections (in order) and the body. */
export function parseDoc(text) {
  const t = text.replace(/\r\n?/g, "\n");
  const fm = parseFrontmatter(t);
  return {
    frontmatter: fm.data, body: fm.body, error: fm.error,
    sections: sections(fm.body).map((s) => ({ ...s, subsections: subsections(s.text) })),
    lines: t.split("\n").length,
  };
}

const field = (text, name) => {
  const m = text.match(new RegExp(`^\\s*(?:\\*\\*)?${name}:(?:\\*\\*)?[ \\t]*(.*)$`, "mi"));
  return m ? m[1].trim() : null;
};

/** Epics of a release document: `### E-n · <title>` under `## Epics`. */
export function parseRelease(text) {
  const doc = parseDoc(text);
  const epics = [];
  const errors = [];
  const sec = doc.sections.find((s) => /^epics$/i.test(s.title));
  for (const s of sec ? sec.subsections : []) {
    const h = s.title.match(/^(E-[1-9]\d*)\s*(?:[·:\-–—])\s*(.+)$/);
    if (!h) { errors.push(`epic heading "${s.title}" must be "E-n · <title>"`); continue; }
    const caps = [];
    const lines = s.text.split("\n");
    const ci = lines.findIndex((l) => /^\s*(?:\*\*)?Capabilities:/i.test(l));
    if (ci >= 0) {
      const inline = lines[ci].replace(/^\s*(?:\*\*)?Capabilities:(?:\*\*)?/i, "").trim();
      if (inline) caps.push(inline);
      for (const l of lines.slice(ci + 1)) {
        const b = l.match(/^\s*[-*] (.+)$/);
        if (b) caps.push(b[1].trim()); else if (l.trim() !== "") break;
      }
    }
    const dep = field(s.text, "Depends on");
    const order = field(s.text, "Order");
    epics.push({
      id: h[1], title: h[2].trim(), outcome: field(s.text, "Outcome") || "", capabilities: caps,
      dependsOn: dep === null ? null : /^none$/i.test(dep) || dep === "" ? [] : dep.split(/[,\s]+/).filter(Boolean),
      order: order !== null && /^\d+$/.test(order) ? Number(order) : null, orderRaw: order,
    });
  }
  return { frontmatter: doc.frontmatter, epics, errors };
}

/** One cycle among epic dependencies as a list of IDs (first = last), or null. */
export function epicCycle(parsed) {
  const slices = new Map(parsed.epics.map((e) => [e.id, { id: e.id, dependencies: (e.dependsOn || []).map((ref) => ({ kind: "blocks", ref })) }]));
  return blocksCycle({ slices });
}

// ---------------------------------------------------------------- revision

/** Revision of a document with `status` and `accepted_revision` masked out of the frontmatter. */
export function docRevisionOfText(text) {
  const t = text.replace(/\r\n?/g, "\n");
  const m = t.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return revisionHash(t);
  const fm = m[1].split("\n").map((l) => (/^status:/.test(l) ? "status: draft" : /^accepted_revision:/.test(l) ? "accepted_revision: null" : l)).join("\n");
  return revisionHash(`---\n${fm}\n---\n` + t.slice(m[0].length));
}

export function docRevision(path) {
  return docRevisionOfText(readFileSync(path, "utf8"));
}

export function changedSinceAccepted(text) {
  const fm = parseFrontmatter(text).data;
  return !!fm && fm.status === "accepted" && docRevisionOfText(text) !== fm.accepted_revision;
}

// ---------------------------------------------------------------- required set (architecture §2.2)

/**
 * Per document: "required" (missing is an error), "optional", or "reuse" (checked when present).
 * "reuse" documents are validated only when present and are never reported missing: a project that
 * began as a poc may lack an nfr or architecture document.
 */
export function requiredSet(releaseKind) {
  const k = releaseKind;
  const row = (kinds) => kinds[k] ?? "required";
  return {
    prd: "required",
    release: "required",
    nfr: row({ poc: "optional", mvp: "required", release: "reuse" }),
    stack: row({ poc: "required", mvp: "required", release: "reuse" }),
    architecture: row({ poc: "optional", mvp: "required", release: "reuse" }),
  };
}

// ---------------------------------------------------------------- validation

/**
 * ctx: { releaseKind?, previous?: text of the last accepted revision (epic IDs), path?: for ADR numbering }.
 * Returns { errors: [{code, say}], warnings: [{code, say}] }.
 */
export function validateDoc(kind, text, ctx = {}) {
  const errors = [], warnings = [];
  if (!DOC_KINDS.includes(kind)) return { errors: [err("doc-kind-unknown", `unknown document kind "${kind}"`)], warnings };
  const doc = parseDoc(text);
  const fm = doc.frontmatter;
  if (!fm) return { errors: [err("frontmatter-invalid", `frontmatter: ${doc.error}`)], warnings };

  if (fm.doc !== kind) errors.push(err("doc-kind-mismatch", `frontmatter says doc: ${fm.doc}, expected ${kind}`));
  // Shape comes from the schema, so the schema and the enforcement agree. The semantic rules follow.
  for (const m of validateSchema("doc-frontmatter", fm)) {
    if (fm.doc !== kind && m.startsWith("$.doc:")) continue;
    if (fm.release === "<release-id>" && m.startsWith("$.release:")) { // the template placeholder: tolerated as written, flagged
      warnings.push(err("release-placeholder", "replace the <release-id> placeholder in `release:` with the release ID"));
      continue;
    }
    if (fm.status === "accepted" && m.startsWith("$.accepted_revision:")) continue; // reported as accepted-revision-missing
    errors.push(err("frontmatter-invalid", `frontmatter ${m.replace(/^\$\.?/, "")}`));
  }
  if (kind !== "stack") {
    for (const k of STACK_FIELDS) if (k in fm) errors.push(err("frontmatter-invalid", `frontmatter field "${k}" is only valid in a stack document`));
  }
  if (fm.status === "accepted" && !(typeof fm.accepted_revision === "string" && /^sha256:[0-9a-f]{64}$/.test(fm.accepted_revision))) {
    errors.push(err("accepted-revision-missing", "an accepted document needs accepted_revision (sha256:<64 hex>)"));
  }
  if (kind === "release" && !RELEASE_KINDS.includes(fm.kind)) errors.push(err("frontmatter-invalid", "a release document needs kind: poc | mvp | release"));
  if (kind === "adr" && !["proposed", "accepted", "superseded-by"].includes(fm.adr_status)) errors.push(err("frontmatter-invalid", "an ADR needs adr_status: proposed | accepted | superseded-by"));

  // Forbidden PRD headings.
  if (kind === "prd") {
    for (const h of headings(doc.body)) {
      for (const [re, target] of FORBIDDEN_PRD) {
        if (re.test(h.title)) errors.push(err("forbidden-heading", `"${h.title}" does not belong in the PRD: ${target}`));
      }
    }
    if (doc.lines > 200) warnings.push(err("prd-too-long", `the PRD is ${doc.lines} lines; keep it under 200`));
  }

  // Required sections, in order.
  const short = kind === "prd" && (ctx.releaseKind === "poc");
  const spec = SECTIONS[kind].map(([t, req]) => [t, short ? POC_PRD.has(t) : req]);
  const present = doc.sections.map((s) => norm(s.title));
  let last = -1;
  for (const [title, req] of spec) {
    const i = present.indexOf(norm(title));
    if (i < 0) { if (req) errors.push(err("section-missing", `missing required section "## ${title}"`)); continue; }
    if (i < last) errors.push(err("section-order", `"## ${title}" is out of order; the order is ${spec.map(([t]) => t).join(", ")}`));
    last = Math.max(last, i);
  }

  if (fm.status === "accepted") {
    for (const s of doc.sections) {
      const body = stripComments(s.text).trim();
      if (/^(?:#\s*)?TODO\b[^\n]*$/i.test(body)) warnings.push(err("section-todo-only", `section "${s.title}" is only a TODO in an accepted document`));
    }
  }

  if (kind === "release") validateEpics(text, ctx, errors);
  if (kind === "nfr") validateNfrs(doc, errors);
  if (kind === "stack") validateWhy(doc, errors);
  return { errors, warnings };
}

function validateEpics(text, ctx, errors) {
  const parsed = parseRelease(text);
  for (const e of parsed.errors) errors.push(err("epic-heading-invalid", e));
  const seen = new Set();
  for (const e of parsed.epics) {
    if (seen.has(e.id)) errors.push(err("epic-id-duplicate", `epic ${e.id} appears more than once`));
    seen.add(e.id);
  }
  for (const e of parsed.epics) {
    if (!e.outcome) errors.push(err("epic-outcome-missing", `epic ${e.id} has no Outcome`));
    if (e.dependsOn === null) errors.push(err("epic-depends-missing", `epic ${e.id} needs a "Depends on:" line (E-ids or none)`));
    if (e.order === null) errors.push(err("epic-order-invalid", `epic ${e.id} needs "Order:" as an integer${e.orderRaw ? ` (got "${e.orderRaw}")` : ""}`));
    for (const d of e.dependsOn || []) if (!seen.has(d)) errors.push(err("epic-dependency-unknown", `epic ${e.id} depends on unknown ${d}`));
  }
  const cycle = epicCycle({ epics: parsed.epics.filter((e) => e.dependsOn) });
  if (cycle) errors.push(err("epic-cycle", `epic dependency cycle: ${cycle.join(" -> ")}`));
  if (typeof ctx.previous === "string") {
    const before = parseRelease(ctx.previous).epics;
    const byTitle = new Map(parsed.epics.map((e) => [norm(e.title), e.id]));
    for (const b of before) {
      const now = byTitle.get(norm(b.title));
      if (now && now !== b.id) errors.push(err("epic-id-renumbered", `epic "${b.title}" was ${b.id} and is now ${now}; epic IDs are never renumbered`));
    }
  }
}

function validateWhy(doc, errors) {
  const sec = doc.sections.find((s) => norm(s.title) === "why this stack");
  if (!sec) return;
  const body = stripComments(sec.text).trim();
  if (!body) { errors.push(err("why-empty", "\"## Why this stack\" must not be empty")); return; }
  const words = body.split(/\s+/).length;
  if (words > 250) errors.push(err("why-too-long", `"## Why this stack" is ${words} words; keep it to at most 250`));
}

function validateNfrs(doc, errors) {
  const sec = doc.sections.find((s) => /^requirements$/i.test(s.title));
  if (!sec) return;
  const seen = new Set();
  for (const s of sec.subsections) {
    const h = s.title.match(/^(NFR-[1-9]\d*)\s*(?:[·:\-–—])\s*(.+)$/);
    if (!h) { errors.push(err("nfr-heading-invalid", `NFR heading "${s.title}" must be "NFR-n · <title>"`)); continue; }
    if (seen.has(h[1])) errors.push(err("nfr-id-duplicate", `${h[1]} appears more than once`));
    seen.add(h[1]);
    const target = field(s.text, "Target");
    const todo = /#\s*TODO\b/.test(s.text);
    if (!todo && !(target && target.length)) errors.push(err("nfr-target-missing", `${h[1]} has no measurable Target (write the target or "# TODO")`));
  }
}

// ---------------------------------------------------------------- references

export function githubSlug(title, used = new Map()) {
  let s = title.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
  const n = used.get(s) || 0;
  used.set(s, n + 1);
  return n ? `${s}-${n}` : s;
}

/**
 * Resolve `releases/mvp.md#e-2`. The path is tried under context/product/ and then context/.
 * The anchor is a GitHub-style slug, or the leading ID of a heading (`e-2`, `nfr-4`).
 * Returns { ok, path?, anchor?, reason? }.
 */
export function resolveDocRef(ref, root = process.cwd()) {
  if (typeof ref !== "string" || !ref) return { ok: false, reason: "empty reference" };
  const [p, anchor] = ref.split("#");
  if (!p || p.startsWith("/") || p.split("/").includes("..")) return { ok: false, reason: `invalid path "${p}"` };
  const rel = [`context/product/${p}`, `context/${p}`].find((c) => existsSync(join(root, c)));
  if (!rel) return { ok: false, reason: `no document at ${p}` };
  if (!anchor) return { ok: true, path: rel, anchor: null };
  const want = anchor.toLowerCase();
  const used = new Map();
  for (const h of headings(parseDoc(readFileSync(join(root, rel), "utf8")).body)) {
    const slug = githubSlug(h.title, used);
    const id = h.title.match(/^((?:E|NFR)-\d+)\b/);
    if (slug === want || (id && id[1].toLowerCase() === want)) return { ok: true, path: rel, anchor: want };
  }
  return { ok: false, path: rel, reason: `no section "#${anchor}" in ${p}` };
}

export function listAdrs(root) {
  const dir = join(root, DOC_PATHS.adrDir);
  return existsSync(dir) ? readdirSync(dir).filter((f) => /^ADR-\d{4}-.+\.md$/.test(f)).sort() : [];
}

/** `.md` files in the ADR directory that do not match ADR-nnnn-<slug>.md. */
export function strayAdrFiles(root) {
  const dir = join(root, DOC_PATHS.adrDir);
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "README.md" && !/^ADR-\d{4}-.+\.md$/.test(f)).sort() : [];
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
