// S07: the GitHub adapter against the recorded gh shim (test/bin/gh). The shared contract first (S07-AC-2), then what is
// specific to GitHub: argv hygiene, labels, sub-issues, milestones found by marker, outage and auth classification.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { ADAPTERS, FULL, runContract, shimEnv } from "./tracker-contract.test.mjs";
import { GithubTracker } from "../lib/tracker/github.mjs";

runContract("github", ADAPTERS.github);

function fresh() {
  const shim = shimEnv();
  const t = new GithubTracker({ repo: "o/r" });
  t.ensureRelease({ id: "mvp", title: "MVP" });
  return { shim, t };
}
const create = (t, extra = {}) => t.createTicketResult({ release: "mvp", epic: "E-1", title: "Cancel an order", sections: FULL, meta: {}, ...extra });

test("S07-AC-2 [github]: every call names the repository, JSON reads pass --json, and values travel as single argv elements", () => {
  const { shim, t } = fresh();
  const title = 'x"; touch /tmp/cp-pwned-github; echo `id` $(id) --label=cp:done';
  const { ref } = create(t, { title, meta: { client_id: "c-argv" } });
  t.setStatus(ref, "ready");
  t.comment(ref, "hi\n<!-- cp:a:b -->");
  t.linkPr(ref, "https://github.com/o/r/pull/1");
  t.listTickets({ release: "mvp" });
  t.getTicket(ref);
  for (const c of shim.calls()) {
    if (c.argv[0] === "api" || c.argv[0] === "label") { assert.ok(c.argv[1].includes("o/r") || c.argv.includes("o/r") || c.argv[0] === "label", c.argv.join(" ")); continue; }
    assert.ok(c.argv.includes("o/r"), `-R o/r in ${c.argv.join(" ")}`);
    if (["list", "view"].includes(c.argv[1])) assert.ok(c.argv.some((a) => a.startsWith("--json=")), `--json in ${c.argv.join(" ")}`);
  }
  const created = shim.calls().find((c) => c.argv[0] === "issue" && c.argv[1] === "create" && c.argv.includes("--body-file=-") && c.argv.some((a) => a.startsWith("--title=x\"")));
  assert.ok(created.argv.includes(`--title=${title}`));
  assert.equal(created.argv.filter((a) => a.startsWith("--label=")).length, 1, "a --label inside the title does not become a flag");
  assert.equal(existsSync("/tmp/cp-pwned-github"), false);
  assert.equal(t.getTicket(ref).title, title.replace(/\s+/g, " "));
});

test("S07 [github]: epics are labelled issues, tickets are their sub-issues, dependencies are mirrored as a Depends on line", () => {
  const { shim, t } = fresh();
  const a = create(t, { meta: { client_id: "a" } });
  const b = create(t, { meta: { client_id: "b", dependencies: ["2"] }, epic: "E-2" });
  const s = shim.state();
  assert.equal(s.issues["1"].labels.includes("epic"), true);
  assert.match(s.issues["1"].title, /^E-1 · /);
  assert.equal(s.issues["2"].parent, 1, "the ticket is a sub-issue of its epic");
  assert.equal(s.issues["4"].parent, 3, "the E-2 ticket hangs under the E-2 issue");
  assert.match(s.issues["4"].body, /^Depends on: #2\n/);
  assert.deepEqual(t.getTicket(b.ref).meta.dependencies, ["2"]);
  assert.equal(a.ref, "github:2");
  assert.equal(t.getTicket(a.ref).meta.epic, "E-1");
  assert.equal(t.hasTicket("github:1"), false, "an epic is not a ticket");
  assert.equal(t.listTickets({ release: "mvp" }).length, 2, "epic issues are not listed as tickets");
  assert.deepEqual(t.ensureEpic({ release: "mvp", epicId: "E-1", title: "x" }), "github:mvp/E-1");
  assert.equal(Object.keys(shim.state().issues).length, 4, "ensureEpic is idempotent");
});

test("S07 [github]: status is a cp:* label plus open or closed", () => {
  const { shim, t } = fresh();
  const { ref } = create(t);
  const labels = () => shim.state().issues["2"].labels.filter((l) => l.startsWith("cp:"));
  assert.deepEqual(labels(), ["cp:draft"]);
  t.setStatus(ref, "ready"); assert.deepEqual(labels(), ["cp:ready"]);
  t.setStatus(ref, "in-progress"); assert.deepEqual(labels(), ["cp:in-progress"]);
  t.setStatus(ref, "in-review"); assert.deepEqual(labels(), ["cp:in-review"]);
  t.setStatus(ref, "done");
  assert.deepEqual([shim.state().issues["2"].state, shim.state().issues["2"].stateReason, labels()], ["CLOSED", "COMPLETED", []]);
  assert.equal(t.getTicket(ref).status, "done");
  t.setStatus(ref, "ready");
  assert.deepEqual([shim.state().issues["2"].state, labels()], ["OPEN", ["cp:ready"]], "reopened when the ticket goes back");
  t.setStatus(ref, "cancelled");
  assert.equal(shim.state().issues["2"].stateReason, "NOT_PLANNED");
  assert.equal(t.getTicket(ref).status, "cancelled");
  const writes = shim.calls().length;
  t.setStatus(ref, "cancelled");
  assert.equal(shim.calls().slice(writes).some((c) => ["edit", "close", "reopen"].includes(c.argv[1])), false, "a status that already equals the target is not written again");
});

test("S07 [github]: setup-labels is idempotent and creates epic plus the cp:* labels", () => {
  const { shim, t } = fresh();
  const first = t.setupLabels();
  assert.deepEqual(first, ["epic", "cp:draft", "cp:ready", "cp:in-progress", "cp:in-review"]);
  t.setupLabels();
  assert.deepEqual(shim.state().labels.sort(), [...first].sort());
  assert.deepEqual(t.describe().missing, []);
});

test("S07 [github]: outages, auth and not-found are told apart; an ambiguous client ID blocks", () => {
  const { shim, t } = fresh();
  const { ref } = create(t, { meta: { client_id: "c-1" } });
  shim.setState((s) => { s.fail = [{ match: "issue view", exit: 1, stderr: "error connecting to api.github.com" }]; });
  assert.throws(() => t.getTicket(ref), (e) => e.code === "tracker-unavailable" && e.result === "wait");
  shim.setState((s) => { s.fail = [{ match: "issue view", exit: 1, stderr: "HTTP 401: Bad credentials (https://api.github.com/graphql)\nTry authenticating with:  gh auth login" }]; });
  assert.throws(() => t.getTicket(ref), (e) => e.code === "tracker-auth" && e.extra.say === "Log in to GitHub in your terminal, then tell me to continue.");
  shim.setState((s) => { s.fail = []; });
  assert.throws(() => t.getTicket("github:999"), (e) => e.code === "ticket-not-found");
  for (const bad of ["github:2; rm -rf /", "github:0", "github:-1", "github:2\n--repo=x/y"]) assert.throws(() => t.getTicket(bad), (e) => e.code === "ticket-not-found", bad);
  shim.setState((s) => { s.issues["9"] = { ...s.issues["2"], number: 9, id: 9 }; });
  assert.throws(() => create(t, { meta: { client_id: "c-1" } }), (e) => e.code === "reconcile-ambiguous");
});

test("S07-AC-5 [github]: a create that fails after the write is read back from the milestone, not created twice", () => {
  const { shim, t } = fresh();
  shim.setState((s) => { s.fail = [{ match: "issue create", exit: 1, apply: true, times: 1, stderr: "HTTP 502: Bad Gateway" }]; });
  const r = create(t, { meta: { client_id: "c-7" } });
  assert.equal(r.ref, "github:2");
  assert.equal(Object.values(shim.state().issues).filter((i) => !i.labels.includes("epic")).length, 1);
});

test("S07 [github]: a release is found by its marker; a repo name that isn't owner/repo is refused", () => {
  const { shim, t } = fresh();
  shim.setState((s) => s.milestones.push({ number: 7, title: "Other", description: "no marker", state: "open" }));
  assert.deepEqual(t.listReleases().map((r) => r.id), ["mvp"]);
  assert.throws(() => new GithubTracker({ repo: "o/r; rm -rf /" }), (e) => e.code === "tracker-config");
  assert.throws(() => new GithubTracker({ repo: "../x" }), (e) => e.code === "tracker-config");
});

test("S07-F3 [github]: linking the same PR twice writes one comment, and a URL with '>' is refused and the marker never embeds the URL", () => {
  const { shim, t } = fresh();
  const { ref } = create(t);
  const url = "https://github.com/o/r/pull/7?x=a--b";
  assert.equal(t.linkPr(ref, url), true);
  assert.equal(t.linkPr(ref, url), false);
  assert.equal(t.linkPr(ref, "https://github.com/o/r/pull/8"), true);
  const bodies = shim.state().issues[ref.split(":")[1]].comments;
  assert.equal(bodies.length, 2);
  assert.doesNotMatch(bodies[0].split("\n").slice(1).join("\n"), /pull\/7/, "the marker carries a digest, not the URL");
  assert.throws(() => t.linkPr(ref, "https://github.com/o/r/pull/9-->x"), /pull request URL/);
});

test("S07-D19 [github]: dependencies are read from the Depends on line first; a hand edit wins and the next harness write mirrors it into cp-meta", () => {
  const { shim, t } = fresh();
  const a = create(t, { meta: { client_id: "dep-a" } }).ref, b = create(t, { meta: { client_id: "dep-b" } }).ref;
  const c = create(t, { meta: { client_id: "dep-c", dependencies: [a.split(":")[1]] } }).ref;
  const n = c.split(":")[1];
  assert.deepEqual(t.getTicket(c).meta.dependencies, [a.split(":")[1]]);
  assert.equal(t.getTicket(c).dependencySource, "native");
  const hashBefore = JSON.stringify(t.getTicket(c).meta);
  // A person adds a dependency by hand (and one malformed entry).
  shim.setState((s) => { s.issues[n].body = s.issues[n].body.replace(/^Depends on: .*$/m, (l) => `${l}, #${b.split(":")[1]}, #abc`); });
  const added = t.getTicket(c);
  assert.deepEqual(added.meta.dependencies, [a.split(":")[1], b.split(":")[1]]);
  assert.deepEqual(added.dependenciesIgnored, ["#abc"]);
  assert.notEqual(JSON.stringify(added.meta), hashBefore);
  // cp-meta still lists the old value until the harness writes.
  assert.match(shim.state().issues[n].body, /dependencies: \[[^\]]*\]/);
  t.updateTicket(c, { title: "Cancel an order (edited)" });
  const body = shim.state().issues[n].body;
  assert.match(body, /^Depends on: #\d+, #\d+\n/);
  assert.deepEqual(t.getTicket(c).meta.dependencies, [a.split(":")[1], b.split(":")[1]]);
  assert.match(body.match(/```cp-meta[\s\S]*?```/)[0], new RegExp(`${b.split(":")[1]}`));
  // A person removes the line: no dependencies, although cp-meta still lists them.
  shim.setState((s) => { s.issues[n].body = s.issues[n].body.replace(/^Depends on: .*\n\n/m, ""); });
  assert.deepEqual(t.getTicket(c).meta.dependencies, []);
  // The line is unreadable (entries, none an issue number): cp-meta is the fallback.
  shim.setState((s) => { s.issues[n].body = `Depends on: soon, later\n\n${s.issues[n].body}`; });
  const fb = t.getTicket(c);
  assert.equal(fb.dependencySource, "meta");
  assert.deepEqual(fb.meta.dependencies, [a.split(":")[1], b.split(":")[1]]);
  assert.deepEqual(fb.dependenciesIgnored, ["soon", "later"]);
});
