// S07: the Linear adapter against the recorded linear-cli shim (test/bin/linear). The shared contract first (S07-AC-2), then what is
// specific to Linear: argv hygiene, exit-5 read-back (S07-AC-5), auth, relations, and untrusted input.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ADAPTERS, FULL, runContract, shimEnv } from "./tracker-contract.test.mjs";
import { LinearTracker } from "../lib/tracker/linear.mjs";

runContract("linear", ADAPTERS.linear);

const HERE = dirname(fileURLToPath(import.meta.url));
function fresh(states) {
  const shim = shimEnv({ states });
  const t = new LinearTracker({ team: "RUN" });
  t.ensureRelease({ id: "mvp", title: "MVP" });
  return { shim, t };
}
const create = (t, extra = {}) => t.createTicketResult({ release: "mvp", epic: "E-1", title: "Cancel an order", sections: FULL, meta: {}, ...extra });

test("S07-AC-2 [linear]: every call passes --no-input, JSON reads pass --json, and values travel as single argv elements", () => {
  const { shim, t } = fresh();
  const title = 'x"; touch /tmp/cp-pwned-linear; echo `id` $(id) --state=Done';
  const { ref } = create(t, { title, meta: { client_id: "c-argv" } });
  t.setStatus(ref, "ready");
  t.comment(ref, "hi\n<!-- cp:a:b -->");
  t.linkPr(ref, "https://github.com/o/r/pull/1");
  t.listTickets({ release: "mvp" });
  t.getTicket(ref);
  const calls = shim.calls();
  assert.ok(calls.length > 10);
  for (const c of calls) {
    assert.ok(c.argv.includes("--no-input"), `--no-input in ${c.argv.join(" ")}`);
    const reads = ["list", "states", "view", "query"].some((w) => c.argv.includes(w)) && !c.argv.includes("add");
    if (reads) assert.ok(c.argv.includes("--json"), `--json in ${c.argv.join(" ")}`);
  }
  const created = calls.find((c) => c.argv.includes("create") && c.argv.includes("issue"));
  assert.ok(created.argv.includes(`--title=${title}`), "the title is one argv element, not parsed by any shell");
  assert.equal(created.argv.filter((a) => a.startsWith("--state=")).length, 1, "a --state inside the title does not become a flag");
  assert.equal(existsSync("/tmp/cp-pwned-linear"), false);
  assert.equal(t.getTicket(ref).title, title.replace(/\s+/g, " "));
  assert.equal(calls.find((c) => c.argv.includes("api")).argv.find((a) => a.startsWith("--variables-json=")), `--variables-json=${JSON.stringify({ c: "c-argv", a: null })}`);
});

test("S07-AC-2: the process runner never uses a shell", () => {
  const src = readFileSync(join(HERE, "../lib/tracker/exec.mjs"), "utf8");
  assert.match(src, /execFileSync\(/);
  assert.match(src, /shell: false/);
  assert.doesNotMatch(src.replace(/\/\/.*$/gm, ""), /\bexecSync\(|\bexec\(|shell: true|spawnSync\(|\bspawn\(/);
  for (const f of ["linear.mjs", "github.mjs"]) assert.doesNotMatch(readFileSync(join(HERE, "../lib/tracker", f), "utf8"), /child_process|execSync|shell:/);
});

test("S07-AC-5 [linear]: exit 5 on create, with the issue made, is read back by client ID and no duplicate appears", () => {
  const { shim, t } = fresh();
  shim.setState((s) => { s.fail = [{ match: "issue create", exit: 5, apply: true, times: 1, stderr: "✗ Linear could not be reached: timed out" }]; });
  const r = create(t, { meta: { client_id: "c-5" } });
  assert.equal(r.created, true);
  assert.equal(r.readBack, true);
  const issues = Object.values(shim.state().issues);
  assert.equal(issues.length, 1, "exactly one issue");
  assert.equal(create(t, { meta: { client_id: "c-5" } }).ref, r.ref, "a later retry finds the same issue");
  assert.equal(Object.keys(shim.state().issues).length, 1);
});

test("S07-AC-5 [linear]: exit 5 with nothing created is a wait; the retry then creates exactly one", () => {
  const { shim, t } = fresh();
  shim.setState((s) => { s.fail = [{ match: "issue create", exit: 5, times: 1, stderr: "✗ rate limited" }]; });
  assert.throws(() => create(t, { meta: { client_id: "c-6" } }), (e) => e.code === "tracker-unavailable" && e.result === "wait" && e.extra.maybeWritten === true);
  assert.equal(Object.keys(shim.state().issues).length, 0);
  create(t, { meta: { client_id: "c-6" } });
  assert.equal(Object.keys(shim.state().issues).length, 1);
});

test("S07 [linear]: two issues with one client ID are reconcile-ambiguous, never guessed", () => {
  const { shim, t } = fresh();
  create(t, { meta: { client_id: "c-dup" } });
  shim.setState((s) => { const [a] = Object.values(s.issues); s.issues["RUN-9"] = { ...a, identifier: "RUN-9" }; });
  assert.throws(() => create(t, { meta: { client_id: "c-dup" } }), (e) => e.code === "reconcile-ambiguous" && e.result === "block");
});

test("S07-AC-6 [linear]: auth failures, a missing CLI and malformed keys", () => {
  const { shim, t } = fresh();
  const ref = create(t).ref;
  shim.setState((s) => { s.fail = [{ match: "*", exit: 4, stderr: "✗ You need to authenticate to access this operation." }]; });
  assert.throws(() => t.getTicket(ref), (e) => e.code === "tracker-auth" && e.result === "wait" && e.extra.owner === "operator" && e.extra.say === "Log in to Linear in your terminal, then tell me to continue.");
  assert.throws(() => new LinearTracker({ team: "RUN", bin: "/nonexistent/linear" }).ping(), (e) => e.code === "tracker-auth" && /install/i.test(e.extra.say));
  shim.setState((s) => { s.fail = []; const n = s.calls.length; s.mark = n; });
  const before = shim.calls().length;
  for (const bad of ["linear:RUN-1; rm -rf /", "linear:../../x", "linear:run-1", "RUN-0", "linear:RUN-1\n--state=Done"]) {
    assert.throws(() => t.getTicket(bad), (e) => e.code === "ticket-not-found", bad);
  }
  assert.equal(shim.calls().length, before, "a malformed key never reaches the CLI");
});

test("S07 [linear]: dependencies are read from cp-meta and mirrored as a blocked-by relation", () => {
  const { shim, t } = fresh();
  const a = create(t, { meta: { client_id: "a" } }).ref;
  const b = create(t, { meta: { client_id: "b", dependencies: [a.replace("linear:", "")] } }).ref;
  assert.deepEqual(shim.state().issues["RUN-2"].blockedBy, ["RUN-1"]);
  assert.deepEqual(t.getTicket(b).meta.dependencies, ["RUN-1"]);
  t.updateTicket(b, { meta: { dependencies: ["RUN-1"] } });
  assert.deepEqual(shim.state().issues["RUN-2"].blockedBy, ["RUN-1"], "the mirror is added once");
  assert.equal(t.getTicket(b).release, "mvp");
  assert.equal(t.getTicket(b).meta.epic, "E-1", "the epic comes from the project milestone");
});

test("S07 [linear]: a release is found by its marker, not its name; a status the team lacks falls back by type", () => {
  const { shim, t } = fresh();
  assert.deepEqual(t.listReleases().map((r) => r.id), ["mvp"]);
  shim.setState((s) => s.projects.push({ id: "99999999-9999-4999-8999-999999999999", name: "Someone else's project", description: "no marker", url: "u" }));
  assert.deepEqual(t.listReleases().map((r) => r.id), ["mvp"]);
  const ref = create(t).ref;
  assert.equal(t.setStatus(ref, "in-review"), "in-review");
  assert.equal(shim.state().issues["RUN-1"].state.name, "In Progress");
  assert.equal(t.getTicket(ref).status, "in-progress", "the fallback state reads back as the status it stands for");
  assert.deepEqual(t.describe().problems.length, 1);
});

test("S07-F4 [linear]: the client-ID lookup pages through every match, so an exact match after a full page is found", () => {
  const { shim, t } = fresh();
  shim.setState((s) => { s.pageSize = 2; });
  // Four issues whose client IDs contain "c-1" as a substring come first; the exact match is created last.
  for (const id of ["c-10", "c-11", "c-12", "c-13"]) create(t, { meta: { client_id: id } });
  const exact = create(t, { meta: { client_id: "c-1" } });
  assert.equal(exact.created, true);
  assert.equal(t.findByClient("c-1"), exact.ref.split(":")[1]);
  // The same lookup on a re-create is idempotent: no sixth issue.
  assert.equal(create(t, { meta: { client_id: "c-1" } }).created, false);
  assert.equal(Object.keys(shim.state().issues).length, 5);
  const calls = shim.calls().filter((c) => c.argv.includes("api"));
  assert.ok(calls.some((c) => /"a":"2"/.test(c.argv.find((a) => a.startsWith("--variables-json="))) ), "a second page was requested");
});

test("S07-D19 [linear]: blocked-by relations are read first; hand-added and hand-removed relations win; unreadable falls back to cp-meta", () => {
  const { shim, t } = fresh();
  const a = create(t, { meta: { client_id: "d-a" } }).ref.split(":")[1], b = create(t, { meta: { client_id: "d-b" } }).ref.split(":")[1];
  const cRef = create(t, { meta: { client_id: "d-c", dependencies: [a] } }).ref, c = cRef.split(":")[1];
  assert.deepEqual(t.getTicket(cRef).meta.dependencies, [a]);
  assert.equal(t.getTicket(cRef).dependencySource, "native");
  // Added by hand in Linear (plus a relation whose issue is not a key).
  shim.setState((s) => { s.issues[c].blockedBy.push(b, "not a key"); });
  const added = t.getTicket(cRef);
  assert.deepEqual(added.meta.dependencies, [a, b]);
  assert.deepEqual(added.dependenciesIgnored, ["not a key"]);
  // The next harness write brings cp-meta in line.
  t.updateTicket(cRef, { title: "Cancel (edited)" });
  assert.match(shim.state().issues[c].description, new RegExp(`dependencies: \\[[^\\]]*${b}`));
  // Removed by hand: no dependencies although cp-meta still lists them.
  shim.setState((s) => { s.issues[c].blockedBy = []; });
  assert.deepEqual(t.getTicket(cRef).meta.dependencies, []);
  // A harness change of the dependencies is applied to the relations (add and remove).
  t.updateTicket(cRef, { meta: { dependencies: [b] } });
  assert.deepEqual(shim.state().issues[c].blockedBy, [b]);
  t.updateTicket(cRef, { meta: { dependencies: [a] } });
  assert.deepEqual(shim.state().issues[c].blockedBy, [a]);
  // The relation list cannot be read: cp-meta is the fallback.
  const real = t.view.bind(t);
  t.view = (k) => { const v = real(k); delete v.inverseRelations; return v; };
  const fb = t.getTicket(cRef);
  assert.equal(fb.dependencySource, "meta");
  assert.deepEqual(fb.meta.dependencies, [a]);
});
