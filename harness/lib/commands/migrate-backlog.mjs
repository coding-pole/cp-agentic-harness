// cp tracker migrate --to github|linear [--dry-run] [--archive]: move the file backlog (context/backlog/) into the tracker the
// profile now names, through createTicket (architecture §11).
//
// - Idempotent: each ticket is created with the client ID `files:<ID>`, so a second run finds the first result and creates nothing.
// - Readiness records stay valid: a ready ticket's record is rewritten under the new ticket's key with the same content hash and
//   approval time. The canonical rendering does not depend on the tracker, so the hash only changes when the ticket's dependencies
//   had to be renamed to the new keys; such a ticket is reported in `needsConfirmation` and is not marked ready.
// - `--archive` (after the user confirmed the result) moves the file backlog to context/backlog/.moved/. It only happens when every
//   ticket has its counterpart in the tracker.
// - It refuses while a run is open on a file ticket: the run references the old ticket.
// It never commits.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteJson, reject, usage } from "../util.mjs";
import { FilesTracker } from "../tracker/files.mjs";
import { getTracker, loadProfileSettings } from "../tracker/index.mjs";
import { syncTicketStatus, trackedWrite, withProjectLock } from "../tracker/sync.mjs";
import { contentHash } from "../ticket.mjs";
import { parseRelease } from "../docs.mjs";
import { readRecord, readinessPaths, writeRecord } from "../readiness.mjs";

const ok = (say, extra) => ({ gate: "tracker migrate", result: "pass", say, ...extra });

const asTicket = (t) => ({ ref: t.ref, id: t.id, release: t.release, title: t.title, sections: t.sections, meta: t.meta });

/** Tickets so that a ticket comes after the tickets it depends on (unknown or cyclic dependencies keep the file order). */
function dependencyOrder(tickets) {
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const out = [], done = new Set(), active = new Set();
  const visit = (t) => {
    if (done.has(t.id) || active.has(t.id)) return;
    active.add(t.id);
    for (const d of t.meta.dependencies || []) if (byId.has(d)) visit(byId.get(d));
    active.delete(t.id);
    done.add(t.id);
    out.push(t);
  };
  tickets.forEach(visit);
  return out;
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

  const open = tickets.filter((t) => source.runs(t.ref).some((r) => r.stage !== "closed")).map((t) => t.id);
  if (open.length) throw reject("runs-open", `runs are open on file tickets: ${open.join(", ")}`, { say: `These tickets have a change in progress: ${open.join(", ")}. Finish or close those changes before moving the backlog.` });

  const plan = dependencyOrder(tickets);
  if (dryRun) {
    const rows = plan.map((t) => ({ ref: t.ref, release: t.release, epic: t.meta.epic, title: t.title, readiness: source.derivedStatus(t) }));
    return ok(`Moving would create ${rows.length} ticket(s) in ${to}${cancelled.length ? ` and skip ${cancelled.length} cancelled` : ""}. Nothing was changed.`, { to, dryRun: true, tickets: rows, skipped: cancelled });
  }

  const result = withProjectLock(root, () => {
    const keys = new Map(); // old ticket ID → new key
    const epicDone = new Set(), relDone = new Set();
    const rows = [];
    const releaseDoc = new Map();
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
      const dependencies = (t.meta.dependencies || []).map((d) => keys.get(d) ?? d);
      const args = { release: rel, epic: epic ?? null, title: t.title, sections: t.sections, meta: { ...t.meta, dependencies, client_id: `files:${t.id}` } };
      const done = source.derivedStatus(t) === "done";
      if (done) args.status = "done";
      const { ref, created } = trackedWrite(root, target, rel, "createTicket", { clientId: args.meta.client_id }, () => (target.createTicketResult ? target.createTicketResult(args) : { ref: target.createTicket(args), created: true }), args);
      const view = target.getTicket(ref);
      keys.set(t.id, view.key);
      const row = { from: t.ref, to: ref, key: view.key, created, readiness: "none" };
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
  const complete = result.length === tickets.length;
  let archived = null;
  if (opts.archive === true && complete && tickets.length + cancelled.length > 0) {
    archived = archive(root, result.map((r) => ({ from: r.from, to: r.to })));
  }
  const created = result.filter((r) => r.created).length;
  return ok(`${created} ticket(s) created in ${to}, ${result.length - created} already there.${needsConfirmation.length ? ` ${needsConfirmation.length} ready ticket(s) changed their dependency names and need to be confirmed as ready again.` : ""}${archived ? ` The file backlog is archived in context/backlog/.moved/.` : ""}${cancelled.length ? ` ${cancelled.length} cancelled ticket(s) were not moved.` : ""}`,
    { to, dryRun: false, tickets: result, created, existing: result.length - created, readinessKept: result.filter((r) => r.readiness === "kept").length, needsConfirmation, skipped: cancelled, archived });
}
