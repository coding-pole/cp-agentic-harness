# Implementation for the Manual Harness

Implementation starts with the approved discovery handoff and ends with a pull request ready for human approval. The operator invokes each skill step. Passing local verification triggers automatic draft PR publication by the gate runner. [Product Discovery](product-discovery.md)

## Steps and gates

| Step | Action and saved output | Transition |
| --- | --- | --- |
| Verify entry | Load the approved requirements snapshot, pinned PRD revision, and any pinned roadmap revision and milestone. Record the repository, target branch, starting commit, and verified repository profile. Confirm that the configured build and test commands are available. | Continue to planning when the handoff and baseline validate. Route missing repository setup to onboarding. Route invalid requirements back to discovery. |
| Plan the work | `cp-plan` inspects the relevant repo instructions, code, tests, and existing patterns. It writes a plan tied to the approved handoff and starting commit. The plan records allowed scope, stable step IDs, acceptance criteria mapped to automated checks or manual QA, technical assumptions, and applicable rollout or rollback steps. Use any linked roadmap milestone and dependencies to order the work. | Continue to review when the required plan fields and acceptance mappings are present. Return to discovery when the work requires a product decision or a change to roadmap priorities or sequencing. |
| Review and approve the plan | Run `cp-plan-review` in a fresh session and save the verdict and findings against the exact plan revision. Record a human approver's approval of that reviewed revision. | Proceed to implementation when blocking findings are resolved and approval matches the reviewed plan. A changed plan goes through review again. |
| Implement one step | Run `cp-implement` or `cp-tdd` as specified in the plan. Use the run's dedicated worktree. Implement the first unfinished step, run its targeted checks, and save the evidence and Git checkpoint before advancing. | Advance to the next unfinished step once the checkpoint and diff scope validate. When all implementation steps are complete, run local verification. |
| Verify the candidate locally | Run the repository profile's required commands against the candidate commit. Save command results and logs tied to that commit. | A passing result triggers draft publication. A failed result follows the repair rules below. |
| Publish or update the draft PR | The gate runner pushes the verified candidate and opens or updates the run's draft PR. Save the PR ID, target branch, and head SHA. | Continue when the remote head and target match the verified candidate and recorded target. On interruption, reconcile the recorded branch and remote PR before retrying. |
| Check PR readiness | Collect required CI results, run a fresh read-only review, and record applicable QA. Review the exact PR head against the acceptance criteria and repository standards. | Mark the PR ready for human approval when all required evidence applies to the current head, every acceptance criterion has evidence, and no blocking finding remains. A human approves and merges. |

## Research during planning

Targeted repo inspection is part of normal planning. The operator can invoke `cp-research` directly. If `cp-plan` surfaces enough open technical questions to warrant a separate investigation, it records the questions, proposes `cp-research`, and pauses for the operator's decision. On approval, run the research, save the findings and file references in the change folder, then resume planning from disk. If the operator declines, resume planning with the recorded questions. Any question that prevents a verifiable plan keeps the planning gate open.

## Repair and recovery

- **Local checks and CI share two repair attempts per run.** An in-scope failure returns to implementation with the failed check and its evidence. Record the attempt before starting the repair. Run local verification again and collect fresh CI on the updated PR head.
- **Blocking implementation review and QA each have two repairs.** Save the findings and route an in-scope repair to implementation. Re-run local verification, update the same PR, and collect CI, review, and applicable QA for the new head. Usage and temporary overrides survive session and commit changes until a human approves a revised plan.
- **Pending evidence and exhausted budgets pause the run.** Save the blocker and the action needed to resume. Missing or stale evidence keeps the gate pending. A repair that needs a different technical plan returns to planning and review. A repair that changes the product contract returns to discovery.
- **Resume from the saved step and checkpoint.** The change folder records the current stage, attempt, plan progress, worktree, last verified Git checkpoint, test logs, and PR identity. A fresh session checks those records against Git and the remote PR before proceeding. Evidence for an older candidate stays in the run history and cannot satisfy the gate for the new head.
