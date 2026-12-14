// The `fake` tracker: an in-memory tracker persisted in a JSON file (CP_TRACKER_STATE), for tests.
// Knobs live in the state file: fail { "<op>": "message" } makes the op raise tracker-unavailable before it
// does anything; partial { "<op>": true } performs the write and then raises (the write may have happened).
// foreignEdit() changes a ticket the way another person would, without going through the harness.
import { existsSync, readFileSync } from "node:fs";
import { CpError, atomicWriteJson, reject } from "../util.mjs";
import { parseTicket, renderTicket, normMeta, SECTION_KEYS } from "../ticket.mjs";
import { releaseKey } from "./files.mjs";
import { refKey } from "../readiness.mjs";

export class FakeTracker {
  kind = "fake";
  statusDerived = false;

  constructor(path, { prefix = "files" } = {}) {
    if (!path) throw new CpError("error", "tracker", "CP_TRACKER_STATE must point to a JSON file for the fake tracker");
    this.path = path;
    this.prefix = prefix;
  }

  load() {
    const s = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : {};
    return { releases: {}, epics: {}, tickets: {}, seq: {}, calls: [], fail: {}, partial: {}, ...s };
  }
  save(s) { atomicWriteJson(this.path, s); }

  op(name, args, fn, { write = false } = {}) {
    const s = this.load();
    s.calls.push({ op: name, args });
    if (s.fail[name] || s.fail["*"]) {
      this.save(s);
      throw new CpError("wait", "tracker-unavailable", `fake ${name} failed: ${s.fail[name] || s.fail["*"]}`);
    }
    const r = fn(s);
    this.save(s);
    if (write && s.partial[name]) throw new CpError("wait", "tracker-unavailable", `fake ${name} failed after the write (it may have happened)`);
    return r;
  }

  ref(key) { return `${this.prefix}:${key}`; }
  find(s, ref) {
    const t = s.tickets[refKey(ref)];
    if (!t) throw reject("ticket-not-found", `ticket ${ref} does not exist`);
    return t;
  }

  /** Test helper: someone else edits the ticket in the tracker. */
  foreignEdit(ref, { title, sections, meta } = {}) {
    const s = this.load(); const t = this.find(s, ref);
    if (title !== undefined) t.title = title;
    if (sections) Object.assign(t.sections, sections);
    if (meta) t.meta = normMeta({ ...t.meta, ...meta });
    t.updatedAt = new Date().toISOString();
    this.save(s);
  }

  listReleases() { return this.op("listReleases", {}, (s) => Object.values(s.releases).map((r) => ({ id: r.id, title: r.title, ref: `${this.prefix}:${r.id}` }))); }
  ensureRelease({ id, title = id }) { return this.op("ensureRelease", { id }, (s) => { s.releases[id] ??= { id, title }; return `${this.prefix}:${id}`; }, { write: true }); }
  ensureEpic({ release, epicId, title = epicId }) { return this.op("ensureEpic", { release, epicId }, (s) => { s.epics[`${release}/${epicId}`] ??= { release, epicId, title }; return `${this.prefix}:${release}/${epicId}`; }, { write: true }); }

  view(t) {
    return { ref: this.ref(t.key), key: t.key, title: t.title, body: renderTicket({ ...t, clientId: t.clientId }, { form: "body" }), sections: t.sections, release: t.release,
      meta: { ...t.meta }, status: t.status, url: null, updatedAt: t.updatedAt };
  }
  getTicket(ref) { return this.op("getTicket", { ref }, (s) => this.view(this.find(s, ref))); }
  hasTicket(ref) { try { this.getTicket(ref); return true; } catch (e) { if (e.result === "wait") throw e; return false; } }

  listTickets({ release, epic, status } = {}) {
    return this.op("listTickets", { release, epic, status }, (s) => Object.values(s.tickets)
      .filter((t) => (!release || t.release === release) && (!epic || t.meta.epic === epic) && (!status || t.status === status))
      .map((t) => ({ ref: this.ref(t.key), key: t.key, title: t.title, release: t.release, epic: t.meta.epic, status: t.status })));
  }

  createTicket(args) { return this.createTicketResult(args).ref; }

  /** Idempotent by meta.client_id; returns { ref, created } so a retry can tell it found the first result. */
  createTicketResult({ release, epic = null, title, body, meta = {}, sections, status = "draft" }) {
    return this.op("createTicket", { release, title }, (s) => {
      const clientId = meta.client_id ?? null;
      if (clientId) { const hit = Object.values(s.tickets).find((t) => t.clientId === clientId); if (hit) return { ref: this.ref(hit.key), created: false }; }
      const n = (s.seq[release] || 0) + 1;
      s.seq[release] = n;
      const key = `${releaseKey(release)}-${String(n).padStart(3, "0")}`;
      const parsed = sections ? { sections } : parseTicket(`# ${title}\n\n${body}`);
      s.tickets[key] = { key, release, title, sections: parsed.sections, meta: normMeta({ ...meta, epic }), clientId, status, comments: [], pr: null, updatedAt: new Date().toISOString() };
      return { ref: this.ref(key), created: true };
    }, { write: true });
  }

  updateTicket(ref, { title, body, sections, meta } = {}) {
    return this.op("updateTicket", { ref }, (s) => {
      const t = this.find(s, ref);
      if (title !== undefined) t.title = title;
      if (sections) { for (const k of SECTION_KEYS) if (k in sections) t.sections[k] = sections[k]; }
      else if (body !== undefined) t.sections = parseTicket(`# x\n\n${body}`).sections;
      if (meta) t.meta = normMeta({ ...t.meta, ...meta });
      t.updatedAt = new Date().toISOString();
    }, { write: true });
  }

  /** Additive: the dependencies are added to the ones the ticket has, nothing else changes. */
  addDependencies(ref, keys) {
    return this.op("addDependencies", { ref, keys }, (s) => {
      const t = this.find(s, ref);
      const have = new Set((t.meta.dependencies || []).map((d) => String(d).replace(/^#/, "")));
      const added = [...new Set((keys || []).map((d) => String(d).replace(/^#/, "")))].filter((d) => !have.has(d));
      if (added.length) { t.meta = normMeta({ ...t.meta, dependencies: [...(t.meta.dependencies || []), ...added] }); t.updatedAt = new Date().toISOString(); }
      return { added, ambiguous: null };
    }, { write: true });
  }

  setStatus(ref, status) { return this.op("setStatus", { ref, status }, (s) => { this.find(s, ref).status = status; return status; }, { write: true }); }

  comment(ref, markdown) {
    return this.op("comment", { ref }, (s) => {
      const t = this.find(s, ref);
      const marker = String(markdown).match(/<!--\s*cp:[^>]*-->/)?.[0];
      if (marker && t.comments.some((c) => c.includes(marker))) return false;
      t.comments.push(markdown);
      return true;
    }, { write: true });
  }

  linkPr(ref, prUrl) { return this.op("linkPr", { ref, prUrl }, (s) => { this.find(s, ref).pr = prUrl; }, { write: true }); }
  ping() { return this.op("ping", {}, () => ({ reachable: true })); }
}
