#!/usr/bin/env node
// Local, read-only candidate discovery. It does not invoke cp or modify the repository.
// Usage: node candidates.mjs --root <primary repo> [--list <JSON file>]
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, resolve, dirname, relative, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a !== "--root" && a !== "--list") throw new Error(`unknown argument: ${a}`);
    const value = argv[++i];
    if (!value || value.startsWith("--")) throw new Error(`missing value for ${a}`);
    out[a.slice(2)] = value;
  }
  return out;
}
const text = (p) => readFileSync(p, "utf8");
const json = (p) => JSON.parse(text(p));
const safeReadJson = (p) => { try { return json(p); } catch { return null; } };
const identity = (kind, ref) => `${kind}:${ref}`;
const isActive = (run) => run?.status === "active" || run?.stage === "ready-for-human-approval";
const isParked = (run) => ["waiting", "blocked"].includes(run?.status);
const isArchived = (run) => run?.archived || run?.stage === "closed";
const commonGitDir = (root) => {
  try { return execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return join(root, ".git"); }
};
const mergedEvidence = (dir) => {
  const ev = join(dir, "events.jsonl");
  if (!existsSync(ev)) return null;
  for (const line of text(ev).split(/\r?\n/).filter(Boolean)) {
    try {
      const e = JSON.parse(line);
      if (e.type === "CLOSED" && e.outcome === "merged") return { kind: "merged-event", path: "events.jsonl", at: e.at ?? null };
    } catch { /* ignore malformed event lines */ }
  }
  return null;
};

function runPriority(run) {
  if (isActive(run)) return 0;
  if (isParked(run)) return 1;
  if (!isArchived(run)) return 2;
  return 3;
}
function chooseRun(matches, preferMerged = false) {
  return [...matches].sort((a, b) => {
    if (preferMerged && Boolean(a.merged) !== Boolean(b.merged)) return a.merged ? -1 : 1;
    return runPriority(a) - runPriority(b);
  })[0] ?? null;
}

function collectRuns(root) {
  const dirs = [];
  const changes = join(root, "context/changes");
  if (existsSync(changes)) for (const name of readdirSync(changes)) dirs.push({ dir: join(changes, name), archived: false });
  const archive = join(commonGitDir(root), "cp/closed");
  if (existsSync(archive)) for (const name of readdirSync(archive)) dirs.push({ dir: join(archive, name), archived: true });
  const runs = [];
  for (const item of dirs) {
    const p = join(item.dir, "run.json");
    if (!existsSync(p)) continue;
    const run = safeReadJson(p);
    if (!run?.source || !["ticket", "spec", "idea"].includes(run.source.kind) || typeof run.source.ref !== "string") continue;
    runs.push({
      id: run.changeId ?? item.dir.split(/[\\/]/).at(-1), kind: run.source.kind, ref: run.source.ref,
      status: run.status ?? null, stage: run.stage ?? null, archived: item.archived,
      pr: run.pr ?? null,
      merged: mergedEvidence(item.dir), path: resolve(p),
    });
  }
  return runs;
}

function validateList(data) {
  if (!data || data.schemaVersion !== 1 || !Array.isArray(data.candidates)) throw new Error("--list must be JSON {schemaVersion:1,candidates:[...]}");
  const seen = new Set();
  return data.candidates.map((c, i) => {
    if (!c || !["ticket", "spec"].includes(c.kind) || typeof c.ref !== "string" || !c.ref.trim()) throw new Error(`candidates[${i}] requires kind ticket|spec and non-empty ref`);
    const key = identity(c.kind, c.ref.trim());
    if (seen.has(key)) throw new Error(`duplicate candidate identity: ${key}`);
    seen.add(key);
    if (c.dependencies !== undefined && !Array.isArray(c.dependencies)) throw new Error(`candidates[${i}].dependencies must be an array`);
    return { order: i + 1, kind: c.kind, ref: c.ref.trim(), title: typeof c.title === "string" ? c.title : null, dependencies: c.dependencies ?? [] };
  });
}

function explicitList(root, file, runs) {
  const candidates = validateList(json(resolve(file)));
  const matchingRuns = (kind, ref) => runs.filter((r) => identity(r.kind, r.ref) === identity(kind, ref));
  const listIds = new Set(candidates.map((c) => identity(c.kind, c.ref)));
  return candidates.map((c) => {
    const duplicate = chooseRun(matchingRuns(c.kind, c.ref));
    const dependencyEvidence = [];
    const blockers = [];
    for (const dep of c.dependencies) {
      if (!dep || typeof dep.ref !== "string" || !dep.ref.trim()) { blockers.push("invalid dependency entry"); continue; }
      const kind = dep.kind;
      if (kind === "external") {
        const evidence = dep.evidence;
        const evidencePath = typeof evidence?.path === "string" ? resolve(root, evidence.path) : null;
        const realPath = evidencePath && existsSync(evidencePath) ? realpathSync(evidencePath) : null;
        const rel = realPath ? relative(root, realPath) : "";
        const quotePresent = Boolean(evidencePath && rel && rel !== ".." && !rel.startsWith(`..${sep}`) && statSync(realPath).isFile() && typeof evidence.quote === "string" && evidence.quote.trim() && text(realPath).includes(evidence.quote));
        if (evidence?.status === "satisfied" && typeof evidence.authority === "string" && evidence.authority.trim() && quotePresent) {
          dependencyEvidence.push({ ref: dep.ref, status: "satisfied", source: "explicit", authority: evidence.authority, citation: `${rel}${evidence.anchor ? `#${evidence.anchor}` : ""}`, quote: evidence.quote });
        } else blockers.push(`external dependency ${dep.ref} lacks authoritative evidence (status=satisfied, authority, existing local path and exact quote)`);
        continue;
      }
      if (!["ticket", "spec"].includes(kind)) { blockers.push(`dependency ${dep.ref} has invalid kind; use ticket, spec or external`); continue; }
      const depKey = identity(kind, dep.ref);
      const knownMatches = matchingRuns(kind, dep.ref);
      const known = chooseRun(knownMatches, true);
      if (known?.merged) dependencyEvidence.push({ ref: depKey, status: "satisfied", source: known.merged });
      else if (known && isActive(known)) blockers.push(`dependency ${depKey} has active run ${known.id}`);
      else if (known && isParked(known)) blockers.push(`dependency ${depKey} has parked run ${known.id} (${known.status})`);
      else if (listIds.has(depKey)) blockers.push(`dependency ${depKey} is in this ordered list but has no merged-run evidence`);
      else blockers.push(`dependency ${depKey} is unknown and has no explicit external evidence`);
    }
    return {
      order: c.order, kind: c.kind, ref: c.ref, title: c.title,
      state: duplicate ? (duplicate.merged || isArchived(duplicate) ? "archived" : isActive(duplicate) ? "deduplicated" : "parked") : blockers.length ? "parked" : "ready",
      duplicateRun: duplicate ? { id: duplicate.id, status: duplicate.status, stage: duplicate.stage, archived: duplicate.archived } : null,
      dependencies: dependencyEvidence, blockers,
      source: { type: "ordered-list", file: resolve(file) },
    };
  });
}

function roadmapCandidates(root, roadmapLib, runs) {
  const p = join(root, "context/foundation/roadmap.md");
  if (!existsSync(p)) return { roadmap: { path: "context/foundation/roadmap.md", exists: false, errors: ["roadmap missing"] }, candidates: [] };
  const source = text(p);
  const before = roadmapLib.roadmapSnapshot(source);
  const { parsed, errors, frontmatter } = roadmapLib.validateRoadmapText(source, {
    before,
    currentSha: before.sha256,
  });
  const fm = frontmatter ?? {};
  const candidates = [];
  let order = 0;
  for (const milestone of parsed.milestones) for (const slice of milestone.slices) {
    if (slice.status !== "planned") continue;
    order++;
    const blockers = errors.length ? [`roadmap status is not authoritative: ${errors[0]}`] : [];
    const dependencies = [];
    for (const dep of slice.dependencies ?? []) {
      if (dep.kind !== "blocks") continue;
      const target = parsed.slices.get(dep.ref);
      if (target?.status === "done") dependencies.push({ ref: dep.ref, status: "satisfied", source: "roadmap", roadmapStatus: "done" });
      else blockers.push(`blocking roadmap dependency ${dep.ref} is ${target?.status ?? "unknown"}`);
    }
    const claims = runs.filter((r) => {
      if (r.kind === "idea" && r.ref === `roadmap slice ${slice.id}`) return true;
      // Selection events carry the claimed slice. This avoids inferring identity from title or source text.
      const ev = join(dirname(r.path), "events.jsonl");
      if (!existsSync(ev)) return false;
      return text(ev).split(/\r?\n/).some((line) => { try { const e = JSON.parse(line); return e.type === "SLICE_SELECTED" && e.slice === slice.id; } catch { return false; } });
    });
    const duplicate = chooseRun(claims);
    candidates.push({
      order, kind: "roadmap-slice", ref: slice.id, title: slice.title, outcome: slice.outcome,
      state: duplicate ? (duplicate.merged || isArchived(duplicate) ? "archived" : isActive(duplicate) ? "deduplicated" : "parked") : blockers.length ? "parked" : "ready",
      duplicateRun: duplicate ? { id: duplicate.id, status: duplicate.status, stage: duplicate.stage } : null,
      dependencies, blockers,
      source: { type: "roadmap", path: "context/foundation/roadmap.md", version: Number.isInteger(fm.version) ? fm.version : null, status: fm.status ?? null, sliceStatus: slice.status },
    });
  }
  return { roadmap: { path: "context/foundation/roadmap.md", exists: true, version: Number.isInteger(fm.version) ? fm.version : null, status: fm.status ?? null, errors }, candidates };
}

try {
  const a = args(process.argv.slice(2));
  if (!a.root) throw new Error("usage: node candidates.mjs --root <primary repo> [--list <JSON file>]");
  const root = realpathSync(a.root);
  const parserPath = join(root, ".cp/harness/lib/roadmap.mjs");
  if (!existsSync(parserPath)) throw new Error(`vendored runner roadmap parser missing: ${parserPath}`);
  const roadmapLib = await import(pathToFileURL(parserPath).href);
  if (typeof roadmapLib.roadmapSnapshot !== "function" || typeof roadmapLib.validateRoadmapText !== "function") {
    throw new Error("vendored runner roadmap validator is incompatible");
  }
  const runs = collectRuns(root);
  let result;
  if (a.list) {
    const candidates = explicitList(root, a.list, runs);
    result = { schemaVersion: 1, mode: "ordered-list", readOnly: true, candidates, summary: { ready: candidates.filter((x) => x.state === "ready").length, parked: candidates.filter((x) => x.state === "parked").length, deduplicated: candidates.filter((x) => x.state === "deduplicated").length, archived: candidates.filter((x) => x.state === "archived").length } };
  } else {
    const found = roadmapCandidates(root, roadmapLib, runs);
    result = { schemaVersion: 1, mode: "roadmap", readOnly: true, roadmap: found.roadmap, candidates: found.candidates, summary: { ready: found.candidates.filter((x) => x.state === "ready").length, parked: found.candidates.filter((x) => x.state === "parked").length, deduplicated: found.candidates.filter((x) => x.state === "deduplicated").length, archived: found.candidates.filter((x) => x.state === "archived").length } };
  }
  result.readyRuns = runs.filter((run) => !run.archived && run.stage === "ready-for-human-approval").map(({ id, pr }) => ({ id, pr }));
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
} catch (e) {
  process.stderr.write(`${e.message}\n`);
  process.exitCode = 2;
}
