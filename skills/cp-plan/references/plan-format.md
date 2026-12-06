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

## Amend an approved plan

Amend mode (`cp start <id> plan --amend`) changes an approved plan in place for the deferred feedback items of an open PR. Edit `plan.md` only where the new rule needs it, and keep step IDs, phase names and Progress row titles. Then write three files in `amendments/`:

- `A<n>.json` (the gate reads it; shape in `harness/schemas/amendment.schema.json`): `schemaVersion: 1`, `changeId`, `amendment: <n>`, `items` (exactly the open amendment's feedback items), `basePlan` and `baseRequirements` (copy them from `inspect`), `summary`, and
  - `rules[{ item?, location, old, new }]`: one entry per changed rule. `location` names the plan section (`## Overview`, `Phase 2`, `## Scope`). `old` is quoted verbatim from the current plan, `new` appears verbatim in the amended plan.
  - `acs[{ ac, before, after }]`: every AC whose text changes (empty when none does).
  - `affectedPhases`: phases whose text changed (their checkpoints carry forward). `newPhases`: phases you added, starting at the next unused number. `scope.added`: the new scope globs you added (nothing else in `## Scope` may move).
  - `requirements`: `amendments/A<n>.requirements.md` when ACs change, otherwise `null`.
- `A<n>.md`: the same, for the human approver: per changed rule the old text (quoted, with its location) and the new text, the ACs before and after, the affected and new phases, new scope globs, and one line on why (cite the product answer by `Q-n`).
- `A<n>.requirements.md`, only when ACs change: a copy of the frozen requirements with exactly the changed AC text edited and `amended-by: A<n>` added to the frontmatter. Nothing else may differ (Outcome, Scope, Exclusions, the other ACs, the frontmatter). Set the plan's `requirements_sha256` to `cp hash <id> amendments/A<n>.requirements.md`.

An amendment is for a small, declared change. The runner diffs the base plan against yours and refuses, taking the full replanning route, when anything changes beyond the declaration, when the PRD, roadmap, Outcome or Exclusions would change, when research is needed, when an AC is added or removed, when a phase with a checkpoint is removed or renamed, or when you report `needs-replan`. Report `needs-replan` yourself (a blocked handoff) when the change cannot be expressed this way.

## Write the brief and check both files

Give the approver the outcome, major decisions, phase sequence, evidence and open risks. Cite planning ledger answers by ID in either artifact. Run `cp-plan check` before submitting the handoff.

## Sources

- [Template](../../../harness/templates/plan.md), [plan validator](../../../harness/lib/validators.mjs) and [cp-plan](../SKILL.md)
- [Design Docs at Google](https://www.industrialempathy.com/posts/design-docs-at-google/), [MADR 4.0](https://adr.github.io/madr/) and [SRE Workbook](https://sre.google/workbook/canarying-releases/)
