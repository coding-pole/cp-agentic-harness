# Product Discovery for the Manual Harness

Every change starts from a versioned product PRD and leaves discovery with one approved ticket or local Markdown spec. The product PRD describes the product baseline. The change artifact identifies the relevant PRD revision and specifies the scope and acceptance criteria for that change.

The versioned product roadmap turns the PRD into delivery milestones. Use `cp-roadmap` when discovery establishes or changes delivery sequencing. Each milestone records an observable outcome, independently deliverable slices, and explicit dependencies. A standalone change can skip the roadmap step.

## Steps and gates

| Step | Action | Transition |
| --- | --- | --- |
| Establish the baseline | Reuse an approved product PRD if one exists. For an existing project without one, draft it from project documentation and the PM tool. Record gaps and contradictions as questionnaire items and incorporate confirmed answers. For a new product, use `cp-shape` and `cp-prd`. | Continue when an approved PRD revision is recorded. Wait when source evidence, a blocking answer, or approval is pending. |
| Shape or validate the change | An idea starts with shaping. An existing ticket or spec starts with a readiness check against the PRD. Resolve missing or contradictory product requirements through the same shaping interview. Route repo-specific technical questions to implementation planning. | Continue when there are no open blocking product questions and one deliverable has been selected. If discovery identifies multiple deliverables, record their dependencies and select one for this run. |
| Sequence delivery | Create or update the roadmap if delivery sequencing changes or needs to be established. Link the selected slice to its milestone and carry its blocking dependencies into the ticket. | Continue once applicable roadmap references are recorded. Standalone changes can go directly to preparing the revisions. |
| Prepare the revisions | Draft the ticket or local Markdown spec. If it changes an agreed product requirement, prepare the versioned PRD update and the ticket together. Link an ADR when the change involves meaningful alternatives or reverses a previous decision. Record routine clarifications in PRD history. | Continue when the selected requirements artifact references the intended PRD revision, applicable roadmap milestone and revision, and any required ADRs. If the PRD changes, submit both revisions for approval together. |
| Approve and hand off | A human approver approves the exact ticket or spec and PRD revisions. Save the approved requirements on disk with the source reference, revision or content hash, PRD revision, applicable roadmap and milestone references, ADR references, and approval record. | Advance to implementation only after the handoff gate passes. Missing approval or unmet dependencies leave the run waiting. Changes to an approved artifact require a new approval for the resulting revision pair. |

## Handoff gate

The gate runner validates the saved records before advancing:

- The selected ticket or spec has an intended outcome, defined scope and exclusions, and acceptance criteria with stable IDs.
- Dependencies are explicitly recorded. Each required dependency is satisfied.
- When the ticket is tied to a roadmap, its milestone resolves in the recorded roadmap revision and the ticket records the dependencies that block its slice.
- Every blocking discovery question has a confirmed resolution.
- The saved artifact references the approved PRD revision and any applicable ADRs. If publication spans a tracker and the repo, verify both recorded revisions before advancing.
- The approval record names the human approver and matches the exact saved revisions.

## Interview and recovery

Ask one question at a time and include a recommended answer. Save the question before asking it. Save the confirmed answer as soon as it arrives, then record the next question. Each question has a stable ID, an open or resolved status, and an owner when the run is waiting for input. A fresh session opens the change folder and resumes from the first unresolved question in the recorded order.

If a session stops while publishing a PRD update and ticket, resume by checking the recorded revision references against both destinations. Adopt any verified update already made and complete the pending part. The handoff stays blocked until the revision pair is consistent and approved.
