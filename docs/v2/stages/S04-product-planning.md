---
id: S04
title: Product planning mode
status: done
depends_on: [S01, S03]
requirements: [R-1, R-2, R-3, R-4, R-5, R-6, R-7, R-12]
size: XL
---

# S04 · Product planning mode (`cp-product` + document skills)

## Goal

A user can say "let's plan the MVP" (or "plan the next release", or "document this existing project and plan the next release"). The agent then leads a resumable conversation that produces accepted documents and a backlog of draft tickets for that release, in the tracker or in files. The user only answers questions and confirms. The user never runs a command.

## Read first

- [architecture §4](../architecture.md#4--product-planning-mode), §2, §8; `docs/contracts-v2.md` (planning state, documents)
- `skills/_shared/references/runner.md` (S01), `harness/lib/docs.mjs` (S02), `harness/lib/commands/ticket.mjs` (S03)
- The v1 sources to mine for technique, but not to copy as-is:
  - `skills/cp-shape/SKILL.md`: interview, one question at a time, ledger
  - `skills/cp-prd/SKILL.md` and `references/brownfield-questionnaire.md`
  - `skills/cp-roadmap/SKILL.md`: slicing, dependencies
  - `skills/cp-ticket/SKILL.md`: split into vertical slices
  - `skills/cp-tech-stack-selector/SKILL.md`

## Deliverables

| Action | Path |
| --- | --- |
| create | `harness/lib/commands/plan-state.mjs`: `cp plan-state show|init|set-stage|accept|question|answer|freeze <rel>`, with planning events in `context/planning/<rel>/events.jsonl` |
| create | `skills/_shared/references/interview.md`: the interview technique (one question, a recommended answer, save before asking, resume from the first open question) |
| create | `skills/cp-product/SKILL.md` (+ `references/flow.md`, `test/`) |
| create | `skills/cp-vision/SKILL.md` (+ `references/`, `scripts/` if needed, `test/`) |
| create | `skills/cp-release/SKILL.md` (+ `references/epic-slicing.md`, `test/`) |
| create | `skills/cp-nfr/SKILL.md` (+ `references/nfr-catalog.md`, `test/`) |
| create | `skills/cp-architecture/SKILL.md` (+ `references/`, `test/`) |
| create | `skills/cp-backlog/SKILL.md` (+ `references/ticket-slicing.md`, `test/`) |
| change | `skills/cp-tech-stack-selector/SKILL.md`: write `context/tech/stack.md`, pin to the accepted PRD and release, add a `--reverse` mode, add planning-mode invocation (no change ID) |
| create | `harness/test/plan-state.test.mjs`, `harness/test/planning-flow.test.mjs` |

## Work breakdown

1. **The `cp plan-state` helper** (no gates, only validation and atomic writes):
   - **`init <rel> --kind poc|mvp|release --context greenfield|brownfield`** creates the state, refuses an existing release ID unless `--resume`, and returns the documents required for the kind (from `requiredSet`).
   - **`accept <rel> <doc>`**:
     - runs `validateDoc`, and refuses on errors;
     - sets the frontmatter `status: accepted`, `accepted_revision` and `version` (+1 when it changed since the last acceptance) and adds a `history` entry;
     - records the hash in the state.
   - **`question` / `answer`** form the planning ledger (`questions.json` with the same shape as the v1 ledger schema, scoped to planning).
   - **`freeze <rel>`**:
     - requires `cp docs check --release <rel>` to be clean, an accepted backlog draft, and no open blocking question;
     - publishes each draft ticket with `createTicket`. It records `TRACKER_WRITE_INTENDED` and `…_COMPLETED` per ticket with its `clientId`, and on a re-run skips the tickets already published;
     - calls `ensureRelease` and `ensureEpic` first;
     - sets `stage: frozen`;
     - makes the local commit `cp: freeze <rel> planning package` (V2-D5).
2. **`cp-product`, the orchestrator.**
   - **Start.** Parse the request into the release ID, kind and context, and propose defaults (for example `mvp`/`mvp`, and greenfield when no source code exists). Confirm with one question. Run `cp plan-state init`.
   - **Loop.** Read the state, then invoke the next document skill for the stage. After it writes, summarize the document in at most ten lines: key decisions plus open TODOs. Ask "Accept?" with AskUserQuestion (Accept / Change: say what). On accept, run `plan-state accept`. On a change, re-invoke the skill with the feedback.
   - **Later release.** For each reusable document, ask "unchanged or revise?".
   - **Backlog step.** `cp-backlog` writes the draft list. The orchestrator shows it grouped by epic, one line per ticket, and asks for acceptance. Edits go round again.
   - **Freeze.** Show what will be published (count per epic, tracker kind, the release name) and ask for confirmation, then `plan-state freeze`. Report the refs.
   - **Offer the next step:** "Groom epic E-1 now?"
   - **Resume.** "Continue planning <rel>" re-enters at the stored stage.
3. **Document skills.** Each one:
   - writes one document from its template (S02);
   - follows `interview.md` for gaps and asks only questions whose answer changes the document;
   - runs `validateDoc` before handing back;
   - never accepts its own output.

   Specifics:
   - **`cp-vision`** keeps the PRD short. When the user gives feature-level detail, it routes the detail to the release capabilities (it tells the user where the detail went).
   - **`cp-release`** writes the epics:
     - each epic has an outcome, its capabilities, `depends_on` and an order;
     - each epic is a vertical, demonstrable increment (technique from cp-roadmap);
     - the release success criteria are measurable;
     - out of scope is explicit.
   - **`cp-nfr`** offers a catalog by product type and asks for targets.
   - **`cp-architecture`** writes the component view, the data entities, integrations and cross-cutting concerns. Each decision with real alternatives gets an ADR (status `accepted` on document acceptance).
   - **`cp-backlog`** splits each epic into vertical-slice tickets with:
     - a title, an outcome and a rough scope;
     - dependencies;
     - `light_candidate` where obvious.

     It writes `context/planning/<rel>/backlog-draft.md` (one `## E-n` per epic, one `### <clientId> · <title>` per ticket). AC are optional here.
4. **Brownfield (R-6).**
   - `cp-product` with context `brownfield` runs `cp-tech-stack-selector --reverse`, then `cp-architecture --reverse`, then `cp-nfr --reverse`, then `cp-vision --from-docs`.
   - Each reverse step cites its evidence (paths, tickets read through the adapter) and turns its gaps into questions.
   - Planning of the release then continues as normal.
5. **The planning flow test.** Use fake skill outputs (fixture documents) to drive `plan-state` through init → accept × N → backlog → freeze with the `fake` tracker. Include a crash in the middle of publishing.

## Acceptance criteria

- **S04-AC-1** `plan-state init` returns the required documents per kind (§2.2), and `freeze` refuses while any required document isn't accepted or has changed since acceptance.
- **S04-AC-2** `accept` refuses a document with validator errors and records version, history and hash otherwise. A later edit shows "changed since accepted" in `plan-state show`.
- **S04-AC-3** A freeze interrupted after k of n tickets, when re-run, publishes only the remaining n−k (verified with the fake tracker's write log). It ends with exactly one commit.
- **S04-AC-4** Each new skill's `SKILL.md` passes the S01 skill-text lint. It uses `runner.md` and `interview.md`, and it states its boundaries: what it writes, and that it never accepts.
- **S04-AC-5** `cp-vision` boundary: the skill text routes feature detail to the release document, and the planning flow fixture with a "detailed" vision input ends with a PRD that passes S02 validation (no forbidden headings).
- **S04-AC-6** Brownfield: the reverse mode skills require an evidence citation per inferred statement (enforced by their scripts' self-check on the output: each list item in "Current state" sections ends with `(evidence: …)`).
- **S04-AC-7** Each skill folder has `test/` with at least a frontmatter and boundary test, following the existing skill test pattern.
- **S04-AC-8** AS-v2-1 (greenfield MVP) and AS-v2-2 (brownfield) pass as runner-level flow tests with fixture documents.

## Tests

- `harness/test/plan-state.test.mjs`
- `harness/test/planning-flow.test.mjs`
- `skills/cp-*/test/*.test.mjs` for the new skills

## Out of scope

- Grooming (S05). The freeze only offers it.
- The real trackers (S07). Use `files` and `fake`.
- UI (S10).

## Handoff to next stages

- S05 grooms the tickets that the freeze published.
- S11 migration reuses `plan-state accept` and `freeze` for migrated documents.

## Agent brief

> Work stage S04 of the harness v2 rebuild on branch `v2`. Follow `docs/v2/stages/S04-product-planning.md`. Build `cp plan-state`, the shared interview reference, and the skills `cp-product`, `cp-vision`, `cp-release`, `cp-nfr`, `cp-architecture` and `cp-backlog`, and adapt `cp-tech-stack-selector`. Planning has no runner gates, but every write goes through `cp plan-state` or `cp ticket`. Mine the v1 skills (cp-shape, cp-prd, cp-roadmap, cp-ticket) for technique, and don't copy their v1 contracts.

## Completion record

**Proof**

- S04-AC-1: pass. `plan-state.test.mjs`: "S04-AC-1: init returns the required documents per kind, and refuses an existing release unless --resume", "S04-AC-1: freeze refuses while a required document is draft, changed since accepted, or a blocking question is open", "a hand-written acceptance that plan-state never recorded does not pass the freeze".
- S04-AC-2: pass. `plan-state.test.mjs`: "S04-AC-2: accept refuses a document with validator errors and changes nothing", "S04-AC-2: accept records version, history and hash; an edit shows as changed since accepted; re-accept bumps the version".
- S04-AC-3: pass. `planning-flow.test.mjs`: "S04-AC-3: a freeze interrupted after k of n tickets publishes only the remaining n-k, and ends with exactly one commit" (crash point `plan-freeze-after-2`, fake tracker write log shows 4 `createTicket` calls with 4 distinct titles, one `CP-Freeze: mvp` commit); "a ticket written to the tracker whose answer was lost is found again by its client ID" (fake `partial` knob).
- S04-AC-4: pass. `test/skill-text.test.mjs` (lint over every `cp-*` SKILL.md, now including the six new skills) and each new skill's test ("it uses runner.md and interview.md, and both are the shared files", "boundaries: says what it writes, and that it never accepts").
- S04-AC-5: pass. `planning-flow.test.mjs`: "S04-AC-5: a detailed vision is refused as a PRD; the detail is carried to the release scope and the short PRD passes"; `skills/cp-vision/test/cp-vision.test.mjs`: "the skill routes feature detail to the release scope and tells the user where it went".
- S04-AC-6: pass. `skills/*/scripts/evidence-check.mjs` (identical in `cp-vision`, `cp-nfr`, `cp-architecture`, `cp-tech-stack-selector`); `skills/<each>/test/evidence-check.test.mjs` (5 tests: passes with path/ticket evidence, fails without it, prose, missing paths, escapes by `..`, absolute paths and symlinks, no section).
- S04-AC-7: pass. Each of `cp-product`, `cp-vision`, `cp-release`, `cp-nfr`, `cp-architecture`, `cp-backlog` has `test/<name>.test.mjs` (frontmatter, shared references, boundaries, skill-specific checks). `cp-tech-stack-selector/test/planning-mode.test.mjs` covers the changed skill.
- S04-AC-8: pass. `planning-flow.test.mjs`: "AS-v2-1: plan an MVP end to end (greenfield, fake tracker)…" and "AS-v2-2: brownfield reverse documents cite evidence, are accepted, and release planning continues to the freeze"; plus "a later release reuses the accepted documents…".

**Deviations**

- `harness/bin/cp.mjs` is outside the Deliverables table but had to change to register `cp plan-state` (the same small edit S02 and S03 made); the boolean flags `blocking`, `withdraw` and `resume` were added to its flag table.
- In `cp-tech-stack-selector` the Deliverables row names only `SKILL.md`. I also added files inside that skill's folder: `references/planning-mode.md`, `references/interview.md` (copy of the shared file), `scripts/evidence-check.mjs` (for `--reverse`, S04-AC-6) and `test/planning-mode.test.mjs`, `test/evidence-check.test.mjs`. The skill's v1 script and tests are untouched.
- The six new skills each carry copies of `references/runner.md` (required by the existing runner-ref test) and `references/interview.md` (identical to the shared files, checked by tests).

**Decisions (implementation choices)**

- V2-D12 (logged in requirements.md): the planning ledger and the backlog-draft ticket format. Both need a maintainer's look, but neither changes a contract text.
- `plan-state` commands: `show|init|set-stage|accept|question|answer|freeze <rel>`. `accept <rel> backlog` accepts the draft (state `backlog.drafted`/`accepted` as the sha256 of the file). `question` takes `--text --recommended --blocking --owner`; `answer` takes `PQ-n --text` or `--withdraw`. `init --resume` returns the existing state when kind and context match (`release-mismatch` otherwise).
- Reject codes: `release-invalid`, `release-exists`, `planning-not-started`, `doc-missing`, `doc-invalid`, `backlog-missing`, `backlog-invalid`, `docs-invalid`, `doc-not-accepted`, `backlog-not-accepted`, `questions-open`, `staged-changes`, `git-unavailable`, `use-freeze`, `already-frozen`, `question-unknown`, `question-closed`, `release-mismatch`.
- Acceptance: the first acceptance keeps the document's version (adding a history entry only when none exists for it); an acceptance after an earlier one that changed the text bumps `version` by 1 and appends a history entry (`change` from `--note`, default "Revised"; `by_change: planning:<rel>`). The recorded revision is `docRevisionOfText` computed after version and history are written. Accepting the architecture also accepts every ADR with `adr_status: proposed` (status, `adr_status`, `## Status` body, revision).
- Freeze guard: the freeze requires `cp docs check --release` clean with no `notAccepted`, a state entry matching the current revision for the release document and for every required document (a `kind: release` planning may reuse prd/nfr/stack/architecture accepted in an earlier planning without a state entry), an accepted and unchanged backlog draft, and no open blocking question. It publishes in epic order, dependencies first, tickets get `meta.client_id` = the draft ticket ID, `dependencies` = the real keys of already published blockers, `doc_refs` = `releases/<rel>.md#e-n`, and the sections `outcome` and `scope` (the other four empty). The commit uses pathspecs (the accepted documents, all ADRs, `context/planning/<rel>`, and in files mode `context/backlog/<rel>` plus `context/backlog/.clients.json`), `--allow-empty`, trailer `CP-Freeze: <rel>`, and refuses when one of those paths is already staged. A re-run on a `frozen` state only adopts or makes the missing commit. Crash points for tests: `plan-freeze-after-<k>` and `plan-freeze-before-commit`.
- Planning events (`context/planning/<rel>/events.jsonl`) are free-form lines `{type, at, release, …}` (`PLANNING_STARTED`, `DOC_ACCEPTED`, `TRACKER_WRITE_INTENDED/COMPLETED`, …). They are not validated by `event.schema.json`, which requires `changeId`.
- Skills never run commands for the user. The skill-text lint requires `cp attempt` before `cp advance`; planning skills satisfy it by saying they call neither (planning has no run). The document skills hand back after validating with `cp docs check` and never accept.
- Feature detail that `cp-vision` sets aside travels through the ledger as a non-blocking question starting with "Carry to the release scope:"; `cp-release` takes it into capabilities and resolves it.
- Reverse mode adds a `## Current State` section after the required sections (allowed by the validators); the stack in reverse mode omits `prd_revision` and `release_revision` because the PRD isn't accepted yet.
- `cp-tech-stack-selector` keeps its v1 run mode (change ID, `context/foundation/tech-stack.md`, handoff) unchanged; planning mode (no change ID) is documented in `SKILL.md` and `references/planning-mode.md` and writes `context/tech/stack.md` straight from the template, pinned through `prd_revision` and `release_revision`.

**Notes for later stages**

- S05: grooming starts from the published draft tickets: `outcome` and `scope` are filled, `exclusions`, `acceptanceCriteria`, `technicalNotes` and `openQuestions` are empty; `meta.light_candidate` and `doc_refs` (`releases/<rel>.md#e-n`) are set. The planning `state.json` holds `published[]` (clientId → ref) and a frozen release.
- S06/S07: the v1 selector script still writes `context/foundation/tech-stack.md` in run mode; S06 should drop run mode or point the script at `context/tech/stack.md`. S07 should reuse the planning `TRACKER_WRITE_INTENDED/COMPLETED` events written by `freeze`, and give `FakeTracker`/real adapters `createTicketResult` (the fake is already idempotent by `client_id`).
- S10: the planning question ledger (`questions.json`: `{schemaVersion: 1, release, questions[]}`, ids `PQ-n`, fields as in the v1 ledger) has no schema file yet (S00 note). Add `planning-questions.schema.json` if the UI reads it.
- S11 migration can reuse `plan-state accept` for migrated documents (it needs an initialised planning state for the release) and `freeze` for the migrated backlog.
- The skill folders each install their own `references/interview.md`; `setup.mjs` only adds `runner.md`, so the copies in the skill folders are what installs.
