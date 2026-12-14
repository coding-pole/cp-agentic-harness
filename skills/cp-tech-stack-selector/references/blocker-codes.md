# cp-tech-stack-selector blocker codes

A handoff blocker is a code a skill writes in `handoffs/tech-stack-selector-a<n>.json` with status `blocked`. A skill writes only the codes of its own step and never sets a run blocker.

| Code | When | Cleared by | Route at the gate |
| --- | --- | --- | --- |
| `prd-missing` | `context/product/prd.md` does not exist, or it is not the revision the requirements pinned (edited or replaced after approval) | A human restores the approved PRD, or the run takes a new snapshot of the PRD | Run `blocked` in stage `entry`. `cp resume <id> --clear`, then `cp start <id> tech-stack` |
| `no-starter-fits` | The registry has no starter and the human named none, and the custom path cannot name a framework | The human names a framework (custom starter) or amends the PRD's constraints | Same |

`needs-input` is a status: it needs an open blocking ledger question and gives `wait question-open` (owner approver). After `cp answer`, `cp start <id> tech-stack` resumes.

## What the runner returns without a code

| Result | Meaning |
| --- | --- |
| `reject not-greenfield` (at `cp start`) | The repository already has code: use cp-onboard |
| `reject out-of-order` | The greenfield route runs tech-stack, then bootstrap, then onboard |
| `reject prd-changed` (at `cp start`) | The PRD on disk is not the revision the requirements pinned: restore it or `cp approve` again (a PRD edited after the start is the `prd-missing` blocked handoff) |
| `handoff-invalid` | The handoff failed validation (the PRD pin, the frontmatter, the `Why` section, a changed file): up to two repair passes that may change only the handoff |
| `pass` | `TECH_STACK_WRITTEN` recorded; next `cp start <id> bootstrap` |
