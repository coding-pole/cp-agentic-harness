// The GitHub Issues adapter (architecture §3.1, §3.4), through `gh`. See docs/v2/spikes/S07-linear-cli.md.
// Release = milestone, epic = issue labelled `epic` titled `E-n · <title>`, ticket = issue in the milestone attached as a
// sub-issue of its epic, status = a `cp:*` label plus open or closed.
import { CpError, reject, sha256Hex } from "../util.mjs";
import { refKey } from "../readiness.mjs";
import { CLIENT_ID, assertRelease } from "./files.mjs";
import {
  EPIC_ID, EPIC_TITLE, GITHUB_STATUS_LABELS, RELEASE_MARKER, assertStatus, classifyGh, isNotFound, markerOf, parseBody, parseJson,
  releaseMarker, renderBody, runTool, sectionsOf, trackerDown,
} from "./exec.mjs";

const REPO = /^(?!\.{1,2}\/)[A-Za-z0-9_.-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;
const NUMBER = /^[1-9][0-9]*$/;
const PR_URL = /^https:\/\/[^\s<>"]+$/;
const ISSUE_URL = /\/issues\/([1-9][0-9]*)\s*$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9:._ -]{0,49}$/;
const FIELDS = "number,title,body,state,stateReason,labels,milestone,url,updatedAt";

/** Locate dependency lines in prose, keeping byte offsets for a body-only update. */
function dependencyLines(body) {
  const found = [];
  let fence = null, offset = 0;
  for (const raw of body.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
    } else if (marker) {
      fence = marker[1];
    } else {
      const m = /^([ \t]*Depends on:)([ \t]*)(.*?)(\r?)$/i.exec(raw);
      if (m) { m.index = offset; found.push(m); }
    }
    offset += raw.length + 1;
  }
  return found;
}

export class GithubTracker {
  kind = "github";
  statusDerived = false;

  constructor({ repo, statusMap, bin = "gh" } = {}) {
    if (!repo || !REPO.test(repo)) throw new CpError("error", "tracker-config", "tracker.github.repo must be owner/repo");
    this.repo = repo;
    this.bin = bin;
    this.labels = { ...GITHUB_STATUS_LABELS };
    for (const [k, v] of Object.entries(statusMap || {})) if (k in GITHUB_STATUS_LABELS && typeof v === "string" && LABEL.test(v) && /^cp:/.test(v)) this.labels[k] = v;
    this.cache = {};
  }

  gh(args, { input } = {}) { return runTool(this.bin, args, { input, classify: (_s, stderr) => classifyGh(stderr) }); }
  json(args, opts) { return parseJson(this.gh(args, opts), `gh ${args.slice(0, 2).join(" ")}`); }
  api(path, extra = []) { return this.gh(["api", `repos/${this.repo}${path ? `/${path}` : ""}`, ...extra]); }

  guarded(write, verify) {
    try { return write(); } catch (e) {
      if (e instanceof CpError && e.extra?.maybeWritten && verify) { try { if (verify()) return undefined; } catch (e2) { if (!trackerDown(e2)) throw e2; } }
      throw e;
    }
  }

  number(ref) {
    const n = refKey(ref);
    if (!NUMBER.test(n)) throw reject("ticket-not-found", `"${String(ref).slice(0, 60)}" is not a GitHub issue number`);
    return n;
  }
  ref(n) { return `github:${n}`; }

  // ------------------------------------------------------------ labels

  ensureLabels() {
    if (this.cache.labels) return;
    const all = [["epic", "An epic: a group of tickets"], ...Object.values(this.labels).map((l) => [l, "Harness ticket status"])];
    for (const [name, description] of all) this.gh(["label", "create", name, "-R", this.repo, "--force", `--description=${description}`]);
    this.cache.labels = true;
    return all.map(([n]) => n);
  }
  /** `cp tracker setup-labels`: idempotent. Returns the label names. */
  setupLabels() { this.cache.labels = false; return this.ensureLabels(); }

  describe() {
    const have = new Set(this.json(["label", "list", "-R", this.repo, "--limit=500", "--json=name"]).map((l) => l.name));
    const need = ["epic", ...Object.values(this.labels)];
    const missing = need.filter((l) => !have.has(l));
    return { labels: need, missing, problems: missing.length ? [`The repository is missing the labels ${missing.join(", ")}. They are created when the harness first writes, or by setting the labels up.`] : [] };
  }

  // ------------------------------------------------------------ releases and epics

  milestones(fresh = false) {
    if (!fresh && this.cache.milestones) return this.cache.milestones;
    const pages = this.json(["api", `repos/${this.repo}/milestones?state=all&per_page=100`, "--paginate", "--slurp"]);
    this.cache.milestones = pages.flat().filter((m) => m && typeof m.title === "string").map((m) => ({ number: m.number, title: m.title, release: String(m.description || "").match(RELEASE_MARKER)?.[1] ?? null }));
    return this.cache.milestones;
  }
  milestone(releaseId, fresh = false) { return this.milestones(fresh).find((m) => m.release === releaseId) ?? null; }

  listReleases() { return this.milestones(true).filter((m) => m.release).map((m) => ({ id: m.release, title: m.title, ref: `github:${m.release}` })); }

  ensureRelease({ id, title = id, description = "" }) {
    assertRelease(id);
    if (this.milestone(id, true)) return `github:${id}`;
    const body = `${String(description || title).trim()}\n\n${releaseMarker(id)}`;
    this.guarded(() => this.api("milestones", ["-f", `title=${title}`, "-f", `description=${body}`]), () => this.milestone(id, true));
    if (!this.milestone(id, true)) throw new CpError("error", "tracker-response-invalid", `the milestone for release ${id} was not found after creating it`);
    return `github:${id}`;
  }

  epicIssues(milestone) {
    return this.json(["issue", "list", "-R", this.repo, `--milestone=${milestone.title}`, "--label=epic", "--state=all", "--limit=500", `--json=number,title`])
      .filter((i) => EPIC_TITLE.test(i.title || ""));
  }
  epicNumber(release, epicId) {
    const m = this.milestone(release);
    return m ? this.epicIssues(m).find((i) => i.title.startsWith(`${epicId} · `))?.number ?? null : null;
  }

  ensureEpic({ release, epicId, title = epicId, body = "" }) {
    if (!EPIC_ID.test(String(epicId))) throw reject("epic-invalid", `"${String(epicId).slice(0, 40)}" is not an epic ID (E-n)`);
    const m = this.milestone(release, true);
    if (!m) throw reject("release-unknown", `the release ${release} does not exist on GitHub yet`);
    if (this.epicNumber(release, epicId) === null) {
      this.ensureLabels();
      const name = `${epicId} · ${String(title).replace(/\s+/g, " ").trim()}`;
      this.guarded(() => this.gh(["issue", "create", "-R", this.repo, `--title=${name}`, "--body-file=-", `--milestone=${m.title}`, "--label=epic", `--label=${this.labels.draft}`], { input: String(body || `Epic ${epicId}`) }), () => this.epicNumber(release, epicId) !== null);
    }
    return `github:${release}/${epicId}`;
  }

  // ------------------------------------------------------------ tickets

  statusOf(i) {
    if (String(i.state).toUpperCase() === "CLOSED") return String(i.stateReason).toUpperCase() === "NOT_PLANNED" ? "cancelled" : "done";
    const names = new Set((i.labels || []).map((l) => l.name));
    for (const s of ["in-review", "in-progress", "ready", "draft"]) if (names.has(this.labels[s])) return s;
    return "draft";
  }
  releaseOf(i) { return String(i.milestone?.description || "").match(RELEASE_MARKER)?.[1] ?? null; }
  isEpic(i) { return (i.labels || []).some((l) => l.name === "epic"); }

  toTicket(i) {
    const p = parseBody(i.title, i.body);
    const dep = GithubTracker.readDepends(i.body);
    return { ref: this.ref(i.number), key: String(i.number), title: i.title, body: i.body || "", sections: p.sections, unknownSections: p.unknownSections, release: this.releaseOf(i),
      meta: dep.deps ? { ...p.meta, dependencies: dep.deps } : p.meta, dependencySource: dep.deps ? "native" : "meta", dependenciesIgnored: dep.ignored, status: this.statusOf(i), url: i.url ?? null, updatedAt: i.updatedAt ?? null };
  }
  view(n) { return this.json(["issue", "view", n, "-R", this.repo, `--json=${FIELDS}`]); }
  getTicket(ref) {
    const i = this.view(this.number(ref));
    if (this.isEpic(i)) throw reject("ticket-not-found", `#${i.number} is an epic, not a ticket`);
    return this.toTicket(i);
  }
  hasTicket(ref) {
    try { this.getTicket(ref); return true; } catch (e) { if (isNotFound(e)) return false; throw e; }
  }

  issuesOf(milestone) {
    const args = ["issue", "list", "-R", this.repo, "--state=all", "--limit=500", `--json=${FIELDS}`];
    if (milestone) args.push(`--milestone=${milestone.title}`);
    return this.json(args);
  }

  listTickets({ release, epic, status } = {}) {
    let issues;
    if (release) { const m = this.milestone(release); if (!m) return []; issues = this.issuesOf(m); } else issues = this.issuesOf(null);
    return issues.filter((i) => !this.isEpic(i) && this.releaseOf(i))
      .map((i) => ({ ref: this.ref(i.number), key: String(i.number), title: i.title, release: this.releaseOf(i), epic: parseBody(i.title, i.body).meta.epic, status: this.statusOf(i) }))
      .filter((t) => (!epic || t.epic === epic) && (!status || t.status === status));
  }

  findByClient(clientId, milestone) {
    const hits = this.issuesOf(milestone).filter((i) => !this.isEpic(i) && parseBody(i.title, i.body).clientId === clientId).map((i) => i.number);
    if (hits.length > 1) throw new CpError("block", "reconcile-ambiguous", `more than one GitHub issue carries the client ID ${clientId}: ${hits.map((n) => `#${n}`).join(", ")}`);
    return hits[0] ?? null;
  }

  /** Attach issue `n` as a sub-issue of the epic. Idempotent: an existing parent is left (or replaced when `replace`). */
  attach(n, epicNumber, { replace = false } = {}) {
    let parent = null;
    try { parent = Number(parseJson(this.api(`issues/${n}/parent`), "gh api parent").number); } catch (e) { if (!isNotFound(e)) throw e; }
    if (parent === Number(epicNumber)) return;
    const id = this.api(`issues/${n}`, ["--jq=.id"]).trim();
    if (!NUMBER.test(id)) throw new CpError("error", "tracker-response-invalid", "gh did not return the issue's ID");
    this.api(`issues/${epicNumber}/sub_issues`, ["-F", `sub_issue_id=${id}`, ...(replace || parent ? ["-F", "replace_parent=true"] : [])]);
  }

  /**
   * The `Depends on:` line of a body (V2-D19: the native form is authoritative when it can be read; cp-meta is the mirror and the
   * fallback). Returns { deps, ignored }: `deps` is null when the line cannot be read (it has entries but none is an issue number),
   * so the caller falls back to cp-meta; a missing line or `none` reads as no dependencies. Malformed entries are listed in `ignored`.
   */
  static readDepends(body) {
    const [m] = dependencyLines(String(body ?? ""));
    if (!m) return { deps: [], ignored: [] };
    const tokens = m[3].split(/[\s,]+/).filter(Boolean);
    if (tokens.length === 1 && /^none$/i.test(tokens[0])) return { deps: [], ignored: [] };
    const deps = [], ignored = [];
    for (const tk of tokens) { const n = /^#([1-9][0-9]*)$/.exec(tk)?.[1]; if (n) { if (!deps.includes(n)) deps.push(n); } else ignored.push(tk.slice(0, 40)); }
    return deps.length || !ignored.length ? { deps, ignored } : { deps: null, ignored };
  }

  /**
   * Add blocking dependencies to a body and change nothing else: the one `Depends on:` line gets the missing issue numbers appended
   * (an existing entry, also a malformed one, stays as written; `none` is replaced), or the line is added in front when the body has
   * none. The `dependencies:` list of the cp-meta mirror gets them too when it can be edited as a plain JSON list. Every other byte of
   * the body, unknown headings and free Markdown included, is returned as it was.
   *
   * Ambiguous representations are not touched: more than one `Depends on:` line, or a line whose entries are not issue numbers (the
   * reader cannot tell what it means). Then `ambiguous` says why and `body` is the input.
   * Returns { body, added, ambiguous }.
   */
  static addDependsEdges(body, keys) {
    const text = String(body ?? "");
    const want = [...new Set((keys || []).map((d) => String(d).replace(/^#/, "")).filter((d) => NUMBER.test(d)))];
    const lines = dependencyLines(text);
    if (lines.length > 1) return { body: text, added: [], ambiguous: "the issue has more than one `Depends on:` line, so it is unclear which one holds the dependencies" };
    const have = new Set();
    let out, line = lines[0] ?? null;
    if (line) {
      const read = GithubTracker.readDepends(line[0]);
      if (read.deps === null) return { body: text, added: [], ambiguous: `the \`Depends on:\` line lists ${read.ignored.join(", ") || "entries"} and no issue number, so the harness did not change it` };
      read.deps.forEach((d) => have.add(d));
    }
    const add = want.filter((d) => !have.has(d));
    if (!add.length) return { body: text, added: [], ambiguous: null };
    const tags = add.map((d) => `#${d}`).join(", ");
    if (line) {
      const [whole, head, space, content, cr] = line;
      const none = /^none$/i.test(content.trim());
      const joined = none || !content.trim() ? tags : `${content.replace(/[\s,]+$/, "")}, ${tags}`;
      out = text.slice(0, line.index) + `${head}${space || " "}${joined}${cr}` + text.slice(line.index + whole.length);
    } else {
      const eol = text.match(/\r?\n/)?.[0] ?? "\n";
      out = `Depends on: ${tags}${eol}${eol}${text}`;
    }
    return { body: GithubTracker.mirrorMetaDependencies(out, add), added: add, ambiguous: null };
  }

  /** Add keys to the `dependencies:` list of the cp-meta block, only when there is one block with one JSON list of strings in it. */
  static mirrorMetaDependencies(body, keys) {
    const blocks = [...body.matchAll(/```cp-meta[\s\S]*?```/g)];
    if (blocks.length !== 1) return body;
    const [block] = blocks;
    const found = [...block[0].matchAll(/^dependencies: (\[.*\])(\r?)$/gm)];
    if (found.length !== 1) return body;
    let list;
    try { list = JSON.parse(found[0][1]); } catch { return body; }
    if (!Array.isArray(list) || !list.every((d) => typeof d === "string")) return body;
    const bare = new Set(list.map((d) => d.replace(/^#/, "")));
    const next = [...list, ...keys.filter((k) => !bare.has(k))];
    if (next.length === list.length) return body;
    const at = block.index + found[0].index;
    return body.slice(0, at) + `dependencies: ${JSON.stringify(next)}${found[0][2]}` + body.slice(at + found[0][0].length);
  }

  /**
   * Add blocking edges to the ticket without rewriting anything else (the migration's repair, and its replay). Reads the latest body
   * and edits only the dependency representation (addDependsEdges), so a retry never reapplies an older whole body, and a second call
   * changes nothing. Title, labels, milestone, parent and every other part of the body stay. Returns { added, ambiguous }.
   */
  addDependencies(ref, keys) {
    const n = this.number(ref);
    const cur = this.view(n);
    if (this.isEpic(cur)) throw reject("ticket-not-found", `#${cur.number} is an epic, not a ticket`);
    const r = GithubTracker.addDependsEdges(cur.body, keys);
    if (!r.added.length) return { added: [], ambiguous: r.ambiguous };
    this.guarded(() => this.gh(["issue", "edit", n, "-R", this.repo, "--body-file=-"], { input: r.body }), () => this.view(n).body === r.body);
    return { added: r.added, ambiguous: null };
  }

  /** The `Depends on:` line is what GitHub readers (and people editing the issue) see; cp-meta mirrors it. */
  static dependsLine(deps = []) {
    const nums = (deps || []).map((d) => String(d).replace(/^#/, "")).filter((d) => NUMBER.test(d));
    return nums.length ? `Depends on: ${nums.map((d) => `#${d}`).join(", ")}\n\n` : "";
  }

  createTicket(args) { return this.createTicketResult(args).ref; }

  createTicketResult({ release, epic = null, title, body, meta = {}, sections, status = "draft" }) {
    if (!release) throw new CpError("usage", "usage", "createTicket needs a release");
    assertRelease(release);
    assertStatus(status);
    const clientId = meta.client_id ?? null;
    if (clientId !== null && (typeof clientId !== "string" || !CLIENT_ID.test(clientId))) throw reject("client-id-invalid", "clientId must be a string of letters, digits, '.', '_', ':' or '-' (max 128 characters)");
    const m = this.milestone(release, true);
    if (!m) throw reject("release-unknown", `the release ${release} does not exist on GitHub yet`);
    const epicNumber = epic ? this.epicNumber(release, epic) ?? (this.ensureEpic({ release, epicId: epic }), this.epicNumber(release, epic)) : null;
    let n = clientId ? this.findByClient(clientId, m) : null;
    const existed = n !== null;
    if (n === null) {
      this.ensureLabels();
      const text = GithubTracker.dependsLine(meta.dependencies) + renderBody({ sections: sectionsOf({ sections, body, title }), meta: { ...meta, epic }, clientId });
      const labels = status === "done" || status === "cancelled" ? [] : [`--label=${this.labels[status]}`];
      const out = this.guarded(() => this.gh(["issue", "create", "-R", this.repo, `--title=${String(title).replace(/\s+/g, " ").trim()}`, "--body-file=-", `--milestone=${m.title}`, ...labels], { input: text }),
        clientId ? () => this.findByClient(clientId, m) !== null : null);
      n = out === undefined ? (clientId ? this.findByClient(clientId, m) : null) : Number(ISSUE_URL.exec(out)?.[1]) || null;
      if (n === null && clientId) n = this.findByClient(clientId, m);
      if (n === null) throw new CpError("error", "tracker-response-invalid", "gh did not report the new issue's number");
      if (status === "done" || status === "cancelled") this.setStatus(this.ref(n), status);
    }
    if (epicNumber !== null) this.attach(n, epicNumber);
    return { ref: this.ref(n), created: !existed };
  }

  updateTicket(ref, { title, body, sections, meta } = {}) {
    const n = this.number(ref);
    const cur = this.getTicket(ref);
    const nextTitle = title !== undefined ? String(title).replace(/\s+/g, " ").trim() : cur.title;
    const nextSections = sections ? { ...cur.sections, ...sectionsOf({ sections }) } : body !== undefined ? sectionsOf({ body, title: nextTitle }) : cur.sections;
    const nextMeta = { ...cur.meta, ...(meta || {}) };
    const clientId = parseBody(cur.title, cur.body).clientId;
    const text = GithubTracker.dependsLine(nextMeta.dependencies) + renderBody({ sections: nextSections, meta: nextMeta, clientId });
    this.guarded(() => this.gh(["issue", "edit", n, "-R", this.repo, `--title=${nextTitle}`, "--body-file=-"], { input: text }), () => this.view(n).body === text);
    if (nextMeta.epic && nextMeta.epic !== cur.meta.epic) {
      const e = this.epicNumber(cur.release, nextMeta.epic) ?? (this.ensureEpic({ release: cur.release, epicId: nextMeta.epic }), this.epicNumber(cur.release, nextMeta.epic));
      if (e !== null) this.attach(n, e, { replace: true });
    }
  }

  setStatus(ref, status) {
    const n = this.number(ref);
    assertStatus(status);
    const cur = this.view(n);
    const closed = String(cur.state).toUpperCase() === "CLOSED";
    const statusLabels = new Set(Object.values(this.labels));
    const onIssue = (cur.labels || []).map((l) => l.name).filter((l) => statusLabels.has(l));
    if (status === "done" || status === "cancelled") {
      const reason = status === "done" ? "completed" : "not planned";
      if (onIssue.length) this.gh(["issue", "edit", n, "-R", this.repo, ...onIssue.map((l) => `--remove-label=${l}`)]);
      if (!closed || this.statusOf(cur) !== status) {
        if (closed) this.gh(["issue", "reopen", n, "-R", this.repo]);
        this.guarded(() => this.gh(["issue", "close", n, "-R", this.repo, `--reason=${reason}`]), () => this.statusOf(this.view(n)) === status);
      }
      return status;
    }
    if (closed) this.gh(["issue", "reopen", n, "-R", this.repo]);
    const want = this.labels[status];
    const remove = onIssue.filter((l) => l !== want);
    if (!onIssue.includes(want) || remove.length) {
      this.ensureLabels();
      this.guarded(() => this.gh(["issue", "edit", n, "-R", this.repo, ...(onIssue.includes(want) ? [] : [`--add-label=${want}`]), ...remove.map((l) => `--remove-label=${l}`)]), () => this.statusOf(this.view(n)) === status);
    }
    return status;
  }

  comments(n) { return this.json(["issue", "view", n, "-R", this.repo, "--json=comments"]).comments || []; }

  comment(ref, markdown) {
    const n = this.number(ref);
    const marker = markerOf(markdown);
    const has = () => marker && this.comments(n).some((c) => String(c.body).includes(marker));
    if (has()) return false;
    this.guarded(() => this.gh(["issue", "comment", n, "-R", this.repo, "--body-file=-"], { input: String(markdown) }), () => marker && has());
    return true;
  }

  linkPr(ref, prUrl) {
    if (!PR_URL.test(String(prUrl))) throw reject("pr-url-invalid", "the pull request URL must be an https URL");
    // The marker carries a digest, not the URL: a URL may contain ">" and would cut the marker short.
    return this.comment(ref, `PR: ${prUrl}\n<!-- cp:pr:${sha256Hex(Buffer.from(String(prUrl))).slice(0, 16)} -->`);
  }

  ping() {
    this.api("", ["--jq=.full_name"]);
    return { reachable: true };
  }
}
