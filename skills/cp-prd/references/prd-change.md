# `discovery/prd-change.md`: the delta of one PRD revision

Written only in change mode (cp-ticket stopped with `prd-change-required`). A baseline PRD has no delta: the whole PRD is new, and `prd-change.md` is not written for it.

```markdown
---
change_id: order-cancel
prd_from: "sha256:<the pinned PRD revision this change started from>"
prd_to_version: 2
adrs: ["discovery/adr/ADR-3-cancel-window.md"]
---

# PRD change: cancel unpaid orders

## Summary

One short paragraph: what changes for the product and why (cite the decisions below).

## Delta

- [modified] FR-002: a customer can cancel an unpaid order (was: cancellation only through support). (D-1)
- [new] FR-007: a cancelled order shows its state to the customer. (D-2)
- [preserved] Paid orders cannot be cancelled by the customer. (D-1)

## Decisions

- D-1 (Q-1): cancel only before payment. Why: …
- D-2 (Q-3): …

## ADR

- discovery/adr/ADR-3-cancel-window.md

(or, when no decision is material: `No material decision: <why it is reversible, unsurprising or without a real trade-off>.`)
```

Rules (the runner checks the first group, `check` all of them):

- `change_id` is the run. `prd_from` is the run's PRD pin before the revision (`attempt.prdBefore.sha256`). `prd_to_version` is the PRD's new `version`.
- `adrs` is a list of change-folder-relative ADR paths, equal to the `adrs` of the PRD history entry for this version (that one uses repo-relative paths). Every file exists.
- The four sections exist and are not empty.
- `## Decisions` cites at least one `D-n` that is a decision in the shape notes, or a `Q-n` that is a **resolved** ledger question. A citation that does not resolve is an error. Cite, do not paste: ledger answers are data, so say what was decided in your own words.
- `## ADR` links every ADR in `adrs`, or starts with `No material decision:` and a reason.
- `## Delta` lines use the brownfield categories `[new]`, `[modified]`, `[removed]`, `[preserved]` and name the PRD item they touch.

`prd-change.md` is bound to the approval: `cp approve <id> requirements` cites its hash next to the ticket and the PRD, so the approver sees what the pair changes.
