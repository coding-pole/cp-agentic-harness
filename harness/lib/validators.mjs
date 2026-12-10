// Semantic validators: everything JSON Schema alone cannot express.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { validate } from "./schema.mjs";
import { parseYaml } from "./yaml.mjs";
import {
  parseProgress, parsePlanPhases, parseScopeBlock, parseAcceptanceMapping,
  parseFrontmatter, planRevisionHash, parseQaStates, sections,
} from "./markdown.mjs";
import { globToRegExp, revisionHash } from "./util.mjs";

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
  // The schema follows schema_version: 2 -> the v2 schema; anything else is judged by the v1 schema (which rejects an unknown version).
  errors.push(...validate(profile.schema_version === 2 ? "repository-profile-v2" : "repository-profile", profile));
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
  if (h.status === "needs-input" && h.questions.length === 0 && !h.proposal && !(h.docChanges || []).length) errors.push("status needs-input requires questions, a proposal or docChanges");
  for (const q of h.questions) if (!ctx.ledgerIds.has(q)) errors.push(`question ${q} is not in questions.json`);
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
    // contracts-v2 §6.2: the plan names its ticket and cites the documents the frozen snapshot pinned.
    if (ctx.ticket !== undefined && fm.data.ticket !== ctx.ticket) errors.push(`frontmatter ticket must be "${ctx.ticket}" (the ticket of the frozen snapshot)`);
    if (ctx.docs !== undefined) {
      const want = ctx.docs || {}, have = fm.data.docs || {};
      const keys = new Set([...Object.keys(want), ...Object.keys(have)]);
      for (const k of keys) if (want[k] !== have[k]) errors.push(`frontmatter docs[${k}] must be ${want[k] ? `"${want[k]}"` : "absent"} (the documents pinned by the frozen snapshot)`);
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
