// Readiness records (contracts-v2 §4.7): context/readiness/<key>.json and the canonical snapshot <key>.md.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, atomicWriteJson, nowIso, CpError } from "./util.mjs";
import { validate } from "./schema.mjs";
import { canonical, checkReady, contentHash, diffCanonical, parseAcs, parseTicket } from "./ticket.mjs";

/** `files:MVP-001` → `MVP-001`; `github:#42` and `github:42` → `42`. */
export function refKey(ref) {
  const k = String(ref).includes(":") ? String(ref).slice(String(ref).indexOf(":") + 1) : String(ref);
  return k.replace(/^#/, "");
}
export const readinessPaths = (root, ref) => {
  const k = refKey(ref);
  return { json: join(root, "context/readiness", `${k}.json`), md: join(root, "context/readiness", `${k}.md`), relJson: `context/readiness/${k}.json`, relMd: `context/readiness/${k}.md`, snapshot: `readiness/${k}.md` };
};

/** The record and its snapshot text, or null. */
export function readRecord(root, ref) {
  const p = readinessPaths(root, ref);
  if (!existsSync(p.json)) return null;
  const record = JSON.parse(readFileSync(p.json, "utf8"));
  const snapshot = existsSync(p.md) ? readFileSync(p.md, "utf8") : null;
  return { record, snapshot };
}

/** The ACs (id and text) of the snapshot, for the renumbering check. */
export function previousFrom(rec) {
  if (!rec?.snapshot) return null;
  return { acs: parseAcs(parseTicket(rec.snapshot).sections.acceptanceCriteria).acs };
}

/** Write the record and snapshot. `ticket` carries .ref. Returns the record. */
export function writeRecord(root, ticket, { source = "cp ticket ready", relay = "conversation", now = nowIso() } = {}) {
  if (!ticket.ref) throw new CpError("error", "readiness", "a ticket reference is required to write a readiness record");
  const p = readinessPaths(root, ticket.ref);
  const acIds = parseAcs(ticket.sections.acceptanceCriteria).acs.map((a) => a.id);
  const record = { schemaVersion: 1, ticket: ticket.ref, contentHash: contentHash(ticket), acIds, approvedAt: now, source, relay, snapshot: p.snapshot };
  const errs = validate("readiness", record);
  if (errs.length) throw new CpError("error", "readiness-invalid", `readiness record is invalid: ${errs.join("; ")}`);
  atomicWrite(p.md, canonical(ticket));
  atomicWriteJson(p.json, record);
  return record;
}

/**
 * ready | not-ready | changed-since-ready | no-record.
 * `ctx` (optional, as for checkReady) lets a matching record fall back to not-ready when the ticket no longer passes the check.
 */
export function readinessState(root, ticket, ctx) {
  const rec = readRecord(root, ticket.ref);
  if (!rec) return { state: "no-record" };
  const now = contentHash(ticket);
  if (rec.record.contentHash !== now) {
    const snap = rec.snapshot ?? "";
    return { state: "changed-since-ready", diff: diffCanonical(snap, canonical(ticket)), record: rec.record, contentHash: now };
  }
  if (ctx) {
    const c = checkReady(ticket, { ...ctx, previous: previousFrom(rec) });
    if (!c.ok) return { state: "not-ready", errors: c.errors, record: rec.record, contentHash: now };
  }
  return { state: "ready", record: rec.record, contentHash: now };
}
