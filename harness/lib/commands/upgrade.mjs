// cp upgrade --from <path or git-url[@tag]> [--dry-run] [--allow-downgrade] --json (architecture §11).
//
// Fetches the target harness into a temporary directory (a copy for a local path, `git clone --depth 1 [--branch <tag>]` for a URL),
// compares versions, refuses while a run has an open attempt, installs runner and skills with replace semantics by running the
// target's own setup.mjs with --force, and returns { from, to, changelog, changedSkills }. Before the install it backs up the
// vendored runner and the installed cp-* skills; when the install fails or does not end at the target version, it restores them.
// It never commits. Without --from, the source recorded in .cp/harness/VERSION.json is used.
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { CpError, reject, usage } from "../util.mjs";
import { withProjectLock } from "../lock.mjs";
import { isClosedRun } from "./intake.mjs";

/** The skills directory of each supported agent (kept in step with setup.mjs AGENTS). */
const SKILL_DIRS = { claude: ".claude/skills", codex: ".agents/skills", cursor: ".cursor/skills", gemini: ".gemini/skills", opencode: ".opencode/skills", copilot: ".github/skills" };
const SKIP_TOP = new Set(["test", "node_modules"]);
const URL_LIKE = /^(?:https?|ssh|git|file):\/\/|^[\w.-]+@[\w.-]+:|\.git$/;

/** A location or tag git could read as an option, or a remote-helper transport (`ext::...` runs commands), is never passed to git. */
function assertSafeGitArg(location, tag) {
  const bad = (v) => typeof v === "string" && (v.startsWith("-") || /^[A-Za-z][\w+.-]*::/.test(v));
  if (bad(location) || bad(tag)) throw reject("from-invalid", `refusing the source "${String(location).slice(0, 80)}${tag ? `@${String(tag).slice(0, 40)}` : ""}": it starts with "-" or uses a remote-helper transport`, { say: "That place to upgrade from is not allowed. Give a local clone of the harness or a normal git URL." });
}

const ok = (say, extra) => ({ gate: "upgrade", result: "pass", say, ...extra });

// ---------------------------------------------------------------- versions and the changelog

const parseVersion = (v) => { const m = String(v).match(/^(\d+)\.(\d+)\.(\d+)/); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null; };
function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

/** The CHANGELOG sections with from < version <= to, newest first (the order of the file). */
export function changelogBetween(text, from, to) {
  const out = [];
  const parts = String(text || "").split(/^## (?=\d+\.\d+\.\d+)/m).slice(1);
  for (const part of parts) {
    const head = part.split("\n", 1)[0];
    const version = head.match(/^(\d+\.\d+\.\d+)/)[1];
    if (compareVersions(version, from) <= 0 || compareVersions(version, to) > 0) continue;
    out.push({ version, date: head.match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? null, text: part.slice(head.length).trim() });
  }
  return out;
}

// ---------------------------------------------------------------- the source

/** `<path>` or `<git url>[@tag]` → { location, tag, url }. */
export function parseFrom(from) {
  const spec = String(from);
  if (existsSync(spec) && !spec.startsWith("-")) return { location: resolve(spec), tag: null, url: false };
  const m = spec.match(/^(.*)@([^@/:]+)$/);
  const [location, tag] = m && URL_LIKE.test(m[1]) ? [m[1], m[2]] : [spec, null];
  assertSafeGitArg(spec, null);
  assertSafeGitArg(location, tag);
  if (!URL_LIKE.test(location)) throw reject("from-invalid", `"${spec.slice(0, 80)}" is neither an existing folder nor a git URL`, { say: "The place to upgrade from was not found. Give a local clone of the harness or its git URL." });
  return { location, tag, url: true };
}

function fetchSource(src, dir) {
  if (src.url) {
    assertSafeGitArg(src.location, src.tag);
    const args = ["clone", "--quiet", "--depth", "1", ...(src.tag ? [`--branch=${src.tag}`] : []), "--", src.location, dir];
    try { execFileSync("git", args, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }); } catch (e) {
      throw reject("fetch-failed", `git clone failed: ${String(e.stderr || e.message).trim().slice(0, 300)}`, { say: "The new version could not be fetched. Check the address, the tag and the network." });
    }
  } else {
    cpSync(src.location, dir, { recursive: true, filter: (p) => !["node_modules", ".git"].includes(basename(p)) });
  }
  for (const f of ["setup.mjs", "harness/install.mjs", "harness/lib/state.mjs", "skills"]) {
    if (!existsSync(join(dir, f))) throw reject("source-invalid", `the source has no ${f}; it is not a harness checkout`, { say: "That place does not look like a harness checkout." });
  }
  const version = readFileSync(join(dir, "harness/lib/state.mjs"), "utf8").match(/RUNNER_VERSION\s*=\s*"(\d+\.\d+\.\d+[^"]*)"/)?.[1];
  if (!version) throw reject("source-invalid", "the source does not declare a runner version");
  return version;
}

// ---------------------------------------------------------------- skills

const cpSkills = (dir) => (existsSync(dir) ? readdirSync(dir).filter((n) => n.startsWith("cp-") && existsSync(join(dir, n, "SKILL.md"))).sort() : []);

function walk(dir, skip = () => false) {
  const files = new Map();
  const rec = (d, rel) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      if (skip(r, name)) continue;
      if (statSync(p).isDirectory()) rec(p, r); else files.set(r, p);
    }
  };
  rec(dir, "");
  return files;
}

const hashFiles = (files) => {
  const h = createHash("sha256");
  for (const r of [...files.keys()].sort()) h.update(`${r}\0`).update(readFileSync(files.get(r))).update("\0");
  return h.digest("hex");
};

/** The files setup installs for one skill of the source: its own files (test/ excluded) plus the shared references. */
function expectedFiles(skillsSrc, name) {
  const files = walk(join(skillsSrc, name), (r, n) => n === ".DS_Store" || SKIP_TOP.has(r.split("/")[0]));
  const shared = join(skillsSrc, "_shared", "references");
  if (existsSync(shared)) for (const n of readdirSync(shared).sort()) if (n !== ".DS_Store" && statSync(join(shared, n)).isFile()) files.set(`references/${n}`, join(shared, n));
  return files;
}

/** [agent, skills dir] pairs where cp-* skills are installed in this repository. */
function installedDirs(root) {
  return Object.entries(SKILL_DIRS).filter(([, d]) => cpSkills(join(root, d)).length).map(([agent, d]) => ({ agent, dir: d, abs: join(root, d) }));
}

// ---------------------------------------------------------------- open attempts

function openAttempts(root) {
  const dir = join(root, "context", "changes");
  const out = [];
  if (!existsSync(dir)) return out;
  for (const id of readdirSync(dir)) {
    try {
      const run = JSON.parse(readFileSync(join(dir, id, "run.json"), "utf8"));
      const mergedV2Mirror = run.schemaVersion === 2 && run.workflowVersion === "cp-workflow@2" && run.changeId === id
        && run.source?.kind === "ticket" && /^(files|github|linear):(#?[1-9][0-9]*|[A-Z][A-Z0-9]*-[0-9]+)$/.test(run.source.ref ?? "")
        && run.stage === "pr-checks" && run.status === "active" && Number.isInteger(run.pr?.number) && run.pr.number > 0;
      if (run.stage !== "closed" && !(mergedV2Mirror && isClosedRun(root, id, run, { requireMergedV2Archive: true })) && run.attempt && !run.attempt.finishedAt) out.push(id);
    } catch { /* an unreadable run is not this command's business */ }
  }
  return out;
}

// ---------------------------------------------------------------- backup and rollback

function backup(root, dirs, names, bak) {
  cpSync(join(root, ".cp", "harness"), join(bak, "harness"), { recursive: true });
  dirs.forEach((d, i) => {
    for (const n of cpSkills(d.abs)) cpSync(join(d.abs, n), join(bak, "skills", String(i), n), { recursive: true });
  });
}

function restore(root, dirs, names, bak) {
  rmSync(join(root, ".cp", "harness"), { recursive: true, force: true });
  cpSync(join(bak, "harness"), join(root, ".cp", "harness"), { recursive: true });
  dirs.forEach((d, i) => {
    const kept = join(bak, "skills", String(i));
    const had = existsSync(kept) ? readdirSync(kept) : [];
    for (const n of new Set([...names, ...had])) rmSync(join(d.abs, n), { recursive: true, force: true });
    for (const n of had) cpSync(join(kept, n), join(d.abs, n), { recursive: true });
  });
}

// ---------------------------------------------------------------- the command

export function cmdUpgrade(root, opts) {
  const versionFile = join(root, ".cp", "harness", "VERSION.json");
  if (!existsSync(versionFile)) throw reject("not-installed", "the harness is not installed here (no .cp/harness/VERSION.json)", { say: "The harness is not set up in this repository yet." });
  let cur;
  try { cur = JSON.parse(readFileSync(versionFile, "utf8")); } catch (e) { throw reject("version-unreadable", `.cp/harness/VERSION.json is not valid JSON: ${e.message}`); }
  let spec = opts.from;
  if (spec === true) throw usage("cp upgrade --from <path or git-url[@tag]> [--dry-run] [--allow-downgrade] --json");
  let src;
  if (spec === undefined) {
    if (!cur.source?.location) throw reject("no-source", "no source is recorded in VERSION.json and --from was not given", { say: "I don't know where to upgrade from. Give me a local clone of the harness or its git URL." });
    src = { location: cur.source.location, tag: cur.source.tag ?? null, url: !existsSync(cur.source.location) };
    if (src.url && !URL_LIKE.test(src.location)) throw reject("from-invalid", `the recorded source ${src.location} no longer exists`, { say: "The place this harness was installed from is gone. Give me a local clone of the harness or its git URL." });
  } else src = parseFrom(spec);
  const dryRun = opts["dry-run"] === true;

  const tmp = mkdtempSync(join(tmpdir(), "cp-upgrade-"));
  try {
    const dir = join(tmp, "src");
    const to = fetchSource(src, dir);
    const from = cur.version;
    if (!parseVersion(from) || !parseVersion(to)) throw reject("version-invalid", `cannot compare versions ${from} and ${to}`);
    if (compareVersions(to, from) < 0 && opts["allow-downgrade"] !== true) {
      throw reject("downgrade", `the source is ${to}, older than the installed ${from}`, { say: `That would downgrade the harness from ${from} to ${to}. Say so explicitly if a downgrade is really wanted.` });
    }
    const changelog = changelogBetween(existsSync(join(dir, "CHANGELOG.md")) ? readFileSync(join(dir, "CHANGELOG.md"), "utf8") : "", from, to);

    const dirs = installedDirs(root);
    const skillsSrc = join(dir, "skills");
    const names = cpSkills(skillsSrc);
    const changedSkills = names.filter((n) => dirs.length === 0 || dirs.some((d) => {
      const at = join(d.abs, n);
      return !existsSync(at) || hashFiles(walk(at)) !== hashFiles(expectedFiles(skillsSrc, n));
    }));
    const newHash = execFileSync(process.execPath, ["--input-type=module", "-e", `import { runnerHash, uiHash } from ${JSON.stringify(join(dir, "harness/lib/state.mjs"))}; process.stdout.write(runnerHash() + " " + uiHash());`], { encoding: "utf8" }).trim().split(" ");
    const runnerChanged = cur.hash !== newHash[0] || cur.uiHash !== newHash[1];
    const upToDate = !runnerChanged && changedSkills.length === 0 && compareVersions(to, from) === 0;
    const attempts = openAttempts(root);
    const base = { from, to, changelog, changedSkills, source: { location: src.location, tag: src.tag }, dryRun, upToDate, openAttempts: attempts, blocked: attempts.length > 0 };
    const blockSay = `These changes have an unfinished attempt: ${attempts.join(", ")}. Finish or resume them first.`;

    if (dryRun) {
      const say = upToDate ? `The harness is already at ${from} and nothing differs.` : `Upgrading would move the harness from ${from} to ${to}: ${changelog.length} changelog entr${changelog.length === 1 ? "y" : "ies"}, ${changedSkills.length} skill(s) changed.${attempts.length ? ` ${blockSay}` : ""} Nothing was changed.`;
      return ok(say, base);
    }
    if (upToDate) return ok(`The harness is already at ${from} and nothing differs.`, base);
    if (attempts.length) throw reject("attempts-open", `runs with an open attempt: ${attempts.join(", ")}`, { say: blockSay, reasons: attempts.map((a) => `${a} has an unfinished attempt`) });

    return withProjectLock(root, "runs", () => {
      // The lock is held, so no new run starts in between; look again.
      const again = openAttempts(root);
      if (again.length) throw reject("attempts-open", `runs with an open attempt: ${again.join(", ")}`, { say: `These changes have an unfinished attempt: ${again.join(", ")}. Finish or resume them first.` });
      for (const d of dirs) for (const n of cpSkills(d.abs)) {
        if (lstatSync(join(d.abs, n)).isSymbolicLink()) throw reject("skills-linked", `${d.dir}/${n} is a symlink`, { say: "The skills here are symlinked to a checkout. Update that checkout instead." });
      }
      const bak = join(tmp, "backup");
      mkdirSync(bak, { recursive: true });
      backup(root, dirs, names, bak);
      const env = { ...process.env, CP_INSTALL_SOURCE: JSON.stringify({ location: src.location, tag: src.tag }) };
      let failure = null;
      try {
        const args = dirs.length ? [join(dir, "setup.mjs"), root, "--force", "--agent", dirs.map((d) => d.agent).join(",")] : [join(dir, "harness/install.mjs"), root, "--force"];
        const r = spawnSync(process.execPath, args, { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] });
        if (r.status !== 0) failure = String(r.stderr || r.stdout || `exit ${r.status}`).trim().slice(0, 400);
        else {
          const now = JSON.parse(readFileSync(versionFile, "utf8"));
          if (now.version !== to) failure = `the install ended at ${now.version}, not ${to}`;
        }
      } catch (e) { failure = String(e.message).slice(0, 400); }
      if (failure) {
        restore(root, dirs, names, bak);
        throw new CpError("reject", "upgrade-failed", `the install failed and the previous harness was restored: ${failure}`, { say: "The upgrade failed part-way, and the previous version was put back. Nothing is changed.", reasons: [failure], rolledBack: true });
      }
      return ok(`Upgraded the harness from ${from} to ${to}. ${changedSkills.length} skill(s) changed. Nothing is committed.`, { ...base, dryRun: false, upToDate: false, blocked: false, installed: true });
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
