// The `files` tracker: tickets are Markdown files in context/backlog/<release>/<ID>.md (architecture §3.4).
// Status is derived (V2-D3): cancelled flag, a run that references the ticket, a matching readiness record, else draft.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { CpError, atomicWrite, atomicWriteJson, reject } from "../util.mjs";
import { DOC_PATHS, parseRelease } from "../docs.mjs";
import { parseTicket, renderTicket, normMeta, SECTION_KEYS } from "../ticket.mjs";
import { readinessState } from "../readiness.mjs";
import { refId, refKey } from "../refs.mjs";
import { mergedRefs } from "../runs.mjs";

export const RELEASE_ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/; // schemas/ticket-v2.schema.json definitions.releaseId
export const CLIENT_ID = /^[A-Za-z0-9_][A-Za-z0-9._:-]{0,127}$/;
const TICKET_ID = /^[A-Z][A-Z0-9]*-\d+$/;
export function assertRelease(rel) {
  if (typeof rel !== "string" || !RELEASE_ID.test(rel)) throw reject("release-invalid", `"${String(rel).slice(0, 60)}" is not a valid release ID (lowercase letters, digits and single hyphens, starting with a letter)`);
  return rel;
}
const ID_FILE = /^([A-Z][A-Z0-9]*)-(\d+)\.md$/;
export const releaseKey = (rel) => String(rel).replace(/-/g, "").toUpperCase();

export class FilesTracker {
  kind = "files";
  statusDerived = true;

  constructor(root, { unplannedRelease = "unplanned" } = {}) {
    this.root = root;
    this.unplanned = unplannedRelease;
    this.base = join(root, "context/backlog");
  }

  ref(id) { return `files:${id}`; }
  releaseDir(rel) { return join(this.base, assertRelease(rel)); }
  releaseDocText(rel) {
    const p = join(this.root, DOC_PATHS.release(rel));
    return existsSync(p) ? readFileSync(p, "utf8") : null;
  }

  listReleases() {
    const ids = new Set(existsSync(this.base) ? readdirSync(this.base).filter((d) => statSync(join(this.base, d)).isDirectory()) : []);
    const rd = join(this.root, DOC_PATHS.releasesDir);
    if (existsSync(rd)) for (const f of readdirSync(rd)) if (f.endsWith(".md")) ids.add(f.slice(0, -3));
    return [...ids].sort().map((id) => ({ id, title: id, ref: `files:${id}` }));
  }

  /** No-op that validates against the release document (the unplanned release needs none). */
  ensureRelease({ id }) {
    assertRelease(id);
    if (id !== this.unplanned && this.releaseDocText(id) === null) throw reject("release-unknown", `there is no release document for "${id}" (${DOC_PATHS.release(id)})`);
    return `files:${id}`;
  }

  ensureEpic({ release, epicId }) {
    const text = this.releaseDocText(release);
    if (text === null || !parseRelease(text).epics.some((e) => e.id === epicId)) throw reject("epic-unknown", `epic ${epicId} is not defined in the ${release} release document`);
    return `files:${release}/${epicId}`;
  }

  /** Every ticket file as { id, release, path }. */
  files() {
    const out = [];
    if (!existsSync(this.base)) return out;
    for (const rel of readdirSync(this.base).sort()) {
      const d = join(this.base, rel);
      if (!statSync(d).isDirectory()) continue;
      for (const f of readdirSync(d).sort()) if (ID_FILE.test(f)) out.push({ id: f.slice(0, -3), release: rel, path: join(d, f) });
    }
    return out;
  }

  locate(ref) {
    const id = refKey(ref);
    const hit = this.files().find((f) => f.id === id);
    if (!hit) throw reject("ticket-not-found", `ticket ${ref} does not exist in context/backlog`);
    return hit;
  }

  load(ref) {
    const hit = this.locate(ref);
    const t = parseTicket(readFileSync(hit.path, "utf8"));
    return { ...t, id: hit.id, release: hit.release, ref: this.ref(hit.id), path: hit.path };
  }

  hasTicket(ref) { try { this.locate(ref); return true; } catch { return false; } }

  runs(ref) {
    const dir = join(this.root, "context/changes");
    const out = [];
    if (!existsSync(dir)) return out;
    const id = refId(ref);
    for (const c of readdirSync(dir)) {
      const p = join(dir, c, "run.json");
      if (!existsSync(p)) continue;
      try { const r = JSON.parse(readFileSync(p, "utf8")); if (typeof r?.source?.ref === "string" && refId(r.source.ref) === id) out.push(r); } catch { /* unreadable run: ignore */ }
    }
    return out;
  }

  /** The tickets (canonical references) whose run closed with a merged PR: the closed archive or, in a fresh clone, the merged mirror. See runs.mjs. */
  mergedRefs() { return mergedRefs(this.root); }

  /**
   * `merged` (optional) is mergedRefs(), so a listing reads the runs once. A ticket whose run merged is done even when the canonical
   * copy of the run was archived or never existed here (a fresh clone has only the mirror); an abandoned or unmerged run is not done
   * and the ticket goes back to ready. A run that is still open decides first.
   */
  derivedStatus(t, merged = null) {
    if (t.cancelled) return "cancelled";
    let done = false;
    for (const r of this.runs(t.ref)) {
      if (r.stage === "closed") { if (r.status === "done") done = true; continue; }
      if (r.stage === "pr-checks" && merged === null) merged = this.mergedRefs(); // a mirror at pr-checks is in review only until it is known to be merged
      if (r.stage === "pr-checks" && merged.has(refId(t.ref))) { done = true; continue; }
      if (["pr-checks", "ready-for-human-approval"].includes(r.stage)) return "in-review";
      if (!["intake", "requirements-approval"].includes(r.stage)) return "in-progress";
    }
    if (done || (merged ?? this.mergedRefs()).has(refId(t.ref))) return "done";
    return readinessState(this.root, t).state === "ready" ? "ready" : "draft";
  }

  toTicket(t) {
    return { ref: t.ref, key: t.id, title: t.title, body: renderTicket(t, { form: "body" }), sections: t.sections, unknownSections: t.unknownSections || [], release: t.release,
      meta: { ...t.meta }, status: this.derivedStatus(t), url: null, updatedAt: new Date(statSync(t.path).mtimeMs).toISOString() };
  }

  getTicket(ref) { return this.toTicket(this.load(ref)); }

  listTickets({ release, epic, status } = {}) {
    const merged = this.mergedRefs();
    return this.files().filter((f) => !release || f.release === release).map((f) => this.load(this.ref(f.id)))
      .filter((t) => !epic || t.meta.epic === epic)
      .map((t) => ({ ref: t.ref, key: t.id, title: t.title, release: t.release, epic: t.meta.epic, status: this.derivedStatus(t, merged) }))
      .filter((t) => !status || t.status === status);
  }

  clientsPath() { return join(this.base, ".clients.json"); }
  /** The clientId index as a Map (no inherited keys). A corrupted entry is an error, not a bogus ref. */
  clients() {
    const m = new Map();
    if (!existsSync(this.clientsPath())) return m;
    let raw;
    try { raw = JSON.parse(readFileSync(this.clientsPath(), "utf8")); } catch (e) { throw reject("clients-index-corrupt", `context/backlog/.clients.json is not valid JSON: ${e.message}`); }
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw reject("clients-index-corrupt", "context/backlog/.clients.json must be a JSON object");
    for (const k of Object.keys(raw)) m.set(k, raw[k]);
    return m;
  }

  nextId(release) {
    assertRelease(release);
    const key = releaseKey(release);
    const dir = this.releaseDir(release);
    const seqPath = join(dir, ".seq");
    let hw = existsSync(seqPath) ? Number(readFileSync(seqPath, "utf8").trim()) || 0 : 0;
    for (const f of existsSync(dir) ? readdirSync(dir) : []) { const m = f.match(ID_FILE); if (m && m[1] === key) hw = Math.max(hw, Number(m[2])); }
    const n = hw + 1;
    mkdirSync(dir, { recursive: true });
    atomicWrite(seqPath, `${n}\n`); // the high-water mark moves before the file exists: an ID is never reused
    return `${key}-${String(n).padStart(3, "0")}`;
  }

  /** `body` is the sections Markdown (the cp-meta block, when present, is ignored); `meta.client_id` makes a retry find the first result. */
  createTicket(args) { return this.createTicketResult(args).ref; }

  /** Like createTicket, but returns { ref, created } so callers know whether a retry found the first result. */
  createTicketResult({ release, epic = null, title, body, meta = {}, sections }) {
    if (!release) throw new CpError("usage", "usage", "createTicket needs a release");
    assertRelease(release);
    const clientId = meta.client_id ?? null;
    if (clientId !== null && (typeof clientId !== "string" || !CLIENT_ID.test(clientId))) throw reject("client-id-invalid", "clientId must be a string of letters, digits, '.', '_', ':' or '-' (max 128 characters)");
    const index = clientId ? this.clients() : null;
    const known = clientId && index.has(clientId) ? index.get(clientId) : null;
    if (known !== null && (typeof known !== "string" || !TICKET_ID.test(known))) throw reject("clients-index-corrupt", `context/backlog/.clients.json has an invalid ticket ID for client "${clientId}"`);
    if (known && this.hasTicket(this.ref(known))) return { ref: this.ref(known), created: false };
    const parsed = sections ? { sections } : parseTicket(`# ${title}\n\n${body}`);
    const id = known || this.nextId(release);
    if (clientId) atomicWriteJson(this.clientsPath(), { ...Object.fromEntries(index), [clientId]: id }); // before the file: a crash retries onto the same ID
    const t = { id, release, status: "draft", title, sections: parsed.sections, meta: normMeta({ ...meta, epic }) };
    atomicWrite(join(this.releaseDir(release), `${id}.md`), renderTicket(t));
    return { ref: this.ref(id), created: true };
  }

  updateTicket(ref, { title, body, sections, meta } = {}) {
    const t = this.load(ref);
    if (title !== undefined) t.title = title;
    if (sections) { for (const k of SECTION_KEYS) if (k in sections) t.sections[k] = sections[k]; }
    else if (body !== undefined) t.sections = parseTicket(`# x\n\n${body}`).sections;
    if (meta) t.meta = normMeta({ ...t.meta, ...meta });
    atomicWrite(t.path, renderTicket(t));
  }

  /** Derived status: only `cancelled` is stored. Returns the derived status. */
  setStatus(ref, status) {
    const t = this.load(ref);
    const want = status === "cancelled";
    if (want !== t.cancelled) { t.cancelled = want; atomicWrite(t.path, renderTicket({ ...t, status: "draft" })); }
    return this.derivedStatus({ ...t, cancelled: want });
  }

  comment(ref, markdown) {
    const t = this.locate(ref);
    const p = t.path.replace(/\.md$/, ".comments.md");
    const old = existsSync(p) ? readFileSync(p, "utf8") : "";
    const marker = String(markdown).match(/<!--\s*cp:[^>]*-->/)?.[0];
    if (marker && old.includes(marker)) return false;
    atomicWrite(p, `${old}${old ? "\n---\n\n" : ""}${markdown}\n`);
    return true;
  }

  linkPr(ref, prUrl) { return this.comment(ref, `PR: ${prUrl}\n<!-- cp:pr:${prUrl} -->`); }

  /** Read-only reachability check for `cp tracker status`. */
  ping() { return { reachable: true }; }
}
