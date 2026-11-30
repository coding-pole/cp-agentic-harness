# The roadmap format

`context/foundation/roadmap.md` is one file, revised in place. The runner parses it with a fixed format (Markdown never drives a transition except through a fixed format, D-6), so keep to this shape. `check` runs the same parser and gate as `cp gate <id> roadmap`.

```markdown
---
project: "Order Desk"
version: 1
status: draft
created: 2026-11-27
prd_revision: "sha256:<64 hex: the pinned PRD revision this roadmap is built from>"
history:
  - { version: 1, date: "2026-11-27", change: "order-cancel", summary: "Initial roadmap", prd_revision: "sha256:<64 hex>" }
---

# Roadmap: Order Desk

## M-1: Customers cancel unpaid orders themselves
Outcome: A customer cancels an unpaid order without contacting support.

### M-1/S-1: Cancel action on an unpaid order
- Status: planned
- Outcome: A customer sees a cancel action on an unpaid order and the order is cancelled.
- Dependencies: none
- PRD: FR-001, US-01

### M-1/S-2: Cancellation notice
- Status: planned
- Outcome: A customer is told the order was cancelled.
- Dependencies: blocks M-1/S-1
- PRD: FR-002

## M-2: Support sees cancellations
Outcome: Support sees which orders customers cancelled.

### M-2/S-1: Cancelled orders list
- Status: planned
- Outcome: Support lists cancelled orders.
- Dependencies: blocks M-1/S-2, relates M-1/S-1
```

## Frontmatter

| Key | Rule |
| --- | --- |
| `project` | The product name, copied from the PRD. |
| `version` | Integer. `1` for a first roadmap. A changed roadmap is the previous version plus one. An unchanged roadmap keeps its version. See `history-entry.md`. |
| `status` | `draft`, always. Never `reviewed` or `locked`: the roadmap is approved by the recorded `cp approve <id> requirements`, which cites its hash. |
| `created` | `YYYY-MM-DD` of the first revision. |
| `prd_revision` | `sha256:` hash of the PRD revision the roadmap is built from. It must equal the run's PRD pin (`inspect`: `prd.pinned`). A roadmap that links an older PRD is revised to link the pinned one. |
| `history` | The revision log. See `history-entry.md`. |

## Body

- One `## M-<n>: <title>` section per **milestone**, with an `Outcome:` line (one sentence an outside observer could verify). Milestones are outcomes, never time boxes, so there is no date, quarter, sprint or size anywhere.
- One `### M-<n>/S-<m>: <title>` section per **slice**, under its milestone. The slice's ID starts with its milestone's ID. Its field lines, each starting `- `:
  - `Status:` `planned`, `in-progress` or `done`. **A skill writes `planned` for a new slice and never changes an existing one.** The runner moves the selected slice forward (`in-progress` at D3, `done` when the change merges) and never backward.
  - `Outcome:` one sentence: what a user can do or see when the slice is done. Vertical: it cuts through every layer and is demoable on its own.
  - `Dependencies:` `none`, or a comma-separated list of `blocks M-<n>/S-<m>` and `relates M-<n>/S-<m>`. See `ids-and-dependencies.md`.
  - `PRD:` optional. `FR-<n>` and `US-<n>` references that the PRD has. `check` verifies they exist.
- Any other `## ` section (notes, open roadmap questions) is allowed and ignored by the runner. A `## ` heading that is not a milestone ends the milestone above it.
- No frameworks, vendors, file paths, schemas, estimates, dates, sizes or points. Those belong to cp-plan, or nowhere.

## What the gate rejects (`roadmap-invalid`)

No frontmatter or an unparsable one; `status` other than `draft`; a `prd_revision` that is not the pin; a missing or non-growing history; a version that is not the next one (or a version change on an unchanged roadmap); a milestone without an `Outcome:` or without a slice; a slice without `Status`, `Outcome` or `Dependencies`; a duplicate ID; a slice whose ID does not start with its milestone's; a dependency that does not resolve, points at itself or forms a cycle with other `blocks` edges; an ID of the previous revision that is gone; an existing slice whose status changed; a new slice whose status is not `planned`; a copy of the roadmap in `context/foundation/` (`roadmap-v2.md`, `old-roadmap.md`).
