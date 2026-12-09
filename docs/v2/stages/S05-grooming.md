---
id: S05
title: Grooming and ad-hoc ticket intake
status: done
depends_on: [S01, S03]
requirements: [R-8, R-9, R-10, R-11, R-12]
size: M
---

# S05 · Grooming (`cp-groom`) and ad-hoc ticket intake

## Goal

Turn draft tickets into ready tickets in a conversation, for one ticket, a list, an epic or a whole release. The user confirms each ticket's readiness, and that confirmation is the requirements approval for delivery (R-10). Work from outside the backlog becomes a ticket first (R-11).

## Read first

- [architecture §5](../architecture.md#5--grooming), §2.3, §3.3; `docs/contracts-v2.md` (ticket v2, readiness, doc change)
- `harness/lib/ticket.mjs`, `readiness.mjs`, `commands/ticket.mjs` (S03); `skills/_shared/references/runner.md`, `interview.md`
- `skills/cp-ticket/SKILL.md` (v1): mine the gap analysis and AC writing

## Deliverables

| Action | Path |
| --- | --- |
| create | `skills/cp-groom/SKILL.md`, `references/definition-of-ready.md`, `references/ac-writing.md`, `references/doc-change.md`, `scripts/cp-groom.mjs` (local self-check wrapper around `cp ticket check`), `test/` |
| create | `harness/lib/commands/doc-change.mjs`: `cp doc-change propose|show|apply` for the project-level (non-run) case. It writes `context/planning/doc-changes/D<n>.md` and `.patch`, applies on approval, bumps the version and history, and commits with the readiness commit. |
| change | `harness/lib/commands/ticket.mjs`: `cp ticket ready` accepts several `--ref <ref> --hash <h>` pairs (batch confirmation), each validated on its own |
| create | `harness/test/groom.test.mjs` |

## Work breakdown

1. **`cp-groom` invocation forms:**
   - `cp-groom <ref>`
   - `cp-groom <ref> <ref> …`
   - `cp-groom epic <rel>/E-n`
   - `cp-groom release <rel>`
   - `cp-groom --new "<description>"` (ad hoc)
   - `cp-groom <ref> --in-run <change-id>` (called by delivery at `intake`, S06)
2. **Per ticket.**
   - **Read.** Read the ticket (`cp ticket show`), its epic in the release document, its `doc_refs`, and the code where scope needs grounding (read-only).
   - **Draft.** Complete the sections and write AC with verify kinds. Each AC is observable and testable, one behaviour per AC. Keep existing AC IDs and add new ones at the end.
   - **Questions.** A product gap becomes a question with a recommended answer (from `interview.md`). Questions about a whole batch are asked once, not per ticket.
   - **Level check.** When an answer changes something above the ticket (§2.3), propose a doc change: show the delta and ask for approval. Approval applies it through `cp doc-change apply`.
   - **Write back.** `cp ticket update --from <json>`, then `cp ticket check` until it is clean.
3. **Readiness confirmation.**
   - **Single ticket.** Show the outcome, scope (bullets), exclusions, the AC one line each with the verify kind, the dependencies, and a short revision. Ask "Ready?" (Ready / Change: what).
   - **Batch.** Show a compact table (ID, title, AC count, dependencies, light candidate). Accept a reply like "all", "1–4", or "all except MVP-005: …".
   - **Record.** `cp ticket ready` with the hashes shown. A `ready-stale` reply (the ticket changed meanwhile) shows the diff and asks again.
4. **Ad hoc (`--new`).**
   - Draft the ticket from the conversation, and choose the release and epic: ask, defaulting to the active release; unplanned work goes to `backlog.unplanned_release`.
   - Run `cp ticket create`, then the normal grooming and readiness.
   - Return the ref, so `cp-run` can start delivery.
5. **Light candidate.** Set `light_candidate: true` when the ticket is a bounded tweak, rename, UI copy change or test change with observable verification (the v1 light route criteria). It is only a hint, and delivery decides.

## Acceptance criteria

- **S05-AC-1** A batch grooming of n tickets in the flow test ends with n readiness records. Each one is bound to the hash shown, and none is written for a ticket that failed `cp ticket check`.
- **S05-AC-2** A batch confirmation with one stale hash records the others and refuses the stale one with its diff.
- **S05-AC-3** `cp doc-change apply` changes only the target section, bumps `version`, appends `history` with `by_change: groom:<ref>`, and refuses when the target document changed since the proposal (the patch base hash mismatches).
- **S05-AC-4** `cp-groom --new` produces a ticket in the default release with `epic` set or explicitly `none` (allowed only in the unplanned release). The ticket passes the check before readiness is asked.
- **S05-AC-5** The `cp-groom` `SKILL.md` passes the skill-text lint and states:
  - it never marks a ticket ready without the user's reply;
  - batch questions are asked once;
  - a change above ticket level goes through a doc-change proposal.
- **S05-AC-6** AS-v2-3 (batch grooming) and AS-v2-6 (an ad-hoc bug becomes a ready ticket) pass at runner level with the fake tracker.

## Tests

- `harness/test/groom.test.mjs`: batch ready, stale hash, doc-change apply and refusal
- `skills/cp-groom/test/`

## Out of scope

- In-run intake wiring (S06).
- The real trackers (S07).

## Handoff to next stages

- S06 calls `cp-groom <ref> --in-run <id>` at `intake` when the ticket isn't ready, and reuses `doc-change` semantics inside runs (with the worktree as the target).

## Agent brief

> Work stage S05 of the harness v2 rebuild on branch `v2`. Follow `docs/v2/stages/S05-grooming.md`. Build the `cp-groom` skill (single, batch, epic, release and ad hoc), batch readiness confirmation, and project-level doc changes. Readiness is the requirements approval: never record it without the user's reply bound to the hash shown.

## Completion record

**Proof**

- S05-AC-1: pass. `harness/test/groom.test.mjs`: "S05-AC-1: batch grooming of n tickets ends with n readiness records bound to the hashes shown; a failing ticket gets none" (3 ready + 1 failing check: 3 records, none for the failing one, each record's `contentHash` equals the hash shown).
- S05-AC-2: pass. `groom.test.mjs`: "S05-AC-2: a stale hash is refused with its diff, and the others are recorded".
- S05-AC-3: pass. `groom.test.mjs`: "S05-AC-3: apply changes only the target section, bumps version, appends history by groom:<ref>" and "S05-AC-3: apply refuses when the document changed since the proposal, and a tampered patch" (`doc-change-stale`, `patch-tampered`).
- S05-AC-4: pass. `groom.test.mjs`: "S05-AC-4: an ad-hoc ticket needs an epic, or an explicit none only in the unplanned release, and passes the check before readiness".
- S05-AC-5: pass. `skills/cp-groom/test/cp-groom.test.mjs` ("S05-AC-5: never ready without the user's reply, batch questions once, a change above ticket level goes through a doc-change proposal") and `test/skill-text.test.mjs` (lint now covers `cp-groom`).
- S05-AC-6: pass. `groom.test.mjs`: "AS-v2-3 and AS-v2-6: batch grooming and an ad-hoc bug become ready tickets with the fake tracker" (runner level, `CP_TRACKER=fake`).

**Deviations**

- `harness/bin/cp.mjs` changed beyond registering the command (accepted for registering `doc-change`): the options `ref` and `hash` may now repeat and collect into an array (all other options keep "last wins"), and `ad-hoc` is a boolean flag. Needed for the batch `cp ticket ready --ref … --hash …`.
- `harness/lib/commands/doc-change.mjs` carries its own small `appendHistory` (same shape as the one in `plan-state.mjs`, which is not exported) because `plan-state.mjs` is outside the Deliverables. It can be exported and shared later.
- The skill folder also carries `references/runner.md` and `references/interview.md` (copies of the shared files, checked by the test), as the S04 skills do.

**Decisions (implementation choices)**

- `cp doc-change propose --from <json>`: input `{ref, doc, release|adr, section, reason, level_justification, new_text}`. The target path is derived from `doc` (and `release` or `adr`), never taken from the input. `section` is a `##` or `###` heading, or an id (`E-2`, `NFR-3`) matching the start of a heading. The patch is a one-hunk unified diff of the whole file, written by the runner; `apply` reads it back, requires every context and removed line to match, and checks that the text before and after the section is byte-identical. `level` equals the `doc` kind. `change_id` is `groom-<ticket key>`; the ticket ref is kept on a `Ticket:` line in the body (the schema has no field), and `by_change` is `groom:<ref>`.
- `apply` needs `--relay conversation`. It refuses with `doc-change-stale` (document revision differs from `base_revision`), `patch-tampered`, `patch-mismatch`, `patch-outside-section`, `doc-invalid-after-change` (the change would add a validator error) and `doc-change-closed`. `apply` never re-stamps `accepted_revision`: an accepted document shows as changed-since-accepted and needs `cp plan-state accept` again before the next freeze (contracts-v2 §4.9, architecture §3.3). Apply is crash-safe: if the document already carries the change (patch new side present, history names `groom:<ref>`) while `D<n>` is still `proposed`, a retry only completes the status write. Nothing is committed by `apply`: the next `cp ticket ready` commit carries every approved doc change (target, `D<n>.md`, `.patch`).
- `cp ticket ready` batch: `--ref/--hash` pairs, each validated on its own, one readiness commit per ticket; the approved doc changes ride on the first ticket that passes. When any ticket is refused, the result is `reject` / `ready-partial` (exit 13) with `results[]` (per ticket: `pass`, or `reject` with `code`, `say`, and for a stale hash `diff`, `canonical` and the current `contentHash`); the others stay recorded. The single positional form is unchanged.
- Stale diff: the runner doesn't keep the text the user was shown, so the `diff` is against the last readiness snapshot when there is one; otherwise `diff` is null and `canonical` holds the current text for the skill to show.
- `cp ticket create --ad-hoc` (or `adHoc: true` in the input) requires `epic`: an epic of the release, or `"none"`, and `"none"` is accepted only in the unplanned release (`backlog.unplanned_release`). A plain create keeps the S03 behaviour. In the ad-hoc case an `epic` the release document doesn't define is refused by the tracker (`epic-unknown`).

**Notes for later stages**

- S06: for `cp-groom <ref> --in-run <id>`, `cp-run` owns the attempt; the skill only grooms and returns. The in-run doc change (worktree target, `pins.docs`) is yours; reuse `doc-change.mjs` (`propose` and `apply` take the root, so call them against the worktree) and extend the target resolution if the run's documents live elsewhere.
- Files mode leaves an untracked `context/backlog/<rel>/.seq` counter after a create; it is not committed by the ready commit.
- `cp ticket ready` for a ticket in the fake or a real tracker commits only `context/readiness/*` (and approved doc changes), as in S03.


**Fix round (F1-F3)**: F1 apply no longer re-stamps `accepted_revision` (test "F1"); F2 idempotent retry after a crash between the document and status writes (test "F2"); F3 doc changes attach to the first passing ticket of a batch (test "F3"). V2-D13 and V2-D14 are confirmed by the maintainer.
