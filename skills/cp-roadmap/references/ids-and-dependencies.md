# Milestone and slice IDs, and dependencies

## IDs

- A milestone is `M-<n>` (`M-1`, `M-2`). A slice is `M-<n>/S-<m>` (`M-1/S-1`). Both are positive integers without leading zeros.
- IDs are stable. A revision keeps every ID of the previous revision, in the same milestone. A new milestone or slice takes the next free number. An ID is never renumbered, reused or removed. A slice that is no longer wanted stays in the roadmap with its status; say why in a `## Notes` section and in the history entry.
- The slice ID is what the ticket carries (`slice: M-1/S-2`, `milestone: M-1`), what the plan cites, and what the runner moves forward. Never rename it.

## Dependencies: `blocks` and `relates`

The edges come from `to-tickets`, where each ticket declares the tickets that block it.

- `blocks M-1/S-1` on slice S-2 means: S-2 cannot start until M-1/S-1 is **done**. The runner carries every `blocks` dependency of the selected slice into the ticket, and an approved ticket whose blocking dependency is not `done` makes the handoff wait (`dependency-unmet`).
- `relates M-1/S-1` is informational: the slices touch the same area, or one informs the other. It never gates.
- Only list a dependency that genuinely gates: a slice depends on another only when it cannot be delivered or verified without it. When in doubt it is `relates`.
- No cycles among `blocks` edges. The gate names the cycle (`M-1/S-1 → M-1/S-2 → M-1/S-1`).
- A dependency refers to a slice of this roadmap. A blocker outside the roadmap (a tracker issue, another harness change) goes in the ticket's `dependencies` by cp-ticket.

## Slicing rules (from `to-tickets`)

1. Each slice is a **tracer bullet**: a narrow but complete path through every layer (data, behavior, interface, checks). Not a horizontal slice of one layer.
2. A finished slice is demoable or verifiable on its own and fits one change (one fresh context window for the work that follows).
3. Prefactoring comes first: if making the change easy is its own deliverable, it is the earlier slice.
4. **A wide refactor is the exception** to vertical slicing. A mechanical change whose blast radius fans across the codebase is sequenced expand → migrate → contract: expand adds the new form beside the old; each migrate slice `blocks` on the expand and moves a batch of callers; contract `blocks` on every migrate slice and deletes the old form. Keep the sequence even when a batch cannot stay green alone, and say so in its Outcome.
5. A slice with no blockers can start immediately. List the frontier by reading which slices have only `done` blockers.
