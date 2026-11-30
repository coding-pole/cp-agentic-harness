# Plan and approval brief

## Bind the plan to the run

Write `plan.md` and `plan-brief.md` in the active change folder. Copy `requirements_sha256` and `base_sha` from the frozen run. Include `research_sha256`, `roadmap_sha256`, `milestone` and `slice` as applicable. Otherwise use null for optional pins. Set `plan_revision` to the revision indicated by inspection. A substantive plan edit requires revalidation and review. The runner's plan hash normalizes checkbox flips and checkpoint suffixes.

## Describe the delivery decision

Identify the current behavior, the approved outcome and the production entry points being changed. Give enough reasoning to evaluate the design, constraints and assumptions. When release risk matters, include rollout evidence and rollback conditions.

## Encode the work and its checks

- In `## Scope`, put the YAML lists `allowed`, `requires_approval` and `prohibited`. Start each glob at a literal repository-relative path and keep protected paths outside the allowed set.
- In `## Acceptance Mapping`, give each frozen AC a row with its phase ID `P<N>`, verification type and expected evidence. Use `automated: <command>`, `manual: <action>` or `ui-qa: <route>; states: <comma-separated names>`. UI checks require the repository QA profile.
- Each descriptive phase starts with `## Phase N: <title>` and a `Skill: implement` or `Skill: tdd` line. Write the planned edit points and plain bullets under `#### Automated Verification` and `#### Manual Verification` as applicable. `cp-tdd` runs a `tdd` phase using the profile's targeted test capability and records red and green evidence.
- Make `## Progress` the final level-two section. Add a matching `### Phase N: <title>` with `#### Automated` and `#### Manual` groups as applicable. A criterion maps to one pending row, `- [ ] N.i <evidence label>`. Unique row indexes span the entire phase. The runner records checkpoint SHAs.

## Write the brief and check both files

Give the approver the outcome, major decisions, phase sequence, evidence and open risks. Cite planning ledger answers by ID in either artifact. Run `cp-plan check` before submitting the handoff.

## Sources

- [Template](../../../harness/templates/plan.md), [plan validator](../../../harness/lib/validators.mjs) and [cp-plan](../SKILL.md)
- [Design Docs at Google](https://www.industrialempathy.com/posts/design-docs-at-google/), [MADR 4.0](https://adr.github.io/madr/) and [SRE Workbook](https://sre.google/workbook/canarying-releases/)
