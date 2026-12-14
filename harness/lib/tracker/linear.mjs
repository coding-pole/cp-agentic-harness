// The Linear adapter (architecture §3.1, §3.4), through linear-cli >= 4.0 (`linear`). See docs/v2/spikes/S07-linear-cli.md.
// Release = project, epic = project milestone `E-n · <title>`, ticket = issue, status = workflow state through `status_map`.
import { CpError, reject } from "../util.mjs";
import { refKey } from "../readiness.mjs";
import { CLIENT_ID, assertRelease } from "./files.mjs";
import {
  DEFAULT_STATUS_MAP, EPIC_ID, EPIC_TITLE, RELEASE_MARKER, STATE_TYPE_FALLBACK, STATE_TYPE_STATUS, assertStatus, classifyLinear, markerOf,
  isNotFound, parseBody, parseJson, releaseMarker, renderBody, runTool, sectionsOf, sleepMs, trackerDown,
} from "./exec.mjs";

const KEY = /^[A-Z][A-Z0-9]*-[1-9][0-9]*$/;
const TEAM = /^[A-Za-z][A-Za-z0-9]{0,9}$/;
const WORKSPACE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CREATED = /Created issue ([A-Z][A-Z0-9]*-[1-9][0-9]*)\b/;
const PR_URL = /^https:\/\/[^\s<>"]+$/;

export class LinearTracker {
  kind = "linear";
  statusDerived = false;

  constructor({ team, workspace, statusMap, bin = "linear", readbackTries = 3, readbackDelayMs = Number(process.env.CP_TRACKER_READBACK_DELAY_MS ?? 1500) } = {}) {
    if (!team || !TEAM.test(team)) throw new CpError("error", "tracker-config", "tracker.linear.team must be the team key (for example ENG)");
    if (workspace && !WORKSPACE.test(workspace)) throw new CpError("error", "tracker-config", "tracker.linear.workspace is not a valid workspace slug");
    this.team = team;
    this.workspace = workspace || null;
    this.statusMap = { ...DEFAULT_STATUS_MAP, ...(statusMap || {}) };
    this.bin = bin;
    this.tries = readbackTries;
    this.delay = readbackDelayMs;
    this.cache = {};
  }

  // ------------------------------------------------------------ process

  cli(args, { input } = {}) {
    const argv = ["--no-input", ...(this.workspace ? [`--workspace=${this.workspace}`] : []), ...args];
    return runTool(this.bin, argv, { input, classify: classifyLinear });
  }
  json(args, opts) { return parseJson(this.cli([...args, "--json"], opts), `linear ${args.slice(0, 2).join(" ")}`); }
  graphql(query, variables) { return parseJson(this.cli(["api", query, `--variables-json=${JSON.stringify(variables)}`]), "linear api").data; }

  /** Run a write; when linear says the write may have happened (exit 5), `verify()` decides whether it did. */
  guarded(write, verify) {
    try { return write(); } catch (e) {
      if (e instanceof CpError && e.extra?.maybeWritten && verify && this.readback(verify)) return undefined;
      throw e;
    }
  }
  readback(verify) {
    for (let i = 0; i < this.tries; i++) {
      if (i) sleepMs(this.delay);
      try { if (verify()) return true; } catch (e) { if (!trackerDown(e)) throw e; }
    }
    return false;
  }

  key(ref) {
    const k = refKey(ref);
    if (!KEY.test(k)) throw reject("ticket-not-found", `"${String(ref).slice(0, 60)}" is not a Linear issue key`);
    return k;
  }
  ref(key) { return `linear:${key}`; }

  // ------------------------------------------------------------ releases and epics

  projects(fresh = false) {
    if (!fresh && this.cache.projects) return this.cache.projects;
    const list = this.json(["project", "list", `--team=${this.team}`, "--limit=all"]);
    this.cache.projects = list.map((p) => ({ id: p.id, name: p.name, url: p.url, release: String(p.description || "").match(RELEASE_MARKER)?.[1] ?? null })).filter((p) => UUID.test(p.id));
    return this.cache.projects;
  }
  project(releaseId, fresh = false) { return this.projects(fresh).find((p) => p.release === releaseId) ?? null; }
  releaseOfProject(name) { return this.projects().find((p) => p.name === name)?.release ?? null; }

  listReleases() { return this.projects(true).filter((p) => p.release).map((p) => ({ id: p.release, title: p.name, ref: `linear:${p.release}` })); }

  ensureRelease({ id, title = id, description = "" }) {
    assertRelease(id);
    if (this.project(id, true)) return `linear:${id}`;
    const marker = releaseMarker(id);
    const text = `${String(description || title).replace(/\s+/g, " ").slice(0, 255 - marker.length - 1)} ${marker}`;
    this.guarded(() => this.cli(["project", "create", `--team=${this.team}`, `--name=${title}`, `--description=${text}`, "--json", "-y"]), () => this.project(id, true));
    if (!this.project(id, true)) throw new CpError("error", "tracker-response-invalid", `the project for release ${id} was not found after creating it`);
    return `linear:${id}`;
  }

  milestones(project) { return this.json(["milestone", "list", `--project=${project.id}`, "--limit=all"]).filter((m) => typeof m.name === "string"); }

  ensureEpic({ release, epicId, title = epicId }) {
    if (!EPIC_ID.test(String(epicId))) throw reject("epic-invalid", `"${String(epicId).slice(0, 40)}" is not an epic ID (E-n)`);
    const project = this.project(release, true);
    if (!project) throw reject("release-unknown", `the release ${release} does not exist in Linear yet`);
    if (!this.milestones(project).some((m) => m.name.startsWith(`${epicId} · `))) {
      const name = `${epicId} · ${String(title).replace(/\s+/g, " ").trim()}`;
      this.guarded(() => this.cli(["milestone", "create", `--project=${project.id}`, `--name=${name}`, "-y"]), () => this.milestones(project).some((m) => m.name.startsWith(`${epicId} · `)));
    }
    return `linear:${release}/${epicId}`;
  }
  milestoneName(project, epicId) { return this.milestones(project).find((m) => m.name.startsWith(`${epicId} · `))?.name ?? null; }

  // ------------------------------------------------------------ status

  states() {
    if (!this.cache.states) this.cache.states = this.json(["team", "states", this.team]).filter((s) => s && typeof s.name === "string" && typeof s.type === "string");
    return this.cache.states;
  }
  /** The workflow state a status maps to: the mapped name, else the first state of the same type (V2-D20). */
  stateFor(status) {
    const states = this.states();
    const want = this.statusMap[status];
    const byName = want && states.find((s) => s.name.toLowerCase() === String(want).toLowerCase());
    if (byName) return { name: byName.name, fallback: false };
    const type = STATE_TYPE_FALLBACK[status];
    const byType = states.filter((s) => s.type === type).sort((a, b) => (a.position ?? 0) - (b.position ?? 0))[0];
    if (!byType) throw reject("status-unmapped", `the Linear team ${this.team} has no workflow state for "${status}" (mapped to "${want ?? "nothing"}")`);
    return { name: byType.name, fallback: true, wanted: want ?? null };
  }
  statusOf(state) {
    for (const s of ["draft", "ready", "in-progress", "in-review", "done"]) {
      if (this.statusMap[s] && String(this.statusMap[s]).toLowerCase() === state.name.toLowerCase()) return s;
    }
    return STATE_TYPE_STATUS[state.type] ?? "draft";
  }

  /** For `cp tracker test`: every status, the state it will use, and the problems. */
  describe() {
    const statuses = {}, problems = [];
    for (const s of ["draft", "ready", "in-progress", "in-review", "done"]) {
      try {
        const r = this.stateFor(s);
        statuses[s] = r.name;
        if (r.fallback) problems.push(`The Linear team ${this.team} has no "${r.wanted}" state, so ${s} will use "${r.name}". Add the state or map ${s} to an existing one.`);
      } catch (e) { if (e.code !== "status-unmapped") throw e; statuses[s] = null; problems.push(e.message); }
    }
    return { statuses, problems, states: this.states().map((s) => s.name) };
  }

  // ------------------------------------------------------------ tickets

  view(key) { return this.json(["issue", "view", key, "--no-comments"]); }

  toTicket(v) {
    const p = parseBody(v.title, v.description);
    const epic = EPIC_TITLE.exec(v.projectMilestone?.name ?? "")?.[1] ?? null;
    const dep = this.nativeDependencies(v);
    return {
      ref: this.ref(v.identifier), key: v.identifier, title: v.title, body: v.description || "", sections: p.sections, unknownSections: p.unknownSections,
      release: v.project?.name ? this.releaseOfProject(v.project.name) : null,
      meta: { ...p.meta, epic: epic ?? p.meta.epic, ...(dep.deps ? { dependencies: dep.deps } : {}) }, dependencySource: dep.deps ? "native" : "meta", dependenciesIgnored: dep.ignored, status: v.state?.type === "canceled" ? "cancelled" : this.statusOf(v.state || { name: "", type: "backlog" }), url: v.url ?? null, updatedAt: v.updatedAt ?? null,
    };
  }
  /**
   * The blocked-by relations of an issue view (V2-D19: authoritative when readable; cp-meta is the mirror and the fallback).
   * `deps` is null when the view has no readable relation list. Identifiers that are not issue keys are listed in `ignored`.
   */
  nativeDependencies(v) {
    if (!Array.isArray(v.inverseRelations)) return { deps: null, ignored: [] };
    const deps = [], ignored = [];
    for (const r of v.inverseRelations) {
      if (!r || r.type !== "blocks") continue;
      const id = r.issue?.identifier;
      if (typeof id === "string" && KEY.test(id)) { if (!deps.includes(id)) deps.push(id); } else ignored.push(String(id ?? "?").slice(0, 40));
    }
    return { deps, ignored };
  }
  getTicket(ref) { return this.toTicket(this.view(this.key(ref))); }
  hasTicket(ref) {
    try { this.getTicket(ref); return true; } catch (e) { if (isNotFound(e)) return false; throw e; }
  }

  listTickets({ release, epic, status } = {}) {
    const args = ["issue", "query", `--team=${this.team}`, "--limit=all"];
    if (release) {
      const project = this.project(release);
      if (!project) return [];
      args.push(`--project=${project.id}`);
    }
    return this.json(args).filter((i) => KEY.test(i.identifier || "") && i.project?.name && this.releaseOfProject(i.project.name))
      .map((i) => ({
        ref: this.ref(i.identifier), key: i.identifier, title: i.title, release: this.releaseOfProject(i.project.name),
        epic: EPIC_TITLE.exec(i.projectMilestone?.name ?? "")?.[1] ?? null, status: i.state?.type === "canceled" ? "cancelled" : this.statusOf(i.state),
      }))
      .filter((t) => (!epic || t.epic === epic) && (!status || t.status === status));
  }

  /** The issue whose description carries this client ID, from the GraphQL filter (a database filter, not the search index). */
  findByClient(clientId) {
    const hits = [];
    // `contains` also matches longer IDs that include this one, so page through every match (pageInfo) instead of trusting the first page.
    let after = null;
    for (let page = 0; page < 200; page++) {
      const r = this.graphql("query($c: String!, $a: String){ issues(first: 50, after: $a, filter:{ description:{ contains:$c } }) { nodes { identifier description team{key} } pageInfo { hasNextPage endCursor } } }", { c: clientId, a: after }).issues;
      for (const n of r.nodes || []) {
        if (n.team?.key !== this.team || !KEY.test(n.identifier || "")) continue;
        if (parseBody("x", n.description).clientId === clientId) hits.push(n.identifier);
      }
      if (!r.pageInfo?.hasNextPage || !r.pageInfo.endCursor) break;
      after = r.pageInfo.endCursor;
    }
    if (hits.length > 1) throw new CpError("block", "reconcile-ambiguous", `more than one Linear issue carries the client ID ${clientId}: ${hits.join(", ")}`);
    return hits[0] ?? null;
  }

  createTicket(args) { return this.createTicketResult(args).ref; }

  createTicketResult({ release, epic = null, title, body, meta = {}, sections, status = "draft" }) {
    if (!release) throw new CpError("usage", "usage", "createTicket needs a release");
    assertRelease(release);
    assertStatus(status);
    const clientId = meta.client_id ?? null;
    if (clientId !== null && (typeof clientId !== "string" || !CLIENT_ID.test(clientId))) throw reject("client-id-invalid", "clientId must be a string of letters, digits, '.', '_', ':' or '-' (max 128 characters)");
    const found = clientId ? this.findByClient(clientId) : null;
    if (found) { this.mirrorDependencies(found, meta.dependencies); return { ref: this.ref(found), created: false }; }
    const project = this.project(release, true);
    if (!project) throw reject("release-unknown", `the release ${release} does not exist in Linear yet`);
    const milestone = epic ? this.milestoneName(project, epic) ?? (this.ensureEpic({ release, epicId: epic }), this.milestoneName(project, epic)) : null;
    const description = renderBody({ sections: sectionsOf({ sections, body, title }), meta: { ...meta, epic }, clientId });
    const flags = [`--team=${this.team}`, `--title=${String(title).replace(/\s+/g, " ").trim()}`, "--description-file=-", `--project=${project.id}`, `--state=${this.stateFor(status).name}`, "-y"];
    if (milestone) flags.push(`--milestone=${milestone}`);
    let key = null;
    try { key = CREATED.exec(this.cli(["issue", "create", ...flags], { input: description }))?.[1] ?? null; } catch (e) {
      // Exit 5: the issue may exist. Read it back by client ID before anything is retried.
      if (e instanceof CpError && e.extra?.maybeWritten && clientId) {
        for (let i = 0; i < this.tries && !key; i++) { if (i) sleepMs(this.delay); try { key = this.findByClient(clientId); } catch (e2) { if (!trackerDown(e2)) throw e2; } }
        if (key) { this.mirrorDependencies(key, meta.dependencies); return { ref: this.ref(key), created: true, readBack: true }; }
      }
      throw e;
    }
    if (!key && clientId) key = this.findByClient(clientId);
    if (!key) throw new CpError("error", "tracker-response-invalid", "linear did not report the new issue's key");
    this.mirrorDependencies(key, meta.dependencies);
    return { ref: this.ref(key), created: true };
  }

  /**
   * Bring the blocked-by relations in line with `deps` (V2-D19: the relation is what people edit and is read first; cp-meta
   * mirrors it). Missing relations are added; with `prune`, relations not in `deps` are removed (an explicit change of the
   * dependencies by the harness). A missing issue is ignored.
   */
  mirrorDependencies(key, deps = [], { prune = false } = {}) {
    const want = (deps || []).filter((d) => KEY.test(d) && d !== key);
    if (!want.length && !prune) return;
    const have = new Set(this.nativeDependencies(this.view(key)).deps || []);
    for (const d of want) {
      if (have.has(d)) continue;
      try { this.cli(["issue", "relation", "add", key, "blocked-by", d]); } catch (e) { if (!isNotFound(e)) throw e; }
    }
    if (prune) for (const d of have) if (!want.includes(d)) this.cli(["issue", "relation", "delete", key, "blocked-by", d]);
  }

  /**
   * Add blocked-by relations without touching anything else (the migration's repair and its replay): the description, the title, the
   * state and every relation that exists stay. A relation that is there is not added again, so a replay changes nothing.
   * Returns { added, ambiguous }.
   */
  addDependencies(ref, keys) {
    const key = this.key(ref);
    const have = new Set(this.nativeDependencies(this.view(key)).deps || []);
    const added = [];
    for (const d of [...new Set((keys || []).map((k) => String(k).replace(/^#/, "")))]) {
      if (!KEY.test(d) || d === key || have.has(d)) continue;
      try { this.cli(["issue", "relation", "add", key, "blocked-by", d]); added.push(d); } catch (e) { if (!isNotFound(e)) throw e; }
    }
    return { added, ambiguous: null };
  }

  updateTicket(ref, { title, body, sections, meta } = {}) {
    const key = this.key(ref);
    const cur = this.getTicket(ref);
    const nextTitle = title !== undefined ? String(title).replace(/\s+/g, " ").trim() : cur.title;
    const nextSections = sections ? { ...cur.sections, ...sectionsOf({ sections }) } : body !== undefined ? sectionsOf({ body, title: nextTitle }) : cur.sections;
    const nextMeta = { ...cur.meta, ...(meta || {}) };
    const clientId = parseBody(cur.title, cur.body).clientId;
    const description = renderBody({ sections: nextSections, meta: nextMeta, clientId });
    const flags = [`--title=${nextTitle}`, "--description-file=-"];
    if (nextMeta.epic && nextMeta.epic !== cur.meta.epic) {
      const project = this.project(cur.release);
      const name = project && (this.milestoneName(project, nextMeta.epic) ?? (this.ensureEpic({ release: cur.release, epicId: nextMeta.epic }), this.milestoneName(project, nextMeta.epic)));
      if (name) flags.push(`--milestone=${name}`);
    }
    this.guarded(() => this.cli(["issue", "update", key, ...flags], { input: description }), () => this.view(key).description === description);
    this.mirrorDependencies(key, nextMeta.dependencies, { prune: Array.isArray(meta?.dependencies) });
  }

  setStatus(ref, status) {
    const key = this.key(ref);
    assertStatus(status);
    const now = () => this.view(key);
    if (status === "cancelled") {
      if (now().state?.type !== "canceled") this.guarded(() => this.cli(["issue", "cancel", key]), () => now().state?.type === "canceled");
      return "cancelled";
    }
    const { name } = this.stateFor(status);
    const same = (v) => String(v.state?.name).toLowerCase() === name.toLowerCase();
    if (!same(now())) this.guarded(() => this.cli(["issue", "update", key, `--state=${name}`]), () => same(now()));
    return status;
  }

  comment(ref, markdown) {
    const key = this.key(ref);
    const marker = markerOf(markdown);
    const has = () => marker && this.json(["issue", "comment", "list", key]).some((c) => String(c.body).includes(marker));
    if (has()) return false;
    this.guarded(() => this.cli(["issue", "comment", "add", key, "--body-file=-", "-y"], { input: String(markdown) }), () => marker && has());
    return true;
  }

  linkPr(ref, prUrl) {
    const key = this.key(ref);
    if (!PR_URL.test(String(prUrl))) throw reject("pr-url-invalid", "the pull request URL must be an https URL");
    const has = () => (this.view(key).attachments || []).some((a) => a.url === prUrl);
    if (has()) return false;
    this.guarded(() => this.cli(["issue", "link", key, prUrl]), has);
    return true;
  }

  ping() {
    const teams = this.json(["team", "list"]);
    if (!teams.some((t) => t.key === this.team)) throw reject("tracker-team-unknown", `the Linear team ${this.team} was not found in this workspace`);
    return { reachable: true };
  }
}
