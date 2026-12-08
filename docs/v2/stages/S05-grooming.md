---
id: S05
title: Grooming and ad-hoc ticket intake
status: todo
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

_To be filled by the agent._
