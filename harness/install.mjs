#!/usr/bin/env node
// Vendor the cp runner into a target repository: <repo>/.cp/harness/{bin,lib,schemas,templates}.
// `.cp/**` is a protected path, so the operator reviews and commits the vendored copy; skills
// can never change it. Usage: node install.mjs <target-repo> [--force] [--agent-guard]
// --agent-guard sets CP_AGENT_SESSION=1 in <repo>/.claude/settings.local.json, so Claude Code agent sessions
// cannot run cp approve, cp answer or cp qa --manual (decision 16). Humans then answer from another terminal.
import { existsSync, readFileSync, cpSync, rmSync, mkdirSync, copyFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { atomicWriteJson, nowIso } from "./lib/util.mjs";
import { runnerHash, RUNNER_VERSION } from "./lib/state.mjs";

const SRC = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const target = args.find((a) => !a.startsWith("--"));
const force = args.includes("--force");
const agentGuard = args.includes("--agent-guard");

function fail(msg) {
  process.stderr.write(`install: ${msg}\n`);
  process.exit(1);
}

if (!target) fail("usage: node install.mjs <target-repo> [--force] [--agent-guard]");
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
/** Merge env.CP_AGENT_SESSION = "1" into the operator's local Claude Code settings (not committed). */
function writeAgentGuard() {
  const file = join(top, ".claude", "settings.local.json");
  let settings = {};
  if (existsSync(file)) {
    try {
      settings = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      fail(`${file} is not valid JSON; add "env": {"CP_AGENT_SESSION": "1"} by hand`);
    }
  }
  if (settings.env?.CP_AGENT_SESSION === "1") return `\n  agent guard already set in ${file}`;
  settings.env = { ...(settings.env || {}), CP_AGENT_SESSION: "1" };
  mkdirSync(dirname(file), { recursive: true });
  atomicWriteJson(file, settings);
  return `\n  set CP_AGENT_SESSION=1 in ${file}: agent sessions cannot approve or answer; run cp answer from another terminal`;
}

if (existsSync(versionFile)) {
  const cur = JSON.parse(readFileSync(versionFile, "utf8"));
  if (cur.hash === hash) {
    process.stdout.write(`cp ${RUNNER_VERSION} already installed at ${dest} (${hash.slice(7, 19)})${agentGuard ? writeAgentGuard() : ""}\n`);
    process.exit(0);
  }
  if (!force) fail(`a different runner is installed (${cur.version} ${String(cur.hash).slice(7, 19)} → ${RUNNER_VERSION} ${hash.slice(7, 19)}). Re-run with --force to replace it; runs keep the runner hash they started with in run.json.`);
}
rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
for (const sub of ["bin", "lib", "schemas", "templates"]) cpSync(join(SRC, sub), join(dest, sub), { recursive: true });
atomicWriteJson(versionFile, { version: RUNNER_VERSION, hash, installedAt: nowIso(), workflow: "cp-workflow@1" });
const profile = join(top, ".cp", "repository-profile.yaml");
let profileNote = "";
if (!existsSync(profile)) {
  copyFileSync(join(SRC, "templates", "repository-profile.yaml"), profile);
  profileNote = `\n  wrote ${profile} from the template — this template is not a profile: run cp-onboard (cp start <id> onboard) to write the real one, do not edit it by hand (§9)`;
}
const guardNote = agentGuard ? writeAgentGuard() : "\n  agent guard off: CP_AGENT_SESSION is not set (re-run with --agent-guard, or export it in agent sessions)";
process.stdout.write(`installed cp ${RUNNER_VERSION} (${hash.slice(7, 19)}) into ${dest}${profileNote}${guardNote}
  run from the primary checkout:  node .cp/harness/bin/cp.mjs <command>
  optional alias:                 alias cpr='node .cp/harness/bin/cp.mjs'
  review and commit .cp/ — it is a protected path\n`);
