# cp-implement — checks, Progress, and evidence

What `scripts/cp-implement.mjs` reads and writes, and the rules it enforces. Rules marked **(script)** are refused by the script. Rules marked **(runner)** are enforced again by `cp gate <id> implement` (I5). The rest are rules for the agent.

## Which step

- The runner decides. `cp start <id> implement` opens an attempt for the first plan phase `P<N>` without a checkpoint bound to the current plan hash, or for the pending repair step `R<n>` (**runner**, AS-08). The attempt records `step`, `number` (a1, a2, …), `mode` (`initial`, `resume`, `fix-check`, `fix-review`), and `details.parent`, the worktree HEAD the diff is measured against.
- `mode: resume` is set when an earlier handoff for the same step exists, for example after a blocked attempt or a `rows-unflipped` return. After a crash with no handoff, `cp resume` keeps the same attempt open, and `inspect` reports `action: resume` because work exists in the worktree.

## Progress rows

The [cp Progress format](../../../docs/contracts.md#44--plan-progress) uses this structure:

```markdown
### Phase 2: Product

#### Automated

- [x] 2.1 Product tests pass: `node --test tests/product.test.mjs`
- [ ] 2.2 No lint findings in src

#### Manual

- [ ] 2.3 AC-4: totals render on the invoice page
```

- The command of an Automated row is the first backticked span in its title. A row without one needs `--row N.i=<command>`. The override is recorded with `source: agent`.
- **(script)** Only `check` flips rows. After each round, every Automated row it ran is set to its result: `[x]` passed, `[ ]` failed. Rows of other phases, Manual rows, and rows already stamped with a SHA are never touched.
- **(script)** Flipping never changes the normalized plan hash (decision G2). The script refuses to write if it would.
- **(runner)** A step is done when all its Automated rows are `[x]` (`harness/README.md` decision 9). Otherwise the gate returns `rows-unflipped` and the step is started again in resume mode.
- **(runner)** After the checkpoint commit, the runner appends ` — <sha7>` to the step's done rows. The skill never writes a SHA.
- Any other edit to `plan.md` blocks the run with `plan-changed` (**runner**). A plan that needs to change goes back through `cp-plan`, review, and approval.

## `evidence/targeted/<step>-a<n>.json`

Written by `check` and `break end`, one file per attempt. It's listed as a handoff output, so its hash binds to the handoff. The runner mirrors it into the checkpoint commit (§3.1). The logs `evidence/targeted/<step>-a<n>-r<k>.log` stay in the primary checkout, since the profile's `context_commit.exclude` keeps `*.log` out of commits.

```json
{
  "schemaVersion": 1, "changeId": "add-math", "step": "P1", "attempt": 1, "mode": "initial",
  "parentSha": "<worktree HEAD when the attempt started>",
  "rounds": [
    { "round": 1, "at": "…", "worktreeTree": "<git tree of the whole worktree after the round>",
      "log": "evidence/targeted/P1-a1-r1.log", "createdByChecks": [],
      "results": [ { "row": "1.1", "command": "node --test tests/sum.test.mjs", "source": "plan",
                     "exitCode": 0, "timedOut": false, "durationMs": 412, "result": "passed" } ] }
  ],
  "breakChecks": [
    { "at": "…", "file": "src/math.js", "test": "node --test tests/sum.test.mjs", "brokeFile": true,
      "exitCode": 1, "wentRed": true, "restored": true }
  ]
}
```

- `source` is `plan` (the row's own command), `agent` (`--row` or `--command`), or `profile full_check` (repair default).
- `worktreeTree` is `git write-tree` over the whole worktree, tracked and untracked, computed the same way as the runner's handoff-repair baseline. **(script)** `handoff --status completed` refuses when the current tree differs from the last round's, so the evidence always describes the code the runner commits.
- `createdByChecks` lists paths that appeared in the diff during the round, such as coverage output not covered by `.gitignore`. Remove them, or they reach the scope gate as unclassified paths.
- The repository profile's `targeted_test.command_template` is for `cp-tdd`. `cp-implement` uses the plan's commands.

## Budgets

| Budget | Counted by | Limit | On exhaustion |
| --- | --- | --- | --- |
| Fix rounds per row or command, within one attempt | the script (`failedRounds`) | a third failed round | `action: stop-checks-failing` → `blocked` handoff `checks-failing` |
| Check repairs per approved plan revision (local check and CI) | the runner (`budgets.checkRepairs`) | 2 | `blocked/budget-exhausted`; only a human `budget-override` extends it (D-3) |
| Review repairs per approved plan revision (blocking review findings) | the runner (`budgets.reviewRepairs`) | 2 | the same |
| QA repairs per approved plan revision (automated and manual failures) | the runner (`budgets.qaRepairs`) | 2 | the same |
| Handoff repair passes per attempt | the runner | 2 | failure of both passes blocks |

The first row is the upstream "fix a failing gate at most twice" rule. It's per attempt, so a resumed attempt starts counting again after a human looked at the blocker.

## Deliberate-break check

- `break begin --file <path>` saves the file's bytes and hash to `<git-common-dir>/cp/break/<change-id>/<attempt-id>.json`, outside every working tree, so they are never committed or mirrored.
- `break end --file <path> --test <cmd>` runs the test only if the file actually changed, restores the bytes unconditionally, verifies the hash, and records the result. `pass` means the test went red.
- **(script)** `check`, `handoff`, and a second `begin` refuse while a break is open. `inspect` restores an open break left by a dead session before reporting anything.

## Handoff

`handoffs/<step>-a<n>.json` follows Shared Contracts §4 and `harness/templates/handoff.json`:

| Field | Value |
| --- | --- |
| `step`, `attempt`, `skill`, `mode` | From the open attempt; `skill` is `cp-implement` |
| `skillHash` | Revision hash over SKILL.md, `references/`, and `scripts/` |
| `inputs` | `plan.md` (normalized hash, must equal the pin), the frozen `requirements.md` when it matches its pin, the repair evidence files, `discovery/questions.json`, and `context/foundation/lessons.md` if present |
| `outputs` | `plan.md` (completed only), the evidence file, and the ledger when this attempt asked |
| `changedFiles` | The actual diff against `details.parent`: `git add -A`, `git diff --cached --name-status --no-renames`, then unstage. **(runner)** It must equal the gate's own computation exactly. |
| `targetedChecksReportedByAgent` | The last round's results (informational for the runner; the evidence file holds the full record) |
| `questions` | Open blocking ledger IDs for `question-open`, otherwise empty |

**(script)** `completed` additionally requires that the last round passed, ran every Automated row of the step, and matches the current tree. All Automated rows must be `[x]`. There must be no open blocking question, no open break, no prohibited or protected path, no edit under `context/changes/` in the worktree, and the worktree HEAD must still be the attempt's parent.

## What the runner does with it (I5)

1. It validates the handoff (schema, step and attempt, pins, output hashes, `changedFiles` against the actual diff). An invalid submission opens the first of two handoff repair passes.
2. `blocked` with `needs-replan` → `planning`. Any other `blocked` → the run is blocked with that code.
3. It refuses if the worktree HEAD moved (`skill-committed`) or the plan text changed (`plan-changed`).
4. The scope gate (§7.2): prohibited or protected → `block`; `requires_approval` or unclassified → `wait` for `cp approve <id> scope-extension`, then `cp checkpoint <id>`.
5. It checks that all Automated rows are flipped (`rows-unflipped` → `return`).
6. It mirrors the change folder, commits `cp(<id>): <step> <name>` with the `CP-Step: <id>/<step>` trailer, writes `evidence/checkpoints/<step>.json`, appends the SHA to the rows, and moves to the next step or to `verifying`.
