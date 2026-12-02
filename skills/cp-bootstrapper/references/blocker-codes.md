# cp-bootstrapper blocker codes

A handoff blocker is a code a skill writes in `handoffs/bootstrapper-a<n>.json` with status `blocked`. A skill writes only the codes of its own step and never sets a run blocker.

| Code | When | Cleared by | Route at the gate |
| --- | --- | --- | --- |
| `stack-invalid` | `tech-stack.md` is missing, invalid, or not the gated revision | Re-run cp-tech-stack-selector | Run `blocked` in stage `entry`. `cp resume <id> --clear`, then the step the runner names |
| `registry-drift` | `starter_id` is not in the registry | Re-run cp-tech-stack-selector | Same |
| `populated-cwd` | The repository is not empty (also refused by the runner at `cp start bootstrap`; a failed earlier attempt leaves its files: remove them first) | Use cp-onboard, or clean the tree | Same |
| `scaffold-failed` | The scaffold command failed, timed out, did not honour `{name}`, or no official generator exists for a custom starter | Fix the cause; a new attempt | Same |
| `verification-failed` | A verification command (install, build, test) fails | Fix the cause; a new attempt | Same |

`needs-input` is a status: it needs an open blocking ledger question (a custom starter's approval) and gives `wait question-open` (owner approver). After `cp answer`, `cp start <id> bootstrap` resumes.

## What the runner returns without a code

| Result | Meaning |
| --- | --- |
| `reject out-of-order` / `not-greenfield` (at `cp start`) | The route is tech-stack, bootstrap, onboard, and only for a repository with no code |
| `handoff-invalid` | `changedFiles` differ from the working tree, `context/` or `.cp/` changed, a command is red or its log does not hash, junk is not ignored: up to two repair passes that may change only the handoff |
| `pass` | The runner commits the scaffold (`CP-Bootstrap` trailer) and names `cp start <id> onboard` |
