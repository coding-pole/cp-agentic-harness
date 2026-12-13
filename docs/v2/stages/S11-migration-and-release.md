---
id: S11
title: Migration, documentation, pilots and release 0.6.0
status: done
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

**Phases A (build), B (pilots) and C (final check) are done. Only the tag `v0.6.0` is pending: it waits for the maintainer's go-ahead (stage brief: "Ask me before tagging or pushing anything").** The final check was run by the orchestrator on 2026-12-13 on commit `8d1ffd2`; the results are in the Final check table of [pilots.md](../pilots.md#final-check-phase-c).

**Proof (final, per AC)**

- **S11-AC-1: pass.** `harness/test/migrate.test.mjs` (see phase A below: open v1 run refused and listed, documented mapping on the fixtures, `apply` output passes `cp docs check --release`, tickets parse, v1 files in `context/.v1-archive/`), plus the P-v2-2 fix tests (v1 run retirement, user-defined epics). In the field: P-v2-2 migrated a real v1 repository; its migrated documents were accepted and frozen (pilots.md, P-v2-2; the migration defects found there are fixed in `2c3313a` or are known limitation #14). Part of the clean-clone `npm test` run (AC-6).
- **S11-AC-2: pass.** `test/skill-text.test.mjs` scans `README.md` and `docs/*.md` (phase A below) and passes in the clean-clone `npm test`. The same rules, applied to P-v2-1's 21 installed v2 skills (`.claude/skills/cp-*`), give 0 hits; the only hits are in 5 leftover v1 skills in that pilot repository, known limitation [#13](https://github.com/coding-pole/cp-agentic-harness/issues/13).
- **S11-AC-3: pass.** Both pilots reached PR readiness: P-v2-1 (GitHub Issues) with PRs #14, #15, #16, #17 and #19, including two parallel runs, one ad-hoc bug and one doc change; P-v2-2 (Linear, brownfield migration) with RUN-5 as PR #3 and the status sync verified in Linear. `docs/v2/pilots.md` lists the user-typed commands of each pilot: only the setup command (no credential login was needed; `gh` and the Linear CLI were already logged in). Every defect in both defect tables has a fix commit (`5366162`, `4bbfd71`, `2c3313a`), a known limitation with a GitHub issue (#1 to #15), or a note that it is not a harness defect or not a fault per the log (rows 11d, 11e, 15 and P2-19); no row is open.
- **S11-AC-4: pass except the tag.** `CHANGELOG.md` `0.6.0` has Breaking, Added, Changed, Removed and Migration. `package.json`, `RUNNER_VERSION` in `harness/lib/state.mjs` (the source of `VERSION.json`, written by setup) and `CHANGELOG.md` all say `0.6.0` (final check, 2026-12-13). **The tag `v0.6.0` is not created yet**; it is pending the maintainer's go-ahead, and the tag row of the Final check table stays pending.
- **S11-AC-5: pass.** S00 to S10 are `status: done` with Completion records (final check, 2026-12-13); S11 is `done` with this record. V2-D1 to V2-D26 are all in requirements.md.
- **S11-AC-6: pass.** Clean clone of `v2` at `8d1ffd2` in a scratch directory, full `npm test`: 951 tests, 949 pass, 2 skipped, 0 fail, exit 0 (2026-12-13).
- **`cp ui --sample`: pass.** `cp ui --sample --background --port 0 --json` started the server; `/api/version`, `/api/project`, `/api/documents` (Product), `/api/releases` (Releases), `/api/backlog` (Backlog) and `/api/planning` returned correct JSON for the sample project `order-desk`; the server was stopped.

**Commits (phases B and C):** `fe6ff2d` (P-v2-1 report), `ee275d5` (P-v2-2 log), `9545039` (P-v2-2 report), `2c3313a` (P-v2-2 fixes: retire stuck v1 runs, define epics in migration), `8d1ffd2` (pilot defects recorded as known limitations). P-v2-1 fixes: `5366162` (closed-runs), `4bbfd71` (upgrade gate).

**For the maintainer:** create and push the tag `v0.6.0` on the release commit, then mark the tag row of the Final check table in pilots.md. Open known limitations are tracked as GitHub issues #1 to #16 in `coding-pole/cp-agentic-harness`.

**Proof (phase A)**

- S11-AC-1: `harness/test/migrate.test.mjs`. "plan refuses while a v1 run is open" (lists it, no change; closed and v2 runs don't block; `apply` refuses too). "plan on the greenfield fixture" (the documented mapping: milestones to epics, planned and in-progress slices to draft tickets with dependencies, done slices to history, NFR IDs, capability notes proposed per epic from the roadmap's PRD references). "apply writes documents that pass docs check" (`cp docs check --release mvp` passes with TODOs; tickets parse, dependencies mapped to new IDs; v1 files in `context/.v1-archive/`, byte-equal; profile on version 2). Also the brownfield, legacy-roadmap, stale/invalid/target-exists, ADR index, open-run and "acceptance then freeze finds the tickets already there" tests. `skills/cp-migrate/test/cp-migrate.test.mjs` covers the skill.
- S11-AC-2: `test/skill-text.test.mjs` now scans `README.md` and `docs/*.md` (no imperative "run `cp ...`", no command shown at a line start, every relative link resolves, and for the README, overview, product-planning, implementation and versioning no runner command syntax, no v1 skill name, and the README's shell blocks hold only the clone, the setup command and `npm test`). `harness/README.md` and `docs/v2/**` are outside the scan.
- S11-AC-4 (all but the tag): `CHANGELOG.md` has `0.6.0` (Breaking, Added, Changed, Removed, Migration). `package.json` and `RUNNER_VERSION` (`harness/lib/state.mjs`) are `0.6.0`; `VERSION.json` is written from `RUNNER_VERSION` by setup. **The tag `v0.6.0` is not created.**
- S11-AC-5: every stage S00 to S10 is `done` with a Completion record (checked at the end of phase A); the V2-D decisions are in requirements.md (V2-D26 added). S11 stays `in-progress` until phases B and C.
- S11-AC-6: the full `npm test` result is in the orchestrator report. A clean-clone run happens in phase C.
- S11-AC-3: **pending (pilots).** `docs/v2/pilots.md` is the skeleton with the report fields.
- Fix round (migrate): the v1 profile copy is archived before the profile is overwritten (repeatable after a crash); `apply` refuses a plan whose source paths, epic IDs or slice keys leave the fixed v1 locations (`plan-invalid`); a slice ID that appears twice is warned about and kept once. Three tests in `harness/test/migrate.test.mjs`.

**Deliverables**

- `harness/lib/commands/migrate.mjs` (wired in `harness/bin/cp.mjs`), `skills/cp-migrate/` (SKILL.md, `references/mapping.md`, runner.md copy, test), README (v2 only), `docs/overview.md`, `docs/product-planning.md` (renamed from `product-discovery.md`), `docs/implementation.md`, `docs/versioning.md`, `docs/contracts.md` (the v2 contract) and `docs/contracts-v1.md` (archived), `harness/README.md`, `CHANGELOG.md`, `docs/v2/pilots.md`.
- `docs/ui-screenshots/*`: unchanged. S10 produced them from the current `cp ui --sample` and no UI or sample file changed since, so there is nothing to refresh. The README now links the twelve existing files and no longer the two deleted ones (S10-F1c).

**Deviations and extra paths (approved by the maintainer on 2026-12-10)**

- `harness/bin/cp.mjs` (wiring `cp migrate`, usage text), `harness/lib/state.mjs` (`RUNNER_VERSION`), `harness/test/upgrade.test.mjs` (its fake "newer" version was `0.6.0` and is now `0.7.0`, with the intermediate entry `0.6.1`, because the real runner is now `0.6.0`) and `harness/test/schemas-v2.test.mjs` (two paths, for the contracts rename).
- Older design notes under `docs/*.md` were edited only so the new lint and links hold: v1 links point to `contracts-v1.md`, two broken links were turned into plain text, one code block in `revise-and-amend-plan.md` became bullets, and two sentences were reworded.
- `harness/lib/docs.mjs`: `strayAdrFiles` no longer counts `README.md` in the ADR directory (the index the migrator writes); covered by a test in `harness/test/docs.test.mjs` and the migrate ADR test now asserts a clean `cp docs check`. Approved scope extension (2026-12-10).
- The migrator also writes the planning backlog draft (`context/planning/<release>/backlog-draft.md`) with the tickets' client IDs (`v1:M-1.S-2`), because the planning freeze needs an accepted draft. Without it the freeze could not run on migrated tickets.

**Decisions (smaller)**

- V2-D26 in requirements.md. The tracker is always `files` at migration; a tracker the old profile named is offered afterwards through `cp-setup` (`plan.tracker.connectLater`).
- The migrator has its own roadmap reader (the stage file's "restore only the parsing part"); `harness/lib/roadmap.mjs` stays for the UI.
- A plan is a JSON file (`--out`) the skill edits only for `capabilityNotes[].epic`; `apply` re-hashes the v1 files (`plan-stale`) and refuses a different file at a target (`target-exists`); an `apply` repeated after a crash finds identical files and tickets (by client ID) and continues.
- `cp-migrate` does not accept documents full of placeholders: it offers the document skill first.

**Known limits, for the next phases**

- `cp plan-state freeze` reports `created` as the number of published tickets, not the number actually created; harmless here.

**Pilot fixes**

- P-v2-1: a merged PR leaves its mirror (`run.json` at `pr-checks`, status `active`) on the base branch, so each merged ticket leaked an active-run slot (`parallel-limit`, `dependency-active`, the `cp next` "Also in progress" list). `isClosedRun` in `intake.mjs` now excludes a run from all of these when (1) a closed record `<git-common-dir>/cp/closed/<id>-<ms>/` exists for the same ticket and PR, or (2) the primary checkout is on the run's base branch, the run folder is tracked there, and the worktree path and local branch the run recorded are both gone (merged mirror, fresh clone). Fresh clone with no closed record: case (2) applies, so a merged change never blocks forever; the tracked-mirror rule applies only while the primary checkout is on the run's base branch; a mirror whose worktree or local branch still exists, or one seen from another branch, is still counted. No file format changed. The `parallel-limit` refusal now names the active changes. The UI goes through `assertEligible`, and its `activeRuns` counter now filters with `isClosedRun` too (`ui/data/index.mjs`). Test: `harness/test/closed-runs.test.mjs`.
- The UI's `activeRuns` count and the existing UI data test's refusal wording (`/still being worked on/`) were updated; `closed-runs.test.mjs` asserts the backlog count ignores merged mirrors.
- `holderLive` (QA-port reservations, `pr.mjs`) also uses `isClosedRun`, so a merged mirror no longer holds a port. `closed-runs.test.mjs` has a negative table (worktree exists, only the branch exists, other branch, untracked, not at `pr-checks`, archive with another PR or ticket) and the archive fixture carries `stage: closed` plus a `CLOSED` event.
- P-v2-1 upgrade follow-up (maintainer-approved scope extension, 2026-12-11): the first review found that an installed runner cannot repair its own false blocker, and that the initial archive exemption accepted too little evidence. `docs/versioning.md` now explains how to ask an agent to use the trusted fixed local checkout from the consuming repository; the preview reports same-version content changes but does not enumerate runner files. It retains human review, the lock-time gate, installed-agent discovery and rollback. `upgrade.mjs` exempts only schema-v2 ticket mirrors at `pr-checks` with a positive PR number, and asks `isClosedRun` for strict proof of a matching closed v2 archive and a matching `CLOSED`/`merged` event. The helper's default archive match and tracked-mirror fallback remain unchanged for regular eligibility callers. `harness/test/upgrade.test.mjs` builds a consumer with an explicit replacement of the prior attempt predicate, asserts the fixture source replacement and reproduces its own CLI blocker, then calls the fixed source CLI by absolute path from that consumer for dry-run and apply; it verifies the blocker clears and the installed content hash changes to the fixed runner hash. A legacy null-PR archive is also asserted recognized by regular eligibility while the upgrade leaves its live attempt blocked. Negative cases retain v1, null-identity, malformed/unclosed archive, and genuine-open safeguards. Targeted result: `node --test harness/test/upgrade.test.mjs harness/test/closed-runs.test.mjs`, 25/25 passed. The existing read-only pilot inspection confirmed both mirrors and archives carry schema v2, `github:6`/`github:7`, `pr-checks`/active mirrors, PRs 14/15, closed archives, and matching merged-close events. No pilot files were written in this fix round. S11 remains `in-progress`; the pilot agent can rerun pre/post previews and perform the already authorized upgrade using this source CLI.
- P-v2-2 fix 1 (a v1 run that cannot be closed blocked the migration): `cp close <id> --abandon --reason "<text>"` now retires a `cp-workflow@1` run (`retireV1Run` in `migrate.mjs`, dispatched from the `close` case in `harness/bin/cp.mjs` before the run is loaded): stage and status become `closed`, `run.json` is otherwise intact plus a `retired {by, reason, at, fromStage, fromStatus}` record, a `CLOSED` event is appended, no file is deleted, an unfinished attempt does not block it, and it refuses without `--abandon` and `--reason` (`v1-retire-needs-reason`). The `v1-runs-open` refusal, the `workflow-unsupported` say/fix (`harness/lib/state.mjs`, so `cp status`/`cp next` too) and `skills/cp-migrate/SKILL.md` name this way out instead of 0.5.x; the agent asks for an explicit yes and a reason and never auto-retires. Tests: `harness/test/migrate.test.mjs` (pr-checks mirror with unfinished context-commit attempt and no worktree: refusal, retire, plan passes), `skills/cp-migrate/test/cp-migrate.test.mjs`.
- P-v2-2 fix 2 (PRD without roadmap could not get epics): `readPlan` validates `plan.epics[]` entries (ID pattern, no duplicates, non-empty title, integer order, `dependsOn` list of known epic IDs; `plan-invalid` with reasons); `SKILL.md` step 3 and `references/mapping.md` document writing `{ id, title, outcome: "TODO: …", order, dependsOn: [] }` entries only when the plan has no roadmap epics and only with the user's agreed titles; the single `E-1 Migrated scope` fallback stays. Tests: `migrate.test.mjs` (PRD-only apply with user epics passes `cp docs check --release`; five invalid-entry cases refused), `cp-migrate.test.mjs`.
