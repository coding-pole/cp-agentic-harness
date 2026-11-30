# Reporting a plan review

## Bind the review to the plan

Write the round's report at the path returned by inspection. Begin with the `<!-- PLAN-REVIEW-REPORT -->` marker. Before the first level-two heading, use a separate `- **Key**: value` line for each header.

| Header | Value |
| --- | --- |
| Plan | Repository-relative plan path |
| Plan sha256 | Pinned plan hash |
| Plan revision | Revision number from plan frontmatter |
| Review round | Round such as `r2` |
| Requirements sha256 | Frozen requirements hash |
| Base | Recorded base commit |
| Previous review | Prior accepted report's path or `none` |
| Attempt | Active attempt identifier |
| Mode | `Deep` |
| Date | ISO date |
| Verdict | `SOUND`, `REVISE` or `RETHINK` |
| Findings | Counts in the form `0 critical 1 warnings 0 observations` |
| Blocking | Comma-separated IDs or `none` |

Derive the counts and blocking list from the report. A critical finding or pending warning blocks approval. Use `SOUND` only when the findings allow approval.

## Show what was checked

The report's `## Verdicts` table has a row for each review dimension from the skill, with `PASS`, `WARNING` or `FAIL` and the evidence behind it. In `## Grounding`, start with the coverage line `Grounding: 2/2 paths ✓, 2/2 symbols ✓, brief↔plan ✓` using the actual counts and result. Cite confirmed code locations at the base. In `## Mechanical Checks`, account for the checks returned by inspection and tie each required finding to its check ID. In `## UI QA States`, use table columns AC, Parsed states and Matches the AC. Copy the parser's exact list and start the judgment with `yes` or `no`. If parsing or coverage fails, reference the finding for that AC.

## Make findings actionable across rounds

In `## Prior Findings`, use a table with ID, source round, status and evidence. The status can be `persists`, `resolved`, `withdrawn`, `accepted` or `dismissed`. Preserve persistent IDs and the earlier round in each carried finding. Provide evidence for resolutions and cite the runner's recorded approvals or ledger answers when a decision relies on them. V02 shows approval blocked while findings still needed a decision.

In `## Findings`, use `### F<n> — <short title>` headings. Write fixed-line fields for `Severity`, `Impact`, `Dimension`, `Location`, `Detail`, `Fix` and `Decision`. Use `AC` or `Check` to anchor findings to a specific requirement or mechanical check. Severity uses `CRITICAL`, `WARNING` or `OBSERVATION`. Impact uses `LOW`, `MEDIUM` or `HIGH` with the reason for the decision effort. Where there are two viable repairs, use `Fix A ⭐ Recommended` and `Fix B`. Give new findings fresh IDs and `PENDING` decisions. Use `ACCEPTED` or `DISMISSED` for eligible carried findings only, with `Carried from` and `Decided by` evidence. Run the review check before submitting.

## Sources

- [Review checker](../scripts/cp-plan-review.mjs), [runner review parser](../../../harness/lib/markdown.mjs) and [V02 pilot provenance](../../../docs/research/sources-rewrite.md#pilot-provenance-for-b-d-and-g)
- [Conventional Comments](https://conventionalcomments.org/) and [Google code review guidance](https://google.github.io/eng-practices/review/reviewer/looking-for.html)
