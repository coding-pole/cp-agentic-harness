# cp-roadmap blocker codes

A **handoff blocker** is a code a skill writes in `handoffs/roadmap-a<n>.json` with status `blocked`. The runner turns it into a route when it gates the handoff. A skill writes only the codes of its own step and never sets a run blocker.

## Codes this skill writes

| Code | When | Handoff status and extra rule | Cleared by | Route at the gate |
| --- | --- | --- | --- | --- |
| `prd-revision-mismatch` | `context/foundation/prd.md` is not the PRD revision the run pinned | `blocked` | Operator: restore the pinned PRD, or revise it through cp-prd | Run `blocked`; `cp resume <id> --clear`, then `cp start <id> roadmap` |
| `roadmap-invalid` | The existing roadmap does not parse, so a revision cannot keep its IDs and statuses. **Also a legacy format**: a non-empty roadmap with no `## M-<n>:` milestone heading, such as a roadmap with `S-03` IDs and table rows. The skill never converts or rewrites it; the detail says "legacy format: a human converts it" | `blocked` | Operator repairs or converts `context/foundation/roadmap.md` by hand (format: `roadmap-format.md`; done work becomes `Status: done`) | Run `blocked`; `cp resume <id> --clear`, then `cp start <id> roadmap` |
| `slice-undefined` | The work cannot be placed in any deliverable slice: what the change delivers is a product decision the artifacts do not settle | `blocked`, the **only blocker**, and `questions` lists the open blocking question saved with `ask` that records what is undefined | The answerer, with `cp answer` | D3 `return` to `shaping` (§5 D3: "return to D2 if the slice is undefined"): active, cp-shape next, then cp-ticket (which can raise `needs-sequencing` again) |

`needs-input` is a status, not a code: it needs an open blocking ledger question and gives `wait question-open` (owner approver). `completed` carries `--milestone` and `--slice` and the roadmap as an output.

## Codes other skills write that lead here

| Code | Written by | Route |
| --- | --- | --- |
| `needs-sequencing` | cp-ticket; cp-shape (in shaping, complete notes, no open blocking question) | D3 `return`: stage `sequencing`, run `active`. Next: `cp start <id> roadmap` |
| `roadmap-change` | cp-plan | `planning` → `sequencing` (§6.1): the runner records the change as a blocking ledger question if none is open, invalidates the snapshot and plan (kept as history), cancels the selection. After implementation started, `cp retire` comes before the next freeze. Next: `cp start <id> roadmap` |

## What the runner returns without a code

| Result | Meaning |
| --- | --- |
| `return roadmap-invalid` (gate result) | The roadmap on disk or the selection failed the gate: the run stays in `sequencing`, active; `cp start <id> roadmap` again. The reasons are in the gate output and `inspect` shows them as `lastGateErrors` |
| `handoff-invalid` | The handoff failed validation: up to two repair passes, which may change only the handoff |
