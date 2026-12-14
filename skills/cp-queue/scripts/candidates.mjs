#!/usr/bin/env node
// Candidate discovery for cp-queue (read-only). Candidates come from the backlog through `cp ticket list --status ready`; every
// ticket's blocking dependencies are followed (closure), the active runs are counted against `parallel.max_active_runs`, and a
// set of independent tickets to start now is proposed. It never changes a ticket or a run.
// Tickets are compared by identity, not by text: release planning writes a dependency as a bare tracker key (MVP-001, 42, ENG-12) while
// a run records its ticket qualified (files:MVP-001, github:42), and a run that merged is found the way the runner finds it. Both come
// from the vendored runner (.cp/harness/lib/refs.mjs and runs.mjs), so this script and the runner cannot disagree.
// Usage: node candidates.mjs --root <primary repo> [--cp <path to cp.mjs>]
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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

/** Every run folder of the project: { id, ref, stage, status, pr }. `closed(id, run)` leaves out a run that already ended (a merged mirror still says pr-checks). */
export function collectRuns(root, closed = () => false) {
  const dir = join(root, "context/changes");
  if (!existsSync(dir)) return [];
  const runs = [];
  for (const name of readdirSync(dir)) {
    const run = safeJson(join(dir, name, "run.json"));
    if (!run || typeof run.source?.ref !== "string" || closed(run.changeId ?? name, run)) continue;
    runs.push({ id: run.changeId ?? name, ref: run.source.ref, stage: run.stage ?? null, status: run.status ?? null, pr: run.pr ?? null });
  }
  return runs;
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
 * `canon(ref)` is the canonical reference of a ticket (a bare key read in the tracker's namespace), `merged` the canonical references
 * of the tickets whose run merged. Without `canon` references are compared as written.
 */
export function evaluate({ tickets, info, runs, max, merged = new Set(), canon = (ref) => ref }) {
  const active = runs.filter((r) => ACTIVE_STAGES.has(r.stage));
  const open = (ref) => runs.find((r) => canon(r.ref) === canon(ref) && r.stage !== "closed") ?? null;
  const memo = new Map();
  const get = (ref) => {
    const key = canon(ref);
    if (!memo.has(key)) { const i = info(key); memo.set(key, i && merged.has(key) ? { ...i, status: "done" } : i); }
    return memo.get(key);
  };
  // Dependency closure: every ticket a ticket transitively waits for and that is not done.
  const closure = (ref) => {
    const seen = new Set(), stack = (get(ref)?.dependencies ?? []).map(canon);
    while (stack.length) {
      const d = stack.pop();
      if (seen.has(d)) continue;
      const i = get(d);
      if (i?.status === "done") continue;
      seen.add(d);
      for (const n of i?.dependencies ?? []) stack.push(canon(n));
    }
    return seen;
  };
  const candidates = tickets.map((t, i) => {
    const deps = (get(t.ref)?.dependencies ?? []).map((d) => {
      const ref = canon(d), di = get(ref), run = open(ref);
      return { ref, status: di?.status ?? "unknown", activeRun: run ? run.id : null };
    });
    const blockers = [];
    for (const d of deps) {
      if (d.status === "done") continue;
      blockers.push(d.activeRun ? `dependency ${d.ref} is in the active change ${d.activeRun}` : `dependency ${d.ref} is ${d.status}, not done`);
    }
    const own = open(t.ref);
    const state = merged.has(canon(t.ref)) ? "merged" : own ? "active" : blockers.length ? "blocked" : "eligible";
    return { order: i + 1, ref: t.ref, key: t.key ?? null, title: t.title ?? null, release: t.release ?? null, epic: t.epic ?? null, state, dependencies: deps, blockers, ...(own ? { run: { id: own.id, stage: own.stage, status: own.status } } : {}), closure: [...closure(t.ref)] };
  });
  // The independent set: eligible tickets in backlog order, up to the free slots, none depending (through the closure) on another chosen one.
  const free = Math.max(0, max - active.length);
  const chosen = [];
  for (const c of candidates) {
    if (chosen.length >= free) break;
    if (c.state !== "eligible") continue;
    const related = chosen.some((o) => c.closure.includes(canon(o.ref)) || o.closure.includes(canon(c.ref)));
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
  // The runner's own libraries decide what a reference and a merged run are (a skill never guesses it again).
  const libDir = [join(root, ".cp/harness/lib"), join(dirname(cpPath), "..", "lib")].find((d) => existsSync(join(d, "refs.mjs")) && existsSync(join(d, "runs.mjs")));
  const load = (name) => import(pathToFileURL(join(libDir, name)).href);
  let refs = null, runsLib = null, max = 1, kind = "files";
  if (libDir) {
    refs = await load("refs.mjs");
    runsLib = await load("runs.mjs");
    const settings = (await load("tracker/index.mjs")).loadProfileSettings(root);
    max = settings.parallel.max_active_runs;
    kind = settings.tracker.kind;
  }
  const canon = refs ? (ref) => refs.refId(String(ref), kind) : (ref) => ref;
  const listed = callCp(cpPath, root, ["ticket", "list", "--status", "ready"]);
  const tickets = (listed.tickets ?? []).filter((t) => REF.test(String(t.ref)));
  const infoCache = new Map();
  const info = (ref) => {
    if (!REF.test(String(ref))) return { status: "unknown", dependencies: [] };
    // A dependency of another namespace than the tracker's cannot be asked about (the files tracker would answer by key alone).
    if (refs && refs.qualifyRef(String(ref), kind)?.split(":")[0] !== refs.namespaceOf(kind)) return null;
    if (!infoCache.has(ref)) {
      try {
        const s = callCp(cpPath, root, ["ticket", "show", ref]);
        infoCache.set(ref, { status: s.status ?? "unknown", dependencies: Array.isArray(s.meta?.dependencies) ? s.meta.dependencies.map(String) : [] });
      } catch { infoCache.set(ref, null); }
    }
    return infoCache.get(ref);
  };
  const runs = collectRuns(root, runsLib ? (id, run) => runsLib.isClosedRun(root, id, run) : undefined);
  const result = evaluate({ tickets, info, runs, max, merged: runsLib ? runsLib.mergedRefs(root) : new Set(), canon });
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
