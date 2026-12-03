// Pure candidate policy shared by the queue CLI and the local workspace.
export const isActive = (run) => run?.status === "active" || run?.stage === "ready-for-human-approval";
export const isParked = (run) => ["waiting", "blocked"].includes(run?.status);
export const isArchived = (run) => run?.archived || run?.stage === "closed";

function runPriority(run) {
  if (isActive(run)) return 0;
  if (isParked(run)) return 1;
  if (!isArchived(run)) return 2;
  return 3;
}
export function chooseRun(matches, preferMerged = false) {
  return [...matches].sort((a, b) => {
    if (preferMerged && Boolean(a.merged) !== Boolean(b.merged)) return a.merged ? -1 : 1;
    return runPriority(a) - runPriority(b);
  })[0] ?? null;
}

export function evaluateRoadmapCandidates(source, roadmapLib, runs, claimsSlice) {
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
    const claims = runs.filter(r => (r.kind === "idea" && r.ref === `roadmap slice ${slice.id}`) || claimsSlice(r, slice.id));
    const duplicate = chooseRun(claims);
    candidates.push({
      order, kind: "roadmap-slice", ref: slice.id, title: slice.title, outcome: slice.outcome,
      state: duplicate ? (duplicate.merged || isArchived(duplicate) ? "archived" : isActive(duplicate) ? "deduplicated" : "parked") : blockers.length ? "parked" : "ready",
      duplicateRun: duplicate ? { id: duplicate.id, status: duplicate.status, stage: duplicate.stage } : null,
      dependencies, blockers,
      source: { type: "roadmap", path: "context/foundation/roadmap.md", version: Number.isInteger(fm.version) ? fm.version : null, status: fm.status ?? null, sliceStatus: slice.status },
    });
  }
  return { parsed, errors, candidates, frontmatter: fm };
}
