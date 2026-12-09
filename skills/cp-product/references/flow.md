# The planning flow

## Stages

`cp plan-state` keeps one stage per release. Move it with `set-stage` as you go.

| Stage | Document | Skill | Needed for |
| --- | --- | --- | --- |
| `vision` | `prd` | `cp-vision` | every kind |
| `release` | `release` | `cp-release` | every kind |
| `nfr` | `nfr` | `cp-nfr` | `mvp` required, `poc` optional, `release` reuse |
| `tech` | `stack`, then `architecture` (+ ADRs) | `cp-tech-stack-selector`, `cp-architecture` | `stack` always required for `poc` and `mvp`; `architecture` required for `mvp`, optional for `poc` |
| `backlog` | the draft list | `cp-backlog` | every kind |
| `freeze` | — | `cp plan-state freeze` | every kind |

`init` returns the same table as a list: `required`, `optional` or `reuse` per document. Skip an optional document unless the user wants it. A `reuse` document is only revisited when the user wants to revise it ("unchanged or revise?").

## Greenfield order

1. `cp-vision` → accept → stage `release`
2. `cp-release` → accept → stage `nfr`
3. `cp-nfr` (when needed) → accept → stage `tech`
4. `cp-tech-stack-selector`, then `cp-architecture` → accept each → stage `backlog`
5. `cp-backlog` → accept the list → stage `freeze`
6. Confirm, then freeze.

The vision is accepted before the release because the release scope hangs off it. The stack is pinned to the accepted vision and release, so it comes after both.

## Brownfield order

1. `cp-tech-stack-selector --reverse`, `cp-architecture --reverse`, `cp-nfr --reverse`, `cp-vision --from-docs`: each a draft the user accepts, each citing evidence.
2. Then the release flow from `cp-release` on, as in greenfield (the documents already accepted are not asked again).

## What a document skill hands back

Its document, valid under `cp docs check`, with no acceptance. Questions it could not settle are saved in the ledger (open, blocking or not). The conversation carries them one at a time.

## The question ledger

`cp plan-state question|answer`. Questions are `PQ-<n>`, never reused. The freeze refuses while a blocking question is open. A question the user answers "later" stays open and does not block unless it is marked blocking.

## Carry-over questions

`cp-vision` keeps the PRD short. Feature-level detail the user gave goes into the ledger as a non-blocking question starting with "Carry to the release scope:". `cp-release` reads those, puts the detail into the release capabilities and resolves them.
