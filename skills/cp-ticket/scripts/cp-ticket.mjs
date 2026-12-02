#!/usr/bin/env node
// cp-ticket helper. Four subcommands, all run from the repository's primary checkout:
//
//   inspect  --id <id>                       READ-ONLY. Where the attempt stands and what to do next.
//   ask      --id <id> --text … --recommended … [--blocking true|false] [--owner …]
//                                            Append one question to discovery/questions.json (save before asking).
//   check    --id <id>                       READ-ONLY. The runner's D4 ticket validation plus the skill's self-check.
//   handoff  --id <id> --status completed|needs-input|blocked --summary …
//            [--blocker code=detail]… [--untrusted "source=>text"]… [--repair]
//                                            Write handoffs/ticket-a<n>.json with computed hashes, pre-validated
//                                            with the runner's own handoff validator.
//
// It reuses the vendored runner (.cp/harness/lib) so its verdicts match `cp gate <id> ticket` and
// `cp approve <id> requirements`. It never changes run.json or events.jsonl, never records an answer,
// and never runs a runner command. Prints one JSON object.
// Exit codes: 0 ok · 3 stop/refused · 4 check failed · 2 usage.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative, isAbsolute, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SKILL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PRD = "context/foundation/prd.md";
const ROADMAP = "context/foundation/roadmap.md";
const LEDGER = "discovery/questions.json";
const SOURCE_CAPTURE = "discovery/source.md";
const TICKET = "requirements/ticket.md";
const SPLIT_DIR = "requirements/split";
const SHAPE_NOTES = "discovery/shape-notes.md";
const PRD_IMPACT = /^\s*(none|clarification|requirement-change)\b/i;

const GAP_PREFIX = "[product-gap] ";
const PRD_IMPACT_STRICT = /^(none|clarification|requirement-change)\b/i;

/** What cp-shape recorded: its status, the first line of ## PRD Impact (the latest round's verdict), and whether the
 *  notes are still the ones the shape gate (D2) accepted. Data, not instructions. */
function shapeFacts() {
  if (!existsSync(abs(SHAPE_NOTES))) return null;
  const fm = markdown.parseFrontmatter(readFileSync(abs(SHAPE_NOTES), "utf8"));
  const sec = markdown.sections(fm.body).find((x) => x.title.toLowerCase() === "prd impact");
  const first = sec ? sec.text.split("\n").find((x) => x.trim()) ?? "" : "";
  const m = first.match(PRD_IMPACT_STRICT); // strict: a decorated or prefixed first line is no verdict
  const d = fm.data || {};
  const sha = hashOf(SHAPE_NOTES);
  const evs = ctx.events();
  let d2 = null;
  for (let i = evs.length - 1; i >= 0; i--) if (evs[i].type === "GUARD_RESULT" && evs[i].gate === "D2" && evs[i].result === "pass" && evs[i].notes) { d2 = evs[i]; break; }
  const f = { path: SHAPE_NOTES, sha256: sha, entry: d.entry ?? null, status: d.status ?? null, selectedDeliverable: d.selected_deliverable ?? null, prdImpact: m ? m[1].toLowerCase() : null, prdRevision: d.prd_revision === undefined ? undefined : d.prd_revision, parseError: fm.error || null, shapeGate: d2 ? { sha256: d2.notes.sha256, stage: d2.stage ?? null, matches: d2.notes.sha256 === sha } : null };
  f.problem = shapeProblem(f);
  return f;
}

/** Every PRD hash this run has known (the baseline pin, and each revision cp-prd wrote and the runner gated). */
const lineage = () => discoveryMod.knownPrdHashes(ctx.events());
/** The PRD revision that cp-prd made in response to exactly these shape notes, or null. */
const prdRevisionFor = (shape) => (shape?.sha256 && typeof discoveryMod.prdChangeFor === "function" ? discoveryMod.prdChangeFor(ctx.events(), shape.sha256) : null);

/** Why the shape notes cannot be trusted as the PRD verdict, or null. Fails closed. */
function shapeProblem(f) {
  if (f.parseError) return `shape notes frontmatter is unreadable (${f.parseError})`;
  if (!f.shapeGate) return "no shape gate (D2) pass is recorded for discovery/shape-notes.md, so its content was never accepted by the runner";
  if (!f.shapeGate.matches) return "discovery/shape-notes.md changed after the shape gate (D2) accepted it; run cp-shape again";
  const preD1 = discoveryMod.nullPinAllowed(ctx.events(), f.entry, f.prdRevision); // the one rule shared with cp-shape
  if (run.pins.prd) {
    if (f.prdRevision === undefined) return "shape notes have no prd_revision key";
    // cp-prd revised the PRD in place after the notes were shaped, so the notes may name any PRD revision of this run's lineage.
    if (f.prdRevision !== null && f.prdRevision !== run.pins.prd && !lineage().has(f.prdRevision)) return "shape notes prd_revision is not the run's PRD pin or an earlier revision of it";
    if (f.prdRevision === null && !preD1) return "shape notes carry prd_revision null but were not shaped before the PRD pin";
    if (!preD1 && f.prdImpact === null) return "shape notes have no valid ## PRD Impact verdict (the first line must begin none, clarification or requirement-change); the PRD is pinned, so cp-ticket cannot tell whether a requirement changes";
  }
  return null;
}

/** Question text compared for duplicates: trimmed, inner whitespace collapsed, case-insensitive. */
const normText = (x) => String(x).trim().replace(/^\[product-gap\]\s*/i, "").replace(/\s+/g, " ").toLowerCase(); // the product-gap marker is not part of the question

const BLOCKER_CODES = ["product-gap", "needs-sequencing", "prd-change-required", "prd-revision-mismatch", "prd-missing", "no-baseline", "source-missing", "source-unreadable", "shaping-required"];

// ---------------------------------------------------------------- args and output

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { o._.push(a); continue; }
    const [k, inline] = a.slice(2).split(/=(.*)/s);
    const v = inline !== undefined ? inline : argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[++i] : true;
    if (k === "blocker" || k === "untrusted") (o[k] ||= []).push(v);
    else o[k] = v;
  }
  return o;
}

function out(obj, code = 0) {
  process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
  process.exit(code);
}
const stop = (caseName, detail, clearedBy, extra = {}) => out({ case: caseName, action: "stop", detail, clearedBy, ...extra }, 3);
const usage = (msg) => out({ case: "usage", detail: msg }, 2);

function git(cwd, args) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

const args = parseArgs(process.argv.slice(2));
const sub = args._[0];
if (!["inspect", "ask", "check", "handoff"].includes(sub)) usage("usage: cp-ticket.mjs <inspect|ask|check|handoff> --id <change-id> …");
const id = typeof args.id === "string" ? args.id : null;
if (!id) usage(`usage: cp-ticket.mjs ${sub} --id <change-id> …`);

// ---------------------------------------------------------------- repository, runner, run

const cwd = process.cwd();
const top = git(cwd, ["rev-parse", "--show-toplevel"]);
if (!top) stop("not-a-repo", `${cwd} is not inside a git repository`, "cd into the target repository's primary checkout");
const gitDir = git(cwd, ["rev-parse", "--path-format=absolute", "--git-dir"]);
const commonDir = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
if (gitDir !== commonDir) stop("not-primary", `${top} is a linked worktree; the run folder lives in the primary checkout`, `cd ${resolve(commonDir, "..")}`);
const root = top;
if (!existsSync(join(root, ".cp/harness/bin/cp.mjs"))) stop("runner-missing", ".cp/harness/ not found", `node "<harness source>/install.mjs" ${root}`);

const lib = (p) => import(pathToFileURL(join(root, ".cp/harness/lib", p)).href);
const util = await lib("util.mjs");
const state = await lib("state.mjs");
const validators = await lib("validators.mjs");
const markdown = await lib("markdown.mjs");
const discoveryMod = await lib("commands/discovery.mjs");

// A product gap routes to cp-shape, and the ticket carries the roadmap pins (D3); both need a runner that supports them.
if (!(discoveryMod.SHAPE_ROUTE_REV >= 5) || typeof discoveryMod.discoveryHandoffErrors !== "function" || typeof discoveryMod.knownPrdHashes !== "function" || typeof discoveryMod.prdChangeFor !== "function") {
  stop("runner-too-old", "the vendored runner does not have the cp-prd hand-off routes (needs SHAPE_ROUTE_REV 5)", `node "<harness source>/install.mjs" ${root} --force`);
}
if (!(discoveryMod.ROADMAP_ROUTE_REV >= 7) || typeof discoveryMod.ticketCtx !== "function" || typeof discoveryMod.latestSelection !== "function") {
  stop("runner-too-old", "the vendored runner does not have the sequencing route (cp-roadmap, the roadmap pins on the ticket; needs ROADMAP_ROUTE_REV 7)", `node "<harness source>/install.mjs" ${root} --force`);
}
const roadmapLib = await lib("roadmap.mjs");

if (!util.KEBAB.test(id)) stop("bad-id", `change ID "${id}" is not kebab-case`, "use the change ID from cp-new");
const ctx = new state.RunCtx(root, id);
if (!ctx.exists()) stop("no-run", `context/changes/${id}/run.json does not exist`, `cp-new ${id} …, then cp new and cp gate ${id} baseline`);
try {
  ctx.load();
} catch (e) {
  stop("run-unreadable", e.message, "inspect run.json; only the runner writes it");
}
const run = ctx.run;
const ks = state.killSwitch(root);
const disabled = Boolean(ks && (ks.global || (ks.changes && ks.changes[id])));

const abs = (rel) => ctx.abs(rel);
const hashOf = (rel) => (existsSync(abs(rel)) ? util.fileHash(abs(rel)) : null);
const attempt = ctx.openAttempt();
const ticketAttempt = attempt && attempt.kind === "skill" && attempt.skill === "cp-ticket" ? attempt : null;
const handoffFile = ticketAttempt ? `handoffs/${ticketAttempt.step}-a${ticketAttempt.number}.json` : null;

// ---------------------------------------------------------------- shared facts

function ledger() {
  return ctx.ledger();
}

/** Every handoff*\/requirements.md frozen so far, oldest first. */
function frozenRevisions() {
  if (!existsSync(ctx.dir)) return [];
  return readdirSync(ctx.dir)
    .filter((d) => /^handoff(-r\d+)?$/.test(d) && existsSync(join(ctx.dir, d, "requirements.md")))
    .sort((a, b) => (a === "handoff" ? 1 : Number(a.slice(9))) - (b === "handoff" ? 1 : Number(b.slice(9))))
    .map((d) => {
      const acs = markdown.parseTicket(readFileSync(join(ctx.dir, d, "requirements.md"), "utf8")).acs;
      return { dir: d, acs };
    });
}

const WITHDRAWN = /^\s*>\s*Withdrawn:\s*(AC-\d+)\b/;
function withdrawnIds(ticketText) {
  const sec = markdown.parseTicket(ticketText).sections["acceptance criteria"] || "";
  return sec.split("\n").map((l) => l.match(WITHDRAWN)).filter(Boolean).map((m) => m[1]);
}

function sourceFacts() {
  const s = run.source;
  const f = { kind: s.kind, ref: s.ref, recordedRevision: s.revision ?? null };
  if (s.kind === "spec") {
    const p = isAbsolute(s.ref) ? s.ref : join(root, s.ref);
    const rel = relative(root, p);
    f.path = rel;
    f.inRepo = !rel.startsWith("..") && !isAbsolute(rel);
    f.exists = f.inRepo && existsSync(p);
    f.currentRevision = f.exists ? util.fileHash(p) : null;
    f.matchesRecorded = f.recordedRevision === null ? null : f.currentRevision === f.recordedRevision;
    // Every documentation artifact lives under context/: a spec elsewhere is used through a verbatim copy.
    f.inContext = f.inRepo && rel.split(sep).join("/").startsWith("context/");
    f.captureRequired = f.inRepo && !f.inContext;
  }
  if (existsSync(abs(SOURCE_CAPTURE))) f.capture = { path: SOURCE_CAPTURE, sha256: hashOf(SOURCE_CAPTURE) };
  f.shapeNotes = existsSync(abs(SHAPE_NOTES)) ? SHAPE_NOTES : null;
  return f;
}

function profileTracker() {
  const p = join(root, ".cp/repository-profile.yaml");
  if (!existsSync(p)) return null;
  return validators.validateProfileText(readFileSync(p, "utf8")).profile?.tracker ?? null;
}

function splitFiles() {
  const d = abs(SPLIT_DIR);
  if (!existsSync(d)) return [];
  return readdirSync(d).filter((f) => /^\d{2}-[a-z0-9-]+\.md$/.test(f)).sort().map((f) => `${SPLIT_DIR}/${f}`);
}

/** The exact context `cp gate <id> ticket` passes to validateTicket: the runner's own ticketCtx (it carries the roadmap, the selected slice and the pin). */
function runnerTicketCtx() {
  return discoveryMod.ticketCtx(ctx);
}

/** The slice cp-roadmap selected (D3), its blocking dependencies with the status the roadmap gives each, and what the ticket frontmatter must carry. */
function roadmapFacts() {
  const sel = discoveryMod.latestSelection(ctx.events());
  const src = discoveryMod.roadmapForTicket(ctx); // the foundation roadmap, or the approved copy when only forward status moves differ (re-approval)
  const f = { exists: Boolean(src), sha256: src ? src.hash : null, pinned: run.pins.roadmap, selection: sel, slice: null, ticketFrontmatter: null };
  if (!f.exists) return f;
  const parsed = roadmapLib.parseRoadmap(src.text);
  f.parseErrors = parsed.errors;
  f.matchesPin = f.pinned !== null && f.pinned === f.sha256;
  if (!sel) return f;
  const s = roadmapLib.resolveSlice(parsed, sel.milestone, sel.slice);
  if (!s) { f.sliceProblem = `the selected slice ${sel.slice} does not resolve in the roadmap on disk`; return f; }
  const deps = roadmapLib.sliceDependencies(parsed, s.id);
  f.slice = { id: s.id, milestone: s.milestone, title: s.title, outcome: s.outcome, status: s.status, dependencies: deps };
  // The dependencies to copy into the ticket: a blocking one is satisfied when the pinned roadmap says done; the evidence says where that comes from.
  f.ticketFrontmatter = {
    roadmap_revision: sel.roadmap, milestone: s.milestone, slice: s.id,
    dependencies: deps.map((d) => (d.kind === "blocks" && d.status === "done"
      ? { ref: d.ref, kind: "blocks", satisfied: true, evidence: `roadmap ${short(sel.roadmap)}: ${d.ref} is done` }
      : { ref: d.ref, kind: d.kind, satisfied: false, evidence: null })),
  };
  return f;
}

/** A documentation reference is valid only under context/: repo-relative `context/…` or change-folder-relative. */
function underContext(ref) {
  if (typeof ref !== "string" || !ref || isAbsolute(ref) || ref.split(/[\\/]/).includes("..")) return false;
  if (ref.startsWith("context/")) return existsSync(join(root, ref));
  return existsSync(join(ctx.dir, ref));
}

/** The capture of an outside spec must be a verbatim copy of the spec's current text. */
function captureMatchesSpec(src) {
  if (!src.capture || !src.exists) return false;
  const body = markdown.parseFrontmatter(readFileSync(abs(SOURCE_CAPTURE), "utf8")).body.replace(/^\n+/, "");
  const spec = util.normalizeBytes(readFileSync(join(root, src.path))).toString("utf8");
  return body.replace(/\s+$/, "") === spec.replace(/\s+$/, "");
}

// ---------------------------------------------------------------- check

function check() {
  const errors = [];
  const warnings = [];
  if (!existsSync(abs(TICKET))) return { ok: false, errors: [`${TICKET} does not exist`], warnings, acs: [] };
  const text = readFileSync(abs(TICKET), "utf8");
  const v = validators.validateTicket(text, runnerTicketCtx());
  errors.push(...v.errors.map((e) => `D4: ${e}`));
  const fm = v.frontmatter || {};
  const src = sourceFacts();

  // Source identity and revision.
  if (fm.source_ref !== undefined && fm.source_ref !== run.source.ref) errors.push(`source_ref "${fm.source_ref}" does not equal the run's source ref "${run.source.ref}"`);
  const expectedRev = src.capture?.sha256 ?? (src.kind === "spec" ? src.currentRevision : null);
  if (expectedRev && fm.source_revision !== expectedRev) errors.push(`source_revision must be ${expectedRev} (${src.capture ? SOURCE_CAPTURE : src.path})`);
  if (!expectedRev && src.kind === "ticket") warnings.push(`no ${SOURCE_CAPTURE}: the ticket text this draft is based on is not recorded`);
  if (src.captureRequired) {
    if (!src.capture) errors.push(`spec ${src.path} is outside context/; copy it verbatim to ${SOURCE_CAPTURE} and draft from the copy`);
    else if (!captureMatchesSpec(src)) errors.push(`${SOURCE_CAPTURE} is not a verbatim copy of the current ${src.path}`);
  }

  // AC stability across frozen revisions (Shared Contracts §4: never renumbered).
  const withdrawn = withdrawnIds(text);
  const current = new Set(v.acs);
  const everUsed = new Set();
  for (const r of frozenRevisions()) for (const a of r.acs) everUsed.add(a);
  for (const a of everUsed) if (!current.has(a) && !withdrawn.includes(a)) errors.push(`${a} was in an approved revision; keep it or list it as "> Withdrawn: ${a} — <reason>"`);
  for (const a of withdrawn) if (current.has(a)) errors.push(`${a} is both active and withdrawn`);
  const maxUsed = Math.max(0, ...[...everUsed].map((a) => Number(a.slice(3))));
  const newIds = v.acs.filter((a) => !everUsed.has(a));
  if (maxUsed && newIds.some((a) => Number(a.slice(3)) <= maxUsed)) errors.push(`new AC IDs must be above AC-${maxUsed}; an ID that was approved is never reused`);

  // Dependencies: satisfied needs evidence; unmet blockers make the handoff gate wait.
  const deps = Array.isArray(fm.dependencies) ? fm.dependencies : [];
  for (const d of deps) {
    if (d && d.satisfied === true && !(typeof d.evidence === "string" && d.evidence.trim())) errors.push(`dependency ${d.ref}: satisfied: true needs evidence`);
    if (d && typeof d.ref === "string" && d.ref.startsWith("split/") && !existsSync(abs(`requirements/${d.ref}.md`))) errors.push(`dependency ${d.ref}: requirements/${d.ref}.md does not exist`);
  }
  // A blocking dependency that resolves in the pinned roadmap is met only when the roadmap gives it `done`; the ticket's satisfied/evidence is ignored
  // for it (the one override is a human act in the approval: cp approve --override-dependency). Dependencies outside the roadmap keep satisfied: true with evidence.
  const rmStatus = (ref) => (fm.roadmap_revision && fm.slice ? roadmapLib.sliceDependencies(runnerTicketCtx().roadmap.parsed, fm.slice).find((d) => d.kind === "blocks" && d.ref === ref)?.status ?? null : null);
  for (const d of deps) if (d && d.kind === "blocks" && d.satisfied === true && rmStatus(d.ref) !== null && rmStatus(d.ref) !== "done") warnings.push(`dependency ${d.ref} is ${rmStatus(d.ref)} in the pinned roadmap: the runner ignores satisfied/evidence for a roadmap dependency, so the approval will wait`);
  const unmet = deps.filter((d) => d && d.kind === "blocks" && (rmStatus(d.ref) !== null ? rmStatus(d.ref) !== "done" : !(d.satisfied && d.evidence))).map((d) => d.ref);

  // Documentation references live under context/ (URLs are allowed for design refs).
  for (const a of fm.adrs || []) if (!underContext(a)) errors.push(`ADR ${a} must be a file under context/ (copy it into the change folder, e.g. discovery/adr/)`);
  for (const r of fm.design_refs || []) {
    if (!/^https?:\/\//.test(r) && !underContext(r)) errors.push(`design_ref ${r} must be a URL or a file under context/ (copy it into the change folder, e.g. discovery/design/)`);
  }

  // Every open ledger question is visible in ## Open Questions.
  const oq = markdown.parseTicket(text).sections["open questions"] || "";
  const open = ledger().questions.filter((q) => q.status === "open");
  for (const q of open) if (!new RegExp(`\\b${q.id}\\b`).test(oq)) errors.push(`open ${q.blocking ? "blocking " : ""}question ${q.id} is not listed under ## Open Questions`);

  // cp-shape's verdict on the PRD: a requirement change cannot be ticketed against the pinned PRD until cp-prd has revised it.
  const shape = shapeFacts();
  if (shape?.problem) errors.push(`shape notes: ${shape.problem}`);
  const prdRev = shape?.prdImpact === "requirement-change" ? prdRevisionFor(shape) : null;
  if (shape?.prdImpact === "requirement-change" && !prdRev) errors.push("discovery/shape-notes.md says PRD Impact: requirement-change and no cp-prd revision answers to these notes; stop with a prd-change-required blocker (cp start <id> prd revises the PRD)");
  // The ticket and the PRD it follows are approved as a pair, and the ADRs the PRD revision links are cited by the ticket.
  if (prdRev) {
    for (const a of prdRev.adrs || []) if (!(fm.adrs || []).includes(a)) errors.push(`adrs must cite ${a}: the PRD revision links it (discovery/prd-change.md)`);
    if (fm.prd_revision !== run.pins.prd) errors.push("prd_revision must be the revised PRD (the run's PRD pin moved when cp-prd's revision passed the runner's gate)");
  }

  // The PRD pin still describes the file on disk.
  const prdNow = hashOf(PRD);
  if (!runnerTicketCtx().light && prdNow !== run.pins.prd) errors.push(`${PRD} changed since the baseline gate pinned it (pinned ${short(run.pins.prd)}, now ${short(prdNow)})`);

  return { ok: errors.length === 0, errors, warnings, acs: v.acs, withdrawn, unmetDependencies: unmet, ticketSha256: util.fileHash(abs(TICKET)), splits: splitFiles() };
}

const short = (h) => (h ? String(h).replace("sha256:", "").slice(0, 12) : String(h));

// ---------------------------------------------------------------- inspect

function inspect() {
  const base = { changeId: id, run: { stage: run.stage, status: run.status, blocker: run.blocker }, source: sourceFacts(), tracker: profileTracker() };
  if (disabled) stop("disabled", "the kill switch is on", "a human runs cp enable", base);
  if (!["shaping", "requirements"].includes(run.stage)) stop("wrong-stage", `cp-ticket runs in stage shaping or requirements; the run is in ${run.stage}`, "run the runner's next action (cp status " + id + ")", base);
  if (!ticketAttempt) {
    const other = attempt ? ` (open attempt ${attempt.id} belongs to ${attempt.skill || attempt.kind})` : "";
    stop("no-attempt", `no open cp-ticket attempt${other}`, attempt ? `cp gate ${id} … or cp resume ${id}` : `cp start ${id} ticket`, base);
  }
  if (existsSync(abs(handoffFile))) {
    const errFile = handoffFile.replace(/\.json$/, ".errors.json");
    if (existsSync(abs(errFile)) && ticketAttempt.handoffRepairs > 0) {
      return out({ ...base, case: "handoff-repair", action: "repair-handoff", attempt: attemptInfo(), errors: JSON.parse(readFileSync(abs(errFile), "utf8")).errors, detail: `fix only ${handoffFile} with: cp-ticket.mjs handoff … --repair` });
    }
    stop("handoff-written", `${handoffFile} already exists for this attempt`, `cp gate ${id} ticket`, base);
  }
  const prdPinned = run.pins.prd;
  const prdNow = hashOf(PRD);
  const prd = { path: PRD, pinned: prdPinned, current: prdNow, matches: prdPinned !== null && prdPinned === prdNow };
  if (existsSync(abs(PRD))) {
    const fm = markdown.parseFrontmatter(readFileSync(abs(PRD), "utf8")).data || {};
    Object.assign(prd, { version: fm.version ?? null, status: fm.status ?? null });
  }
  const l = ledger();
  const lerr = validators.validateLedger(l);
  const firstOpen = l.questions.find((q) => q.status === "open") || null;
  const facts = {
    ...base,
    attempt: attemptInfo(),
    prd,
    lightRoute: runnerTicketCtx().light ? run.lightRoute : null,
    roadmap: roadmapFacts(),
    ledger: {
      valid: lerr.length === 0, errors: lerr,
      firstOpen,
      openBlocking: l.questions.filter((q) => q.status === "open" && q.blocking).map((q) => q.id),
      resolved: l.questions.filter((q) => q.status === "resolved").map(({ id: qid, text, answer, answeredBy }) => ({ id: qid, text, answer, answeredBy })),
      nextId: `Q-${Math.max(0, ...l.questions.map((q) => Number(q.id.slice(2)))) + 1}`,
    },
    shape: shapeFacts(),
    ticket: existsSync(abs(TICKET)) ? { exists: true, sha256: hashOf(TICKET), acs: markdown.parseTicket(readFileSync(abs(TICKET), "utf8")).acs } : { exists: false },
    frozen: frozenRevisions(),
    splits: splitFiles(),
    lastRejection: lastRejection(),
    priorHandoffs: priorHandoffs(),
  };
  // Stop cases that still close the attempt with a blocked handoff.
  if (!facts.lightRoute && prdPinned === null) return out({ ...facts, case: "no-baseline", action: "blocked-handoff", blocker: { code: "no-baseline", detail: "run.json has no pinned PRD revision" } }, 3);
  if (!facts.lightRoute && prdNow === null) return out({ ...facts, case: "prd-missing", action: "blocked-handoff", blocker: { code: "prd-missing", detail: `${PRD} no longer exists; the run pinned ${short(prdPinned)}` } }, 3);
  if (!facts.lightRoute && !prd.matches) return out({ ...facts, case: "prd-revision-mismatch", action: "blocked-handoff", blocker: { code: "prd-revision-mismatch", detail: `${PRD} changed after the baseline gate (pinned ${short(prdPinned)}, now ${short(prdNow)}); restore the pinned revision, or revise the PRD through cp-prd and restart the change` } }, 3);
  if (!facts.ledger.valid) return out({ ...facts, case: "ledger-invalid", action: "stop", detail: lerr.join("; "), clearedBy: "repair discovery/questions.json by hand, then cp resume --clear" }, 3);
  if (run.source.kind === "spec" && !facts.source.exists) return out({ ...facts, case: "source-missing", action: "blocked-handoff", blocker: { code: "source-missing", detail: `spec ${run.source.ref} is not readable inside the repository` } }, 3);
  if (run.source.kind === "idea" && !facts.source.shapeNotes) return out({ ...facts, case: "shaping-required", action: "blocked-handoff", blocker: { code: "shaping-required", detail: "an idea needs discovery/shape-notes.md from cp-shape before a requirements artifact can be drafted" } }, 3);
  if (facts.shape?.parseError) return out({ ...facts, case: "shaping-required", action: "blocked-handoff", blocker: { code: "shaping-required", detail: `discovery/shape-notes.md frontmatter is unreadable (${facts.shape.parseError}); cp-shape must repair it` } }, 3);
  if (facts.shape && facts.shape.status !== "complete") return out({ ...facts, case: "shaping-required", action: "blocked-handoff", blocker: { code: "shaping-required", detail: `discovery/shape-notes.md has status ${facts.shape.status ?? "missing"}; cp-shape must finish it before a requirements artifact can be drafted` } }, 3);
  if (facts.shape?.problem) return out({ ...facts, case: "shaping-required", action: "blocked-handoff", blocker: { code: "shaping-required", detail: facts.shape.problem } }, 3);
  const prdRevision = facts.shape?.prdImpact === "requirement-change" ? prdRevisionFor(facts.shape) : null;
  if (facts.shape?.prdImpact === "requirement-change" && !prdRevision) return out({ ...facts, case: "prd-change-required", action: "blocked-handoff", blocker: { code: "prd-change-required", detail: "cp-shape recorded PRD Impact: requirement-change in discovery/shape-notes.md; the PRD must be revised (cp start <id> prd, cp-prd) and approved together with the ticket" } }, 3);
  if (prdRevision) facts.prdChange = { file: "discovery/prd-change.md", sha256: hashOf("discovery/prd-change.md"), prdVersion: prdRevision.prd?.version ?? null, adrs: prdRevision.adrs || [], detail: "cp-prd revised the PRD for these shape notes. The PRD pin is the new revision: write prd_revision as prd.pinned, cite the ADRs under adrs, and follow the revised PRD. The ticket and the PRD are approved together." };
  // A session that died between `ask --gap` and its handoff leaves the marked question open and no handoff.
  const pendingGap = l.questions.filter((q) => q.status === "open" && q.blocking && q.text.startsWith(GAP_PREFIX));
  if (pendingGap.length) return out({ ...facts, case: "ready", action: "product-gap-handoff", pendingGap: pendingGap.map((q) => q.id), detail: `an earlier attempt saved the product gap ${pendingGap.map((q) => q.id).join(", ")} and ended before its handoff: write the blocked handoff now (--blocker "product-gap=<detail>"), and do not draft or ask more` });
  // A draft exists: revise it. Earlier handoffs without a draft (needs-input, or a product-gap that cp-shape closed) mean a first draft.
  const mode = firstOpen ? "resume-question" : facts.ticket.exists ? "revise" : "draft";
  return out({ ...facts, case: "ready", action: mode });
}

function attemptInfo() {
  return { id: ticketAttempt.id, number: ticketAttempt.number, step: ticketAttempt.step, handoffFile, handoffRepairs: ticketAttempt.handoffRepairs || 0 };
}

function lastRejection() {
  const rej = ctx.approvals().filter((a) => a.subject === "requirements" && a.decision === "rejected").pop();
  return rej ? { file: rej.file, approver: rej.approver, note: rej.note, at: rej.at } : null;
}

function priorHandoffs() {
  const d = join(ctx.dir, "handoffs");
  if (!existsSync(d)) return [];
  return readdirSync(d).filter((f) => /^ticket-a\d+\.json$/.test(f)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0])).map((f) => {
    try {
      const h = JSON.parse(readFileSync(join(d, f), "utf8"));
      return { file: `handoffs/${f}`, status: h.status, summary: h.summary, blockers: h.blockers, questions: h.questions };
    } catch {
      return { file: `handoffs/${f}`, status: "unreadable" };
    }
  });
}

// ---------------------------------------------------------------- ask

function ask() {
  if (disabled) stop("disabled", "the kill switch is on", "a human runs cp enable");
  if (!ticketAttempt) stop("no-attempt", "no open cp-ticket attempt; questions are appended only inside an attempt", `cp start ${id} ticket`);
  let text = typeof args.text === "string" ? args.text.trim() : "";
  const recommended = typeof args.recommended === "string" ? args.recommended.trim() : "";
  if (!text || !recommended) usage('usage: ask --id <id> --text "<question>" --recommended "<recommended answer>" [--blocking true|false] [--gap] [--owner <who answers>]');
  // Only --gap adds the marker. A typed marker, in any case, is stripped, so it is never doubled or forged.
  text = text.replace(/^(\[product-gap\]\s*)+/i, "").trim();
  if (!text) usage("the question text is empty");
  if (args.gap === true || args.gap === "true") text = GAP_PREFIX + text; // marks the saved product gap for a fresh session
  if (args.blocking !== undefined && !["true", "false"].includes(String(args.blocking))) usage(`--blocking must be exactly true or false (got "${args.blocking}")`);
  const gapFlag = args.gap === true || args.gap === "true";
  if (gapFlag && args.blocking !== undefined && String(args.blocking) === "false") usage("--gap saves a blocking question");
  const blocking = gapFlag || args.blocking === undefined || String(args.blocking) === "true";
  const owner = typeof args.owner === "string" ? args.owner : blocking ? "approver" : "cp-plan";
  const l = ledger();
  const dup = l.questions.find((q) => q.status === "open" && normText(q.text) === normText(text));
  // --gap on an open duplicate that was saved without the marker marks that question (an open blocking one only).
  if (dup && gapFlag && !dup.text.startsWith(GAP_PREFIX)) {
    if (!dup.blocking) stop("not-blocking", `${dup.id} is a non-blocking question; a product gap is blocking`, "ask a new blocking question with --gap");
    dup.text = GAP_PREFIX + dup.text.trim();
    util.atomicWriteJson(abs(LEDGER), l);
    return out({ case: "marked", question: dup, answerCommand: `node .cp/harness/bin/cp.mjs answer ${id} ${dup.id} --answer "<answer>" --by "<name>"` });
  }
  if (dup) return out({ case: "exists", question: dup, answerCommand: `node .cp/harness/bin/cp.mjs answer ${id} ${dup.id} --answer "<answer>" --by "<name>"` });
  // A resolved question is never asked again: hand back its recorded answer (a gap that cp-shape closed included).
  const done = l.questions.find((q) => q.status === "resolved" && normText(q.text) === normText(text));
  if (done) return out({ case: "already-resolved", question: done });
  const n = Math.max(0, ...l.questions.map((q) => Number(q.id.slice(2)))) + 1;
  const q = { id: `Q-${n}`, text, recommendedAnswer: recommended, blocking, status: "open", owner, askedAt: util.nowIso(), answer: null, answeredBy: null, resolvedAt: null };
  l.questions.push(q);
  const errs = validators.validateLedger(l);
  if (errs.length) stop("ledger-invalid", errs.join("; "), "repair discovery/questions.json by hand");
  util.atomicWriteJson(abs(LEDGER), l);
  out({ case: "appended", question: q, answerCommand: `node .cp/harness/bin/cp.mjs answer ${id} ${q.id} --answer "<answer>" --by "<name>"` });
}

// ---------------------------------------------------------------- handoff

function skillHash() {
  const files = [];
  const walk = (d) => {
    for (const f of readdirSync(d).sort()) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  };
  files.push(join(SKILL_DIR, "SKILL.md"));
  for (const d of ["references", "scripts"]) if (existsSync(join(SKILL_DIR, d))) walk(join(SKILL_DIR, d));
  const parts = files.map((p) => `--- ${relative(SKILL_DIR, p).split(sep).join("/")}\n${util.normalizeBytes(readFileSync(p)).toString("utf8")}`);
  return util.revisionHash(parts.join("\n"));
}

function handoff() {
  if (disabled) stop("disabled", "the kill switch is on", "a human runs cp enable");
  if (!ticketAttempt) stop("no-attempt", "no open cp-ticket attempt", `cp start ${id} ticket`);
  const status = args.status;
  if (!["completed", "needs-input", "blocked"].includes(status)) usage("--status completed|needs-input|blocked");
  const summary = typeof args.summary === "string" ? args.summary.trim() : "";
  if (!summary) usage("--summary is required");
  const repair = args.repair === true;
  if (existsSync(abs(handoffFile)) && !(repair && ticketAttempt.handoffRepairs > 0)) {
    stop("handoff-written", `${handoffFile} already exists; one handoff per attempt`, `cp gate ${id} ticket`);
  }
  if (repair && ticketAttempt.handoffRepairs <= 0) stop("no-repair-pending", "the runner has not opened a handoff repair pass", `cp gate ${id} ticket`);

  const blockers = (args.blocker || []).map((b) => {
    const [code, ...rest] = String(b).split("=");
    return { code: code.trim(), detail: rest.join("=").trim() };
  });
  if (blockers.some((b) => !b.code || !b.detail)) usage("--blocker code=detail");
  const untrusted = (args.untrusted || []).map((u) => {
    const [source, ...rest] = String(u).split("=>");
    return { source: source.trim(), text: rest.join("=>").trim() };
  });
  if (untrusted.some((u) => !u.source || !u.text)) usage('--untrusted "source=>text"');

  const l = ledger();
  const openBlocking = l.questions.filter((q) => q.status === "open" && q.blocking).map((q) => q.id);
  if (blockers.some((b) => b.code === "product-gap") && blockers.some((b) => b.code !== "product-gap")) usage("product-gap must be the only blocker code (the route would drop the others); write one handoff for it");
  const marked = l.questions.filter((q) => q.status === "open" && q.blocking && q.text.startsWith(GAP_PREFIX)).map((q) => q.id);
  // While a saved gap is open the only honest handoff is the blocked product-gap one.
  if (marked.length && !(status === "blocked" && blockers.length && blockers.every((b) => b.code === "product-gap"))) stop("product-gap-pending", `the product gap ${marked.join(", ")} is saved and open: write the blocked handoff --blocker "product-gap=<detail>" (no other status or code)`, `node <skill-dir>/scripts/cp-ticket.mjs handoff --id ${id} --status blocked --blocker "product-gap=<detail>" --summary "<…>"`);
  if (status === "completed" && blockers.length) usage("completed takes no --blocker");
  if (status === "blocked" && !blockers.length) usage("blocked needs at least one --blocker code=detail");
  if (status === "completed" && openBlocking.length) stop("questions-open", `blocking question(s) ${openBlocking.join(", ")} are open`, "use --status needs-input, or wait for cp answer");
  if (status === "needs-input" && !openBlocking.length) stop("no-open-question", "needs-input requires an open blocking question in the ledger", "append one with ask, or use --status completed");
  if (blockers.some((b) => b.code === "needs-sequencing") && blockers.some((b) => b.code !== "needs-sequencing")) usage("needs-sequencing must be the only blocker code (the route would drop the others); write one handoff for it");
  for (const b of blockers) {
    if (!BLOCKER_CODES.includes(b.code)) usage(`blocker code "${b.code}" is not one of: ${BLOCKER_CODES.join(", ")}`);
  }
  if (blockers.some((b) => b.code === "product-gap") && !marked.length) stop("no-open-question", "a product-gap handoff needs the gap saved as an open blocking ledger question marked with ask --gap first", `node <skill-dir>/scripts/cp-ticket.mjs ask --id ${id} --gap --text "<the gap, as one decision>" --recommended "<answer>", then write the handoff`);

  let checkResult = null;
  if (status === "completed") {
    checkResult = check();
    if (!checkResult.ok) out({ case: "check-failed", action: "fix-ticket", ...checkResult }, 4);
  }

  // Inputs: what the draft was based on. Paths follow README decision 7.
  const inputs = [];
  const push = (arr, rel) => { const h = hashOf(rel); if (h) arr.push({ path: rel, sha256: h }); };
  // The PRD is listed only at its pinned revision; a changed PRD is reported as a blocker instead.
  if (hashOf(PRD) && hashOf(PRD) === run.pins.prd) push(inputs, PRD);
  if (checkResult && hashOf(ROADMAP) && /roadmap_revision:\s*"?sha256:/.test(readFileSync(abs(TICKET), "utf8"))) push(inputs, ROADMAP);
  push(inputs, SOURCE_CAPTURE);
  if (run.source.kind === "spec" && /^context\//.test(run.source.ref)) push(inputs, run.source.ref);
  if (existsSync(abs("discovery/shape-notes.md"))) push(inputs, "discovery/shape-notes.md");
  if (existsSync(abs("discovery/prd-change.md"))) push(inputs, "discovery/prd-change.md");
  push(inputs, LEDGER);

  const outputs = [];
  if (status === "completed") {
    push(outputs, TICKET);
    for (const s of splitFiles()) push(outputs, s);
  }
  if (existsSync(abs(LEDGER))) push(outputs, LEDGER);
  if (existsSync(abs(SOURCE_CAPTURE))) push(outputs, SOURCE_CAPTURE);

  const h = {
    schemaVersion: 1, changeId: id, step: ticketAttempt.step, attempt: ticketAttempt.number,
    skill: "cp-ticket", skillHash: skillHash(),
    inputs, outputs, status, summary,
    blockers: status === "blocked" ? blockers : [],
    // A product-gap handoff lists the saved gap questions only; other open blocking questions stay in the ledger.
    questions: status === "completed" ? [] : blockers.some((b) => b.code === "product-gap") ? marked : openBlocking,
    untrustedInstructions: untrusted,
  };

  // Pre-validate exactly as cp gate does (steps.mjs cmdGateSkill → validateHandoff).
  const p = run.pins, hd = ctx.handoffDirName(), pinned = {};
  if (p.requirements) pinned[`${hd}/requirements.md`] = p.requirements;
  if (p.prd) { pinned[`${hd}/prd.md`] = p.prd; pinned[PRD] = p.prd; }
  if (p.roadmap) pinned[`${hd}/roadmap.md`] = p.roadmap;
  const errors = validators.validateHandoff(h, {
    run, attempt: ticketAttempt, expectedSkill: "cp-ticket",
    ledgerIds: new Set(l.questions.map((q) => q.id)),
    revisionOf: (rel) => hashOf(rel), pinned, requiredInputs: [],
  });
  if (!errors.length) errors.push(...discoveryMod.discoveryHandoffErrors(ctx, "ticket", h));
  if (errors.length) out({ case: "handoff-invalid", action: "stop", errors, handoff: h }, 4);
  util.atomicWriteJson(abs(handoffFile), h);
  out({
    case: "written", file: handoffFile, handoff: h,
    unmetDependencies: checkResult?.unmetDependencies ?? [],
    operatorRunsNext: `node .cp/harness/bin/cp.mjs gate ${id} ticket`,
    runnerWillRoute: blockers.some((b) => b.code === "needs-sequencing") ? `sequencing (run active): cp start ${id} roadmap, then cp-roadmap writes or revises the roadmap and selects one slice` : blockers.some((b) => b.code === "product-gap") ? `return to shaping (run active); next: cp start ${id} shape, then answer ${marked[0]}` : status === "completed" ? "D4, then requirements-approval (waiting on approver)" : status === "needs-input" ? `wait question-open; first open blocking question ${openBlocking[0]}` : `block ${blockers[0].code}`,
  });
}

// ---------------------------------------------------------------- dispatch

if (sub === "inspect") inspect();
else if (sub === "ask") ask();
else if (sub === "check") {
  if (!["shaping", "requirements", "requirements-approval"].includes(run.stage)) stop("wrong-stage", `run is in ${run.stage}`, `cp status ${id}`);
  const r = check();
  out({ case: r.ok ? "pass" : "fail", ...r }, r.ok ? 0 : 4);
} else handoff();
