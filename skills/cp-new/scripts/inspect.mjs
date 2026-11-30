#!/usr/bin/env node
// cp-new inspector — READ-ONLY. Resolves a change ID against the primary checkout and reports
// which case applies (fresh, prepared, resolved, or a stop case) plus the exact `cp new` command.
// It never writes a file and never runs a runner command that changes state.
//
// It reuses the repository's vendored runner (.cp/harness/lib) so its answers match `cp new`:
// the same kebab-case rule, profile parser, kill switch, and frontmatter reader.
//
// Usage (from the primary checkout):
//   node <skill>/scripts/inspect.mjs --id <change-id> [--source ticket:<ref>|spec:<path>|idea:<text>]
//                                    [--title "<title>"] [--repo owner/repo]
// Prints one JSON object. Exit code 0 when the skill may continue (fresh | prepared | resolved),
// 3 for a stop case, 2 for usage errors.
import { existsSync, readFileSync, readdirSync, statSync, realpathSync } from "node:fs";
import { join, resolve, relative, isAbsolute, sep, dirname, basename } from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const PROFILE = ".cp/repository-profile.yaml";
const RUNNER_BIN = ".cp/harness/bin/cp.mjs";
const PLACEHOLDER_REPO = "owner/repo";

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const [k, v] = a.slice(2).split(/=(.*)/s);
    o[k] = v !== undefined ? v : argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[++i] : true;
  }
  return o;
}

function out(obj, code) {
  process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
  process.exit(code);
}

function stop(caseName, detail, clearedBy, extra = {}) {
  out({ case: caseName, continue: false, detail, clearedBy, ...extra }, 3);
}

function git(cwd, args) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

/** POSIX single-quote a shell argument. */
function q(s) {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`;
}

const args = parseArgs(process.argv.slice(2));
const id = typeof args.id === "string" ? args.id : null;
if (!id) out({ case: "usage", continue: false, detail: "usage: inspect.mjs --id <change-id> [--source kind:ref] [--title T] [--repo owner/repo]" }, 2);

// ---- repository and primary checkout (§3: the canonical run folder lives in the primary checkout)
const cwd = process.cwd();
const top = git(cwd, ["rev-parse", "--show-toplevel"]);
if (!top) stop("not-a-repo", `${cwd} is not inside a git repository`, "cd into the target repository's primary checkout and invoke cp-new again");
const gitDir = git(cwd, ["rev-parse", "--path-format=absolute", "--git-dir"]);
const commonDir = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
if (gitDir !== commonDir) stop("not-primary", `${top} is a linked worktree; the canonical run folder lives in the primary checkout`, `cd into the primary checkout (${resolve(commonDir, "..")}) and invoke cp-new again`);
const root = top;

// ---- the vendored runner must exist; everything below reuses its code
if (!existsSync(join(root, RUNNER_BIN))) stop("runner-missing", `${RUNNER_BIN} not found`, `node "<harness source>/install.mjs" ${q(root)}, then review and commit .cp/harness/`);
const lib = (p) => import(pathToFileURL(join(root, ".cp/harness/lib", p)).href);
const util = await lib("util.mjs");
const state = await lib("state.mjs");
const validators = await lib("validators.mjs");
const markdown = await lib("markdown.mjs");

// ---- change ID (same rule as cp new)
if (!util.KEBAB.test(id)) stop("bad-id", `change ID "${id}" is not kebab-case (lowercase letters, digits, single hyphens; starts with a letter)`, "pick a kebab-case ID, e.g. order-cancel or lin-123-order-cancel");

// ---- kill switch (cp new rejects while it is on)
const ks = state.killSwitch(root);
const ksHit = ks.global || ks.changes?.[id] || null;
if (ksHit) stop("disabled", `the harness is disabled ${ks.global ? "globally" : `for ${id}`}${ksHit.reason ? ` (${ksHit.reason})` : ""}`, "a human runs cp enable when the takeover ends");

// ---- closed runs and 10x archives keep their IDs forever
const closedDir = join(commonDir, "cp", "closed");
const closed = existsSync(closedDir) ? readdirSync(closedDir).filter((n) => n === id || n.startsWith(`${id}-`) && /^\d+$/.test(n.slice(id.length + 1))) : [];
if (closed.length) stop("id-closed", `change ID "${id}" belongs to a closed run (${closed.map((n) => join(closedDir, n)).join(", ")})`, "pick a new change ID; a closed run is never reopened");
if (existsSync(join(root, "context", "archive", id))) stop("id-archived", `context/archive/${id}/ exists; archived changes are immutable`, "pick a new change ID");

// ---- source (optional on resume)
let source = null;
if (typeof args.source === "string") {
  const m = args.source.match(/^(ticket|spec|idea):([\s\S]+)$/);
  if (!m || !m[2].trim()) stop("bad-source", `source "${args.source}" must be ticket:<ref>, spec:<path>, or idea:<text>`, "pass the source in one of the three forms");
  let [, kind, ref] = m;
  ref = ref.trim();
  if (kind === "spec") {
    const p = ref.replace(/^@/, "");
    // Compare real paths: on macOS /var is /private/var, and git reports the resolved toplevel.
    const real = (x) => { try { return realpathSync(x); } catch { try { return join(realpathSync(dirname(x)), basename(x)); } catch { return x; } } };
    const abs = real(isAbsolute(p) ? p : resolve(root, p));
    const rel = relative(real(root), abs);
    if (rel.startsWith("..") || isAbsolute(rel)) stop("spec-outside-repo", `${abs} is outside the repository, so its revision cannot be recorded`, "copy the spec into the repository (e.g. docs/specs/), then invoke cp-new with that path");
    if (!existsSync(abs) || !statSync(abs).isFile()) stop("spec-missing", `${rel} does not exist or is not a file`, "fix the path, or use ticket:<ref> or idea:<text>");
    ref = rel.split(sep).join("/");
    source = { kind, ref, revision: util.fileHash(abs) };
  } else source = { kind, ref, revision: null };
}

// ---- repository id: --repo, else the profile (same reader as cp new)
let repoId = typeof args.repo === "string" ? args.repo : null;
let profileErrors = null;
if (existsSync(join(root, PROFILE))) {
  const v = validators.validateProfileText(readFileSync(join(root, PROFILE), "utf8"));
  profileErrors = v.errors;
  if (!repoId) repoId = v.profile?.repository?.id || null;
}

// ---- existing records
const dir = join(root, "context", "changes", id);
const runPath = join(dir, "run.json");
const cmPath = join(dir, "change.md");
const runner = `node ${RUNNER_BIN}`;

function newCommand(title) {
  if (!source) return null;
  const parts = [runner, "new", id, "--source", q(`${source.kind}:${source.ref}`)];
  if (title) parts.push("--title", q(title));
  if (typeof args.repo === "string") parts.push("--repo", q(args.repo));
  return parts.join(" ");
}

if (existsSync(runPath)) {
  let run;
  try {
    run = JSON.parse(readFileSync(runPath, "utf8"));
  } catch (e) {
    stop("run-unreadable", `context/changes/${id}/run.json does not parse: ${e.message}`, "inspect the file; never edit run.json by hand — restore it from Git or ask the operator");
  }
  const facts = { stage: run.stage, status: run.status, source: run.source, repository: run.repository?.id, workflowVersion: run.workflowVersion, blocker: run.blocker };
  if (run.stage === "closed" || run.status === "closed") stop("id-closed", `the run ${id} is closed`, "pick a new change ID", { run: facts });
  if (source && (run.source.kind !== source.kind || run.source.ref !== source.ref)) stop("id-collision", `change "${id}" already exists for ${run.source.kind}:${run.source.ref}`, "pick a different change ID, or invoke cp-new with the recorded source to resume", { run: facts });
  if (repoId && run.repository?.id !== repoId) stop("id-collision", `change "${id}" already exists in ${run.repository?.id}, not ${repoId}`, "pick a different change ID", { run: facts });
  out({ case: "resolved", continue: true, changeId: id, run: facts, status: `${runner} status ${id}`, next: "report the run's stage and the next action from cp status; do not run cp new" }, 0);
}

// No run.json yet: the remaining cases need a repository id.
if (!repoId) stop("no-repo-id", `no repository id: ${PROFILE} is missing and --repo was not given`, `write ${PROFILE} from the template (install.mjs does this) or pass --repo owner/repo`);
if (repoId === PLACEHOLDER_REPO) stop("profile-placeholder", `${PROFILE} still has the template id "${PLACEHOLDER_REPO}"`, `edit ${PROFILE} (§9) with the real owner/repo, then invoke cp-new again`);

if (existsSync(cmPath)) {
  const fm = markdown.parseFrontmatter(readFileSync(cmPath, "utf8"));
  if (!fm.data) stop("change-md-invalid", `context/changes/${id}/change.md has no frontmatter (${fm.error})`, "fix or remove change.md, then invoke cp-new again");
  if (fm.data.change_id !== id) stop("change-md-mismatch", `change.md names change_id ${fm.data.change_id}`, "pick a different change ID or fix change.md");
  const title = typeof fm.data.title === "string" ? fm.data.title : null;
  if (!source) stop("needs-source", "change.md exists but run.json does not, and no source was given", "invoke cp-new again with the source (ticket:, spec:, or idea:)", { changeMd: { title } });
  out({ case: "prepared", continue: true, changeId: id, repository: repoId, source, profileErrors, changeMd: { path: `context/changes/${id}/change.md`, title }, command: newCommand(title), next: `${runner} gate ${id} baseline` }, 0);
}

if (!source) stop("needs-source", `no record for "${id}" exists and no source was given`, "invoke cp-new with a source: ticket:<ref>, spec:<path>, or idea:<text>");
const otherIds = existsSync(join(root, "context", "changes")) ? readdirSync(join(root, "context", "changes")).filter((n) => n !== id && existsSync(join(root, "context", "changes", n, "run.json"))) : [];
const sameSource = otherIds.filter((n) => {
  try {
    const r = JSON.parse(readFileSync(join(root, "context", "changes", n, "run.json"), "utf8"));
    return r.source?.kind === source.kind && r.source?.ref === source.ref && r.status !== "closed";
  } catch {
    return false;
  }
});
out({ case: "fresh", continue: true, changeId: id, repository: repoId, source, profileErrors, changeMd: { path: `context/changes/${id}/change.md`, exists: false }, sameSourceRuns: sameSource, command: newCommand(typeof args.title === "string" ? args.title : null), next: `${runner} gate ${id} baseline` }, 0);
