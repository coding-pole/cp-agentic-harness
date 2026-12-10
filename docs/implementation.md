# Delivery from tickets

Delivery takes one ready ticket to a pull request that is ready for a person to approve. `cp-run` leads it in a conversation; `cp-queue` leads a queue of tickets. You answer questions and make decisions. The runner records everything and enforces the rules.

## Start

Say what you want built:

- "Implement ticket ENG-12." (or `#42` on GitHub, or `MVP-003` in files mode)
- "Build the next ready ticket."
- "Work through the ready tickets in the checkout epic."
- "Fix the cart rounding bug." (a request with no ticket: the agent drafts and grooms one with you first)

`cp-run` asks what is theirs to ask and carries the rest. After an interruption, say "continue ENG-12" in any session.

## Steps and gates

| Step | What happens | Gate |
| --- | --- | --- |
| Intake | The ticket's readiness record must match its current content, and every blocking ticket must be done. A ticket that changed since it was confirmed shows you the difference and asks again. | Readiness record, ticket snapshot |
| Entry | The repository profile and the base commit are checked, and the run gets its own worktree and branch. | Profile, base commit |
| Plan | `cp-plan` plans from the ticket snapshot, the release's epic, the referenced requirements, the architecture, the stack and the decision records. It cites the non-functional requirements it addresses. `cp-research` can add pinned sources. | Plan format and pins |
| Review and approve | `cp-plan-review` checks the plan in a fresh context. **You approve the plan.** A product gap returns the ticket to grooming. | Your approval, bound to the plan's hash |
| Implement | `cp-implement` or `cp-tdd` does one plan step at a time. The runner checks each step against the plan's allowed paths and records a checkpoint commit. | Scope gate, checkpoint |
| Verify | The runner runs the profile's full check on the exact candidate. | Local check evidence |
| Publish | The first push of the branch needs your authorization (repository, base and branch are shown). The runner pushes and opens or adopts the draft pull request. | Your authorization, then publication evidence |
| Checks and review | The runner collects the required CI checks on the exact head. `cp-impl-review` reviews that head in a fresh context, and `cp-qa` checks each UI acceptance criterion. | CI, review and QA evidence for the same head |
| Ready | When all evidence is current, the pull request is marked ready and the ticket moves to review. | Final evidence check |
| Merge | **You approve and merge.** The harness never merges. The runner then closes the run and moves the ticket to done. | Your merge |

Repairs have budgets: local checks and CI share two, and implementation review and QA get two each. An exhausted budget stops the run until you decide to extend it. A new plan you approve resets the budgets.

## Small changes

A bounded tweak, rename, UI update or test change can take the light route. Grooming suggests a candidate and the run decides. The plan names the affected files and how each acceptance criterion is verified, and one approval of the plan covers the route. The scope, verification, review and publication gates are the same.

## Documents that must change

When the work shows that a document above the ticket must change (the release scope, a requirement, the architecture), the agent writes the change as a proposal with the old and new text and the reason. The run waits for your decision. If you approve, the change is applied in the worktree, the document's version and history move, and it travels in the same pull request. If you reject, the work continues within the current documents, or the ticket goes back to grooming.

## Feedback on an open pull request

Review comments on a pull request that is open or ready go into the same run and the same pull request. The agent lists the feedback items, confirms the list with you, fixes them in a repair that uses no budget, and re-runs the checks and reviews on the new head. A feedback item you decide not to act on is dropped, and the pull request body says so.

## A queue, and parallel work

`cp-queue` proposes the ready tickets whose dependencies are done. With the profile's `max_active_runs` above 1, it runs independent tickets in parallel, one subagent per run, each in its own worktree and branch, and keeps every decision in the main conversation. A ticket whose blocking ticket is in an active run waits. Browser checks get a port of their own from the profile's port range. When one pull request merges a change to a document that another run pinned, the other run re-reads it before it can become ready.

## Status in the tracker

The ticket's status follows the run: in progress once intake passes, in review when the pull request is ready, and done when it merges. The agent also posts the pull request link and milestones as comments. A failed write is queued and retried, and the run never fails because the tracker was unreachable.

## Repair and recovery

- **Intent before action.** The runner records what it is about to do before it does it. After a crash, it compares that record with the files, Git and the remote pull request, then adopts the result, repeats the step or stops with a reason. A rerun never opens a second pull request.
- **Resume from the saved step.** The change folder records the stage, the attempt, the plan's progress, the worktree, the last verified checkpoint, the logs and the pull request's identity. A fresh session checks those records against Git and the remote before it continues.
- **Evidence is bound to what it checked.** Evidence for an older commit or an older head does not count for a newer one.
- **Waiting is explicit.** Pending CI, a missing approval or an unreachable service keeps the run at its current gate, with the reason and what clears it.
