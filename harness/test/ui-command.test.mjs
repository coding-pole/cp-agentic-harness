// cp ui: the runner command that serves the read-only workspace UI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { CP } from "./helpers.mjs";
import { EXIT } from "../lib/util.mjs";
import { worktreeId } from "../ui/adapters/index.mjs";

const HARNESS = join(dirname(fileURLToPath(import.meta.url)), "..");
const LINE = /^Harness UI for (.+): (http:\/\/127\.0\.0\.1:(\d+)) \(Ctrl\+C to stop\)$/;

function tmp(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cp-ui-cmd-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const sh = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function makeRepo(t) {
  const dir = join(tmp(t), "app");
  execFileSync("mkdir", [dir]);
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.name", "T"); sh(dir, "config", "user.email", "t@example.invalid"); sh(dir, "config", "commit.gpgsign", "false");
  sh(dir, "commit", "-q", "--allow-empty", "-m", "init");
  return dir;
}

function start(t, args, cwd, script = CP) {
  const child = spawn(process.execPath, [script, "ui", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; });
  let out = "", err = "";
  child.stderr.on("data", (c) => { err += c; });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`startup timed out: ${out} ${err}`)), 20000);
    child.stdout.on("data", (c) => {
      out += c;
      const m = out.split("\n").map((l) => l.match(LINE)).find(Boolean);
      if (m) { clearTimeout(timer); resolve({ name: m[1], url: m[2], port: Number(m[3]), out }); }
    });
    exited.then(({ code }) => { clearTimeout(timer); reject(new Error(`exited ${code}: ${err}`)); });
  });
  return { child, exited, ready, err: () => err, stdout: () => out };
}
const stop = async (p) => { p.child.kill("SIGINT"); return Promise.race([p.exited, new Promise((_, r) => setTimeout(() => r(new Error("did not stop")), 8000))]); };
const getJson = async (url) => { const r = await fetch(url); assert.equal(r.status, 200); return r.json(); };

test("smoke: serves / and /api/changes, exits 0 on SIGINT", async (t) => {
  const repo = makeRepo(t);
  const p = start(t, ["--port", "0"], repo);
  const { url, name, out } = await p.ready;
  assert.equal(name, "app");
  assert.equal(out.trim().split("\n").length, 1);
  const home = await fetch(url + "/");
  assert.equal(home.status, 200);
  assert.match(home.headers.get("content-type"), /html/);
  await getJson(url + "/api/changes");
  const { code } = await stop(p);
  assert.equal(code, 0);
});

test("linked worktree: serves the primary checkout with that worktree selected", async (t) => {
  const repo = makeRepo(t);
  const wt = join(dirname(repo), "wt");
  sh(repo, "worktree", "add", "-q", "-b", "feat", wt);
  const p = start(t, ["--port", "0"], wt);
  const { url } = await p.ready;
  const project = await getJson(url + "/api/project");
  assert.equal(project.root, realpathSync(repo));
  const id = worktreeId(realpathSync(wt));
  assert.equal(project.initialWorktreeId, id);
  assert.ok(JSON.stringify(await getJson(url + "/api/worktrees")).includes(id));
  assert.equal((await stop(p)).code, 0);
});

test("outside a repository: not-a-repo, nothing listens", async (t) => {
  const dir = tmp(t);
  const r = spawnSync(process.execPath, [CP, "ui", "--port", "0"], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, EXIT.reject === undefined ? 13 : EXIT.reject);
  assert.match(r.stderr, /not-a-repo/);
  assert.equal(r.stdout, "");
});

test("other commands still refuse a linked worktree", async (t) => {
  const repo = makeRepo(t);
  const wt = join(dirname(repo), "wt");
  sh(repo, "worktree", "add", "-q", "-b", "feat", wt);
  const r = spawnSync(process.execPath, [CP, "status", "some-id", "--json"], { cwd: wt, encoding: "utf8" });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /not-primary/);
});

test("port fallback: a taken port falls back to a free one and says so", async (t) => {
  const repo = makeRepo(t);
  const blocker = net.createServer();
  await new Promise((res) => blocker.listen(0, "127.0.0.1", res));
  t.after(() => blocker.close());
  const taken = blocker.address().port;
  const p = start(t, ["--port", String(taken)], repo);
  const { url, port } = await p.ready;
  assert.notEqual(port, taken);
  assert.equal((await fetch(url + "/")).status, 200);
  assert.match(p.err(), new RegExp(String(taken)));
  await stop(p);
});

test("invalid --port is a usage error", (t) => {
  const r = spawnSync(process.execPath, [CP, "ui", "--port", "abc"], { cwd: makeRepo(t), encoding: "utf8" });
  assert.equal(r.status, 2);
});

test("--sample serves the fixture from anywhere and removes its temp dir on exit", async (t) => {
  const dir = tmp(t);
  const p = start(t, ["--sample", "--port", "0"], dir);
  const { url } = await p.ready;
  const project = await getJson(url + "/api/project");
  const sampleDir = dirname(project.root);
  assert.ok(existsSync(sampleDir));
  assert.match(JSON.stringify(await getJson(url + "/api/changes")), /delivery/);
  assert.equal((await stop(p)).code, 0);
  assert.equal(existsSync(sampleDir), false);
});

test("the installed copy runs cp ui --sample", async (t) => {
  const repo = makeRepo(t);
  execFileSync(process.execPath, [join(HARNESS, "install.mjs"), repo], { stdio: "ignore" });
  const p = start(t, ["--sample", "--port", "0"], repo, join(repo, ".cp", "harness", "bin", "cp.mjs"));
  const { url } = await p.ready;
  assert.equal((await fetch(url + "/api/changes")).status, 200);
  assert.equal((await stop(p)).code, 0);
});
