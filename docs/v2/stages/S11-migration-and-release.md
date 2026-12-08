---
id: S11
title: Migration, documentation, pilots and release 0.6.0
status: todo
depends_on: [S07, S08, S09, S10]
requirements: [R-22, R-23, R-17]
size: L
---

# S11 · `cp-migrate`, documentation, pilots, release 0.6.0

## Goal

Existing v1 repositories can move to v2 in a conversation. The repository's docs describe v2 only. Two pilots prove the whole flow on real repositories. The release `0.6.0` ships runner and skills together.

## Read first

- [architecture §13](../architecture.md#13--migration-from-cp-workflow1), [requirements R-22, R-23](../requirements.md)
- `harness/lib/roadmap.mjs` from git history (deleted in S06; the migrator needs a parser, so restore only the parsing part inside `migrate.mjs`), `skills/cp-prd/references/prd-format.md` from history
- `README.md`, `harness/README.md`, `docs/overview.md`, `docs/product-discovery.md`, `docs/implementation.md`, `docs/versioning.md`, `CHANGELOG.md`
- Every stage file's **Completion record** (S00–S10), for deviations to document

## Deliverables

| Action | Path |
| --- | --- |
| create | `harness/lib/commands/migrate.mjs`: `cp migrate plan --json` (read-only: refuses while v1 runs are open; lists the source files, the proposed target files, the section mapping, roadmap milestones → epics, slices → tickets, done slices → release history) and `cp migrate apply --plan <file> --json` (writes the v2 layout; never deletes the v1 files, but moves them to `context/.v1-archive/`; converts the profile to v2) |
| create | `skills/cp-migrate/SKILL.md`, `references/mapping.md`, `test/` |
| create | `harness/test/migrate.test.mjs` with v1 fixtures (a greenfield PRD and roadmap with done and planned slices, a brownfield PRD, a legacy roadmap, a repository with an open v1 run) |
| rewrite | `README.md`: v2 only. Sections: what it is, the two modes, quick start (one command, then "set up the harness"), "In a conversation" (plan a release, groom, implement a ticket, run a queue), trackers, Harness UI (new screenshots), repository layout, skills table, tests, pilots, limitations, credits. Remove the runner command walkthrough, which moves to `harness/README.md` as maintainer reference. |
| rewrite | `docs/overview.md` (both modes), `docs/product-discovery.md` → `docs/product-planning.md` (planning and grooming), `docs/implementation.md` (delivery from tickets) |
| change | `docs/contracts.md` → `docs/contracts-v1.md` (archived), `docs/contracts-v2.md` → `docs/contracts.md` (fix every link) |
| change | `docs/versioning.md`: v2 policy notes and the upgrade path from 0.5.x (finish runs, upgrade, migrate) |
| change | `CHANGELOG.md`: `0.6.0` (Breaking, Added, Changed, Removed, Migration), `package.json` version, `harness/README.md` |
| refresh | `docs/ui-screenshots/*` from `cp ui --sample` |
| create | `docs/v2/pilots.md`: the pilot reports |

## Work breakdown

1. **Migrator mapping** (see architecture §13):
   - **PRD sections:**
     - Vision & Problem, User & Persona, Success Criteria and Non-Goals go to `prd.md`.
     - Non-Functional Requirements goes to `nfr.md` (each item gets an NFR ID).
     - Functional Requirements, User Stories, Business Logic and Access Control go to the release document as capability notes per epic. The user chooses or confirms the release ID and kind, and the skill proposes which epic gets each item.
     - Brownfield-only sections (Current System Overview, Constraints & Compatibility) go to `architecture.md`, as a draft for review.
   - **Roadmap:**
     - Milestone `M-n` becomes epic `E-n` (outcome copied).
     - Slice `S-n`: planned or in-progress becomes a draft ticket in the backlog (the slice text is the outcome and scope; dependencies are mapped); done is listed in the release history.
   - **Tech:** `foundation/tech-stack.md` moves to `tech/stack.md`, and the ADRs found in `context/changes/*/discovery/adr/` are listed in `tech/adr/README.md` with links.
2. **`cp-migrate` conversation.**
   - Run `migrate plan` and present the mapping in short form. Ask about the release ID and kind and about the tracker (files by default; `cp-setup` connects a tracker afterwards).
   - Run `migrate apply`.
   - Accept each migrated document as in planning: `plan-state accept`, then a freeze (the tickets are already in files; the freeze publishes them to the tracker if one is configured).
   - Offer grooming.
3. **Pilots** (R-23 ships after both pass):
   - **P-v2-1, greenfield**, on a new small repository with GitHub Issues:
     - setup;
     - plan a PoC or MVP;
     - groom one epic in a batch;
     - two parallel runs to PR readiness;
     - one ad-hoc bug;
     - one doc change.
   - **P-v2-2, brownfield migration**, on one of the V02 or V03 pilot repositories, with Linear:
     - finish or close the v1 runs;
     - upgrade;
     - migrate;
     - groom;
     - one run to PR readiness;
     - status sync verified in Linear.
   - **Report.** Record per pilot: friction points, every command the user had to type (target: setup plus credential logins only), cost, defects and fixes.
4. **Final check.** Run the full `npm test`, then the skill-text lint on the installed skills of a pilot repository, then `cp ui --sample`.

## Acceptance criteria

- **S11-AC-1** `cp migrate plan` refuses while a v1 run is open and lists it. On the fixtures, it proposes the documented mapping, and `apply` produces documents that pass `cp docs check --release <rel>` (TODOs allowed; errors not) and tickets that pass the ticket parse. The v1 files end up in `context/.v1-archive/` (AS-v2-10).
- **S11-AC-2** The README and the docs describe only v2, and no user-facing doc tells the user to run a runner command, apart from setup and credential logins. This is enforced by extending the skill-text lint to `README.md` and `docs/*.md`, with `harness/README.md` and `docs/v2/**` excluded.
- **S11-AC-3** Both pilots reach PR readiness. `docs/v2/pilots.md` lists every user-typed command, and the list holds only the setup command and credential logins. Each defect found is fixed or recorded as a known limitation.
- **S11-AC-4** `CHANGELOG.md` `0.6.0` lists every breaking change from S01–S10 and the migration steps. `package.json`, `VERSION.json` and the tag `v0.6.0` match.
- **S11-AC-5** Every stage file has `status: done` and a filled **Completion record**, and every `V2-D` decision is in requirements.md.
- **S11-AC-6** `npm test` passes on a clean clone.

## Tests

- **New:** `harness/test/migrate.test.mjs`, `skills/cp-migrate/test/`
- **Extended:** the doc lint in `test/skill-text.test.mjs`

## Out of scope

- Converting in-flight v1 runs (R-22: they are finished first).

## Agent brief

> Work stage S11 of the harness v2 rebuild on branch `v2`. Follow `docs/v2/stages/S11-migration-and-release.md`. Build `cp migrate` and the `cp-migrate` skill, rewrite the README and docs for v2, run the two pilots with me and record them, then prepare release 0.6.0. Ask me before tagging or pushing anything.

## Completion record

_To be filled by the agent._
