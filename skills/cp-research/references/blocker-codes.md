# cp-research blocker codes

A handoff blocker is a code a skill writes in `handoffs/research-a<n>.json` with status `blocked`. A skill writes only the codes of its own step and never sets a run blocker.

| Code | When | Cleared by | Route at the gate |
| --- | --- | --- | --- |
| `no-research-question` | The ledger holds no open question owned by `cp-research`, and the operator named none | Operator saves the questions (a new attempt) or abandons research | Run `blocked` in stage `research`. `cp resume <id> --clear` then `cp start <id> research`, or `cp approve <id> research --reject --approver "<name>"` to go back to planning |
| `source-unavailable` | The code or document needed to answer cannot be read (a private submodule, a missing base commit, no network for an external source) | Operator fixes access and runs a new attempt, or abandons research | Same |

`needs-input` is a status: it needs an open blocking ledger question and gives `wait question-open` (owner approver). After `cp answer`, `cp start <id> research` resumes.

## What the runner returns without a code

| Result | Meaning |
| --- | --- |
| `return research-invalid` (gate result) | `research.md` failed I2a: the run stays in stage `research`, active; `cp start <id> research` again. `inspect` shows the reasons as `lastGateErrors` |
| `handoff-invalid` | The handoff failed validation: up to two repair passes, which may change only the handoff file. This includes a change to the plan, the ticket or the run worktree during the attempt |
| `pass I2a` | `research.md` is pinned; the run returns to planning (active): `cp start <id> plan` |
