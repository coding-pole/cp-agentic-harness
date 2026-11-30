#!/usr/bin/env node
// Set up the cp harness in a target repository, for one or more coding agents:
//   1. vendor the runner into <repo>/.cp/harness/ (harness/install.mjs),
//   2. install the cp-* skills into each agent's project skills directory,
//   3. set the agent guard (CP_AGENT_SESSION=1) where the agent has a project-level way to set it.
//
// Usage: node setup.mjs <target-repo> [--agent <name>[,<name>...] | --agent all] [--link] [--force]
//                       [--skills-dir <path>] [--no-agent-guard] [--list-agents]
// Without --agent, agents are detected from the files already in the target repository.
import { existsSync, readFileSync, readdirSync, cpSync, rmSync, mkdirSync, symlinkSync, lstatSync, statSync, readlinkSync } from "node:fs";
import { join, dirname, resolve, relative, basename, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { atomicWrite } from "./harness/lib/util.mjs";

const SRC = dirname(fileURLToPath(import.meta.url));
const SKILLS_SRC = join(SRC, "skills");
// Skill-repo development files that are not part of an installed skill.
const SKIP_TOP = new Set(["test", "node_modules"]);
const skipped = (skillRoot, p) => basename(p) === ".DS_Store" || SKIP_TOP.has(relative(skillRoot, p).split(sep)[0]);

/**
 * Supported agents. `skillsDir` is the project-scoped directory the agent loads SKILL.md skills from.
 * `detect` lists repo paths that suggest the agent is already used there. `guard` writes CP_AGENT_SESSION=1
 * into the agent's project config, or is absent when the agent has no such setting (the operator exports it).
 */
export const AGENTS = {
  claude: { label: "Claude Code", skillsDir: ".claude/skills", detect: [".claude", "CLAUDE.md"], guard: "claude" },
  codex: { label: "OpenAI Codex", skillsDir: ".agents/skills", detect: [".codex", ".agents", "AGENTS.md"], guard: "codex" },
  cursor: { label: "Cursor", skillsDir: ".cursor/skills", detect: [".cursor", ".cursorrules"] },
  gemini: { label: "Gemini CLI", skillsDir: ".gemini/skills", detect: [".gemini", "GEMINI.md"] },
  opencode: { label: "OpenCode", skillsDir: ".opencode/skills", detect: [".opencode", "opencode.json"] },
  copilot: { label: "GitHub Copilot", skillsDir: ".github/skills", detect: [".github/copilot-instructions.md", ".github/skills"] },
};

const USAGE = `usage: node setup.mjs <target-repo> [options]

  --agent <list>      comma-separated agents, or "all": ${Object.keys(AGENTS).join(", ")}
                      (default: detected from the target repository)
  --skills-dir <dir>  also install the skills into this directory (relative to the repo)
  --link              symlink the skills to this checkout instead of copying (local development only)
  --force             replace a different vendored runner and changed cp-* skills
  --no-agent-guard    do not set CP_AGENT_SESSION=1 in agent settings
  --list-agents       print the supported agents and their skills directories`;

function fail(msg) {
  process.stderr.write(`setup: ${msg}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { agents: null, skillsDirs: [], link: false, force: false, guard: true, target: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      if (!v || v.startsWith("--")) fail(`${a.split("=")[0]} needs a value\n${USAGE}`);
      return v;
    };
    if (a === "--help" || a === "-h") { process.stdout.write(USAGE + "\n"); process.exit(0); }
    else if (a === "--list-agents") {
      for (const [k, v] of Object.entries(AGENTS)) process.stdout.write(`${k.padEnd(9)} ${v.label.padEnd(15)} ${v.skillsDir}${v.guard ? "" : "  (guard: export CP_AGENT_SESSION=1 yourself)"}\n`);
      process.exit(0);
    }
    else if (a === "--agent" || a.startsWith("--agent=") || a === "--agents" || a.startsWith("--agents=")) {
      opts.agents = [...(opts.agents || []), ...value().split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)];
    }
    else if (a === "--skills-dir" || a.startsWith("--skills-dir=")) opts.skillsDirs.push(value());
    else if (a === "--link") opts.link = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--no-agent-guard") opts.guard = false;
    else if (a.startsWith("--")) fail(`unknown option ${a}\n${USAGE}`);
    else if (opts.target) fail(`more than one target repository given\n${USAGE}`);
    else opts.target = a;
  }
  if (!opts.target) fail(USAGE);
  return opts;
}

function resolveAgents(requested, top) {
  if (requested?.includes("all")) return Object.keys(AGENTS);
  if (requested) {
    const unknown = requested.filter((a) => !AGENTS[a]);
    if (unknown.length) fail(`unknown agent ${unknown.join(", ")}; supported: ${Object.keys(AGENTS).join(", ")}, all`);
    return [...new Set(requested)];
  }
  return Object.keys(AGENTS).filter((k) => AGENTS[k].detect.some((p) => existsSync(join(top, p))));
}

/** A content hash of a skill directory as setup installs it (the test/ folder excluded). */
function treeHash(dir) {
  const h = createHash("sha256");
  const walk = (d, rel) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (skipped(dir, p)) continue;
      const r = rel ? `${rel}/${name}` : name;
      if (statSync(p).isDirectory()) walk(p, r);
      else h.update(`${r}\0`).update(readFileSync(p)).update("\0");
    }
  };
  walk(dir, "");
  return h.digest("hex");
}

const isLink = (p) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };
const exists = (p) => existsSync(p) || isLink(p);

/** Reject a skills directory outside the repository or under the protected .cp/ tree. */
function checkSkillsDir(top, skillsDir) {
  const rel = relative(top, resolve(top, skillsDir));
  const head = rel.split(sep)[0];
  if (rel === "" || head === "..") fail(`skills directory ${skillsDir} must be inside the target repository`);
  if (head === ".cp") fail(`skills directory ${skillsDir} must not be under .cp/ (protected path)`);
}

/** Install every cp-* skill into one directory. Returns a summary line per outcome. */
function installSkills(top, skillsDir, { link, force }) {
  const destRoot = resolve(top, skillsDir);
  const rel = relative(top, destRoot);
  const skills = readdirSync(SKILLS_SRC).filter((n) => n.startsWith("cp-") && existsSync(join(SKILLS_SRC, n, "SKILL.md"))).sort();
  const result = { installed: [], updated: [], unchanged: [], conflicts: [] };
  mkdirSync(destRoot, { recursive: true });
  for (const name of skills) {
    const from = join(SKILLS_SRC, name);
    const to = join(destRoot, name);
    if (exists(to)) {
      const same = link
        ? isLink(to) && resolve(dirname(to), readlinkSync(to)) === from
        : !isLink(to) && statSync(to).isDirectory() && treeHash(to) === treeHash(from);
      if (same) { result.unchanged.push(name); continue; }
      if (!force) { result.conflicts.push(name); continue; }
      rmSync(to, { recursive: true, force: true });
      result.updated.push(name);
    } else result.installed.push(name);
    if (link) symlinkSync(from, to, "dir");
    else cpSync(from, to, { recursive: true, filter: (s) => !skipped(from, s) });
  }
  return { dir: rel.split(sep).join("/"), ...result };
}

/** Codex: project config .codex/config.toml, [shell_environment_policy].set (loaded for trusted projects). */
function writeCodexGuard(top) {
  const file = join(top, ".codex", "config.toml");
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (/CP_AGENT_SESSION\s*=\s*"1"/.test(text)) return `agent guard already set in ${relative(top, file)}`;
  if (/^\s*\[shell_environment_policy(\.set)?\]/m.test(text)) {
    return `WARNING: ${relative(top, file)} already has [shell_environment_policy]; add CP_AGENT_SESSION = "1" to its "set" table by hand`;
  }
  const block = `${text && !text.endsWith("\n") ? "\n" : ""}${text ? "\n" : ""}# cp harness agent guard: agent sessions cannot run cp approve, cp answer or cp qa --manual.\n[shell_environment_policy.set]\nCP_AGENT_SESSION = "1"\n`;
  atomicWrite(file, text + block);
  return `set CP_AGENT_SESSION=1 in ${relative(top, file)} (Codex loads project config only for trusted projects)`;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const repo = resolve(opts.target);
  if (!existsSync(repo)) fail(`${repo} does not exist`);
  let top;
  try {
    top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    fail(`${repo} is not a git repository (run git init first)`);
  }
  if (resolve(top) === resolve(SRC)) fail("the target is the harness checkout itself; pass the repository to set up");

  const agents = resolveAgents(opts.agents, top);
  if (!agents.length && !opts.skillsDirs.length) {
    fail(`no agent detected in ${top}; pass --agent ${Object.keys(AGENTS).join("|")}|all (comma-separated for several)`);
  }

  const dirs = new Map();
  for (const a of agents) {
    const d = AGENTS[a].skillsDir;
    dirs.set(d, [...(dirs.get(d) || []), AGENTS[a].label]);
  }
  for (const d of opts.skillsDirs) {
    checkSkillsDir(top, d);
    dirs.set(d, [...(dirs.get(d) || []), "custom"]);
  }

  // 1. Runner. install.mjs owns the version check, the profile template and the Claude Code guard.
  const installArgs = [join(SRC, "harness", "install.mjs"), top];
  if (opts.force) installArgs.push("--force");
  if (opts.guard && agents.includes("claude")) installArgs.push("--agent-guard");
  try {
    process.stdout.write(execFileSync(process.execPath, installArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  } catch (e) {
    fail(String(e.stderr || e.message).replace(/^install: /, "").trim());
  }

  // 2. Skills, once per distinct directory.
  let conflicts = false;
  process.stdout.write("\nskills:\n");
  for (const [d, labels] of dirs) {
    const r = installSkills(top, d, opts);
    const parts = [
      r.installed.length && `${r.installed.length} installed`,
      r.updated.length && `${r.updated.length} updated`,
      r.unchanged.length && `${r.unchanged.length} unchanged`,
    ].filter(Boolean);
    process.stdout.write(`  ${r.dir}/ (${labels.join(", ")}): ${parts.join(", ") || "nothing to do"}${opts.link ? " [symlinked]" : ""}\n`);
    if (r.conflicts.length) {
      conflicts = true;
      process.stdout.write(`    left ${r.conflicts.join(", ")} as is: they differ from this checkout (local edits or another install mode); re-run with --force to replace them\n`);
    }
  }

  // 3. Agent guard for agents other than Claude Code (install.mjs handled that one).
  const notes = [];
  if (opts.guard) {
    if (agents.includes("codex")) notes.push(writeCodexGuard(top));
    const manual = agents.filter((a) => !AGENTS[a].guard).map((a) => AGENTS[a].label);
    if (manual.length) notes.push(`${manual.join(", ")}: no project setting for the guard; export CP_AGENT_SESSION=1 in the agent's environment`);
  } else notes.push("agent guard off (--no-agent-guard): approvals and answers are not blocked in agent sessions");
  if (notes.length) process.stdout.write(`\nagent guard:\n${notes.map((n) => `  ${n}`).join("\n")}\n`);

  process.stdout.write(`
next:
  review and commit .cp/ and the skills directories${opts.link ? " (symlinked skills point into this checkout; do not commit them)" : ""}
  start a change with the cp-new skill, then run: node .cp/harness/bin/cp.mjs status <change-id>
  run cp approve / cp answer / cp qa --manual from a separate terminal, not from an agent session
`);
  if (conflicts) process.exit(3);
}

main();
