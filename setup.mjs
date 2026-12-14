#!/usr/bin/env node
// Set up the cp harness in a target repository, for one or more coding agents:
//   1. vendor the runner into <repo>/.cp/harness/ (harness/install.mjs),
//   2. install the cp-* skills (with the shared references) into each agent's project skills directory,
//   3. keep context/tracker-cache/ out of git,
// and print one next step: open the agent and say "set up the harness" (everything else happens in the conversation, cp-setup).
//
// Usage: node setup.mjs <target-repo> [--agent <name>[,<name>...] | --agent all] [--link] [--force]
//                       [--skills-dir <path>] [--list-agents]
// Without --agent, agents are detected from the files already in the target repository.
import { existsSync, readFileSync, readdirSync, cpSync, rmSync, mkdirSync, symlinkSync, lstatSync, statSync, readlinkSync, appendFileSync } from "node:fs";
import { join, dirname, resolve, relative, basename, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { RUNNER_VERSION } from "./harness/lib/state.mjs";

const SRC = dirname(fileURLToPath(import.meta.url));
const SKILLS_SRC = join(SRC, "skills");
// Skill-repo development files that are not part of an installed skill.
const SKIP_TOP = new Set(["test", "node_modules"]);
const skipped = (skillRoot, p) => basename(p) === ".DS_Store" || SKIP_TOP.has(relative(skillRoot, p).split(sep)[0]);

/**
 * Supported agents. `skillsDir` is the project-scoped directory the agent loads SKILL.md skills from.
 * `detect` lists repo paths that suggest the agent is already used there.
 */
export const AGENTS = {
  claude: { label: "Claude Code", skillsDir: ".claude/skills", detect: [".claude", "CLAUDE.md"] },
  codex: { label: "OpenAI Codex", skillsDir: ".agents/skills", detect: [".codex", ".agents", "AGENTS.md"] },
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
  --list-agents       print the supported agents and their skills directories

Before upgrading from 0.5.x, finish or abandon open runs with the old runner.
Use the same agent and custom skills directory options for the upgrade.`;

function fail(msg) {
  process.stderr.write(`setup: ${msg}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { agents: null, skillsDirs: [], link: false, force: false, target: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      if (!v || v.startsWith("--")) fail(`${a.split("=")[0]} needs a value\n${USAGE}`);
      return v;
    };
    if (a === "--help" || a === "-h") { process.stdout.write(USAGE + "\n"); process.exit(0); }
    else if (a === "--list-agents") {
      for (const [k, v] of Object.entries(AGENTS)) process.stdout.write(`${k.padEnd(9)} ${v.label.padEnd(15)} ${v.skillsDir}\n`);
      process.exit(0);
    }
    else if (a === "--agent" || a.startsWith("--agent=") || a === "--agents" || a.startsWith("--agents=")) {
      opts.agents = [...(opts.agents || []), ...value().split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)];
    }
    else if (a === "--skills-dir" || a.startsWith("--skills-dir=")) opts.skillsDirs.push(value());
    else if (a === "--link") opts.link = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--no-agent-guard") { /* retired: no agent guard is set any more */ }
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

/** Skill-independent references every installed skill carries (skills/_shared/references/*, e.g. runner.md). */
const SHARED_REFS = join(SKILLS_SRC, "_shared", "references");

/** Every file of one installed skill as [relative path, source file]: the skill's own files (test/ excluded) plus the shared references. */
function skillFiles(dir) {
  const files = new Map();
  const walk = (d, rel) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (skipped(dir, p)) continue;
      const r = rel ? `${rel}/${name}` : name;
      if (statSync(p).isDirectory()) walk(p, r);
      else files.set(r, p);
    }
  };
  walk(dir, "");
  if (existsSync(SHARED_REFS)) {
    for (const name of readdirSync(SHARED_REFS).sort()) {
      const p = join(SHARED_REFS, name);
      if (name !== ".DS_Store" && statSync(p).isFile()) files.set(`references/${name}`, p);
    }
  }
  return files;
}

/** A content hash of a skill as setup installs it (the test/ folder excluded, shared references included). */
function treeHash(dir, installed = false) {
  const h = createHash("sha256");
  const files = installed ? installedFiles(dir) : skillFiles(dir);
  for (const r of [...files.keys()].sort()) h.update(`${r}\0`).update(readFileSync(files.get(r))).update("\0");
  return h.digest("hex");
}

/** The files of an already installed skill directory (nothing is skipped or added). */
function installedFiles(dir) {
  const files = new Map();
  const walk = (d, rel) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      if (statSync(p).isDirectory()) walk(p, r);
      else files.set(r, p);
    }
  };
  walk(dir, "");
  return files;
}

/** Copy one skill: its own files plus the shared references, as real files. */
function placeSkill(from, to) {
  for (const [rel, src] of skillFiles(from)) {
    const dest = join(to, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(src, dest);
  }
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
        : !isLink(to) && statSync(to).isDirectory() && treeHash(to, true) === treeHash(from);
      if (same) { result.unchanged.push(name); continue; }
      if (!force) { result.conflicts.push(name); continue; }
      rmSync(to, { recursive: true, force: true });
      result.updated.push(name);
    } else result.installed.push(name);
    if (link) symlinkSync(from, to, "dir"); // each skill's references/runner.md is a relative symlink to _shared, so it resolves through the link
    else placeSkill(from, to);
  }
  return { dir: rel.split(sep).join("/"), ...result };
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

  // 1. Runner. install.mjs owns the version check and the profile template; its detail output is not shown (the block below says what matters).
  const installArgs = [join(SRC, "harness", "install.mjs"), top];
  if (opts.force) installArgs.push("--force");
  let installOut = "";
  try {
    installOut = execFileSync(process.execPath, installArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    fail(String(e.stderr || e.message).replace(/^install: /, "").trim());
  }
  const note = installOut.match(/\n {2}note:[\s\S]*$/)?.[0] ?? "";

  // 2. Skills, once per distinct directory.
  let conflicts = false;
  process.stdout.write(`cp harness ${RUNNER_VERSION} is set up in ${top}\n  runner: .cp/harness\n  skills:\n`);
  for (const [d, labels] of dirs) {
    const r = installSkills(top, d, opts);
    const parts = [
      r.installed.length && `${r.installed.length} installed`,
      r.updated.length && `${r.updated.length} updated`,
      r.unchanged.length && `${r.unchanged.length} unchanged`,
    ].filter(Boolean);
    process.stdout.write(`    ${r.dir}/ (${labels.join(", ")}): ${parts.join(", ") || "nothing to do"}${opts.link ? " [symlinked]" : ""}\n`);
    if (r.conflicts.length) {
      conflicts = true;
      process.stdout.write(`      left ${r.conflicts.join(", ")} as is: they differ from this checkout (local edits or another install mode); re-run with --force to replace them\n`);
    }
  }

  // 3. Generated tracker data is never committed.
  const ignore = join(top, ".gitignore");
  const ignored = existsSync(ignore) ? readFileSync(ignore, "utf8").split(/\r?\n/).map((l) => l.trim()) : [];
  if (!ignored.some((l) => l === "context/tracker-cache/" || l === "/context/tracker-cache/" || l === "context/tracker-cache")) {
    const text = existsSync(ignore) ? readFileSync(ignore, "utf8") : "";
    appendFileSync(ignore, `${text && !text.endsWith("\n") ? "\n" : ""}context/tracker-cache/\n`);
  }

  if (note) process.stdout.write(`${note.replace(/\n+$/, "")}\n`);
  // Exactly one next-step line. After a conflict the one useful step is the re-run.
  if (conflicts) {
    process.stdout.write("Some skills differ from this checkout. Re-run with --force to replace them.\n");
    process.exit(3);
  }
  process.stdout.write("Open your agent here and say: set up the harness\n");
}

main();
