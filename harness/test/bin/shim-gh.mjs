// A stateful stand-in for gh 2.95 (S07 spike shapes). Repo is fixed by CP_SHIM_REPO (default o/r).
import { fixture, loadState, saveState, parseArgv, readStdin, failureFor } from "./shim-core.mjs";

const argv = process.argv.slice(2);
const A = parseArgv(argv);
const out = (v) => process.stdout.write(typeof v === "string" ? `${v}\n` : `${JSON.stringify(v)}\n`);
const REPO = process.env.CP_SHIM_REPO || "o/r";
const state = loadState(() => ({ calls: [], milestones: [], issues: {}, labels: [], seq: 0, fail: [] }));
const input = argv.includes("--body-file=-") ? readStdin() : null;
state.calls.push({ argv, input });
const die = (code, msg) => { saveState(state); process.stderr.write(`${msg}\n`); process.exit(code); };
const [a, b] = A.pos;
const sig = a === "api" ? "api" : `${a} ${b}`;
const rule = failureFor(state, sig);
if (rule && !rule.apply) die(rule.exit, rule.stderr || "failed");
if (state.authFail) die(1, fixture("gh", "errors.json").auth.stderr);

const now = () => new Date().toISOString();
const ms = (n) => state.milestones.find((m) => m.number === n);
const issueView = (i) => {
  const t = fixture("gh", "issue-view.json");
  const m = i.milestone ? ms(i.milestone) : null;
  return { ...t, number: i.number, title: i.title, body: i.body, state: i.state, stateReason: i.stateReason || "", url: `https://github.example/${REPO}/issues/${i.number}`,
    labels: i.labels.map((name) => ({ id: name, name, description: "", color: "fff" })), milestone: m ? { number: m.number, title: m.title, description: m.description, dueOn: null } : null,
    comments: i.comments.map((body) => ({ body })), updatedAt: i.updatedAt };
};
const pick = (obj, fields) => (fields ? Object.fromEntries(fields.split(",").filter((f) => f in obj).map((f) => [f, obj[f]])) : obj);
const issue = (n) => state.issues[n] || die(1, fixture("gh", "errors.json").notFound.stderr);
const repoArg = A.one("R");
if (a !== "api" && a !== "label" && repoArg !== REPO) die(1, `shim: unexpected repo ${repoArg}`);

let wrote = false;
if (a === "api") {
  const path = b;
  const fields = Object.fromEntries([...A.all("f"), ...A.all("F")].map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));
  const base = `repos/${REPO}`;
  let m;
  if (path === base) out(A.one("jq") ? REPO : { full_name: REPO });
  else if (path.startsWith(`${base}/milestones?`)) { if (!A.flags.has("slurp")) die(2, "shim: expected --paginate --slurp"); out([state.milestones.map((x) => ({ ...fixture("gh", "milestone.json"), ...x }))]); }
  else if (path === `${base}/milestones`) {
    const n = state.milestones.length + 1;
    const mm = { number: n, title: fields.title, description: fields.description, state: "open" };
    state.milestones.push(mm); wrote = true; if (!rule?.apply) out({ ...fixture("gh", "milestone.json"), ...mm });
  } else if ((m = path.match(new RegExp(`^${base}/issues/(\\d+)/parent$`)))) {
    const i = issue(Number(m[1]));
    if (!i.parent) die(1, "gh: Not Found (HTTP 404)");
    out({ number: i.parent, title: state.issues[i.parent].title });
  } else if ((m = path.match(new RegExp(`^${base}/issues/(\\d+)/sub_issues$`)))) {
    const epic = issue(Number(m[1]));
    const child = Object.values(state.issues).find((x) => String(x.id) === fields.sub_issue_id) || die(1, "gh: Not Found (HTTP 404)");
    if (child.parent && child.parent !== epic.number && fields.replace_parent !== "true") die(1, "HTTP 422: already has a parent");
    child.parent = epic.number; wrote = true; out({ number: epic.number });
  } else if ((m = path.match(new RegExp(`^${base}/issues/(\\d+)$`)))) out(String(issue(Number(m[1])).id));
  else die(2, `shim: unsupported api path ${path}`);
} else if (a === "label") {
  if (b === "create") { if (!state.labels.includes(A.pos[2])) state.labels.push(A.pos[2]); wrote = true; out(`✓ Label "${A.pos[2]}" created`); }
  else if (b === "list") out(state.labels.map((name) => ({ name })));
  else die(2, "shim: unsupported label command");
} else if (a === "issue") {
  const num = Number(A.pos[2]);
  switch (b) {
    case "list": {
      const mt = A.one("milestone");
      const want = A.all("label");
      let list = Object.values(state.issues).filter((i) => (!mt || (i.milestone && ms(i.milestone).title === mt)) && want.every((l) => i.labels.includes(l)));
      const fields = String(A.one("json") || "");
      out(list.map((i) => pick(issueView(i), fields)));
      break;
    }
    case "view": out(pick(issueView(issue(num)), String(A.one("json") || ""))); break;
    case "create": {
      const mt = A.one("milestone");
      const m = mt ? state.milestones.find((x) => x.title === mt) : null;
      if (mt && !m) die(1, `could not add to milestone '${mt}': not found`);
      for (const l of A.all("label")) if (!state.labels.includes(l)) die(1, `could not add label: '${l}' not found`);
      const n = ++state.seq;
      state.issues[n] = { number: n, id: 6000000000 + n, title: A.one("title"), body: input, state: "OPEN", labels: A.all("label"), milestone: m?.number ?? null, comments: [], parent: null, updatedAt: now() };
      wrote = true; if (!rule?.apply) out(`https://github.example/${REPO}/issues/${n}`);
      break;
    }
    case "edit": {
      const i = issue(num);
      if (A.flags.has("title")) i.title = A.one("title");
      if (input !== null) i.body = input;
      for (const l of A.all("add-label")) { if (!state.labels.includes(l)) die(1, `could not add label: '${l}' not found`); if (!i.labels.includes(l)) i.labels.push(l); }
      for (const l of A.all("remove-label")) i.labels = i.labels.filter((x) => x !== l);
      i.updatedAt = now(); wrote = true; if (!rule?.apply) out(`https://github.example/${REPO}/issues/${num}`);
      break;
    }
    case "close": { const i = issue(num); i.state = "CLOSED"; i.stateReason = A.one("reason") === "not planned" ? "NOT_PLANNED" : "COMPLETED"; wrote = true; if (!rule?.apply) out(`✓ Closed issue #${num}`); break; }
    case "reopen": { const i = issue(num); i.state = "OPEN"; i.stateReason = "REOPENED"; wrote = true; out(`✓ Reopened issue #${num}`); break; }
    case "comment": { issue(num).comments.push(input); wrote = true; if (!rule?.apply) out(`https://github.example/${REPO}/issues/${num}#issuecomment-1`); break; }
    default: die(2, `shim: unsupported issue command ${b}`);
  }
} else die(2, `shim: unsupported command ${a}`);
void wrote;
saveState(state);
if (rule?.apply) { process.stderr.write(`${rule.stderr || "failed after the write"}\n`); process.exit(rule.exit); }
