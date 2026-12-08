---
id: S04
title: Product planning mode
status: todo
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

_To be filled by the agent._
