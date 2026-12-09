// A stateful stand-in for linear-cli 4.1 (S07 spike shapes). Rejects calls without --no-input and read calls without --json.
import { fixture, loadState, saveState, parseArgv, readStdin, failureFor } from "./shim-core.mjs";

const argv = process.argv.slice(2);
const A = parseArgv(argv, []);
const out = (v) => process.stdout.write(typeof v === "string" ? `${v}\n` : `${JSON.stringify(v, null, 2)}\n`);
const die = (code, msg) => { process.stderr.write(`✗ ${msg}\n`); process.exit(code); };

const state = loadState(() => ({ calls: [], projects: [], milestones: [], issues: {}, seq: 1, states: fixture("linear", "team-states.json"), fail: [], team: "RUN" }));
const input = argv.includes("--description-file=-") || argv.includes("--body-file=-") ? readStdin() : null;
state.calls.push({ argv, input });
const flag = (n) => A.one(n);
const sig = A.pos.slice(0, A.pos[0] === "issue" && ["comment", "relation"].includes(A.pos[1]) ? 3 : 2).join(" ");

const finish = () => { saveState(state); };
if (!A.flags.has("no-input")) { finish(); die(2, "the harness must pass --no-input"); }
const rule = failureFor(state, sig);
if (rule && !rule.apply) { finish(); die(rule.exit, rule.stderr || "failed"); }

const now = () => new Date().toISOString();
const stateByName = (n) => state.states.find((s) => s.name.toLowerCase() === String(n).toLowerCase()) || state.states.find((s) => s.type === String(n).toLowerCase());
const needJson = () => { if (!A.flags.has("json")) { finish(); die(2, "this call needs --json"); } };
const findIssue = (k) => state.issues[k] || (finish(), die(3, `Issue not found: ${k}`));
const project = (v) => state.projects.find((p) => p.id === v || p.name === v);

function view(i) {
  const t = fixture("linear", "issue-view.json");
  const rel = Object.values(state.issues).filter((o) => (o.blockedBy || []).includes(i.identifier));
  return { ...t, identifier: i.identifier, title: i.title, description: i.description, url: i.url, state: { name: i.state.name, color: "#000", type: i.state.type },
    project: i.project ? { name: project(i.project).name } : null, projectMilestone: i.milestone ? { name: i.milestone } : null,
    inverseRelations: (i.blockedBy || []).map((b) => ({ id: `rel-${b}`, type: "blocks", issue: { id: b, identifier: b, title: state.issues[b]?.title || b } })),
    relations: rel.map((o) => ({ id: `rel-${o.identifier}`, type: "blocks", relatedIssue: { identifier: o.identifier } })),
    attachments: (i.attachments || []).map((u) => ({ id: u, title: u, url: u })), comments: (i.comments || []).map((b) => ({ id: b, body: b })), createdAt: i.createdAt, updatedAt: i.updatedAt };
}

const [a, b, c] = A.pos;
let produced = false;
switch (`${a} ${b}`) {
  case "team list": needJson(); out([{ id: "t-1", key: state.team, name: "Team" }]); produced = true; break;
  case "team states": needJson(); out(state.states); produced = true; break;
  case "project list": {
    needJson();
    out(state.projects.map((p) => ({ ...fixture("linear", "project-list.json")[0], id: p.id, name: p.name, description: p.description, url: p.url, teams: [{ key: state.team }] })));
    produced = true; break;
  }
  case "project create": {
    needJson();
    const id = `00000000-0000-4000-8000-${String(state.projects.length + 1).padStart(12, "0")}`;
    state.projects.push({ id, name: flag("name"), description: flag("description"), url: `https://linear.example/project/${id}` });
    out({ id, slugId: "x", name: flag("name"), url: `https://linear.example/project/${id}` }); produced = true; break;
  }
  case "milestone list": {
    needJson();
    out(state.milestones.filter((m) => m.project === flag("project")).map((m) => ({ id: m.id, name: m.name, targetDate: null, sortOrder: 0, project: { id: m.project, name: project(m.project)?.name } })));
    produced = true; break;
  }
  case "milestone create": {
    if (!project(flag("project"))) { finish(); die(3, "Project not found"); }
    const id = `10000000-0000-4000-8000-${String(state.milestones.length + 1).padStart(12, "0")}`;
    state.milestones.push({ id, name: flag("name"), project: flag("project") });
    out(`✓ Created milestone ${flag("name")}\n  ID: ${id}`); produced = true; break;
  }
  case "issue query": {
    needJson();
    const pid = flag("project");
    const q = fixture("linear", "issue-query.json")[0];
    out(Object.values(state.issues).filter((i) => !pid || i.project === pid).map((i) => ({ ...q, identifier: i.identifier, title: i.title, url: i.url, state: { ...q.state, name: i.state.name, type: i.state.type },
      project: i.project ? { id: i.project, name: project(i.project).name } : null, projectMilestone: i.milestone ? { id: "m", name: i.milestone } : null, updatedAt: i.updatedAt })));
    produced = true; break;
  }
  case "issue view": needJson(); out(view(findIssue(c))); produced = true; break;
  case "issue create": {
    const n = state.seq++;
    const identifier = `${state.team}-${n}`;
    const st = stateByName(flag("state") || "Backlog");
    if (!st) { finish(); die(3, `Workflow state not found: '${flag("state")}' in team ${state.team}`); }
    if (flag("project") && !project(flag("project"))) { finish(); die(3, "Project not found"); }
    state.issues[identifier] = { identifier, title: flag("title"), description: input, url: `https://linear.example/issue/${identifier}`, state: st, project: flag("project") || null, milestone: flag("milestone") || null,
      blockedBy: [], comments: [], attachments: [], createdAt: now(), updatedAt: now() };
    if (!rule?.apply) out(`Creating issue in ${state.team}\n✓ Created issue ${identifier}: ${flag("title")}\nhttps://linear.example/issue/${identifier}`);
    break;
  }
  case "issue update": {
    const i = findIssue(c);
    if (A.flags.has("state")) { const st = stateByName(flag("state")); if (!st) { finish(); die(3, `Workflow state not found: '${flag("state")}' in team ${state.team}\n  Valid states: ${state.states.map((s) => s.name).join(", ")}`); } i.state = st; }
    if (A.flags.has("title")) i.title = flag("title");
    if (input !== null) i.description = input;
    if (A.flags.has("milestone")) i.milestone = flag("milestone");
    i.updatedAt = now();
    if (!rule?.apply) out(`✓ Updated issue ${c}: ${i.title}`);
    break;
  }
  case "issue cancel": { const i = findIssue(c); i.state = state.states.find((s) => s.type === "canceled"); i.updatedAt = now(); if (!rule?.apply) out(`✓ Moved issue ${c} to Canceled`); break; }
  case "issue comment":
    if (c === "add") { findIssue(A.pos[3]).comments.push(input); if (!rule?.apply) out(`✓ Added comment to issue ${A.pos[3]}`); }
    else if (c === "list") { needJson(); out(findIssue(A.pos[3]).comments.map((body, k) => ({ id: `c${k}`, body }))); produced = true; }
    else { finish(); die(2, "unsupported comment command"); }
    break;
  case "issue link": { const i = findIssue(c); i.attachments.push(A.pos[3]); if (!rule?.apply) out(`✓ Linked issue ${c}`); break; }
  case "issue relation": {
    if (c !== "add" && c !== "delete") { finish(); die(2, "unsupported relation command"); }
    const [, , , key, rel, other] = A.pos;
    const i = findIssue(key); findIssue(other);
    if (rel !== "blocked-by") { finish(); die(2, "unsupported relation"); }
    if (c === "delete") { i.blockedBy = (i.blockedBy || []).filter((b) => b !== other); out(`✓ Deleted relation ${key} ${rel} ${other}`); break; }
    (i.blockedBy ||= []).push(other); out(`✓ Created relation ${key} ${rel} ${other}`); break;
  }
  default:
    if (a === "api") {
      const vars = JSON.parse(String(flag("variables-json") || "{}"));
      const all = Object.values(state.issues).filter((i) => String(i.description || "").includes(vars.c)).map((i) => ({ identifier: i.identifier, description: i.description, team: { key: state.team } }));
      const size = state.pageSize || 50, from = Number(vars.a || 0);
      const nodes = all.slice(from, from + size), more = from + size < all.length;
      out({ data: { issues: { nodes, pageInfo: { hasNextPage: more, endCursor: more ? String(from + size) : null } } } }); produced = true; break;
    }
    finish(); die(2, `shim: unsupported command ${sig}`);
}
void produced;
finish();
if (rule?.apply) die(rule.exit, rule.stderr || "failed after the write");
