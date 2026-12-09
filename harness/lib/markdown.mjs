// Mechanical parsers for the Markdown artifacts the runner must read.
// D-6: Markdown never drives a transition except through these fixed formats:
// frontmatter, the cp ## Progress section (docs/contracts.md §4.4), the plan's ## Scope yaml block and
// ## Acceptance Mapping table, and the review report header and F-blocks (decision G3).
import { parseYaml, YamlError } from "./yaml.mjs";
import { revisionHash } from "./util.mjs";

export function parseFrontmatter(text) {
  const t = text.replace(/\r\n?/g, "\n");
  const m = t.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { data: null, body: t, error: "missing YAML frontmatter" };
  try {
    return { data: parseYaml(m[1]) || {}, body: t.slice(m[0].length), error: null };
  } catch (e) {
    return { data: null, body: t.slice(m[0].length), error: e instanceof YamlError ? e.message : String(e) };
  }
}

/** Split a document body into `## ` sections. Fenced code blocks are not split. */
export function sections(body) {
  const out = [];
  let cur = null, fence = false;
  for (const line of body.split("\n")) {
    if (/^```/.test(line)) fence = !fence;
    const h = !fence && line.match(/^## (.+?)\s*$/);
    if (h) {
      cur = { title: h[1].trim(), lines: [] };
      out.push(cur);
    } else if (cur) cur.lines.push(line);
  }
  return out.map((s) => ({ title: s.title, text: s.lines.join("\n") }));
}

export function findSection(body, title) {
  const re = new RegExp(`^${title}$`, "i");
  return sections(body).find((s) => re.test(s.title)) || null;
}

/** Replace the frontmatter value of simple scalar keys, preserving everything else. */
export function setFrontmatterScalars(text, updates) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return text;
  let fm = m[1];
  for (const [k, v] of Object.entries(updates)) {
    const re = new RegExp(`^${k}:.*$`, "m");
    fm = re.test(fm) ? fm.replace(re, `${k}: ${v}`) : `${fm}\n${k}: ${v}`;
  }
  return `---\n${fm}\n---\n` + text.slice(m[0].length);
}

// ---------------------------------------------------------------- ticket

export const AC_LINE = /^\s*(?:[-*]\s+|#{3,4}\s+)(?:\*\*)?(AC-(\d+))\b/;

export function parseTicket(text) {
  const fm = parseFrontmatter(text);
  const errors = [];
  if (fm.error) errors.push(`frontmatter: ${fm.error}`);
  const secs = {};
  for (const s of sections(fm.body)) secs[s.title.toLowerCase()] = s.text;
  const acs = [];
  const ac = secs["acceptance criteria"];
  if (ac !== undefined) {
    for (const line of ac.split("\n")) {
      const m = line.match(AC_LINE);
      if (m) acs.push(m[1]);
    }
  }
  return { frontmatter: fm.data, sections: secs, acs, errors };
}

// ---------------------------------------------------------------- plan

const PROGRESS_ROW = /^- \[( |x)\] (\d+)\.(\d+) (.+?)(?: — ([0-9a-f]{7,40}))?$/;

/**
 * Parse the cp ## Progress section defined in docs/contracts.md §4.4.
 * Returns { phases: [{ n, id: "P<n>", name, rows: [...] }], errors }.
 */
export function parseProgress(planText) {
  const errors = [];
  const fm = parseFrontmatter(planText);
  const body = fm.body;
  const heads = body.split("\n").filter((l) => /^## Progress\s*$/.test(l));
  if (heads.length !== 1) {
    errors.push(heads.length === 0 ? "missing ## Progress section" : "more than one ## Progress heading");
    return { phases: [], errors };
  }
  const lines = body.split("\n");
  const start = lines.findIndex((l) => /^## Progress\s*$/.test(l));
  const after = lines.slice(start + 1);
  const nextH2 = after.findIndex((l) => /^## /.test(l));
  if (nextH2 >= 0) errors.push("## Progress must be the last ## section of plan.md");
  const progLines = nextH2 >= 0 ? after.slice(0, nextH2) : after;
  const phases = [];
  let phase = null, kind = null;
  progLines.forEach((line, k) => {
    const no = start + 2 + k;
    if (line.trim() === "" || line.startsWith(">")) return;
    let m;
    if ((m = line.match(/^### Phase (\d+): (.+?)\s*$/))) {
      const n = Number(m[1]);
      if (phases.length && n <= phases[phases.length - 1].n) errors.push(`line ${no}: phases must be in increasing order`);
      phase = { n, id: `P${n}`, name: m[2], rows: [] };
      phases.push(phase);
      kind = null;
      return;
    }
    if ((m = line.match(/^#### (Automated|Manual)\s*$/))) {
      if (!phase) errors.push(`line ${no}: subsection before any phase`);
      kind = m[1].toLowerCase();
      if (phase && phase.rows.some((r) => r.kind === kind)) errors.push(`line ${no}: duplicate #### ${m[1]} in Phase ${phase.n}`);
      return;
    }
    if ((m = line.match(PROGRESS_ROW))) {
      if (!phase || !kind) {
        errors.push(`line ${no}: row outside a phase subsection`);
        return;
      }
      const [, box, pn, idx, title, sha] = m;
      if (Number(pn) !== phase.n) errors.push(`line ${no}: row ${pn}.${idx} is under Phase ${phase.n}`);
      if (phase.rows.some((r) => r.idx === Number(idx))) errors.push(`line ${no}: duplicate row index ${pn}.${idx}`);
      if (box === " " && sha) errors.push(`line ${no}: pending row ${pn}.${idx} must not carry a SHA`);
      phase.rows.push({ id: `${pn}.${idx}`, idx: Number(idx), kind, done: box === "x", title, sha: sha || null, line: no });
      return;
    }
    errors.push(`line ${no}: unexpected content in ## Progress: "${line.slice(0, 60)}"`);
  });
  if (phases.length === 0) errors.push("## Progress has no phases");
  for (const p of phases) if (p.rows.length === 0) errors.push(`Phase ${p.n} has no rows`);
  return { phases, errors };
}

/** Descriptive `## Phase N:` blocks with `Skill:` and success-criteria bullets. */
export function parsePlanPhases(planText) {
  const { body } = parseFrontmatter(planText);
  const out = [];
  for (const s of sections(body)) {
    const m = s.title.match(/^(?:Phase|Faza) (\d+):\s*(.+)$/);
    if (!m) continue;
    const skillM = s.text.match(/^\s*(?:\*\*)?Skill(?:\*\*)?:\s*(?:\*\*)?\s*`?([a-z-]+)`?/m);
    const crit = { automated: [], manual: [] };
    let kind = null;
    for (const line of s.text.split("\n")) {
      const h = line.match(/^#### (Automated|Manual) Verification:?\s*$/i);
      if (h) { kind = h[1].toLowerCase(); continue; }
      if (/^#{2,4} /.test(line)) { kind = null; continue; }
      if (kind && /^\s*[-*] /.test(line) && !/^\s*[-*] \[/.test(line)) crit[kind].push(line.replace(/^\s*[-*] /, "").trim());
    }
    out.push({ n: Number(m[1]), id: `P${m[1]}`, name: m[2].trim(), skill: skillM ? skillM[1] : null, criteria: crit });
  }
  return out;
}

export function parseScopeBlock(planText) {
  const sec = findSection(parseFrontmatter(planText).body, "Scope");
  if (!sec) return { scope: null, error: "missing ## Scope section" };
  const m = sec.text.match(/```ya?ml\n([\s\S]*?)\n```/);
  if (!m) return { scope: null, error: "## Scope needs a ```yaml block with allowed / requires_approval / prohibited" };
  try {
    return { scope: parseYaml(m[1]) || {}, error: null };
  } catch (e) {
    return { scope: null, error: `## Scope yaml: ${e.message}` };
  }
}

/** `| AC ID | Step | Verification | Evidence expected |` rows. */
export function parseAcceptanceMapping(planText) {
  const sec = findSection(parseFrontmatter(planText).body, "Acceptance Mapping");
  if (!sec) return { rows: [], error: "missing ## Acceptance Mapping section" };
  const rows = [];
  const tableLines = sec.text.split("\n").filter((l) => /^\s*\|/.test(l));
  for (const l of tableLines.slice(2)) {
    const cells = l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
    if (cells.length < 4) continue;
    const [ac, step, verification, evidence] = cells;
    const vm = verification.match(/^`?(automated|ui-qa|manual)`?\s*:?\s*(.*)$/i);
    rows.push({ ac: ac.replace(/\*/g, ""), step: step.replace(/\*/g, ""), type: vm ? vm[1].toLowerCase() : null, detail: vm ? vm[2].replace(/`/g, "").trim() : verification, evidence });
  }
  return { rows, error: tableLines.length < 3 ? "## Acceptance Mapping table has no rows" : null };
}

/** A QA state name: the charset a cp-qa step tag `[<state>] ` accepts (lowercased). */
export const QA_STATE_NAME = /^[a-z][a-z0-9 -]*$/;
const QA_STATES_MARKER = /;\s*states?\s*:\s*/i;

/** A state item for an error message: up to the word after the offending character at `at`. */
function quoteItem(raw, at) {
  const tail = raw.slice(at + 1).match(/^\S*\s*\S*/)[0];
  const head = (raw.slice(0, at + 1) + tail).trim().replace(/\s+/g, " ");
  return head.length < raw.trim().replace(/\s+/g, " ").length ? `${head}…` : head;
}

/**
 * States of a ui-qa mapping detail (`<screen or route> — <what>; states: a, b`) (D-8).
 * The one parser the runner (I2) and cp-qa share. The list is split on top-level commas only.
 * A trailing parenthetical on an item is a note, not a state; it is the only note syntax.
 * A "." or "/" outside parentheses is an error, never a silent cut: separate states with commas.
 * Returns { states, errors }: lowercased, de-duplicated names, or errors naming the offending text.
 */
export function parseQaStates(detail) {
  const parts = String(detail ?? "").split(QA_STATES_MARKER);
  if (parts.length < 2) return { states: [], errors: ['no "; states: <list>" after the screen or route'] };
  if (parts.length > 2) return { states: [], errors: [`more than one "states:" list in "${detail}"`] };
  const text = parts[1];
  if (!text.trim()) return { states: [], errors: ['the "states:" list is empty'] };
  const items = [];
  let cur = { raw: "", dot: -1, slash: -1 };
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") depth++;
    if (ch === ")" && --depth < 0) return { states: [], errors: [`unbalanced ")" in states "${text}"`] };
    if (depth === 0 && ch === ",") { items.push(cur); cur = { raw: "", dot: -1, slash: -1 }; continue; }
    if (depth === 0 && ch === "." && cur.dot < 0) cur.dot = cur.raw.length;
    if (depth === 0 && ch === "/" && cur.slash < 0) cur.slash = cur.raw.length;
    cur.raw += ch;
  }
  if (depth > 0) return { states: [], errors: [`unbalanced "(" in states "${text}"`] };
  items.push(cur);
  const states = [];
  const errors = [];
  for (const { raw, dot, slash } of items) {
    let s = raw.trim();
    // The first offending character names the fix: "/" is an old list separator, "." starts a note.
    if (slash >= 0 && (dot < 0 || slash < dot)) { errors.push(`"${quoteItem(raw, slash)}" contains "/" — separate states with commas, not /`); continue; }
    if (dot >= 0) { errors.push(`"${quoteItem(raw, dot)}" contains "." — separate states with commas; put notes in (…)`); continue; }
    if (s.endsWith(")")) {
      let d = 0;
      for (let j = s.length - 1; j >= 0; j--) {
        if (s[j] === ")") d++;
        else if (s[j] === "(" && --d === 0) { s = s.slice(0, j).trim(); break; }
      }
    }
    s = s.toLowerCase();
    if (!s) errors.push(`empty state in "${text.trim()}"`);
    else if (!QA_STATE_NAME.test(s)) errors.push(`state "${raw.trim()}" must be letters, digits, spaces, or hyphens, starting with a letter (the "[<state>] " step tag); put notes in (…)`);
    else if (!states.includes(s)) states.push(s);
  }
  return { states: errors.length ? [] : states, errors };
}

/** One display line per ui-qa row: `AC-2 states: [refine form open, narrow]`, or why it does not parse. */
export function qaStatesLine({ ac, states, errors }) {
  return errors.length ? `${ac} states: (does not parse: ${errors.join("; ")})` : `${ac} states: [${states.join(", ")}]`;
}

/**
 * Plan revision hash (decision G2): sha256 of plan.md with every Progress row
 * normalized to pending and its SHA suffix removed. Flipping rows or appending
 * checkpoint SHAs does not create a new revision; any other edit does.
 */
export function planRevisionHash(planText) {
  return revisionHash(normalizePlanText(planText));
}

/** The plan text with every Progress row normalized to pending and its SHA suffix removed (the basis of the revision hashes). */
export function normalizePlanText(planText) {
  return planText.replace(/\r\n?/g, "\n").split("\n").map((l) => {
    const m = l.match(PROGRESS_ROW);
    return m ? `- [ ] ${m[2]}.${m[3]} ${m[4]}` : l;
  }).join("\n");
}

/**
 * Revision hash of one phase's plan text: its `## Phase N:` description plus its `### Phase N:` Progress block, with
 * Progress rows normalized as in planRevisionHash (flipped rows and SHA suffixes do not change it). Returns null when the phase is absent.
 */
export function phaseRevisionHash(planText, id) {
  const n = String(id).replace(/^P/, "");
  const norm = planText.replace(/\r\n?/g, "\n").split("\n").map((l) => {
    const m = l.match(PROGRESS_ROW);
    return m ? `- [ ] ${m[2]}.${m[3]} ${m[4]}` : l;
  }).join("\n");
  const { body } = parseFrontmatter(norm);
  const parts = [];
  for (const s of sections(body)) {
    if (new RegExp(`^(?:Phase|Faza) ${n}:`).test(s.title)) parts.push(`## ${s.title}\n${s.text}`);
    else if (/^Progress$/.test(s.title)) {
      let cur = null;
      for (const line of s.text.split("\n")) {
        const h = line.match(/^### Phase (\d+):/);
        if (h) cur = h[1] === n;
        if (cur) parts.push(line);
      }
    }
  }
  return parts.length ? revisionHash(parts.join("\n").trim() + "\n") : null;
}

/** Append ` — <sha7>` to the done rows of one phase that carry no SHA yet. */
export function appendProgressSha(planText, phaseN, sha) {
  let inProgress = false;
  return planText.split("\n").map((l) => {
    if (/^## Progress\s*$/.test(l)) inProgress = true;
    else if (/^## /.test(l)) inProgress = false;
    if (!inProgress) return l;
    const m = l.match(PROGRESS_ROW);
    if (m && m[1] === "x" && Number(m[2]) === phaseN && !m[5]) return `${l} — ${sha.slice(0, 7)}`;
    return l;
  }).join("\n");
}

// ---------------------------------------------------------------- reviews

/**
 * Parse cp review reports (docs/contracts.md §4). The runner reads the marker, header
 * bullets (`- **Key**: value`) and `### F<n> — title` blocks with Severity and Decision.
 */
export function parseReview(text, kind) {
  const marker = kind === "plan" ? "<!-- PLAN-REVIEW-REPORT -->" : "<!-- IMPL-REVIEW-REPORT -->";
  const errors = [];
  if (!text.includes(marker)) errors.push(`missing ${marker} marker`);
  const header = {};
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const firstH2 = lines.findIndex((l) => /^## /.test(l));
  for (const l of lines.slice(0, firstH2 < 0 ? lines.length : firstH2)) {
    const m = l.match(/^- \*\*(.+?)\*\*:\s*(.+)$/);
    if (m) header[m[1].trim().toLowerCase()] = m[2].trim().replace(/`/g, "");
  }
  const findings = [];
  let cur = null;
  for (const l of lines) {
    const h = l.match(/^### (F\d+)\b/);
    if (h) {
      cur = { id: h[1], title: l.replace(/^### F\d+\s*[-—:.]*\s*/, "").trim(), severity: null, decision: null, fixRoute: null };
      findings.push(cur);
      continue;
    }
    if (/^#{1,3} /.test(l)) cur = null;
    if (!cur) continue;
    const sv = l.match(/^- \*\*Severity\*\*:.*?(CRITICAL|WARNING|OBSERVATION)/);
    if (sv) cur.severity = sv[1];
    const dc = l.match(/^- \*\*Decision\*\*:\s*([A-Za-z_-]+)/);
    if (dc) cur.decision = dc[1].toUpperCase();
    const fr = l.match(/^- \*\*Fix route\*\*:\s*`?([A-Za-z_-]+)/);
    if (fr) cur.fixRoute = fr[1].toLowerCase();
  }
  for (const f of findings) {
    if (!f.severity) errors.push(`${f.id}: missing Severity line`);
    if (!f.decision) errors.push(`${f.id}: missing Decision line`);
    if (kind !== "plan" && f.fixRoute && !["code", "amendment", "doc-change"].includes(f.fixRoute)) errors.push(`${f.id}: Fix route must be code, amendment or doc-change, got ${f.fixRoute}`);
  }
  const ids = findings.map((f) => f.id);
  if (new Set(ids).size !== ids.length) errors.push("duplicate finding IDs");
  const blocking = findings.filter((f) => f.severity === "CRITICAL" || (f.severity === "WARNING" && f.decision === "PENDING"));
  return { header, findings, blocking, errors };
}
