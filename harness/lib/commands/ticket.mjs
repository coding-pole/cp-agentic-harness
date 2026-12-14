// cp ticket create|update|show|list|check|ready, and cp tracker status|test|setup-labels|migrate. Project-level (no change ID).
import { existsSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import { CpError, reject, usage } from "../util.mjs";
import { git, toplevel } from "../git.mjs";
import { canonical, checkReady, contentHash, parseAcs, SECTION_KEYS } from "../ticket.mjs";
import { assertRelease } from "../tracker/files.mjs";
import { getTracker, loadProfileSettings } from "../tracker/index.mjs";
import { trackerDown } from "../tracker/exec.mjs";
import { retryProjectSyncs, syncTicketStatus, trackedWrite, withProjectLock, writeTrackerCache } from "../tracker/sync.mjs";
import { approvedChangePaths } from "./doc-change.mjs";
import { cmdMigrate } from "./migrate-backlog.mjs";
import { dependencyRef } from "../refs.mjs";
import { previousFrom, readRecord, readinessPaths, readinessState, refKey, writeRecord } from "../readiness.mjs";

const need = (v, what) => { if (v === undefined || v === true || v === "") throw usage(what); return String(v); };
const ok = (gate, say, extra = {}) => ({ gate, result: "pass", say, ...extra });

function readJsonFile(path) {
  if (!existsSync(path)) throw usage(`file not found: ${path}`);
  try { return JSON.parse(readFileSync(path, "utf8")); } catch (e) { throw usage(`${path} is not valid JSON: ${e.message}`); }
}

export const open = (root) => {
  const settings = loadProfileSettings(root);
  return { settings, tracker: getTracker(settings, root) };
};

/** The model ticket for a tracker view. */
export const model = (v) => ({ ref: v.ref, id: v.key, release: v.release, title: v.title, sections: v.sections, unknownSections: v.unknownSections || [], meta: v.meta, status: v.status });

export function context(root, tracker, ref) {
  const rec = readRecord(root, ref);
  return { root, ticketExists: (dep) => { const r = dependencyRef(tracker, dep); return r ? tracker.hasTicket(r) : false; }, previous: previousFrom(rec) };
}

const toReasons = (errors) => errors.map((e) => `${e.code}: ${e.say}`);

/** Normalise the JSON input: only known section keys, string values. */
function inputSections(s = {}) {
  const out = {};
  for (const k of SECTION_KEYS) if (k in s) out[k] = Array.isArray(s[k]) ? s[k].join("\n") : String(s[k] ?? "");
  const bad = Object.keys(s).filter((k) => !SECTION_KEYS.includes(k));
  if (bad.length) throw usage(`unknown section(s) in --from: ${bad.join(", ")} (use ${SECTION_KEYS.join(", ")})`);
  return out;
}

function cmdCreate(root, opts) {
  const input = readJsonFile(need(opts.from, "cp ticket create --from <file.json>"));
  const { settings, tracker } = open(root);
  const title = String(input.title || "").trim();
  if (!title) throw usage("the input needs a title");
  const release = input.release || settings.backlog.unplanned_release;
  const adHoc = input.adHoc === true || opts["ad-hoc"] === true;
  if (input.epic === "none" && release !== settings.backlog.unplanned_release) throw usage(`epic "none" is only allowed in the ${settings.backlog.unplanned_release} release`);
  if (adHoc && !input.epic) throw usage(`an ad-hoc ticket needs an epic of ${release}, or epic "none" in the ${settings.backlog.unplanned_release} release`);
  const epic = input.epic && input.epic !== "none" ? input.epic : null;
  const clientId = input.clientId ?? opts["client-id"] ?? null;
  assertRelease(release);
  const sections = { ...Object.fromEntries(SECTION_KEYS.map((k) => [k, ""])), ...inputSections(input.sections) };
  const args = { release, epic, title, sections, meta: { ...(input.meta || {}), ...(clientId ? { client_id: clientId } : {}) } };
  // Backlog writes are serialized across processes and recorded intent-first (S03-F1).
  const { ref, created } = withProjectLock(root, () => {
    trackedWrite(root, tracker, release, "ensureRelease", { id: release }, () => tracker.ensureRelease({ id: release, title: input.releaseTitle || release }), { id: release, title: input.releaseTitle || release });
    if (epic) trackedWrite(root, tracker, release, "ensureEpic", { epicId: epic }, () => tracker.ensureEpic({ release, epicId: epic, title: input.epicTitle || epic }), { release, epicId: epic, title: input.epicTitle || epic });
    return trackedWrite(root, tracker, release, "createTicket", { clientId: clientId ?? null }, () => (tracker.createTicketResult ? tracker.createTicketResult(args) : { ref: tracker.createTicket(args), created: true }), args);
  });
  const t = model(tracker.getTicket(ref));
  return ok("ticket create", created ? `Created ticket ${t.id} (${t.title}).` : `Ticket ${t.id} already exists for this request; nothing new was created.`,
    { ref, key: t.id, created, contentHash: contentHash(t), status: t.status });
}

function cmdUpdate(root, ref, opts) {
  need(ref, "cp ticket update <ref> --from <file.json>");
  const input = readJsonFile(need(opts.from, "cp ticket update <ref> --from <file.json>"));
  const { tracker } = open(root);
  const cur = tracker.getTicket(ref);
  const patch = {};
  if (input.title !== undefined) patch.title = String(input.title);
  if (input.sections) patch.sections = { ...cur.sections, ...inputSections(input.sections) };
  const meta = { ...(input.meta || {}), ...(input.epic !== undefined ? { epic: input.epic } : {}) };
  if (Object.keys(meta).length) patch.meta = meta;
  withProjectLock(root, () => {
    if (patch.meta?.epic) trackedWrite(root, tracker, cur.release, "ensureEpic", { epicId: patch.meta.epic }, () => tracker.ensureEpic({ release: cur.release, epicId: patch.meta.epic }), { release: cur.release, epicId: patch.meta.epic });
    trackedWrite(root, tracker, cur.release, "updateTicket", { ticket: ref }, () => tracker.updateTicket(ref, patch), { ref, patch });
  });
  const t = model(tracker.getTicket(ref));
  const r = readinessState(root, t);
  return ok("ticket update", `Updated ${t.id}.${r.state === "changed-since-ready" ? " It was ready before, so it needs to be confirmed as ready again." : ""}`,
    { ref, key: t.id, contentHash: contentHash(t), readiness: r.state, ...(r.diff ? { diff: r.diff } : {}) });
}

function cmdShow(root, ref) {
  need(ref, "cp ticket show <ref>");
  const { tracker } = open(root);
  const t = model(tracker.getTicket(ref));
  const ctx = context(root, tracker, t.ref);
  const r = readinessState(root, t, ctx);
  const c = checkReady(t, ctx);
  return ok("ticket show", `${t.id}: ${t.title} (${t.status}, readiness ${r.state}).`, {
    ref: t.ref, key: t.id, release: t.release, title: t.title, status: t.status, meta: t.meta, sections: t.sections,
    acs: parseAcs(t.sections.acceptanceCriteria).acs, contentHash: contentHash(t), canonical: canonical(t),
    readiness: r.state, ...(r.diff ? { diff: r.diff } : {}), check: { ok: c.ok, errors: c.errors },
  });
}

function cmdList(root, opts) {
  const { tracker } = open(root);
  const f = {};
  for (const k of ["release", "epic", "status"]) if (typeof opts[k] === "string") f[k] = opts[k];
  const tickets = tracker.listTickets(f);
  if (!Object.keys(f).length) writeTrackerCache(root, tracker, { tickets });
  return ok("ticket list", `${tickets.length} ticket(s).`, { tickets });
}

function cmdCheck(root, ref) {
  need(ref, "cp ticket check <ref>");
  const { tracker } = open(root);
  const t = model(tracker.getTicket(ref));
  const c = checkReady(t, context(root, tracker, t.ref));
  if (!c.ok) {
    throw reject("not-ready", `${t.id} is not ready: ${c.errors.length} problem(s).`, { reasons: toReasons(c.errors), say: `${t.id} is not ready yet. ${c.errors.map((e) => e.say).join(" ")}` });
  }
  return ok("ticket check", `${t.id} passes the readiness check.`, { ref: t.ref, key: t.id, contentHash: contentHash(t) });
}

function commitReady(root, ref, files) {
  const top = toplevel(root);
  if (!top) return { committed: false, reason: "not a git checkout" };
  const paths = files.filter((p) => existsSync(`${root}/${p}`));
  try {
    git(root, ["add", "--", ...paths]);
    if (git(root, ["diff", "--cached", "--name-only", "--", ...paths]) === "") return { committed: false, reason: "nothing to commit" };
    git(root, ["commit", "-m", `cp: ${refKey(ref)} ready\n\nCP-Ready: ${ref}`, "--", ...paths]);
    return { committed: true, sha: git(root, ["rev-parse", "HEAD"]) };
  } catch (e) {
    return { committed: false, reason: `the local commit failed: ${e.message}` };
  }
}

/** Record readiness for one ticket against the hash the user was shown. Throws a reject for a failed check or a stale hash. */
export function readyOne(root, tracker, ref, hash, extraFiles = [], opts = {}) {
  // Readiness writes are serialized across processes (S03-F1): the check, the record, the status and the commit are one step.
  return withProjectLock(root, () => readyOneLocked(root, tracker, ref, hash, extraFiles, opts));
}

function readyOneLocked(root, tracker, ref, hash, extraFiles, { source = "cp ticket ready", relay = "conversation", amendedAcs = [] } = {}) {
  const t = model(tracker.getTicket(ref));
  const c = checkReady(t, context(root, tracker, t.ref));
  // An approved plan amendment may change the text of the ACs it declares; every other ID keeps its text.
  if (amendedAcs.length) c.errors = c.errors.filter((e) => !(e.code === "ac-renumbered" && amendedAcs.some((id) => e.say.startsWith(`${id} `))));
  c.ok = c.errors.length === 0;
  if (!c.ok) throw reject("not-ready", `${t.id} is not ready: ${c.errors.length} problem(s).`, { reasons: toReasons(c.errors), say: `${t.id} cannot be marked ready yet. ${c.errors.map((e) => e.say).join(" ")}` });
  const now = contentHash(t);
  if (hash !== now) {
    const r = readinessState(root, t);
    throw reject("ready-stale", `${t.id} changed after the content the user confirmed (confirmed ${hash.slice(0, 19)}, now ${now.slice(0, 19)}).`, { reasons: [`current content hash ${now}`], say: `${t.id} changed since it was shown. Show the current version and ask for confirmation again.`, diff: r.diff || null, canonical: canonical(t), contentHash: now, key: t.id });
  }
  const record = writeRecord(root, t, { source, relay });
  // The record is durable, so the tracker status follows; a tracker outage queues it and never undoes the readiness.
  const status = syncTicketStatus(root, tracker, t.release || loadProfileSettings(root).backlog.unplanned_release, t.ref, "ready");
  const p = readinessPaths(root, t.ref);
  const files = [p.relJson, p.relMd, ...extraFiles];
  if (tracker.kind === "files") { const f = tracker.locate(t.ref).path; files.push(relative(root, f)); }
  const commit = commitReady(root, t.ref, files);
  return ok("ticket ready", `${t.id} is ready.${commit.committed ? " Recorded with a local commit." : ` No commit made (${commit.reason}).`}`,
    { ref: t.ref, key: t.id, contentHash: now, record: p.relJson, status, commit, acIds: record.acIds });
}

const asList = (v) => (v === undefined || v === true ? [] : Array.isArray(v) ? v : [v]);

function cmdReady(root, ref, opts) {
  if (opts.relay !== "conversation") throw usage("cp ticket ready needs --relay conversation: only a reply the user gave in the conversation can make a ticket ready");
  const refs = asList(opts.ref), hashes = asList(opts.hash);
  const { tracker } = open(root);
  const docPaths = approvedChangePaths(root);
  if (!refs.length) {
    need(ref, "cp ticket ready <ref> --hash <contentHash> --relay conversation");
    if (hashes.length !== 1) throw usage("cp ticket ready needs --hash <the content hash shown to the user>");
    return readyOne(root, tracker, ref, hashes[0], docPaths);
  }
  if (ref) throw usage("give the tickets either as a positional reference or as --ref/--hash pairs, not both");
  if (refs.length !== hashes.length) throw usage("every --ref needs its own --hash");
  if (new Set(refs).size !== refs.length) throw usage("a ticket appears twice in the batch");
  const results = [];
  let carried = false;
  refs.forEach((r, i) => {
    try {
      const out = readyOne(root, tracker, r, hashes[i], carried ? [] : docPaths);
      carried = true;
      results.push({ ref: out.ref, key: out.key, result: "pass", contentHash: out.contentHash, record: out.record, commit: out.commit });
    } catch (e) {
      if (!(e instanceof CpError) || e.result !== "reject") throw e;
      results.push({ ref: r, key: e.extra.key || refKey(r), result: "reject", code: e.code, say: e.extra.say || e.message, reasons: e.extra.reasons || [], ...(e.extra.diff !== undefined ? { diff: e.extra.diff, canonical: e.extra.canonical, contentHash: e.extra.contentHash } : {}) });
    }
  });
  const good = results.filter((r) => r.result === "pass"), bad = results.filter((r) => r.result === "reject");
  if (!bad.length) return ok("ticket ready", `${good.length} ticket(s) are ready.`, { results, readyCount: good.length });
  return { gate: "ticket ready", result: "reject", code: "ready-partial", message: `${good.length} of ${results.length} ticket(s) were marked ready; ${bad.length} were not.`, reasons: bad.map((b) => `${b.key}: ${b.code}`),
    say: `${good.length} of ${results.length} ticket(s) are ready. Not ready: ${bad.map((b) => `${b.key} (${b.code})`).join(", ")}.`, results, readyCount: good.length };
}

export function cmdTicket(root, sub, pos, opts) {
  // Queued tracker writes of earlier commands (a ready status the tracker missed) are retried first and never block this one.
  try { const { settings, tracker } = open(root); retryProjectSyncs(root, tracker, settings); } catch (e) { if (!(e instanceof CpError)) throw e; }
  switch (sub) {
    case "create": return cmdCreate(root, opts);
    case "update": return cmdUpdate(root, pos[0], opts);
    case "show": return cmdShow(root, pos[0]);
    case "list": return cmdList(root, opts);
    case "check": return cmdCheck(root, pos[0]);
    case "ready": return cmdReady(root, pos[0], opts);
    default: throw usage("cp ticket create|update|show|list|check|ready ...");
  }
}

const STATUS_KEYS = ["draft", "ready", "in-progress", "in-review", "done"];

/** Validate the profile's status_map as data: known harness statuses, non-empty names, and cp:* labels for GitHub. */
export function validateStatusMap(settings) {
  const map = settings.tracker.status_map || {};
  const problems = [];
  for (const [k, v] of Object.entries(map)) {
    if (!STATUS_KEYS.includes(k)) problems.push(`status_map has "${k}", which is not a ticket status (use ${STATUS_KEYS.join(", ")}).`);
    else if (typeof v !== "string" || !v.trim() || v.length > 60 || /[\u0000-\u001f]/.test(v)) problems.push(`status_map.${k} must be a state or label name.`);
  }
  const kind = settings.tracker.kind;
  if (kind === "github") for (const k of ["draft", "ready", "in-progress", "in-review"]) { const v = settings.tracker.status_map?.[k]; if (typeof v === "string" && !/^cp:[A-Za-z0-9._-]+$/.test(v)) problems.push(`For GitHub, status_map.${k} must be a cp:* label (got "${v.slice(0, 40)}"); the default is cp:${k}.`); }
  if (kind === "linear" && !settings.tracker.linear?.team) problems.push("tracker.linear.team is missing.");
  if (kind === "github" && !settings.tracker.github?.repo && !settings.repository) problems.push("tracker.github.repo is missing and the profile has no repository ID to default to.");
  return problems;
}

export function cmdTracker(root, sub, opts = {}) {
  if (!["status", "test", "setup-labels", "migrate"].includes(sub)) throw usage("cp tracker status|test|setup-labels|migrate");
  if (sub === "migrate") return cmdMigrate(root, opts);
  const { settings, tracker } = open(root);
  const kind = process.env.CP_TRACKER === "fake" ? "fake" : settings.tracker.kind;
  try {
    if (sub === "setup-labels") {
      if (typeof tracker.setupLabels !== "function") return ok("tracker setup-labels", `The ${kind} tracker has no labels to set up.`, { kind, labels: [] });
      const labels = tracker.setupLabels();
      return ok("tracker setup-labels", `The ${kind} labels are in place (${labels.length}).`, { kind, labels });
    }
    tracker.ping();
    const releases = tracker.listReleases();
    const tickets = tracker.listTickets();
    writeTrackerCache(root, tracker, { tickets, releases });
    if (sub === "test") {
      const mapProblems = validateStatusMap(settings);
      if (mapProblems.length) return { gate: "tracker test", result: "reject", code: "status-map-invalid", message: mapProblems.join(" "), reasons: mapProblems, say: `The tracker's status mapping needs fixing. ${mapProblems.join(" ")}`, kind, reachable: true };
      if (tickets[0]) tracker.getTicket(tickets[0].ref);
      let detail = { problems: [] };
      if (typeof tracker.describe === "function") detail = tracker.describe();
      const blocked = Object.entries(detail.statuses || {}).filter(([, v]) => v === null).map(([k]) => k);
      if (blocked.length) return { gate: "tracker test", result: "reject", code: "status-map-invalid", message: detail.problems.join(" "), reasons: detail.problems, say: `The tracker has no workflow state for ${blocked.join(", ")}. ${detail.problems.join(" ")}`, kind, reachable: true, ...detail };
      return ok("tracker test", `The ${kind} tracker works: read ${tickets.length} ticket(s).${detail.problems.length ? ` ${detail.problems.join(" ")}` : ""}`, { kind, reachable: true, readOnly: true, warnings: detail.problems, ...(detail.statuses ? { statuses: detail.statuses } : {}), ...(detail.states ? { states: detail.states } : {}), ...(detail.labels ? { labels: detail.labels, missingLabels: detail.missing } : {}) });
    }
    const counts = {};
    for (const t of tickets) counts[t.status] = (counts[t.status] || 0) + 1;
    return ok("tracker status", `The ${kind} tracker is reachable with ${tickets.length} ticket(s).`, { kind, reachable: true, counts, total: tickets.length });
  } catch (e) {
    if (trackerDown(e)) {
      return { gate: `tracker ${sub}`, result: "wait", code: e.code, say: e.extra?.say || `The ${kind} tracker can't be reached right now.`, kind, reachable: false, message: e.message, reasons: [] };
    }
    throw e;
  }
}
