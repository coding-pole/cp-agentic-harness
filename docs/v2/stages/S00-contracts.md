---
id: S00
title: Contracts v2 and branch scaffolding
status: done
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

**Commits.** None made by the agent. The orchestrator commits. The branch `v2` already existed (work breakdown step 1).

**Proof per acceptance criterion.**

| AC | Proof |
| --- | --- |
| S00-AC-1 | `docs/contracts-v2.md` §2 (skills, commands), §3 (layout, commits), §4 (formats, blocker codes in §4.2), §6, §9. Tests `S00-AC-1 the new blocker codes are defined in §4.2` and `S00-AC-1 the commands and formats named in architecture are defined in contracts-v2` in `harness/test/schemas-v2.test.mjs`. `architecture.md` was not changed: nothing in it contradicts the contract (see notes for two refinements it leaves open). |
| S00-AC-2 | Tests `S00-AC-2 the v2 transition table lists every stage of architecture §6.1, one row per (stage, outcome)` and `S00-AC-2 every v1 row from entry onward is copied verbatim or carries a 'changed in v2' note`. The v1 rows were copied by script from `docs/contracts.md`. Two rows are marked "changed in v2". |
| S00-AC-3 | 8 schemas in `harness/schemas/`, 46 fixtures in `harness/test/fixtures/v2/<schema>/`, each schema with at least 1 valid and 2 invalid fixtures. Test `S00-AC-3 <schema>: at least one valid and two invalid fixtures` and one test per fixture, each invalid fixture asserting its named error. |
| S00-AC-4 | `docs/contracts-v2.md` §10, AS-v2-1…12 with Given / When / Then and a stage column. Test `S00-AC-4 AS-v2-1..12 are written as Given / When / Then and mapped to a stage`. |
| S00-AC-5 | V2-D5 is marked confirmed in `docs/v2/requirements.md` and in `contracts-v2.md` §3 and §11. Test `S00-AC-5 V2-D5 is confirmed and the confirmation is in the contract`. |
| S00-AC-6 | `npm test` passes. No file under `harness/lib`, `harness/commands`, `skills/` or `harness/templates` changed. The new schema files pass the existing `every schema file is valid JSON with a title and resolvable refs` test. |

**Deviations from the stage file.** The README step for the branch needed no action. `docs/v2/architecture.md` wasn't edited, because the stage scope doesn't list it and nothing contradicts it.

**Decisions taken** (all recorded in the requirements decisions log):
- V2-D5 confirmed by the maintainer.
- V2-D6: freeze and ready commits use explicit pathspecs and trailers `CP-Freeze` and `CP-Ready`.
- V2-D7: a document change is `D<n>.md` (validated frontmatter) plus `D<n>.patch`.
- V2-D8: `run.json` v2 uses `schemaVersion: 2`, `source.kind: ticket`, `pins.docs`, and has no stored tracker sync state.

**Smaller implementation choices.**
- `ticket-v2.schema.json` validates `{ frontmatter, cpMeta }`. File tickets have `cpMeta: null`. The `cp-meta` block is a fenced block with the info string `cp-meta` holding the YAML flow subset, and it carries a `client_id`.
- `doc-frontmatter.schema.json` can't express "accepted needs a non-null `accepted_revision`", because the validator has no `allOf` or `if`. S02's document validator enforces it.
- `action.schema.json` is an `anyOf` of one branch per `kind` (the validator's error text for it is "does not match any allowed shape").
- `readiness.schema.json` allows `source` values `cp ticket ready` and `cp decide` (the latter for the `requirements` decision at `requirements-approval`).
- `tracker-sync-pending` is documented as an informational code that never sets `waiting` or `blocked`. `docs-drifted` is `waiting`, owner `operator`. `dependency-unmet` and `dependency-active` are in §4.2 too (the first is in the architecture's table, the second is a refusal with no state).
- `docs/contracts-v2.md` doesn't copy v1 sections that survive unchanged (§3.1, §4.1, §4.4, §7.2, §7.3, v1 §6.1 budgets, the v1 recovery rules); it points to them. It copies the v1 transition rows, I2a–I9 guard rows and decisions D-1…D-11 verbatim by script.
- The schema validator (`harness/lib/schema.mjs`) was not extended.

**Notes for later stages.**
- **S01:** `action.schema.json`, the blocker codes (§4.2) and AS-v2-11 and AS-v2-12 (skill tests for "no command shown"). `cp attempt` replaces the v1 skill boundary "no state changes".
- **S02:** `doc-frontmatter.schema.json`, the content rules in §4.3, the accepted-revision rule above, and ADR frontmatter (`adr_status`, `superseded_by`).
- **S03:** `ticket-v2`, `readiness`, `repository-profile-v2`. The canonical rendering and the content hash are defined only in words (§4.7). S03 owns the exact algorithm and its tests.
- **S04:** the planning question ledger `questions.json` (IDs `PQ-n`, v1 ledger shape) has no schema yet. S04 may add one.
- **S06:** `run-v2.schema.json` and the transition table. The v1 `approval.schema.json` subject enum needs `doc-change` and `publish`. How the light route `kind` and `reason` reach the runner is open (§6.2). The `cp ready` doc drift path (`docs-drifted`) is refined by S08.
- **S07:** the Linear and GitHub dependency mapping is left to the S07 spike (§4.11).

