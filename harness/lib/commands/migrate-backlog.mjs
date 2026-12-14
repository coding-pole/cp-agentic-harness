// cp tracker migrate --to github|linear [--dry-run] [--archive]: move the file backlog (context/backlog/) into the tracker the
// profile now names, through createTicket (architecture §11).
//
// - Idempotent: each ticket is created with the client ID `files:<ID>`, so a second run finds the first result and creates nothing.
// - Readiness records stay valid: a ready ticket's record is rewritten under the new ticket's key with the same content hash and
//   approval time. The canonical rendering does not depend on the tracker, so the hash only changes when the ticket's dependencies
//   had to be renamed to the new keys; such a ticket is reported in `needsConfirmation` and is not marked ready.
// - Blocking dependencies are kept as edges. A file ticket lists them bare (`MVP-001`, as release planning writes them) or qualified
//   (`files:MVP-001`); both name the same file ticket and are renamed to the key the tracker gave it. After each ticket the tracker is asked
//   what it recorded and the intended edges are compared with it: a missing edge is added (existing edges, also ones somebody added in the
//   tracker, stay), also on a ticket an earlier run created. The edge is added by an additive tracker operation that changes only the
//   dependency representation (never a whole-ticket rewrite), so text somebody wrote on the ticket meanwhile survives, and a replay
//   of an interrupted write asks the tracker again instead of applying an older body. A dependency line the harness cannot read
//   unambiguously is left as it is and reported (`ambiguous`). A dependency that cannot be moved (it names a cancelled or unknown file ticket,
//   or one of another tracker) is kept as written and reported in `dependencyProblems`; the move is then not complete.
// - `--archive` (after the user confirmed the result) moves the file backlog to context/backlog/.moved/. It only happens when every
//   ticket has its counterpart in the tracker and every blocking dependency was verified there.
// - It refuses while a run is open on a file ticket: the run references the old ticket.
// It never commits.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteJson, reject, usage } from "../util.mjs";
import { FilesTracker } from "../tracker/files.mjs";
import { qualifyRef } from "../refs.mjs";
import { isClosedRun } from "../runs.mjs";
import { getTracker, loadProfileSettings } from "../tracker/index.mjs";
import { syncTicketStatus, trackedWrite, withProjectLock } from "../tracker/sync.mjs";
import { contentHash } from "../ticket.mjs";
import { parseRelease } from "../docs.mjs";
import { readRecord, readinessPaths, writeRecord } from "../readiness.mjs";

const ok = (say, extra) => ({ gate: "tracker migrate", result: "pass", say, ...extra });

/**
 * Make sure the tracker holds the intended blocking edges of `ref`. `view` is what it returned; its dependencies are read the way the
 * adapter reads them (the native relation first). A missing edge is added with the adapter's additive operation: only the dependency
 * representation changes (the `Depends on:` line and its cp-meta mirror on GitHub, a blocked-by relation on Linear), so an edge somebody
 * else added stays and so does everything else somebody wrote on the ticket since it was created. The write is queued with what is needed
 * to redo it, and a redo asks the tracker again for what is missing instead of applying an older body or list.
 * Returns { view, missing, added, ambiguous }: `missing` is what is still not recorded after the attempt, `ambiguous` says why the
 * tracker's own dependency text was left alone.
 */
function verifyDependencies(root, target, release, ref, view, edges) {
  const have = (v) => new Set((v.meta?.dependencies || []).map((d) => String(d).replace(/^#/, "")));
  const toAdd = edges.filter((k) => !have(view).has(k));
  if (!toAdd.length) return { view, missing: [], added: [], ambiguous: null };
  if (typeof target.addDependencies !== "function") throw reject("tracker-unsupported", `the ${target.kind} tracker cannot add a dependency without rewriting the ticket`);
  const done = trackedWrite(root, target, release, "addDependencies", { ticket: ref }, () => target.addDependencies(ref, toAdd), { ref, add: toAdd });
  const after = target.getTicket(ref);
  const recorded = have(after);
  return { view: after, missing: edges.filter((k) => !recorded.has(k)), added: toAdd.filter((k) => recorded.has(k)), ambiguous: done?.ambiguous ?? null };
}

const asTicket = (t) => ({ ref: t.ref, id: t.id, release: t.release, title: t.title, sections: t.sections, meta: t.meta });

/** The file ticket ID a dependency names, whether it is written bare (`MVP-001`) or qualified (`files:MVP-001`); null for anything else. */
export function fileDependencyId(dep) {
  const q = qualifyRef(String(dep), "files");
  return q?.startsWith("files:") ? q.slice("files:".length) : null;
}

/** Tickets so that a ticket comes after the tickets it depends on (unknown or cyclic dependencies keep the file order). */
function dependencyOrder(tickets) {
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const out = [], done = new Set(), active = new Set();
  const visit = (t) => {
    if (done.has(t.id) || active.has(t.id)) return;
    active.add(t.id);
    for (const d of t.meta.dependencies || []) { const id = fileDependencyId(d); if (id && byId.has(id)) visit(byId.get(id)); }
    active.delete(t.id);
    done.add(t.id);
    out.push(t);
  };
  tickets.forEach(visit);
  return out;
}

/**
 * Split the dependencies of a file ticket for the move: `edges` are the tracker keys of file tickets that were moved (each in the
 * order the ticket lists them), `listed` is the dependency list to create the ticket with (moved ones renamed, everything else as
 * written) and `problems` names what cannot be an edge in the tracker.
 */
function resolveDependencies(t, keys, known, cancelled) {
  const edges = [], listed = [], problems = [];
  for (const d of t.meta.dependencies || []) {
    const id = fileDependencyId(d);
    if (id !== null && keys.has(id)) { edges.push(keys.get(id)); listed.push(keys.get(id)); continue; }
    listed.push(d);
    if (id !== null && cancelled.has(id)) problems.push({ dependency: d, reason: "cancelled", say: `${t.id} depends on ${id}, which is cancelled and is not moved` });
    else if (id !== null && known.has(id)) problems.push({ dependency: d, reason: "not-moved", say: `${t.id} depends on ${id}, which has no counterpart in the tracker yet` });
    else problems.push({ dependency: d, reason: id === null ? "unmappable" : "missing", say: id === null ? `${t.id} lists the dependency ${d}, which is not a file ticket and cannot be moved` : `${t.id} depends on ${id}, which is not in the file backlog` });
  }
  return { edges: [...new Set(edges)], listed, problems };
}

function archive(root, mapping) {
  const base = join(root, "context", "backlog");
  const moved = join(base, ".moved");
  mkdirSync(moved, { recursive: true });
  const releases = [];
  for (const name of existsSync(base) ? readdirSync(base).sort() : []) {
    if (name.startsWith(".") && name !== ".clients.json") continue;
    const from = join(base, name);
    if (name === ".clients.json") { renameSync(from, join(moved, name)); continue; }
    if (!statSync(from).isDirectory()) continue;
    const to = join(moved, name);
    mkdirSync(to, { recursive: true });
    for (const f of readdirSync(from)) renameSync(join(from, f), join(to, f));
    rmdirSync(from);
    releases.push(name);
  }
  atomicWriteJson(join(moved, "migration.json"), { movedAt: new Date().toISOString(), tickets: mapping });
  return releases;
}

export function cmdMigrate(root, opts) {
  const to = opts.to;
  if (typeof to !== "string" || !["github", "linear"].includes(to)) throw usage("cp tracker migrate --to github|linear [--dry-run] [--archive]");
  const dryRun = opts["dry-run"] === true;
  const settings = loadProfileSettings(root);
  if (settings.tracker.kind !== to) {
    throw reject("tracker-not-switched", `the profile names the ${settings.tracker.kind} tracker, not ${to}`, { say: `The repository profile does not use ${to} yet. Connect ${to} first, then move the tickets.` });
  }
  const target = getTracker(settings, root);
  const source = new FilesTracker(root, { unplannedRelease: settings.backlog.unplanned_release });
  const all = source.files().map((f) => source.load(source.ref(f.id)));
  const cancelled = all.filter((t) => t.cancelled).map((t) => t.id);
  const tickets = all.filter((t) => !t.cancelled);

  // A run that merged (its mirror on the base branch, or its closed archive) is over; only an open run blocks the move.
  const open = tickets.filter((t) => source.runs(t.ref).some((r) => r.stage !== "closed" && !isClosedRun(root, r.changeId, r))).map((t) => t.id);
  if (open.length) throw reject("runs-open", `runs are open on file tickets: ${open.join(", ")}`, { say: `These tickets have a change in progress: ${open.join(", ")}. Finish or close those changes before moving the backlog.` });

  const plan = dependencyOrder(tickets);
  if (dryRun) {
    const merged = source.mergedRefs();
    const known = new Set(all.map((t) => t.id)), gone = new Set(cancelled), planned = new Map(plan.map((t) => [t.id, t.id]));
    const rows = plan.map((t) => ({ ref: t.ref, release: t.release, epic: t.meta.epic, title: t.title, readiness: source.derivedStatus(t, merged), dependencyProblems: resolveDependencies(t, planned, known, gone).problems }));
    const problems = rows.flatMap((r) => r.dependencyProblems.map((p) => ({ ticket: r.ref, ...p })));
    return ok(`Moving would create ${rows.length} ticket(s) in ${to}${cancelled.length ? ` and skip ${cancelled.length} cancelled` : ""}.${problems.length ? ` ${problems.length} dependency(ies) cannot be moved: ${problems.map((p) => p.say).join("; ")}.` : ""} Nothing was changed.`, { to, dryRun: true, tickets: rows, skipped: cancelled, dependencyProblems: problems });
  }

  const result = withProjectLock(root, () => {
    const keys = new Map(); // old ticket ID → new key
    const epicDone = new Set(), relDone = new Set();
    const rows = [];
    const releaseDoc = new Map();
    const known = new Set(all.map((t) => t.id)), gone = new Set(cancelled);
    for (const t of plan) {
      const rel = t.release;
      if (!relDone.has(rel)) {
        relDone.add(rel);
        trackedWrite(root, target, rel, "ensureRelease", { id: rel }, () => target.ensureRelease({ id: rel, title: rel }), { id: rel, title: rel });
      }
      const epic = t.meta.epic;
      if (epic && !epicDone.has(`${rel}/${epic}`)) {
        epicDone.add(`${rel}/${epic}`);
        if (!releaseDoc.has(rel)) { const text = source.releaseDocText(rel); releaseDoc.set(rel, text === null ? [] : parseRelease(text).epics); }
        const title = releaseDoc.get(rel).find((e) => e.id === epic)?.title || epic;
        trackedWrite(root, target, rel, "ensureEpic", { epicId: epic }, () => target.ensureEpic({ release: rel, epicId: epic, title }), { release: rel, epicId: epic, title });
      }
      const { edges, listed: dependencies, problems } = resolveDependencies(t, keys, known, gone);
      const args = { release: rel, epic: epic ?? null, title: t.title, sections: t.sections, meta: { ...t.meta, dependencies, client_id: `files:${t.id}` } };
      const done = source.derivedStatus(t) === "done";
      if (done) args.status = "done";
      const { ref, created } = trackedWrite(root, target, rel, "createTicket", { clientId: args.meta.client_id }, () => (target.createTicketResult ? target.createTicketResult(args) : { ref: target.createTicket(args), created: true }), args);
      let view = target.getTicket(ref);
      keys.set(t.id, view.key);
      // What the tracker recorded is compared with what was intended; a ticket an earlier run created is checked like a new one.
      const repaired = verifyDependencies(root, target, rel, ref, view, edges);
      view = repaired.view;
      const row = { from: t.ref, to: ref, key: view.key, created, readiness: "none", dependencies: { intended: edges, recorded: edges.filter((k) => !repaired.missing.includes(k)), ...(repaired.added.length ? { added: repaired.added } : {}) } };
      const unverified = [...problems, ...repaired.missing.map((k) => (repaired.ambiguous
        ? { dependency: k, reason: "ambiguous", say: `${t.id}: the dependency ${k} was not added on ${view.key} because ${repaired.ambiguous}; fix the dependency line there and run the move again` }
        : { dependency: k, reason: "not-recorded", say: `${t.id}: the tracker did not record the dependency ${k} on ${view.key}` }))];
      if (unverified.length) row.dependencyProblems = unverified;
      const rec = readRecord(root, t.ref);
      if (rec) {
        const now = contentHash(asTicket({ ...view, id: view.key }));
        if (rec.record.contentHash === now) {
          const already = readRecord(root, ref);
          if (!already || already.record.contentHash !== now) writeRecord(root, { ...asTicket({ ...view, id: view.key }), ref }, { source: rec.record.source, relay: rec.record.relay, now: rec.record.approvedAt });
          if (!done) syncTicketStatus(root, target, rel, ref, "ready");
          row.readiness = "kept";
        } else row.readiness = "needs-confirmation";
      }
      rows.push(row);
    }
    return rows;
  });

  const needsConfirmation = result.filter((r) => r.readiness === "needs-confirmation").map((r) => r.from);
  const dependencyProblems = result.flatMap((r) => (r.dependencyProblems || []).map((p) => ({ ticket: r.from, ...p })));
  const complete = result.length === tickets.length && dependencyProblems.length === 0;
  let archived = null;
  if (opts.archive === true && complete && tickets.length + cancelled.length > 0) {
    archived = archive(root, result.map((r) => ({ from: r.from, to: r.to })));
  }
  const created = result.filter((r) => r.created).length;
  return ok(`${created} ticket(s) created in ${to}, ${result.length - created} already there.${needsConfirmation.length ? ` ${needsConfirmation.length} ready ticket(s) changed their dependency names and need to be confirmed as ready again.` : ""}${dependencyProblems.length ? ` ${dependencyProblems.length} blocking dependency(ies) are not in the tracker as edges, so the file backlog was not archived: ${dependencyProblems.map((p) => p.say).join("; ")}.` : ""}${archived ? ` The file backlog is archived in context/backlog/.moved/.` : ""}${cancelled.length ? ` ${cancelled.length} cancelled ticket(s) were not moved.` : ""}`,
    { to, dryRun: false, tickets: result, created, existing: result.length - created, readinessKept: result.filter((r) => r.readiness === "kept").length, needsConfirmation, dependencyProblems, complete, skipped: cancelled, archived });
}
