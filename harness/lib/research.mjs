// Research format and its gate. The format is fixed by skills/cp-research/references/research-format.md:
//
//   ---
//   change_id: <id>
//   base_sha: <the run's recorded base commit>
//   questions: [Q-1, Q-2]            every recorded research question, once
//   ---
//   # Research
//   ## Q-1: <the question>
//   Status: answered
//   Answer: <what the sources show>
//   Sources:
//   - src/orders/cancel.js:12                      path:line in the repository at base_sha
//   - https://example.com/api (pinned: v2.3.1)     an external source, pinned by version, commit or retrieval date
//   ## Q-2: <the question>
//   Status: open
//   Reason: <why no sourced answer exists>
//
// Markdown never drives a transition except through this fixed format (D-6). The gate (I2a) checks that every recorded question has exactly one
// section, that an answered question carries sources that resolve, and that an open one says why.
import { parseFrontmatter } from "./markdown.mjs";

const SECTION = /^## (Q-[1-9]\d*)(?::\s*(.*?))?\s*$/;
const FIELD = /^(Status|Answer|Reason|Sources):[ \t]*(.*?)\s*$/;
const REPO_SOURCE = /^(?<path>[^\s:][^\s]*?):(?<line>[1-9]\d*)$/;
const URL_SOURCE = /^(?<url>https:\/\/[^\s)]+)\s+\(pinned:\s*(?<pin>[^)]*\S)\s*\)$/;
const SHA40 = /^[0-9a-f]{40}$/;

/** Parse a research file. Never throws: structural problems are returned in `errors`. */
export function parseResearch(text) {
  const fm = parseFrontmatter(text);
  const errors = [];
  if (fm.error) errors.push(`frontmatter: ${fm.error}`);
  const entries = [];
  let cur = null, field = null, fence = false;
  fm.body.split("\n").forEach((line, i) => {
    if (/^```/.test(line)) { fence = !fence; if (cur && (field === "answer" || field === "reason")) cur[field].push(line.trim()); return; }
    if (!fence) {
      const s = line.match(SECTION);
      if (s) {
        if (entries.some((e) => e.id === s[1])) errors.push(`${s[1]} has two sections`);
        cur = { id: s[1], title: s[2] || "", status: null, answer: [], reason: [], sources: [], line: i + 1, errors: [] };
        entries.push(cur);
        field = null;
        return;
      }
      if (/^## /.test(line)) { cur = null; field = null; return; }
      if (cur) {
        const f = line.match(FIELD);
        if (f) {
          field = f[1].toLowerCase();
          if (field === "status") { if (cur.status !== null) cur.errors.push("Status is listed twice"); cur.status = f[2]; field = null; }
          else if (field === "sources") { if (f[2]) cur.errors.push("Sources: takes a bullet list on the following lines"); }
          else if (f[2]) cur[field].push(f[2]);
          return;
        }
        if (field === "sources") {
          const b = line.match(/^- (.+?)\s*$/);
          if (b) cur.sources.push(b[1]);
          else if (line.trim()) cur.errors.push(`a source is a "- <path>:<line>" or "- <https URL> (pinned: <ref>)" bullet (got "${line.trim().slice(0, 40)}")`);
          return;
        }
        if ((field === "answer" || field === "reason") && line.trim()) cur[field].push(line.trim());
      }
    } else if (cur && (field === "answer" || field === "reason")) cur[field].push(line.trim());
  });
  return { frontmatter: fm.data, body: fm.body, entries, errors };
}

/** A pin is a 7-40 hex sha, a version or tag that starts with v or a digit (no moving ref in it), or a real ISO date. */
export function validPin(pin) {
  if (/latest|main|master|head/i.test(pin)) return false;
  if (/^[0-9a-f]{7,40}$/i.test(pin)) return true;
  const d = pin.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (d) { const t = new Date(Date.UTC(+d[1], +d[2] - 1, +d[3])); return t.getUTCFullYear() === +d[1] && t.getUTCMonth() === +d[2] - 1 && t.getUTCDate() === +d[3]; }
  return /^v?\d[\w.+-]*$/.test(pin);
}

/** Classify one source bullet: { kind: "repo", path, line } | { kind: "url", url, pin } | { kind: "bad", why }. */
export function parseSource(s) {
  const u = s.match(URL_SOURCE);
  if (u) {
    // A pin is a commit sha, a version or tag, or an ISO date. A moving ref is no pin.
    const pin = u.groups.pin.trim().replace(/^retrieved\s+/i, "");
    if (!validPin(pin)) {
      return { kind: "bad", why: `"${pin.slice(0, 30)}" is not a pin: use a commit sha, a version or tag, or an ISO date (not latest, main, master or HEAD)` };
    }
    return { kind: "url", url: u.groups.url, pin: u.groups.pin };
  }
  if (/^https?:\/\//i.test(s)) return { kind: "bad", why: `an external source is "<https URL> (pinned: <version, commit or retrieval date>)"; "${s.slice(0, 50)}" is not pinned or not https` };
  const r = s.match(REPO_SOURCE);
  if (r) {
    let p = r.groups.path;
    while (p.startsWith("./")) p = p.slice(2); // Normalise before any prefix check
    if (p.startsWith("/") || p.split("/").some((x) => x === "." || x === "..") || p.includes("\\")) return { kind: "bad", why: `${r.groups.path} is not a repository-relative path` };
    if (/^(\.cp|context\/changes)(\/|$)/.test(p)) return { kind: "bad", why: `${p} is runner or run state, not a source` };
    return { kind: "repo", path: p, line: Number(r.groups.line) };
  }
  return { kind: "bad", why: `"${s.slice(0, 50)}" is neither a path:line in the repository nor a pinned https URL` };
}

/**
 * The research gate (I2a). ctx: { changeId, baseSha, questions: [{id}], resolveRepo(path, line) -> null | error text }.
 * Returns { errors, parsed, answered: [ids], open: [{id, reason}], sources }.
 */
export function validateResearch(text, ctx) {
  const errors = [];
  const p = parseResearch(text);
  errors.push(...p.errors);
  const f = p.frontmatter;
  const wanted = ctx.questions.map((q) => q.id);
  if (!f) errors.push("frontmatter is missing");
  else {
    if (f.change_id !== ctx.changeId) errors.push(`frontmatter change_id must be "${ctx.changeId}"`);
    if (typeof f.base_sha !== "string" || !SHA40.test(f.base_sha)) errors.push("frontmatter base_sha must be the 40-hex base commit");
    else if (f.base_sha !== ctx.baseSha) errors.push(`frontmatter base_sha must be the run's recorded base commit ${ctx.baseSha}`);
    const listed = Array.isArray(f.questions) ? f.questions.map(String) : null;
    if (!listed) errors.push("frontmatter questions must list the recorded questions this research covers, for example [Q-1, Q-2]");
    else if ([...listed].sort().join() !== [...wanted].sort().join()) errors.push(`frontmatter questions must be exactly the recorded research questions (${wanted.join(", ") || "none"}); it lists ${listed.join(", ") || "none"}`);
  }
  if (!wanted.length) errors.push("the ledger holds no open research question (owner cp-research): there is nothing to research");
  const answered = [], open = [], sources = [];
  for (const id of wanted) {
    const e = p.entries.find((x) => x.id === id);
    if (!e) { errors.push(`${id} has no "## ${id}: <question>" section: every recorded question is answered or marked open`); continue; }
    for (const m of e.errors) errors.push(`${id}: ${m}`);
    const answer = e.answer.join(" ").trim();
    const reason = e.reason.join(" ").trim();
    if (e.status === "answered") {
      answered.push(id);
      if (!answer) errors.push(`${id}: an answered question needs "Answer:" text`);
      if (!e.sources.length) errors.push(`${id}: an answered question needs at least one source (path:line or a pinned https URL)`);
      for (const s of e.sources) {
        const c = parseSource(s);
        if (c.kind === "bad") errors.push(`${id}: ${c.why}`);
        else if (c.kind === "repo") {
          const why = ctx.resolveRepo ? ctx.resolveRepo(c.path, c.line) : null;
          if (why) errors.push(`${id}: source ${s}: ${why}`);
          else sources.push({ question: id, ...c });
        } else sources.push({ question: id, ...c });
      }
    } else if (e.status === "open") {
      // An open question still reports what the code does show: optional Answer text and sources, which must resolve like any other.
      if (!reason) errors.push(`${id}: an open question needs "Reason:" (why no sourced answer exists)`);
      else open.push({ id, reason: reason.slice(0, 300) });
      for (const s of e.sources) {
        const c = parseSource(s);
        if (c.kind === "bad") errors.push(`${id}: ${c.why}`);
        else if (c.kind === "repo") {
          const why = ctx.resolveRepo ? ctx.resolveRepo(c.path, c.line) : null;
          if (why) errors.push(`${id}: source ${s}: ${why}`);
          else sources.push({ question: id, ...c });
        } else sources.push({ question: id, ...c });
      }
    } else errors.push(`${id}: Status must be answered or open (it is "${(e.status ?? "missing").slice(0, 20)}")`);
  }
  for (const e of p.entries) if (!wanted.includes(e.id)) errors.push(`${e.id} is not a recorded research question: add it to the ledger first (owner cp-research), research answers recorded questions only`);
  return { errors, parsed: p, answered, open, sources };
}
