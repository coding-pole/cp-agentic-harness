#!/usr/bin/env node
// Candidate discovery for cp-queue (read-only). Candidates come from the backlog through `cp ticket list --status ready`; every
// ticket's blocking dependencies are followed (closure), the active runs are counted against `parallel.max_active_runs`, and a
// set of independent tickets to start now is proposed. It never changes a ticket or a run.
// Usage: node candidates.mjs --root <primary repo> [--cp <path to cp.mjs>]
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/** Stages in which a run is active for the parallel limit: from intake up to and including pr-checks (the runner's rule). */
export const ACTIVE_STAGES = new Set(["intake", "requirements-approval", "entry", "planning", "research", "plan-review", "plan-approval", "implementing", "verifying", "publishing", "pr-checks"]);
const REF = /^(files|github|linear):(#?[1-9][0-9]*|[A-Z][A-Z0-9]*-[0-9]+)$/;

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a !== "--root" && a !== "--cp") throw new Error(`unknown argument: ${a}`);
    const value = argv[++i];
    if (!value || value.startsWith("--")) throw new Error(`missing value for ${a}`);
    out[a.slice(2)] = value;
  }
  return out;
}

const safeJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };

/** Every run folder of the project: { id, ref, stage, status, pr }. */
export function collectRuns(root) {
  const dir = join(root, "context/changes");
  if (!existsSync(dir)) return [];
  const runs = [];
  for (const name of readdirSync(dir)) {
    const run = safeJson(join(dir, name, "run.json"));
    if (!run || typeof run.source?.ref !== "string") continue;
    runs.push({ id: run.changeId ?? name, ref: run.source.ref, stage: run.stage ?? null, status: run.status ?? null, pr: run.pr ?? null });
  }
  return runs;
}

/** Ticket references whose run closed with a merged PR (archived runs and folders still in context/changes). */
export function mergedRefs(root) {
  const dirs = [];
  let common = join(root, ".git");
  try { common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { /* keep the default */ }
  for (const base of [join(common, "cp", "closed"), join(root, "context", "changes")]) if (existsSync(base)) for (const n of readdirSync(base)) dirs.push(join(base, n));
  const out = new Set();
  for (const d of dirs) {
    const run = safeJson(join(d, "run.json"));
    if (!run || typeof run.source?.ref !== "string" || !existsSync(join(d, "events.jsonl"))) continue;
    for (const l of readFileSync(join(d, "events.jsonl"), "utf8").split("\n")) {
      try { const e = JSON.parse(l); if (e.type === "CLOSED" && e.outcome === "merged") out.add(run.source.ref); } catch { /* a partial line */ }
    }
  }
  return out;
}

/** Call the runner through argv only and parse the last JSON line. */
function callCp(cpPath, root, argv) {
  const out = execFileSync(process.execPath, [cpPath, ...argv, "--json"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: process.env });
  const lines = out.trim().split("\n").filter(Boolean);
  return JSON.parse(lines[lines.length - 1]);
}

/**
 * Pure policy. `tickets` are the ready tickets in backlog order ({ ref, key, title, release, epic }); `info(ref)` returns
 * { status, dependencies } of any ticket, or null when it is unknown; `runs` are the project's runs; `max` is the parallel limit.
 */
export function evaluate({ tickets, info, runs, max, merged = new Set() }) {
  const active = runs.filter((r) => ACTIVE_STAGES.has(r.stage));
  const open = (ref) => runs.find((r) => r.ref === ref && r.stage !== "closed") ?? null;
  const memo = new Map();
  const get = (ref) => {
    if (!memo.has(ref)) { const i = info(ref); memo.set(ref, i && merged.has(ref) ? { ...i, status: "done" } : i); }
    return memo.get(ref);
  };
  // Dependency closure: every ticket a ticket transitively waits for and that is not done.
  const closure = (ref) => {
    const seen = new Set(), stack = [...(get(ref)?.dependencies ?? [])];
    while (stack.length) {
      const d = stack.pop();
      if (seen.has(d)) continue;
      const i = get(d);
      if (i?.status === "done") continue;
      seen.add(d);
      for (const n of i?.dependencies ?? []) stack.push(n);
    }
    return seen;
  };
  const candidates = tickets.map((t, i) => {
    const deps = (get(t.ref)?.dependencies ?? []).map((d) => {
      const di = get(d), run = open(d);
      return { ref: d, status: di?.status ?? "unknown", activeRun: run ? run.id : null };
    });
    const blockers = [];
    for (const d of deps) {
      if (d.status === "done") continue;
      blockers.push(d.activeRun ? `dependency ${d.ref} is in the active change ${d.activeRun}` : `dependency ${d.ref} is ${d.status}, not done`);
    }
    const own = open(t.ref);
    const state = merged.has(t.ref) ? "merged" : own ? "active" : blockers.length ? "blocked" : "eligible";
    return { order: i + 1, ref: t.ref, key: t.key ?? null, title: t.title ?? null, release: t.release ?? null, epic: t.epic ?? null, state, dependencies: deps, blockers, ...(own ? { run: { id: own.id, stage: own.stage, status: own.status } } : {}), closure: [...closure(t.ref)] };
  });
  // The independent set: eligible tickets in backlog order, up to the free slots, none depending (through the closure) on another chosen one.
  const free = Math.max(0, max - active.length);
  const chosen = [];
  for (const c of candidates) {
    if (chosen.length >= free) break;
    if (c.state !== "eligible") continue;
    const related = chosen.some((o) => c.closure.includes(o.ref) || o.closure.includes(c.ref));
    if (!related) chosen.push(c);
  }
  return {
    candidates: candidates.map(({ closure: _c, ...rest }) => rest),
    parallel: { maxActiveRuns: max, activeRuns: active.length, freeSlots: free },
    proposed: chosen.map((c) => c.ref),
  };
}

async function main() {
  const a = args(process.argv.slice(2));
  if (!a.root) throw new Error("usage: node candidates.mjs --root <primary repo> [--cp <path to cp.mjs>]");
  const root = realpathSync(a.root);
  const cpPath = resolve(a.cp ?? join(root, ".cp/harness/bin/cp.mjs"));
  if (!existsSync(cpPath)) throw new Error(`the runner is missing: ${cpPath}`);
  const trackerLib = join(root, ".cp/harness/lib/tracker/index.mjs");
  let max = 1;
  if (existsSync(trackerLib)) {
    const lib = await import(pathToFileURL(trackerLib).href);
    max = lib.loadProfileSettings(root).parallel.max_active_runs;
  }
  const listed = callCp(cpPath, root, ["ticket", "list", "--status", "ready"]);
  const tickets = (listed.tickets ?? []).filter((t) => REF.test(String(t.ref)));
  const infoCache = new Map();
  const info = (ref) => {
    if (!REF.test(String(ref))) return { status: "unknown", dependencies: [] };
    if (!infoCache.has(ref)) {
      try {
        const s = callCp(cpPath, root, ["ticket", "show", ref]);
        infoCache.set(ref, { status: s.status ?? "unknown", dependencies: Array.isArray(s.meta?.dependencies) ? s.meta.dependencies.map(String) : [] });
      } catch { infoCache.set(ref, null); }
    }
    return infoCache.get(ref);
  };
  const runs = collectRuns(root);
  const result = evaluate({ tickets, info, runs, max, merged: mergedRefs(root) });
  const eligible = result.candidates.filter((c) => c.state === "eligible").length;
  process.stdout.write(JSON.stringify({
    schemaVersion: 2, mode: "backlog", readOnly: true, ...result,
    summary: { ready: tickets.length, eligible, blocked: result.candidates.filter((c) => c.state === "blocked").length, merged: result.candidates.filter((c) => c.state === "merged").length, active: result.candidates.filter((c) => c.state === "active").length },
    activeRuns: runs.filter((r) => ACTIVE_STAGES.has(r.stage)).map(({ id, ref, stage, status }) => ({ id, ref, stage, status })),
    readyRuns: runs.filter((r) => r.stage === "ready-for-human-approval").map(({ id, pr }) => ({ id, pr })),
  }, null, 2) + "\n");
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { process.stderr.write(`${e.message}\n`); process.exitCode = 2; });
}
