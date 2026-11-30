# Selecting the slice

One slice per change. The selection travels in the handoff (`--milestone M-<n> --slice M-<n>/S-<m>`) and the runner records it (event `SLICE_SELECTED`), pins the roadmap hash it was selected in, and moves the slice to `in-progress`. The ticket then carries the roadmap revision, `milestone`, `slice` and the slice's `blocks` dependencies, and one approval covers the ticket, the PRD and this roadmap.

## How to choose

1. **Start from the change.** The run's source (the ticket, spec or idea) and the shape notes' selected deliverable say what this change is about. If an existing slice covers it, select that slice and write nothing new.
2. **If no slice covers it,** add one (planned, with its dependencies) and select the new slice. Add the slices the change implies but does not deliver, so the order is visible.
3. **When several slices qualify,** prefer the one whose `blocks` dependencies are all `done`; then the one that proves the PRD's primary success criterion earliest; then the one with the fewest dependents waiting.
4. **A real product choice** (which of two outcomes comes first) the artifacts cannot settle is one of the at most three questions, saved with `ask`, with a recommended answer.
5. **Unmet blockers do not forbid a selection.** The handoff gate waits (`dependency-unmet`, owner operator) until the blocking slice is `done` or the operator records evidence. Say so in the summary.
6. **Never select a `done` slice.** The gate rejects it. If the roadmap is out of date with the code, that is a question for the human, not a status edit by you.

## What the runner does with it

| Moment | What moves |
| --- | --- |
| `cp gate <id> roadmap` accepts the selection (D3) | The roadmap hash is pinned (`pins.roadmap`); the slice moves `planned` → `in-progress` in the roadmap before the pin is taken; stage `requirements` (active); `cp start <id> ticket` pins the slice |
| `cp approve <id> requirements` | One record cites the ticket, the PRD, the roadmap (and a PRD delta when cp-prd revised the PRD) by exact hash; the freeze byte-copies `handoff*/roadmap.md` and writes the milestone, slice and dependencies into `handoff.json` |
| After the freeze | A content edit of `context/foundation/roadmap.md`, or of the frozen copy, voids the approval. A forward status move by the runner does not |
| `cp close` of a merged PR | The slice moves to `done`, forward only, never backward and never blocking the close |
| `cp-plan` stops with `roadmap-change` | The run returns to `sequencing`: the selection is cancelled, the snapshot and plan are kept as history, the next freeze is `handoff-r<k>/`, and after implementation started `cp retire` comes first |
