# Blocker codes

A blocker is how a run says why it is not moving. There are two kinds. A **handoff blocker** is a code a skill writes in `handoffs/<step>-a<n>.json` with status `blocked`. A **run blocker** is `run.blocker` in `run.json`, set by the runner (`waiting` or `blocked`). The runner turns a handoff blocker into a route when it gates the handoff. A skill writes only the handoff codes for its own step. It never sets a run blocker.

## Handoff blockers written by discovery skills

| Code | Written by | Handoff status and extra rule | Cleared by (owner) | Route at the gate |
| --- | --- | --- | --- | --- |
| `product-gap` | cp-ticket | `blocked`, **the only blocker code** (several `product-gap` entries are allowed, each detail is recorded; another code alongside is `handoff-invalid`), and `questions` lists the ledger question(s) that record the gap, saved with `ask --gap` (marker `[product-gap]`). A session that dies before its handoff leaves the marker, and the next `inspect` returns `product-gap-handoff` | The answerer, with `cp answer` (owner `approver`) | D2 returns to `shaping`, run `active`, no run blocker. Next: `cp start <id> shape`; `cp start <id> ticket` is rejected while cp-shape is next. If every listed question was already answered when the gate runs, the result is `product-gap-answered` and the next step is `cp start <id> ticket`. After cp-shape completes, the run goes to `requirements` and cp-ticket takes over |
| `prd-change-required` | cp-ticket | `blocked` | Operator: `cp start <id> prd`. cp-prd revises the PRD in place and writes `discovery/prd-change.md`; the ticket is then revised against it and approved together with the PRD | Run `blocked` with this code, `clearedBy` names `cp start <id> prd`. After cp-prd's revision passes the runner's gate the run is `active` in `requirements` and the PRD pin has moved |
| `needs-sequencing` | cp-shape (in shaping, with complete notes and no open blocking question), cp-ticket | `blocked`, **the only blocker code** | Nobody: it is a route, not a wait | D3 `return`: stage `sequencing`, run `active`, no run blocker. cp-shape's complete notes pass the shape gate (D2) first. Next: `cp start <id> roadmap`. cp-roadmap writes or revises the roadmap and selects one slice; the run then goes to `requirements` (cp-ticket pins the slice) |
| `product-decision` | cp-plan | `blocked` | The answerer (owner `approver`) | Return to `shaping` (§6.1): the runner records the gap as a blocking question if none is open, keeps the old snapshot and plan as history, and the next freeze is `handoff-r<k>/`. With an invalid ledger the run blocks with `ledger-invalid` and nothing is invalidated |
| `roadmap-change` | cp-plan | `blocked` | The answerer (owner `approver`) | Return to `sequencing` (§6.1): the runner records the change as a blocking question if none is open, invalidates the snapshot and plan (kept as history), cancels the slice selection, and the next freeze is `handoff-r<k>/`. After implementation started, `cp retire` comes before that freeze. Next: `cp start <id> roadmap` |
| `slice-undefined` | cp-roadmap | `blocked`, the only blocker, and `questions` lists the open blocking question that records what is undefined | The answerer | D3 `return` to `shaping` (D2): cp-shape next, then cp-ticket |
| `prd-revision-mismatch` | cp-ticket, cp-shape | `blocked` | Operator: restore the pinned PRD, or revise it through `cp-prd` (`prd-change-required`) | Run `blocked` |
| `prd-missing`, `no-baseline` | cp-ticket | `blocked` | Operator: restore the PRD, or run the baseline gate again | Run `blocked` |
| `source-missing`, `source-unreadable` | cp-ticket, cp-shape | `blocked` | Operator supplies the source | Run `blocked` |
| `shaping-required` | cp-ticket | `blocked` | The runner returns the run to `shaping`, active, with cp-shape next (`cp start <id> shape`; the entry is `reshape`), so cp-shape repairs the notes and the shape gate accepts them again. Used for shape notes that are missing, not `complete`, have no valid `## PRD Impact` verdict while the PRD is pinned, changed after the runner's D2 shape gate accepted them, or have a missing or stripped `prd_revision` (fail closed) | Return to `shaping`, active (D2 return); cp-shape next |

`cp-roadmap` also writes `prd-revision-mismatch` and `roadmap-invalid` (run `blocked`). `cp-ticket` also uses `needs-input` (an open blocking question, no blocker). `cp-shape` uses `needs-input` and `completed`.

## Run blockers set by the runner in discovery

| Code | Status | Owner | Raised when | Cleared by |
| --- | --- | --- | --- | --- |
| `prd-missing` | `waiting` | operator | The baseline gate finds no PRD | `cp start <id> prd` (cp-prd: from completed shape notes for an idea, from docs and a questionnaire for a ticket or spec), or write the PRD by hand. For an idea source, `cp start <id> shape` comes first |
| `prd-not-approved` | `waiting` | approver | A PRD that cp-prd wrote awaits approval, or a hand-written PRD is not `reviewed`/`locked` | `cp approve <id> prd` for a cp-prd PRD (it cites the PRD hash), or a human sets the status of a hand-written one, then `cp gate <id> baseline` |
| `question-open` | `waiting` | approver (the answerer) | A gated handoff, or the baseline gate, finds an open blocking question | `cp answer <id> <Q-n> …`. The hint names the first open blocking question and then the same skill |
| `approval-pending` | `waiting` | approver | The ticket passed D4 | `cp approve <id> requirements` |
| `dependency-unmet` | `waiting` | operator | An approved ticket has an unmet `blocks` dependency | Record evidence in the ticket and approve the new revision |
| `ledger-invalid` | `blocked` | operator | `questions.json` fails validation at a gate | Repair the file by hand, then `cp resume <id> --clear` |
| `handoff-invalid` | `blocked` | operator | A second invalid handoff in one attempt | Inspect the handoff, then `cp resume <id> --clear` and a new attempt |
| `retire-required` | `blocked` / rejected | operator | A return to discovery came after a checkpoint or a publication and the next freeze (or the entry gate) finds the old worktree | `cp retire <id>` |
| `reconcile-ambiguous` | `blocked` | operator | The entry gate finds a worktree or branch it did not create | Inspect and remove the worktree, then delete the branch, each followed by `cp resume <id> --clear` |

**Retiring work.** After implementation started, a return to discovery needs the old worktree and branch retired before the next freeze: `cp retire <id>` moves the old checkpoint, publication, CI, review and QA records to `evidence/history-r<k>/`, keeps the PR, and `cp approve <id> requirements` is rejected with `retire-required` until then.
