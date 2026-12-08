---
id: S00
title: Contracts v2 and branch scaffolding
status: todo
depends_on: []
requirements: [R-1, R-4, R-7, R-13, R-16, R-22, R-23]
size: M
---

# S00 · Contracts v2 and branch scaffolding

## Goal

Turn [architecture.md](../architecture.md) into the binding contract that every later stage implements against, and prepare the branch and the test scaffolding. After S00, an agent working on any stage finds one authoritative answer for each format, stage name and blocker code.

## Read first

- [README](../README.md), [requirements](../requirements.md), [architecture](../architecture.md)
- `docs/contracts.md` (all sections), `docs/versioning.md`
- `harness/README.md` (blocker codes, design decisions)
- `harness/lib/state.mjs` (workflow version, stage list), `harness/schemas/run.schema.json`

## Deliverables

| Action | Path |
| --- | --- |
| create | `docs/contracts-v2.md`: the v2 contract. Same section numbering as `contracts.md` where a section survives. |
| change | `docs/contracts.md`: a banner on top stating it describes `cp-workflow@1` and points to `contracts-v2.md`. No content edits. |
| create | `harness/schemas/` v2 schemas (drafts, validated in tests): `ticket-v2.schema.json` (frontmatter + `cp-meta`), `readiness.schema.json`, `planning-state.schema.json`, `doc-frontmatter.schema.json`, `doc-change.schema.json`, `action.schema.json`, `repository-profile-v2.schema.json`, `run-v2.schema.json` |
| create | `harness/test/fixtures/v2/`: minimal valid and invalid example files for each new schema |
| create | `harness/test/schemas-v2.test.mjs` |
| change | `docs/v2/requirements.md`: confirm or amend V2-D5 with the human, and add any decisions taken |

## Work breakdown

1. **Branch.** Create the branch `v2` from `main`, with no code changes yet.
2. **Write `contracts-v2.md`.**
   - **Sections:**
     - §1 actors (add the tracker as an external system)
     - §2 skill inventory (architecture §8)
     - §3 layout (architecture §2 and §6.4)
     - §4 formats (documents, ticket v2, readiness, planning state, doc change, action object)
     - §4.2 blocker codes (new: `grooming-required`, `ready-changed`, `doc-change-pending`, `dependency-active`, `docs-drifted`, `tracker-unavailable`, `tracker-sync-pending`)
     - §5 guard matrix (intake guard replaces D1–D5)
     - §6 the `cp-workflow@2` transition table (architecture §6.1, plus the unchanged v1 rows from `entry` on, copied verbatim)
     - §7 guards
     - §8 recovery (add tracker write reconciliation)
     - §9 profile v2
     - §10 acceptance scenarios (renumber AS-v2-n)
     - §11 decisions (carry D-1…D-11 forward and add the V2-D log)
   - **Unchanged v1 rows.** Every v1 transition row from `entry` onward must appear unchanged or with an explicit "changed in v2" note.
3. **Write the JSON schemas.** Use the subset of JSON Schema that `harness/lib/schema.mjs` supports. Check `schema.mjs` first, and extend the validator only when a keyword is really needed.
4. **Write fixtures and the schema test.** The test loads each fixture and asserts it is valid or invalid as named.
5. **Write the acceptance scenarios for v2**, at least these:
   - AS-v2-1: plan an MVP greenfield end to end
   - AS-v2-2: brownfield reverse
   - AS-v2-3: groom a batch
   - AS-v2-4: run from a ready ticket with no re-approval
   - AS-v2-5: the ticket was edited after ready, so the diff is shown and the human re-approves
   - AS-v2-6: an ad-hoc bug becomes a ticket, then a run
   - AS-v2-7: a doc change during planning is approved and lands in the PR
   - AS-v2-8: two independent tickets run in parallel, and a dependent one is refused
   - AS-v2-9: a Linear status sync fails, then is retried
   - AS-v2-10: migrating a v1 repository
   - AS-v2-11: a standalone skill opens its own attempt
   - AS-v2-12: no `SKILL.md` instructs the agent to show a command
6. **Confirm V2-D5 with the human.** The question: do the freeze and ready actions make a local commit? Record the answer.

## Acceptance criteria

- **S00-AC-1** `docs/contracts-v2.md` defines every format, stage, blocker code and command named in architecture.md, and nothing in architecture.md contradicts it. Where they differ, architecture.md is updated in the same change.
- **S00-AC-2** The v2 transition table lists every stage in architecture §6.1. Each `(stage, outcome)` pair has exactly one row.
- **S00-AC-3** Every new schema has at least one valid and two invalid fixtures, and `harness/test/schemas-v2.test.mjs` passes.
- **S00-AC-4** The acceptance scenarios AS-v2-1…12 are written as Given / When / Then, each mapped to the stage that makes it pass.
- **S00-AC-5** V2-D5 is either confirmed or replaced by a new decision in requirements.md.
- **S00-AC-6** `npm test` passes, and no runtime behaviour has changed.

## Tests

- `harness/test/schemas-v2.test.mjs` (new)

## Out of scope

Any runner or skill behaviour change.

## Handoff to next stages

- S01 uses `action.schema.json` and the blocker codes.
- S02 uses `doc-frontmatter.schema.json` and the content rules.
- S03 uses `ticket-v2`, `readiness` and `repository-profile-v2`.
- S06 uses `run-v2` and the transition table.

## Agent brief

> Work stage S00 of the harness v2 rebuild in `/…/AgenticHarness` on branch `v2`. Follow `docs/v2/README.md` "How an agent works a stage" and `docs/v2/stages/S00-contracts.md`. Produce `docs/contracts-v2.md`, the v2 schemas, fixtures and the schema test. Change no runner behaviour. Before finishing, ask me to confirm decision V2-D5 (the freeze and ready actions make a local commit).

## Completion record

_To be filled by the agent: commits, proof per AC, deviations, decisions, notes for S01–S03._
