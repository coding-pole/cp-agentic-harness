# cp-onboard blocker codes

A handoff blocker is a code a skill writes in `handoffs/onboard-a<n>.json` with status `blocked`. A skill writes only the codes of its own step and never sets a run blocker.

| Code | When | Cleared by | Route at the gate |
| --- | --- | --- | --- |
| `profile-uncertain` | A required value cannot be settled and no answer is available (no remote for `repository.id`, two incompatible full checks, a QA start that needs services you cannot start) and asking is not possible in this session | Operator answers or writes the value, then a new attempt | Run `blocked` in stage `entry` with this code. `cp resume <id> --clear`, then `cp start <id> onboard` |
| `no-test-runner` | The repository has no command that runs tests or any check, so no `full_check` can be proposed | A human adds a check to the repository (a normal change) or writes the profile by hand | Same |
| `checkout-unreadable` | The checkout cannot be read (a missing submodule, a sparse checkout without the files, no read permission) | Operator repairs the checkout | Same |

`needs-input` is a status, not a code: it needs an open blocking ledger question and gives `wait question-open` (owner approver). After `cp answer`, `cp start <id> onboard` resumes.

## What the runner returns without a handoff code

| Result | Meaning |
| --- | --- |
| `return onboard-invalid` (gate result) | The profile failed the schema, a command is missing from the record, a failed command is not a gap, or the runner's own `full_check` disagrees with yours. Stage stays `entry`; `cp start <id> onboard` again. `inspect` shows `lastGateErrors` |
| `block baseline-not-verified` | Greenfield only: the runner's `full_check` is not green. The scaffold or the profile's command must be fixed; `cp resume <id> --clear`, then `cp start <id> onboard` |
| `block onboarding-required` | At `cp gate <id> entry`: the profile is missing, invalid, or drifted (its hash differs from the one the runner last accepted), or on the greenfield route a step is still due. The message names the next command |
| `handoff-invalid` | The handoff failed validation: up to two repair passes that may change only the handoff file. Includes a change to tracked source or to `context/`/`.cp/` (other than the profile) during the attempt |
