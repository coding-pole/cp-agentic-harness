# Reporting an implementation review

## Bind the reviewed change

Write to the report path returned by inspection for the PR head. Start with `<!-- IMPL-REVIEW-REPORT -->`. Before the first level-two heading, provide the following metadata as individual `- **Key**: value` lines.

| Header | Value |
| --- | --- |
| Plan | Repository-relative plan path |
| Plan sha256 | Approved plan hash |
| Head | Reviewed PR commit |
| Base | Frozen base commit |
| Code tree | Hash of the code tree at the head |
| Snapshot | Frozen requirements hash |
| PR | PR number prefixed with `#` |
| Scope | `Full plan` |
| Reviewed phases | Comma-separated phase numbers |
| Previous review | Prior accepted report path or `none` |
| Attempt | Active attempt identifier |
| Date | ISO date |
| Verdict | `APPROVED`, `NEEDS ATTENTION` or `REJECTED` |
| Findings | Counts formatted as `0 critical 1 warnings 0 observations` |
| Blocking | IDs requiring resolution, or `none` |

## Recheck the evidence at the head

Use `## Verdicts` to record each implementation review dimension with a `PASS`, `WARNING` or `FAIL` and its basis. In `## Evidence`, tie checks to acceptance criteria, the head and its code tree. Review the change against the frozen requirements and against documented repository rules. Use `## Mechanical Checks` to account for the checks returned by inspection, linking failures to findings.

## Account for feedback items

When `inspect` lists `review.feedback`, add `## Feedback Items` after `## Prior Findings` with a table of ID, status and evidence: `| FB1.1 | verified | src/orders/cancel.js:42 |`. Use `verified` (evidence is `path:line` at the reviewed head), `persists` (also raise a WARNING or CRITICAL finding that names the `FB` ID) or `withdrawn` (only for an ID in `review.droppedFeedback`). Each listed item appears exactly once. Leave the section out when no items are listed.

## Record findings and dispositions

Under `## Prior Findings`, use a table with ID, source review, status and evidence. Use `persists`, `resolved`, `withdrawn`, `accepted` or `dismissed`. Cite evidence at the current head for resolutions. Record persisted findings under `## Findings` and retain their original ID. Use the next unused ID for each new finding.

Use a heading `### F<n> — <behavior or risk>` with fixed-line `Severity`, `Impact`, `Dimension`, `Location`, `Detail`, `Fix` and `Decision` fields. Cite the AC and quote the relevant snapshot line for spec conformance. For standards findings identify the documented rule or label the baseline smell as an observation. Use `Fix A ⭐ Recommended` and `Fix B` when two approaches merit review. Add `- **Fix route**: code | amendment | doc-change` to every blocking finding (CRITICAL, or WARNING left `PENDING`); other findings may omit it. `code` means the code is wrong and a repair step fixes it. `amendment` means the code follows the approved plan and the plan's own rule is wrong (for example "days without a workout count as zero load"): a code repair can't clear it, so the runner records it as a deferred feedback item that waits for a plan amendment or replan. Any other value fails `check`. Start new findings at `PENDING`. Critical and pending warning findings block approval. For a carried warning or observation, any acceptance or dismissal needs a recorded human decision that names the finding. Cite the previous review and decision source using `Carried from` and `Decided by`. Check the report before handing it to the runner.

## Sources

- [Implementation review checker](../scripts/cp-impl-review.mjs) and [cp evidence binding](../../../docs/contracts.md#73-evidence-bindings)
- [Google code review guidance](https://google.github.io/eng-practices/review/reviewer/looking-for.html), [Conventional Comments](https://conventionalcomments.org/) and [Pocock code review, MIT, abeeaf9](https://github.com/mattpocock/skills/blob/abeeaf95660ba9e8b7c753eb38f441ca707a8823/skills/engineering/code-review/SKILL.md)
