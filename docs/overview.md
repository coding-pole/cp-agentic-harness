# Manual Agentic Harness Overview

The manual harness takes one change from a product question or existing ticket to a pull request ready for human approval. The operator invokes one skill step at a time. Each skill reads its inputs from disk, writes its output, and stops. A small deterministic gate runner validates the output, records the next allowed action, and publishes the draft PR automatically after local verification. The operator can resume the same run in a fresh session using its change ID.

Coding Pole harness skills use the `cp-` prefix. The [cp contracts](contracts.md) define their inputs, outputs, and runner boundaries.

Start the change record with `cp-new` before discovery begins. Record the source, repository, and workflow version so the same run can be found even if the first session ends during shaping.

```mermaid
flowchart TD
    A[Idea or existing requirements] --> P[Establish product PRD baseline]
    P --> B[Shape or validate requirements]
    B -->|Delivery sequencing needed| R[Create or update roadmap]
    R --> C[Freeze approved ticket or requirements file]
    B -->|Standalone change| C
    C --> D[Plan from requirements and applicable roadmap context]
    D --> E[Review and approve plan]
    E --> F[Implement one plan step at a time]
    F --> G[Verify candidate locally]
    G -->|Local checks pass| H[Automatically publish or update draft PR]
    H --> I[Check CI, run QA, and review PR]
    I --> J[Ready for human approval]
    D -. Product decision needed .-> B
    D -. Delivery sequence needs revision .-> R
    E -. Plan changes required .-> D
    G -. Checks fail .-> F
    I -. In-scope fixes required .-> F
```

## Phase 1 · Product discovery

| Step | Work and durable output | Exit gate |
| --- | --- | --- |
| Establish the product baseline | Maintain a versioned product PRD. For an existing project without one, derive it from project documentation, the PM tool, and a questionnaire to fill gaps. For a new product, use `cp-shape` and `cp-prd`. | An approved PRD revision is available for discovery. |
| Shape the change | Start from an idea, ticket, or spec. Save confirmed decisions and unresolved questions as discovery progresses. Update the PRD and ticket together when a product requirement changes. Link ADRs for material decisions. | Each blocking product question is resolved and the selected change has a single requirements artifact. |
| Sequence delivery | Use `cp-roadmap` to create or update the versioned product roadmap when discovery establishes or changes delivery sequencing. Record milestones with observable outcomes, independently deliverable slices, and explicit dependencies. | Save the applicable roadmap revision and milestone for the selected slice. A standalone change can skip this step. |
| Approve requirements | Produce one implementable ticket or local Markdown spec. Split larger specs into independently verifiable tickets with explicit dependencies. Select one ticket for this run and link its roadmap milestone when applicable. | A human approver approves the exact requirements and PRD revisions. The change records its intended outcome, scope, exclusions, stable acceptance IDs, and dependencies. Required dependencies are satisfied. Save the approved snapshot locally with applicable roadmap references. |

Planning consumes the frozen requirements snapshot. If planning exposes a missing product decision or the source changes materially, the operator reopens discovery, approves a new snapshot, and invalidates the downstream plan and evidence tied to the old revision. [Product Discovery](product-discovery.md)

## Phase 2 · Implementation

| Step | Work and durable output | Exit gate |
| --- | --- | --- |
| Inspect and plan | Begin with the approved handoff, recorded base revision, and verified repository profile. `cp-plan` inspects relevant code and tests, and uses any linked roadmap milestone and dependencies to plan the work. The operator can invoke `cp-research` directly or approve it when planning surfaces enough open questions to warrant a separate investigation. Greenfield setup uses `cp-tech-stack-selector` and `cp-bootstrapper` before planning. | The plan references the approved requirements revision, repo baseline, and applicable roadmap references, defines scope, and maps each acceptance criterion to a verification method. |
| Review the plan | Run `cp-plan-review` in a fresh session and record findings and a verdict against the plan revision. | Blocking findings are resolved and a human approver approves that revision. A revised plan goes through review again. |
| Implement in order | Use `cp-implement` or `cp-tdd`, as recorded in the plan, in a dedicated worktree. Take the first unfinished step and checkpoint its changes and targeted checks before advancing. | Each step has a stable ID, evidence for its checks, and a Git checkpoint for code changes. The diff stays inside the approved scope. |
| Verify locally | Run the repo's required validation commands on the exact candidate to be pushed. Save exit codes and logs. | All implementation steps are complete and required local checks pass for that candidate. |
| Publish the draft PR | Passing local checks triggers the gate runner to open or update the run's draft PR. The description links the requirements and summarizes the change, test evidence, and any pending QA. Record the PR ID and head SHA. | The remote PR targets the intended repository and base branch, and its head matches the verified candidate. |
| Check CI, run QA, and review | Collect required CI results, record manual QA where required, and run an independent read-only review in a fresh session. Review both acceptance criteria and repository standards. | Required CI, QA, and review evidence match the current PR head. No blocking finding remains and every acceptance criterion has evidence. The operator takes the PR through human approval and merge. |

Failures within scope return to implementation with the evidence attached, subject to the repair budget. Local and CI failures share two repair attempts. Implementation review and QA each have two repairs. Human approval of a revised plan restores the default allowances. A repair that changes the technical plan returns to planning. A change to the product contract or roadmap sequencing returns to discovery. A new PR head requires fresh verification and review for that revision. [Implementation](implementation.md)

## Deterministic gates and recovery

- **One owner for transitions.** A versioned workflow maps the current step and validated gate outcome to one allowed destination. The operator invokes the named step. The gate runner checks schemas, revisions, required fields, approvals, diff scope, and command results before it advances state. People and reviewers supply decisions as structured inputs. Their judgment can vary, but the routing rule for a recorded outcome is fixed.
- **One durable record per change.** Use `context/changes/<change-id>/` for the requirements snapshot, plan, findings, and evidence. Keep a machine-readable state file with the workflow version, current stage, attempt, blocker, and artifact references. Use the `plan.md` Progress section to record implementation checks and link to it from the stage record. Keep the canonical run folder outside the implementation worktree so it is accessible during recovery.
- **Checkpoint before moving on.** Record the attempt and intended action before work starts. Write artifacts and checkpoint evidence before atomically advancing the stage record. An interrupted attempt stays unfinished. On resume, compare the recorded attempt with the files, Git state, and any remote effects. For example, if a PR was created before its ID was saved, find it by the recorded repository, branch, and base, verify it, and adopt it. Ambiguous evidence blocks advancement.
- **Make failure and waiting explicit.** Missing approval, pending CI, and unavailable infrastructure keep the run at the current gate, with a recorded blocker and the action that clears it. Failed checks and blocking findings follow the declared return paths. The workflow sets a retry budget for each repair loop and hands control back to the operator when the budget is exhausted.

## Source decisions

- **10xDevs** supplies the core artifact chain from shaping and PRD to change folder, plan, implementation progress, and review. Its `10x-new` treats lifecycle status as informational, while `10x-implement` uses stable step IDs and normally adds Git evidence at phase close. Adapt the skills to accept run-specific artifact paths and stop at the harness's step boundary, with Git evidence recorded at that boundary. [Sources](sources.md)
- **Matt Pocock** adds verifiable vertical slices with explicit dependencies at the discovery handoff, and review against both requirements and repo standards. Apply those patterns to saved artifacts and a pinned diff. [To Tickets](https://github.com/mattpocock/skills/blob/abeeaf95660ba9e8b7c753eb38f441ca707a8823/skills/engineering/to-tickets/SKILL.md) · [Code Review](https://github.com/mattpocock/skills/blob/abeeaf95660ba9e8b7c753eb38f441ca707a8823/skills/engineering/code-review/SKILL.md)
- **Open Mercato** shows how step checkpoints make interrupted runs recoverable, how a resumed run reuses its existing PR, and how review, CI, and QA contribute separate evidence. The manual harness uses these patterns with operator-driven transitions. [Create PR Loop](https://github.com/open-mercato/skills/blob/7e6b9de567a73bcc9373b889231bc0efafe1bb30/skills/om-auto-create-pr-loop/SKILL.md) · [Continue PR Loop](https://github.com/open-mercato/skills/blob/7e6b9de567a73bcc9373b889231bc0efafe1bb30/skills/om-auto-continue-pr-loop/SKILL.md) · [Fix PR](https://github.com/open-mercato/skills/blob/7e6b9de567a73bcc9373b889231bc0efafe1bb30/skills/om-auto-fix-pr/SKILL.md)
- **The harness design** supplies the responsibility boundaries. Repository rules describe local conventions, skills produce one outcome, the gate runner enforces transitions and publishes the draft PR, and a human approves and merges. Test both routing and execution. For the first dry run, take a small existing ticket through the workflow, interrupt it after a checkpoint, and resume in a fresh session. Also check that a stale CI result and an out-of-order invocation are rejected. [Shared Contracts](contracts.md)
