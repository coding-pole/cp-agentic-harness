# The cp product requirements document

## Identify the product and revision

Write `context/foundation/prd.md`. Frontmatter requires `project`, `product_type`, `context_type`, `target_scale`, `timeline_budget`, `created`, `version`, `status` and an ordered `history` list. Use `status: draft`. An approval is a runner record bound to a content hash. Select the schema matching `greenfield` or `brownfield` and retain that context type in later revisions.

## Describe the customer outcome and boundaries

Use the following level-two headings in order. Under `Success Criteria`, use the level-three sections `Primary`, `Secondary` and `Guardrails`. Describe measurable outcomes where the evidence supports them and record unanswered decisions.

| Greenfield | Brownfield |
| --- | --- |
| Vision & Problem Statement | Current System Overview |
| User & Persona | Problem Statement & Motivation |
| Success Criteria | User & Persona |
| User Stories | Success Criteria |
| Functional Requirements | User Stories |
| Non-Functional Requirements | Scope of Change |
| Business Logic | Constraints & Compatibility |
| Access Control | Business Logic Changes |
| Non-Goals | Access Control Changes |
| Open Questions | Non-Goals |
| | Open Questions |

## Carry forward approved requirements

Use the approved shape notes, ledger and current PRD as inputs. Preserve existing FR and story IDs and carry the corresponding approved requirements verbatim unless an adopted decision changes them. Cite ledger decisions and leave open decisions visible.

## Revise in place and request approval

Use version 1 for a fresh baseline. A change revision increments the existing version by one. Preserve history and append the new version with its date, change, one-line summary and applicable ADR paths. For a change revision also write `discovery/prd-change.md` with `Summary`, `Delta`, `Decisions` and `ADR`. Run the validator and hand off the draft. The operator approves the exact baseline or freezes the requirements after approval of the matching ticket and PRD revisions.

## Sources

- [PRD validator](../../../harness/lib/validators.mjs) and [cp-prd](../SKILL.md)
- [Working Backwards PR/FAQ](https://workingbackwards.com/resources/working-backwards-pr-faq/) and [Atlassian product requirements](https://www.atlassian.com/software/confluence/templates/product-requirements)
