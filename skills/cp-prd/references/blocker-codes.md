# Blocker codes cp-prd writes (blocked handoff)

`blocked` needs at least one blocker; `needs-input` is a status, not a code, and needs an open blocking ledger question. The runner's route for each:

| Code | When | Runner route | Cleared by |
| --- | --- | --- | --- |
| `shaping-required` | Baseline from an idea with no `status: complete` notes, or notes the shape gate (D2) did not accept (changed since, no record). Change mode: the same problem with the notes behind a PRD change | Baseline: the run keeps waiting (`prd-missing`), next `cp start <id> shape`. Change mode: back to `shaping`, active, next `cp start <id> shape` | cp-shape completes the notes; baseline: then `cp start <id> prd` |
| `docs-missing` | A brownfield baseline with no repository documentation, no PM export and no earlier answer | `blocked` | Put documentation or an export (`context/pm-export/`) in the repository, then `cp resume <id> --clear` and `cp start <id> prd` |
| `prd-revision-mismatch` | Change mode: `context/foundation/prd.md` is not the pinned revision and no cp-prd attempt wrote it (a hand edit) | `blocked` | Restore the pinned revision, then `cp resume <id> --clear` and `cp start <id> prd` |
| `no-prd-change` | Change mode, but the shape notes' `## PRD Impact` is not `requirement-change` | `blocked` | `cp start <id> ticket` (the ticket carries the change) or re-shape |

A completed attempt whose PRD fails the gate is not a blocker: the gate returns `prd-invalid` with the reasons, the run stays where it was and the next `cp start <id> prd` is yours to repair it. Run `check` first to avoid that round.
