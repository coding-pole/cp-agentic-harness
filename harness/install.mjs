#!/usr/bin/env node
// Vendor the cp runner into a target repository: <repo>/.cp/harness/{bin,lib,schemas,templates}.
// `.cp/**` is a protected path, so the operator reviews and commits the vendored copy; skills
// can never change it. Usage: node install.mjs <target-repo> [--force]
// (--agent-guard is retired and ignored: the agent relays human decisions with cp decide, so no agent guard is set.)
import { existsSync, readFileSync, readdirSync, cpSync, rmSync, mkdirSync, copyFileSync } from "node:fs";
import { join, dirname, resolve, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { atomicWriteJson, nowIso } from "./lib/util.mjs";
import { runnerHash, uiHash as computeUiHash, RUNNER_VERSION } from "./lib/state.mjs";

const SRC = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const target = args.find((a) => !a.startsWith("--"));
const force = args.includes("--force");
const agentGuard = args.includes("--agent-guard");

function fail(msg) {
  process.stderr.write(`install: ${msg}\n`);
  process.exit(1);
}

if (!target) fail("usage: node install.mjs <target-repo> [--force]");
const repo = resolve(target);
let top;
try {
  top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: repo, encoding: "utf8" }).trim();
} catch {
  fail(`${repo} is not a git repository`);
}
const dest = join(top, ".cp", "harness");
const versionFile = join(dest, "VERSION.json");
const hash = runnerHash();
const uiHash = computeUiHash();
const guardNote = agentGuard ? "\n  --agent-guard is retired and ignored: the agent relays human decisions with cp decide (no CP_AGENT_SESSION guard)" : "";

if (existsSync(versionFile)) {
  const cur = JSON.parse(readFileSync(versionFile, "utf8"));
  if (cur.hash === hash && cur.uiHash === uiHash) {
    process.stdout.write(`cp ${RUNNER_VERSION} already installed at ${dest} (${hash.slice(7, 19)})${guardNote}\n`);
    process.exit(0);
  }
  if (cur.hash !== hash && !force) fail(`a different runner is installed (${cur.version} ${String(cur.hash).slice(7, 19)} → ${RUNNER_VERSION} ${hash.slice(7, 19)}). Re-run with --force to replace it; runs keep the runner hash they started with in run.json.`);
}
rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
for (const sub of ["bin", "lib", "schemas", "templates"]) cpSync(join(SRC, sub), join(dest, sub), { recursive: true });
cpSync(join(SRC, "ui"), join(dest, "ui"), { recursive: true, filter: (p) => !relative(join(SRC, "ui"), p).split(sep).includes("test") });
atomicWriteJson(versionFile, { version: RUNNER_VERSION, hash, uiHash, installedAt: nowIso(), workflow: "cp-workflow@1" });
const profile = join(top, ".cp", "repository-profile.yaml");
let profileNote = "";
if (!existsSync(profile)) {
  copyFileSync(join(SRC, "templates", "repository-profile.yaml"), profile);
  profileNote = `\n  wrote ${profile} from the template — this template is not a profile: run cp-onboard (cp start <id> onboard) to write the real one, do not edit it by hand (§9)`;
}
// Informational only: in-flight runs whose checkpoints predate requirementsHash/phaseHash (0.2.x). Never fails the install.
let legacyNote = "";
try {
  const changes = join(top, "context", "changes");
  const legacy = [];
  for (const id of existsSync(changes) ? readdirSync(changes) : []) {
    try {
      const run = JSON.parse(readFileSync(join(changes, id, "run.json"), "utf8"));
      if (["closed", "done"].includes(run.status) || ["closed", "done"].includes(run.stage)) continue;
      const cpDir = join(changes, id, "evidence", "checkpoints");
      const old = (existsSync(cpDir) ? readdirSync(cpDir).filter((f) => f.endsWith(".json")) : []).filter((f) => {
        const c = JSON.parse(readFileSync(join(cpDir, f), "utf8"));
        return /^P\d+$/.test(c.step || "") && (!c.requirementsHash || !c.phaseHash); // only P<n> checkpoints are ever carried
      }).map((f) => f.replace(/\.json$/, ""));
      if (old.length) legacy.push(`${id} (${old.join(", ")})`);
    } catch { /* an unreadable run is not this notice's business */ }
  }
  if (legacy.length) legacyNote = `\n  note: in-flight runs with checkpoints from an older runner (no requirements/phase hash): ${legacy.join("; ")}\n        the checkpoint carry recovers the hashes from the event log and saved plans; for an amendment already applied that skipped phases, run cp resume <id> to reconcile`;
} catch { /* informational only */ }
process.stdout.write(`installed cp ${RUNNER_VERSION} (${hash.slice(7, 19)}) into ${dest}${profileNote}${guardNote}
  run from the primary checkout:  node .cp/harness/bin/cp.mjs <command>
  optional alias:                 alias cpr='node .cp/harness/bin/cp.mjs'
  harness UI:                     cpr ui   (read-only, http://127.0.0.1:4317)
  review and commit .cp/ — it is a protected path${legacyNote}\n`);
