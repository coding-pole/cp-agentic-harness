# Readiness check against the PRD

Use this checklist on the source ticket or spec before drafting, and again on the draft before the handoff. Each failed item either becomes a ledger question, or is fixed in the draft from facts already on disk. Product Discovery, "Shape or validate the change": product gaps go through the interview; repo-specific technical questions go to planning.

## Checklist

| # | Check | Fails when | What to do |
| --- | --- | --- | --- |
| R1 | **Outcome** | The source does not say who benefits and what they can observe afterward | Blocking question with a drafted outcome as the recommended answer |
| R2 | **PRD fit** | The change contradicts a PRD goal, non-goal, constraint, persona, or functional requirement, or needs one the PRD lacks | Blocking question that quotes the PRD section by heading. If the answer is "the PRD must change", stop with `prd-change-required` (§6 of SKILL.md). If the PRD lacks a whole capability, persona, or rule, route a `product-gap` (below) |
| R3 | **Scope** | It's unclear which user-visible capabilities are in | Blocking question with the narrowest useful scope as the recommendation |
| R4 | **Exclusions** | Nothing is explicitly out, or an adjacent feature is ambiguous | Usually draft the exclusion yourself from R3. Ask only when the adjacent work could reasonably be expected |
| R5 | **Acceptance criteria** | A criterion is missing, untestable, or depends on an unstated rule (limits, states, roles, error behavior) | Blocking question for each unstated product rule. Rewrite vague wording yourself when the meaning is clear |
| R6 | **UI design** | A UI criterion depends on a look or layout that no approved design shows | Blocking question: name an approved design ref, or accept "matches existing screens" |
| R7 | **Dependencies** | The source names blockers, or the work needs another change first | Record each in `dependencies`. Verify evidence yourself. Don't ask unless the dependency itself is unclear |
| R8 | **Size** | The work is more than one run: several independent outcomes, more than about 6–8 criteria across unrelated screens or services, or a wide refactor | Split (SKILL.md §5) |
| R9 | **Technical unknowns** | The approach, module, data model, or migration is open | Non-blocking question with `--owner cp-plan`. Never block discovery on it |
| R10 | **Conflicting sources** | Ticket body, comments, linked docs, and PRD disagree | Blocking question that names both versions and recommends the one consistent with the PRD |

## Question or product gap

Most failures are one decision, and one blocking question carries them. A failure is a **product gap** and goes to `cp-shape` when it needs discovery: R1 fails as a whole (no usable outcome), R2 finds that the change needs a capability, persona, role, access rule, or business rule the PRD lacks, two or more blocking questions depend on each other, or the operator asks. For a gap, save one blocking question with the gap as a single decision, then write a `blocked` handoff with `--blocker product-gap=…`, and leave the rest to `cp-shape`. When `cp-shape` already ran, `discovery/shape-notes.md` holds its decisions and its PRD verdict. Cite the decisions. A first line of `## PRD Impact` that begins `requirement-change` stops the ticket with `prd-change-required` (R2).

## Blocking or not

A question is **blocking** when a reasonable implementer could build two different products depending on the answer, or when the approver would reject the ticket without it. Everything else is non-blocking. For those, use the recommended answer in the draft and keep the question visible under `## Open Questions`.

## Writing a question

- One decision per question. State the options you see and their consequence in one sentence each.
- The recommended answer is concrete enough to paste into `cp answer` as is.
- Cite where the conflict comes from, such as "PRD § Non-goals" or "LIN-123 comment by <author>". Don't paste long quotes.
- Order questions by impact: R2 and R1 first, then R3, R5, and R6. A later question may become moot after an earlier answer. Check before asking it.
