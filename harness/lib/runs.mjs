// What the runs of a project say about their tickets, shared by the intake guards, the files tracker, the UI and the migration.
// It must not import the tracker adapters or the command modules: the files tracker reads it, so that would be a cycle.
//
// A run's folder `context/changes/<id>/` is not the whole story once the PR merged: `cp close` moves the canonical copy to the
// archive `<git-common-dir>/cp/closed/<id>-<ms>/` (with the CLOSED event), and what stays on the base branch is only the mirror that
// travelled in the PR, at stage `pr-checks`. A fresh clone has the mirror and no archive.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readText } from "./util.mjs";
import * as G from "./git.mjs";
import { TICKET_REF, refId } from "./refs.mjs";

export const readJsonSafe = (f) => { try { return JSON.parse(readText(f)); } catch { return null; } };

/** The parsed events of a run folder (a torn line is skipped). */
export function readEvents(dir) {
  const out = [];
  for (const line of eventsOf(dir)) { if (!line) continue; try { out.push(JSON.parse(line)); } catch { /* a torn line */ } }
  return out;
}

const eventsOf = (dir) => { try { return readText(join(dir, "events.jsonl")).split(/\r?\n/); } catch { return []; } };
/** Does the event log say the run closed with a merged PR? */
const closedMerged = (dir, pr = null) => eventsOf(dir).some((line) => {
  try { const e = JSON.parse(line); return e.type === "CLOSED" && e.outcome === "merged" && (pr === null || e.pr === pr); } catch { return false; }
});

/**
 * The mirror of a run that merged: the folder is tracked in the primary checkout while it is on the run's base branch, the run
 * stands at `pr-checks` and its worktree and local branch are both gone. A live run's canonical copy is never committed on the base
 * branch (only the run's own branch carries the mirror), so a tracked folder is a merged mirror. A run that was abandoned or whose PR
 * closed unmerged never reaches the base branch, and a live one still has its worktree or its branch.
 */
export function mirrorMerged(root, id, run) {
  try {
    const base = run?.repository?.baseBranch;
    return Boolean(base && run?.stage === "pr-checks" && typeof run.worktree?.path === "string" && !existsSync(run.worktree.path) && !G.revParse(root, `refs/heads/${run.worktree.branch}`)
      && G.git(root, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFail: true }) === base
      && G.git(root, ["ls-files", "--", `context/changes/${id}/run.json`], { allowFail: true }));
  } catch { return false; }
}

/**
 * Has this run already ended although its mirror says otherwise? Two signals, no file format changes:
 *  1. the closed record `<git-common-dir>/cp/closed/<id>-<ms>/` (the archive `cp close` writes) for the same ticket and PR;
 *  2. the merged mirror (mirrorMerged): the fresh-clone outcome, where no local record exists and the mirror that arrived through
 *     the base branch counts as merged and never blocks.
 */
export function isClosedRun(root, id, run, { requireMergedV2Archive = false } = {}) {
  try {
    const archive = join(G.commonDir(root), "cp", "closed");
    if (existsSync(archive)) {
      for (const n of readdirSync(archive)) {
        if (!n.startsWith(`${id}-`) || !/^\d+$/.test(n.slice(id.length + 1))) continue;
        const a = readJsonSafe(join(archive, n, "run.json"));
        if (requireMergedV2Archive) {
          const prNumber = run?.pr?.number;
          const isV2PrRun = run?.schemaVersion === 2 && run?.workflowVersion === "cp-workflow@2" && run?.changeId === id
            && run?.source?.kind === "ticket" && TICKET_REF.test(run?.source?.ref ?? "") && Number.isInteger(prNumber) && prNumber > 0;
          if (!isV2PrRun || a?.schemaVersion !== 2 || a?.workflowVersion !== "cp-workflow@2" || a?.changeId !== id || a?.stage !== "closed" || a?.status !== "closed"
            || a?.source?.kind !== "ticket" || a?.source?.ref !== run.source.ref || a?.pr?.number !== prNumber) continue;
          if (closedMerged(join(archive, n), prNumber)) return true;
        } else if (a?.source?.ref === run?.source?.ref && (a?.pr?.number ?? null) === (run?.pr?.number ?? null)) return true;
      }
    }
    if (requireMergedV2Archive) return false;
    if (mirrorMerged(root, id, run)) return true;
  } catch { /* an unreadable record leaves the run as it is */ }
  return false;
}

/**
 * The tickets whose run closed with a merged PR, as canonical references (refId): archived runs under `<git-common-dir>/cp/closed/`,
 * folders in `context/changes/` whose log says merged, and merged mirrors (a fresh clone has nothing else). A run that was abandoned,
 * whose PR closed unmerged or that is still active is not in it.
 */
export function mergedRefs(root) {
  const out = new Set();
  const add = (run) => { if (typeof run?.source?.ref === "string") out.add(refId(run.source.ref)); };
  try {
    const archive = join(G.commonDir(root), "cp", "closed");
    if (existsSync(archive)) for (const n of readdirSync(archive)) { const d = join(archive, n); const run = readJsonSafe(join(d, "run.json")); if (run && closedMerged(d)) add(run); }
  } catch { /* not a git repository: there is no archive */ }
  const changes = join(root, "context", "changes");
  if (existsSync(changes)) {
    for (const n of readdirSync(changes)) {
      const d = join(changes, n);
      const run = readJsonSafe(join(d, "run.json"));
      if (run && (closedMerged(d) || mirrorMerged(root, run.changeId ?? n, run))) add(run);
    }
  }
  return out;
}

/**
 * Every run of a ticket that left a folder here, as { id, dir }: the folders in `context/changes/` (live, abandoned, unmerged) and
 * the archives `cp close` wrote to `<git-common-dir>/cp/closed/`. The ticket is compared by canonical reference (qualified alias
 * included), so `github:#42` and `github:42` are one ticket and the same key in another namespace is another. Used to order the
 * tracker status writes of the runs of one ticket (tracker/sync.mjs).
 */
export function ticketRunDirs(root, ticket) {
  const want = refId(ticket), out = [];
  const scan = (base) => {
    if (!existsSync(base)) return;
    for (const n of readdirSync(base)) {
      const dir = join(base, n);
      const run = readJsonSafe(join(dir, "run.json"));
      if (typeof run?.source?.ref === "string" && refId(run.source.ref) === want) out.push({ id: typeof run.changeId === "string" ? run.changeId : n, dir });
    }
  };
  scan(join(root, "context", "changes"));
  try { scan(join(G.commonDir(root), "cp", "closed")); } catch { /* not a git repository: there is no archive */ }
  return out;
}
