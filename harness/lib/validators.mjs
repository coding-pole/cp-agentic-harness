// Semantic validators: everything JSON Schema alone cannot express.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { validate } from "./schema.mjs";
import { parseYaml } from "./yaml.mjs";
import {
  parseTicket, parseProgress, parsePlanPhases, parseScopeBlock, parseAcceptanceMapping,
  parseFrontmatter, planRevisionHash, parseQaStates, sections,
} from "./markdown.mjs";
import { globToRegExp, revisionHash } from "./util.mjs";
import { resolveSlice, sliceDependencies } from "./roadmap.mjs";

// ---------------------------------------------------------------- profile

export function validateProfileText(text) {
  let profile = null;
  const errors = [];
  try {
    profile = parseYaml(text);
  } catch (e) {
    return { profile: null, hash: revisionHash(text), errors: [`yaml: ${e.message}`] };
  }
  if (!profile || typeof profile !== "object") return { profile: null, hash: revisionHash(text), errors: ["profile is empty"] };
  errors.push(...validate("repository-profile", profile));
  const ci = profile.ci || {};
  if (ci.provider === "none") {
    if ((ci.required_checks || []).length) errors.push("$.ci.required_checks must be empty when provider is none");
  } else if (!Array.isArray(ci.required_checks) || ci.required_checks.length === 0) {
    errors.push("$.ci.required_checks may be empty only with an explicit ci: { provider: none } (§9)");
  }
  if (Array.isArray(profile.protected_paths) && profile.protected_paths.length === 0) {
    errors.push("$.protected_paths must list at least one path");
  }
  return { profile, hash: revisionHash(text), errors };
}

// ---------------------------------------------------------------- questions

export function validateLedger(ledger) {
  const errors = validate("questions", ledger);
  if (errors.length) return errors;
  const seen = new Set();
  let maxN = 0;
  for (const q of ledger.questions) {
    if (seen.has(q.id)) errors.push(`${q.id}: duplicate ID`);
    seen.add(q.id);
    const n = Number(q.id.slice(2));
    if (n <= maxN) errors.push(`${q.id}: IDs must increase in file order and never be reused`);
    maxN = Math.max(maxN, n);
    if (q.status === "resolved" && (q.answer === null || !q.resolvedAt)) errors.push(`${q.id}: resolved without an answer`);
    if (q.status === "open" && q.answer !== null) errors.push(`${q.id}: open question already has an answer`);
  }
  return errors;
}

// ---------------------------------------------------------------- handoff

/**
 * Validate a skill handoff (Shared Contracts §4).
 * ctx: { run, attempt, expectedSkill, ledgerIds:Set, revisionOf(path)->hash|null,
 *        pinned: { [path]: hash }, requiredInputs: [path], actualDiff?: [path] }
 */
export function validateHandoff(h, ctx) {
  const errors = validate("handoff", h);
  if (errors.length) return errors;
  const { run, attempt } = ctx;
  if (h.changeId !== run.changeId) errors.push(`changeId "${h.changeId}" does not match run "${run.changeId}"`);
  if (h.step !== attempt.step) errors.push(`step "${h.step}" does not match the started attempt "${attempt.step}"`);
  if (h.attempt !== attempt.number) errors.push(`attempt ${h.attempt} does not match the started attempt ${attempt.number}`);
  if (h.skill !== ctx.expectedSkill) errors.push(`skill "${h.skill}" does not match the started skill "${ctx.expectedSkill}"`);
  if (h.status === "completed" && h.blockers.length) errors.push("status completed requires empty blockers");
  if (h.status === "blocked" && h.blockers.length === 0) errors.push("status blocked requires at least one blocker");
  if (h.status === "needs-input" && h.questions.length === 0 && !h.proposal) errors.push("status needs-input requires questions or a proposal");
  for (const q of h.questions) if (!ctx.ledgerIds.has(q)) errors.push(`question ${q} is not in discovery/questions.json`);
  const inputPaths = new Map(h.inputs.map((i) => [i.path, i.sha256]));
  for (const req of ctx.requiredInputs || []) if (!inputPaths.has(req)) errors.push(`required input ${req} is not listed`);
  for (const [path, sha] of inputPaths) {
    if (ctx.pinned && ctx.pinned[path] !== undefined && ctx.pinned[path] !== null && ctx.pinned[path] !== sha) {
      errors.push(`input ${path} hash ${short(sha)} does not match the pinned revision ${short(ctx.pinned[path])}`);
    }
  }
  if (h.status === "completed") {
    for (const o of h.outputs) {
      const cur = ctx.revisionOf(o.path);
      if (cur === null) errors.push(`output ${o.path} does not exist`);
      else if (cur !== o.sha256) errors.push(`output ${o.path} hash ${short(o.sha256)} does not match the file on disk ${short(cur)}`);
    }
  }
  if (ctx.actualDiff && h.status === "completed") {
    const claimed = new Set(h.changedFiles || []);
    const actual = new Set(ctx.actualDiff);
    const missing = [...actual].filter((p) => !claimed.has(p));
    const extra = [...claimed].filter((p) => !actual.has(p));
    if (!h.changedFiles) errors.push("implementation handoff must list changedFiles");
    if (missing.length) errors.push(`changedFiles omits files in the actual diff: ${missing.join(", ")}`);
    if (extra.length) errors.push(`changedFiles lists files not in the actual diff: ${extra.join(", ")}`);
  }
  return errors;
}

const short = (h) => (h ? String(h).replace("sha256:", "").slice(0, 12) : String(h));

// ---------------------------------------------------------------- QA report

/** §4.1: pass only if every ui-qa AC passes; any fail → fail; else incomplete. */
export function recomputeQaResult(criteria, uiQaAcs) {
  const byAc = new Map(criteria.map((c) => [c.ac, c.result]));
  const results = uiQaAcs.map((ac) => byAc.get(ac) || "not-exercised");
  if (results.some((r) => r === "fail")) return "fail";
  if (results.every((r) => r === "pass")) return "pass";
  return "incomplete";
}

export function validateQaReport(report, { uiQaAcs, reportDir }) {
  const errors = validate("qa-report", report);
  if (errors.length) return errors;
  const recomputed = recomputeQaResult(report.criteria, uiQaAcs);
  if (recomputed !== report.result) errors.push(`result "${report.result}" does not match the recomputed result "${recomputed}"`);
  const seen = new Set();
  for (const c of report.criteria) {
    if (seen.has(c.ac)) errors.push(`${c.ac}: listed twice`);
    seen.add(c.ac);
    if (!uiQaAcs.includes(c.ac)) errors.push(`${c.ac}: not mapped to ui-qa in the plan`);
    if (c.result === "pass") {
      if (c.steps.length === 0) errors.push(`${c.ac}: pass without any step`);
      for (const s of c.steps) {
        if (!s.screenshot) errors.push(`${c.ac} ${s.id}: pass without a screenshot`);
        else if (reportDir && !existsSync(join(reportDir, s.screenshot))) errors.push(`${c.ac} ${s.id}: screenshot ${s.screenshot} not found`);
      }
    }
    if (c.result !== "pass" && !c.reason) errors.push(`${c.ac}: ${c.result} needs a reason`);
  }
  return errors;
}

// ---------------------------------------------------------------- Progress and plan

/** Progress format plus one-to-one mapping between success criteria and Progress rows. */
export function validateProgress(planText) {
  const prog = parseProgress(planText);
  const errors = [...prog.errors];
  const phases = parsePlanPhases(planText);
  const pIds = prog.phases.map((p) => p.n);
  const dIds = phases.map((p) => p.n);
  for (const n of dIds) if (!pIds.includes(n)) errors.push(`Phase ${n} has no ### Phase ${n} block in ## Progress`);
  for (const n of pIds) if (!dIds.includes(n)) errors.push(`Progress Phase ${n} has no descriptive ## Phase ${n} block`);
  for (const d of phases) {
    const p = prog.phases.find((x) => x.n === d.n);
    if (!p) continue;
    for (const kind of ["automated", "manual"]) {
      const rows = p.rows.filter((r) => r.kind === kind).length;
      const crit = d.criteria[kind].length;
      if (rows !== crit) {
        errors.push(`Phase ${d.n}: ${crit} ${kind} success criteria but ${rows} ${kind} Progress rows (must map one-to-one)`);
      }
    }
  }
  return { errors, progress: prog, phases };
}

/** A glob is bounded when it has a literal directory or file prefix. */
export function isBoundedGlob(g) {
  if (typeof g !== "string" || g.trim() === "") return false;
  if (g.startsWith("/") || g.split("/").includes("..")) return false;
  const first = g.split("/")[0];
  return !/[*?]/.test(first);
}

/** Does glob `a` possibly overlap protected glob `b`? Conservative check on literal prefixes. */
export function globsOverlap(a, b) {
  const lit = (g) => g.split(/[*?]/)[0];
  const la = lit(a), lb = lit(b);
  if (la.startsWith(lb) || lb.startsWith(la)) {
    const probe = lb + "probe-file";
    return globToRegExp(a).test(probe) || globToRegExp(a).test(lb.replace(/\/$/, "")) || globToRegExp(b).test(la + "probe-file") || la === lb;
  }
  return false;
}

/**
 * I2 plan gate. ctx: { requirementsHash, baseSha, researchHash, acs:[AC ids], profile }
 */
export function validatePlan(planText, ctx) {
  const errors = [];
  const fm = parseFrontmatter(planText);
  if (fm.error) errors.push(`frontmatter: ${fm.error}`);
  else {
    errors.push(...validate("plan-frontmatter", fm.data).map((e) => `frontmatter ${e}`));
    if (fm.data.requirements_sha256 !== ctx.requirementsHash) errors.push("frontmatter requirements_sha256 does not match the frozen requirements snapshot");
    if (fm.data.base_sha !== ctx.baseSha) errors.push("frontmatter base_sha does not match the recorded base commit");
    if ((fm.data.research_sha256 || null) !== (ctx.researchHash || null)) errors.push("frontmatter research_sha256 does not match research.md");
    // AS-02: A plan for a roadmap slice cites the pinned roadmap hash, milestone and slice; with no roadmap pinned all three are null.
    if (ctx.roadmapHash !== undefined) {
      if ((fm.data.roadmap_sha256 ?? null) !== (ctx.roadmapHash ?? null)) errors.push(`frontmatter roadmap_sha256 must be ${ctx.roadmapHash ? `"${ctx.roadmapHash}"` : "null"} (the roadmap pinned by the frozen snapshot)`);
      if ((fm.data.milestone ?? null) !== (ctx.milestone ?? null)) errors.push(`frontmatter milestone must be ${JSON.stringify(ctx.milestone ?? null)} (the frozen snapshot)`);
      if ((fm.data.slice ?? null) !== (ctx.slice ?? null)) errors.push(`frontmatter slice must be ${JSON.stringify(ctx.slice ?? null)} (the frozen snapshot)`);
    }
  }
  const prog = validateProgress(planText);
  errors.push(...prog.errors);
  for (const d of prog.phases) {
    if (!d.skill) errors.push(`Phase ${d.n}: missing "Skill: implement | tdd" line`);
    else if (!["implement", "tdd"].includes(d.skill)) errors.push(`Phase ${d.n}: Skill must be implement or tdd, got "${d.skill}"`);
    if (d.skill === "tdd" && !ctx.profile?.capabilities?.targeted_test) errors.push(`Phase ${d.n}: tdd needs capabilities.targeted_test in the profile`);
  }
  const { scope, error: scopeErr } = parseScopeBlock(planText);
  if (scopeErr) errors.push(scopeErr);
  else {
    errors.push(...validate("plan-scope", scope).map((e) => `scope ${e}`));
    const protectedGlobs = [...(ctx.profile?.protected_paths || []), "context/changes/**"];
    for (const g of scope.allowed || []) {
      if (!isBoundedGlob(g)) errors.push(`scope allowed glob "${g}" is not bounded (needs a literal top-level directory or file)`);
      for (const p of protectedGlobs) if (globsOverlap(g, p)) errors.push(`scope allowed glob "${g}" overlaps protected path "${p}"`);
    }
    for (const g of scope.requires_approval || []) if (!isBoundedGlob(g)) errors.push(`scope requires_approval glob "${g}" is not bounded`);
  }
  const { rows, error: mapErr } = parseAcceptanceMapping(planText);
  if (mapErr) errors.push(mapErr);
  const stepIds = new Set(prog.progress.phases.map((p) => p.id));
  const qaStates = []; // The parsed states per ui-qa row, shown at I2 and in cp-plan-review
  for (const r of rows) {
    if (!/^AC-\d+$/.test(r.ac)) errors.push(`mapping row "${r.ac}": AC ID must look like AC-<n>`);
    if (!r.type) errors.push(`mapping ${r.ac}: verification must be automated, ui-qa, or manual`);
    if (!stepIds.has(r.step)) errors.push(`mapping ${r.ac}: step "${r.step}" is not a plan phase (P<N>)`);
    if (r.type === "automated" && !r.detail) errors.push(`mapping ${r.ac}: automated verification needs a command`);
    if (r.type === "ui-qa" && !r.detail) errors.push(`mapping ${r.ac}: ui-qa needs the screen or route and expected states`);
    // D-8: The states must parse with the parser cp-qa uses, so an approved row is always passable.
    if (r.type === "ui-qa" && r.detail) {
      const q = parseQaStates(r.detail);
      qaStates.push({ ac: r.ac, states: q.states, errors: q.errors });
      for (const e of q.errors) errors.push(`mapping ${r.ac}: ui-qa states: ${e}`);
    }
    if (r.type === "ui-qa" && !ctx.profile?.qa) errors.push(`mapping ${r.ac}: ui-qa needs a qa section in the repository profile`);
  }
  const mapped = new Set(rows.map((r) => r.ac));
  for (const ac of ctx.acs) if (!mapped.has(ac)) errors.push(`${ac} is not mapped in ## Acceptance Mapping`);
  for (const ac of mapped) if (!ctx.acs.includes(ac)) errors.push(`${ac} in ## Acceptance Mapping is not in the requirements snapshot`);
  return { errors, scope, mapping: rows, qaStates, progress: prog.progress, phases: prog.phases, hash: planRevisionHash(planText) };
}

// ---------------------------------------------------------------- ticket (D4)

/**
 * D3, §7.1: A ticket that pins a roadmap resolves its milestone and slice in that revision, equals the slice the run selected,
 * and carries the slice's blocking dependencies. A run that selected a slice (D3) must pin it. ctx.roadmap: { parsed|null, pin, selection|null }.
 * With no selection recorded (a hand-pinned roadmap) only the resolution and the dependency rules apply.
 */
function roadmapTicketErrors(f, ctx) {
  const rm = ctx.roadmap;
  if (!rm) return [];
  const errors = [];
  const sel = rm.selection;
  if (!f.roadmap_revision) {
    if (sel) errors.push(`the run selected slice ${sel.slice} in the roadmap (D3): the ticket must pin roadmap_revision ${sel.roadmap}, milestone ${sel.milestone} and slice ${sel.slice}`);
    return errors;
  }
  if (!rm.parsed) return errors; // the roadmap file is gone: the hash check above already says so
  if (rm.parsed.errors.length) { errors.push(`the roadmap does not parse (${rm.parsed.errors[0]}), so ${f.slice || "the slice"} cannot be resolved`); return errors; }
  const s = f.milestone && f.slice ? resolveSlice(rm.parsed, f.milestone, f.slice) : null;
  if (f.milestone && f.slice && !s) errors.push(`milestone ${f.milestone} and slice ${f.slice} do not resolve in the pinned roadmap revision`);
  if (sel) {
    if (f.roadmap_revision !== sel.roadmap) errors.push(`roadmap_revision must be the revision the slice was selected in (${sel.roadmap})`);
    if (f.milestone !== sel.milestone || f.slice !== sel.slice) errors.push(`the run selected ${sel.milestone} / ${sel.slice} (D3); the ticket carries ${f.milestone} / ${f.slice}`);
  }
  if (s) {
    if (s.status === "done") errors.push(`slice ${s.id} is done in the roadmap: there is nothing left to deliver`);
    const have = new Map((f.dependencies || []).map((d) => [d.ref, d.kind]));
    for (const d of sliceDependencies(rm.parsed, s.id)) {
      if (d.kind === "blocks" && have.get(d.ref) !== "blocks") errors.push(`dependency ${d.ref} (roadmap: ${d.status ?? "unknown"}) blocks slice ${s.id} and must be listed in the ticket's dependencies with kind blocks`);
    }
  }
  return errors;
}

/** ctx: { changeId, prdHash, roadmapHash, exists(path)->bool } */
export function validateTicket(text, ctx) {
  const t = parseTicket(text);
  const errors = [...t.errors];
  if (t.frontmatter) {
    errors.push(...validate("ticket-frontmatter", t.frontmatter).map((e) => `frontmatter ${e}`));
    const f = t.frontmatter;
    if (f.change_id && f.change_id !== ctx.changeId) errors.push(`frontmatter change_id "${f.change_id}" does not match the run`);
    if (ctx.light ? f.prd_revision !== null : !f.prd_revision || f.prd_revision !== ctx.prdHash) errors.push("frontmatter prd_revision does not match the pinned PRD revision");
    if (f.roadmap_revision && f.roadmap_revision !== ctx.roadmapHash) errors.push("frontmatter roadmap_revision does not resolve to the current roadmap.md");
    if (f.roadmap_revision && (!f.milestone || !f.slice)) errors.push("a roadmap-linked ticket needs milestone and slice");
    errors.push(...roadmapTicketErrors(f, ctx));
    for (const a of f.adrs || []) if (!ctx.exists(a)) errors.push(`ADR reference ${a} does not resolve`);
  }
  for (const s of ["outcome", "scope", "exclusions", "acceptance criteria", "open questions"]) {
    if (t.sections[s] === undefined) errors.push(`missing ## ${s.replace(/\b\w/g, (c) => c.toUpperCase())} section`);
    else if (s !== "open questions" && t.sections[s].trim() === "") errors.push(`## ${s} is empty`);
  }
  if (t.acs.length === 0) errors.push("## Acceptance Criteria has no AC-<n> entries");
  if (new Set(t.acs).size !== t.acs.length) errors.push("duplicate AC IDs");
  return { errors, acs: t.acs, frontmatter: t.frontmatter };
}


// ---------------------------------------------------------------- PRD

/** Ordered cp PRD headings by context_type (docs/contracts.md §4.3). */
export const PRD_SECTIONS = {
  greenfield: ["Vision & Problem Statement", "User & Persona", "Success Criteria", "User Stories", "Functional Requirements", "Non-Functional Requirements", "Business Logic", "Access Control", "Non-Goals", "Open Questions"],
  brownfield: ["Current System Overview", "Problem Statement & Motivation", "User & Persona", "Success Criteria", "User Stories", "Scope of Change", "Constraints & Compatibility", "Business Logic Changes", "Access Control Changes", "Non-Goals", "Open Questions"],
};
export const PRD_REQUIRED_KEYS = ["project", "version", "status", "created", "context_type", "product_type", "target_scale", "timeline_budget"];

/**
 * The cp-prd gate. ctx: { mode: "baseline"|"change", before: { version, sha256, contextType, historyVersions[] } | null,
 * exists(repoRelativePath) -> bool, foundationFiles: [names] }.
 * `status` must be `draft`: cp-prd never promotes a PRD; approval is a record (`cp approve prd`, or the requirements pair).
 * `history` in the frontmatter is the revision log; every write adds the entry for its version.
 */
export function validatePrdText(text, ctx) {
  const errors = [];
  const fm = parseFrontmatter(text);
  if (fm.error) return { errors: [`frontmatter: ${fm.error}`], frontmatter: null, sectionTitles: [] };
  const f = fm.data || {};
  for (const k of PRD_REQUIRED_KEYS) if (!(k in f)) errors.push(`frontmatter is missing ${k}`);
  if (!Number.isInteger(f.version) || f.version < 1) errors.push("frontmatter version must be an integer >= 1");
  if (f.status !== "draft") errors.push(`frontmatter status must be draft (it is "${f.status ?? "missing"}"): cp-prd never sets reviewed or locked; approval is a recorded cp approve`);
  if (!["greenfield", "brownfield"].includes(f.context_type)) errors.push("frontmatter context_type must be greenfield or brownfield");
  if (ctx.before?.contextType && f.context_type !== ctx.before.contextType) errors.push(`context_type changed from ${ctx.before.contextType} to ${f.context_type}`);
  // Sections: exactly the locked list for the context type, in order.
  const titles = sections(fm.body).map((x) => x.title);
  const want = PRD_SECTIONS[f.context_type];
  if (want) {
    if (titles.length !== want.length || titles.some((t, i) => t !== want[i])) errors.push(`## sections must be exactly, in order: ${want.join(" | ")} (found: ${titles.join(" | ") || "none"})`);
    const sc = sections(fm.body).find((x) => x.title === "Success Criteria");
    if (sc && !/^#\s*TODO\b/m.test(sc.text)) for (const sub of ["Primary", "Secondary", "Guardrails"]) if (!new RegExp(`^### ${sub}\\s*$`, "m").test(sc.text)) errors.push(`## Success Criteria needs a ### ${sub} subsection (or a # TODO line)`);
  }
  // History: one entry per version, in order; the entry for this version exists.
  const h = f.history;
  if (!Array.isArray(h) || h.length === 0) errors.push("frontmatter history must list the revision log (at least the entry for this version)");
  else {
    let prev = 0;
    for (const e of h) {
      if (!e || typeof e !== "object") { errors.push("history entries must be maps {version, date, change, summary, adrs}"); continue; }
      if (!Number.isInteger(e.version)) errors.push("history entry without an integer version");
      else if (e.version <= prev) errors.push(`history versions must increase (${e.version} after ${prev})`);
      else prev = e.version;
      for (const k of ["date", "change", "summary"]) if (typeof e[k] !== "string" || !e[k].trim()) errors.push(`history entry ${e.version}: ${k} must be a non-empty string`);
      if (typeof e.summary === "string" && (/\n/.test(e.summary) || e.summary.length > 300)) errors.push(`history entry ${e.version}: summary must be one line of at most 300 characters`);
      if (e.adrs !== undefined && !(Array.isArray(e.adrs) && e.adrs.every((a) => typeof a === "string"))) errors.push(`history entry ${e.version}: adrs must be a list of paths`);
      for (const a of e.adrs || []) if (typeof a === "string" && !ctx.exists(a)) errors.push(`history entry ${e.version}: ADR ${a} does not resolve`);
    }
    if (Number.isInteger(f.version) && h[h.length - 1]?.version !== f.version) errors.push(`the last history entry must be version ${f.version}`);
    for (const v of ctx.before?.historyVersions || []) if (!h.some((e) => e && e.version === v)) errors.push(`history entry for version ${v} was removed; the log only grows`);
  }
  if (ctx.mode === "baseline") {
    const b = ctx.before;
    if (b && Number.isInteger(b.version)) {
      const want = b.bump ? b.version + 1 : b.version;
      if (f.version !== want) errors.push(`a baseline write over the existing PRD (version ${b.version}) is version ${want}${b.bump ? " (a revision of a PRD this run did not write: +1)" : " (a draft this run already wrote keeps its version)"}`);
    } else if (f.version !== 1) errors.push("a baseline PRD is version 1");
  } else if (ctx.before && Number.isInteger(ctx.before.version) && Number.isInteger(f.version) && f.version !== ctx.before.version + 1) {
    errors.push(`a change revision bumps the version by exactly one: it was ${ctx.before.version}, so this must be ${ctx.before.version + 1}`);
  }
  // Copy guard: a file in context/foundation/ whose name has "prd" as a word (not part of a longer word), other than exactly prd.md:
// prd-v2.md, PRD.md, old-prd.md, "copy of prd.md", prd_v2.md, prd.v2.md, prd-2.md. tech-stack.md, roadmap.md and lessons.md are not touched.
for (const n of ctx.foundationFiles || []) if (n !== "prd.md" && /(^|[^a-z])prd([^a-z]|$)/i.test(n)) errors.push(`context/foundation/${n} is a copy of the PRD (a name with "prd" as a word other than prd.md); the PRD is revised in place`);
  return { errors, frontmatter: f, sectionTitles: titles };
}

/** discovery/prd-change.md: the delta of one revision. */
export const PRD_CHANGE_SECTIONS = ["Summary", "Delta", "Decisions", "ADR"];
export function validatePrdChangeText(text, ctx) {
  const errors = [];
  const fm = parseFrontmatter(text);
  if (fm.error) return { errors: [`frontmatter: ${fm.error}`], frontmatter: null };
  const f = fm.data || {};
  if (f.change_id !== ctx.changeId) errors.push(`change_id must be ${ctx.changeId}`);
  if (f.prd_from !== ctx.fromSha) errors.push(`prd_from must be the pinned PRD revision ${ctx.fromSha}`);
  if (f.prd_to_version !== ctx.toVersion) errors.push(`prd_to_version must be ${ctx.toVersion}`);
  if (!Array.isArray(f.adrs) || !f.adrs.every((a) => typeof a === "string")) errors.push("adrs must be a list (possibly empty) of paths relative to the change folder");
  else {
    for (const a of f.adrs) if (!/^discovery\/adr\/ADR-\d+-[a-z0-9-]+\.md$/.test(a) || !ctx.existsInChange(a)) errors.push(`ADR ${a} must be discovery/adr/ADR-<n>-<slug>.md and exist`);
    const want = [...(ctx.historyAdrs || [])].sort().join("|"), have = [...f.adrs].sort().join("|");
    if (want !== have) errors.push("adrs must match the adrs of the PRD history entry for this version");
  }
  const titles = sections(fm.body).map((x) => x.title);
  for (const t of PRD_CHANGE_SECTIONS) if (!titles.includes(t)) errors.push(`missing ## ${t} section`);
  for (const sec of sections(fm.body)) if (PRD_CHANGE_SECTIONS.includes(sec.title) && !sec.text.trim()) errors.push(`## ${sec.title} is empty`);
  return { errors, frontmatter: f };
}
