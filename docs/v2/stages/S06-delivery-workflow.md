---
id: S06
title: Delivery on cp-workflow@2
status: todo
depends_on: [S04, S05]
requirements: [R-1, R-8, R-10, R-11, R-12, R-13, R-16, R-17]
size: XL
---

# S06 · Delivery on `cp-workflow@2`: ticket intake, document changes, `cp-run` rewrite

## Goal

Every delivery run starts from a ticket. The run snapshots the ready ticket and skips re-approval when the ticket is unchanged. It grooms a ticket that isn't ready inside the run, and shows a diff when the ticket changed after it was marked ready. It handles document changes at the lowest level with a `doc-change` decision, and the change travels in the PR. Everything from `entry` onward keeps v1 rigor. The v1 discovery stages, the PRD and roadmap gates and their skills are removed.

## Read first

- [architecture §6](../architecture.md#6--delivery-on-cp-workflow2), §2.3, §14; `docs/contracts-v2.md` §5–§8 (the v2 transition table and guards), `run-v2.schema.json`
- `harness/lib/state.mjs` (workflow version, stages), `harness/lib/commands/discovery.mjs` (`cmdNew`, `gateBaseline`, `handoffGateAndFreeze`, `gateEntry`), `steps.mjs` (`cmdStart`, `cmdGateSkill`, `returnToDiscovery`, `requirementsRefs`, `cmdApprove`), `sequencing.mjs`, `light.mjs`, `decision.mjs`, `retire.mjs`, `amend.mjs` (requirements re-pin on an amendment)
- `harness/lib/commands/advance.mjs` (S01), `ticket.mjs` and `readiness.mjs` (S03), `docs.mjs` (S02), `doc-change.mjs` (S05)
- `skills/cp-run/SKILL.md`, `references/stage-map.md`, `skills/cp-plan/SKILL.md`, `skills/cp-plan-review/SKILL.md`, `skills/cp-implement/SKILL.md`, `skills/cp-impl-review/SKILL.md`
- Tests to rework: `harness/test/flow.test.mjs`, `light.test.mjs`, `prd.test.mjs`, `shape.test.mjs`, `roadmap.test.mjs`, `amend.test.mjs`, `revise.test.mjs`, `recovery.test.mjs`, `queue-flow.test.mjs`, `helpers.mjs`

## Deliverables

| Action | Path |
| --- | --- |
| create | `harness/lib/commands/intake.mjs`: `cmdNew` v2 (`cp new --ticket <ref> [--id <change-id>]`; the change ID defaults to a slug from the ticket key and title), `gateIntake`, the snapshot freeze, `pins.docs` |
| change | `harness/lib/state.mjs`: `WORKFLOW = "cp-workflow@2"`, the v2 stage list. A v1 `run.json` is refused with `workflow-unsupported` and the `say` text "finish it with harness 0.5.x or migrate after it closes". |
| change | `steps.mjs`, `decision.mjs`, `advance.mjs`: the v2 stages, the decisions `requirements` (ready-changed, with diff), `doc-change` and `publish` (S01). The return to "discovery" becomes a return to `intake`. |
| change | `light.mjs`: entry from `intake` (ticket `light_candidate` or `cp-run` screening). The PRD and baseline fallbacks are replaced by a return to the full route at `entry`. |
| create | `harness/lib/commands/run-doc-change.mjs`: an in-run doc change. The skill's handoff lists `docChanges[]` and the runner exposes the decision. Approval applies the patch in the worktree, bumps the version and history (`by_change: <change-id>`), updates `pins.docs`, and extends the scope for exactly those paths. |
| delete | `harness/lib/commands/sequencing.mjs`, the discovery and PRD parts of `discovery.mjs` (keep only what intake reuses, moved to `intake.mjs`), `harness/lib/roadmap.mjs` (keep the epic logic in `docs.mjs`) |
| delete | `skills/cp-new`, `skills/cp-shape`, `skills/cp-prd`, `skills/cp-roadmap`, `skills/cp-ticket` |
| delete or rework | the tests `prd.test.mjs`, `shape.test.mjs`, `roadmap.test.mjs`; rework `flow`, `light`, `amend`, `revise`, `recovery` and the helpers to ticket-based setup |
| change | `harness/templates/plan.md`, `skills/cp-plan/*`: the inputs per §6.2, the frontmatter `ticket`, `requirements_sha256` and `docs` pins (replacing `prd_revision` and `roadmap_revision`), and the plan citing the NFR IDs it addresses |
| change | `skills/cp-plan-review/*`, `skills/cp-impl-review/*`: check the NFR citations, flag a needed doc change as a finding with `Fix route: doc-change` |
| change | `skills/cp-implement/*`, `skills/cp-tdd/*`: may propose a doc change in the handoff (`docChanges[]`) and stop the step |
| rewrite | `skills/cp-run/SKILL.md`, `references/stage-map.md` (on `cp advance`, see below) |
| change | `harness/schemas/handoff.schema.json`, `plan-frontmatter.schema.json`, `requirements-handoff.schema.json`, `run.schema.json` to the v2 versions from S00 |

## Work breakdown

1. **State and version.** Switch to `cp-workflow@2` and refuse v1 runs. Update `run.schema.json`:
   - `source` becomes `{kind: "ticket", ref, contentHash}`;
   - `pins` is `{requirements, docs: {path: sha}, plan}`.
2. **`cp new --ticket <ref>`.**
   - Resolve the ticket through the tracker, and refuse when the ticket is `in-progress` in another open run (`ticket-active`).
   - Create the change folder (no `discovery/`) and set stage `intake`.
   - When the request has no ticket, `cp-run` routes to `cp-groom --new` first (the S05 flow) and calls `cp new --ticket` with the returned ref.
3. **`gateIntake`**, implementing the intake rows of architecture §6.1:
   - **No record or the check fails:** `waiting/grooming-required`. The action is a skill action for `cp-groom <ref> --in-run <id>` (attempt step `groom`). After the groom handoff, the readiness decision runs as a normal `requirements` decision, and approval writes the readiness record (the same code path as `cp ticket ready`).
   - **Changed since ready:** a `requirements` decision with `reapproval: true` and the diff.
   - **Dependency not done:** `waiting/dependency-unmet`.
   - **Pass:**
     - freeze `handoff/requirements.md` (canonical) and `handoff/docs/*`;
     - write `handoff.json`;
     - set `pins`;
     - set the tracker status to `in-progress` (S07 does the real sync; here call `tracker.setStatus` through the interface);
     - move to `entry`.
4. **Product gaps after intake.** `cp-plan` reports `product-gap`, and the run returns to `intake` with v1 "return to discovery" invalidation semantics (§6.1 retire rules unchanged). Re-grooming updates the ticket, and the new readiness approval re-freezes the snapshot as `handoff-r<k>/`.
5. **In-run doc changes (§6.3).**
   - **Handoff.** The handoff field `docChanges: [{target, section, patchPath, reason, level}]`.
   - **Gate.** Validate the target is a v2 document, the patch applies to the pinned revision, and the level is justified (non-empty). Then `waiting/doc-change-pending`.
   - **Decision.** The `doc-change` decision shows the old and new text and the reason.
   - **On approval:** apply in the worktree, record `approvals/<seq>-doc-change-D<n>.json`, update `pins.docs`, and add the path to the run's `scopeExtensions`. The next checkpoint commits it.
   - **On rejection:** the step re-runs with the rejection text.
   - **AC changes.** A doc change that changes AC goes through the existing amendment path (`amend.mjs`). Its approval also updates the ticket through the tracker and re-writes the readiness record.
6. **Light route.** `cp-run` screens at `intake`: the ticket's `light_candidate`, or the v1 screening criteria applied to the ticket. Then `run.lightRoute` is set. Plan approval binds the route (unchanged v1 §6.2), and rejecting the light plan continues on the full route from `planning` (no PRD stage any more).
7. **Rewrite `cp-run`.**
   - **Intake:**
     - a ticket ref: `cp new --ticket`;
     - no ticket: `cp-groom --new`;
     - "continue <id>": `cp advance`.
   - **Loop:** `cp advance`, then act on the action kind: invoke the skill (fresh context when `fresh`), present the decision, poll the wait, or explain the operator action.
   - **Decision kinds:** requirements (readiness or re-approval with diff), doc-change, publish, plan, light-plan, research, scope extension, budget override, manual QA, amendment.
   - **Feedback.** §8 feedback via `cp revise` is unchanged.
   - **Command syntax.** Nothing user-facing mentions a command.
8. **Plan and review skills.** Planning inputs follow §6.2: the snapshot, the release section for the ticket's epic, the NFRs, architecture, stack and ADRs. The plan cites `NFR-n`. Plan review checks that each NFR in the release scope with a relevant category is addressed or explicitly not applicable.
9. **Test rework.**
   - `helpers.mjs` gains `readyTicket(repo, {…})`, which creates a `files` ticket plus its readiness record.
   - `flow.test.mjs` runs the full happy path from a ready ticket.
   - The light, amend, revise and recovery tests start from a ready ticket.

## Acceptance criteria

- **S06-AC-1** From a ready, unchanged ticket, `cp new --ticket` plus `cp advance` reach `entry` with no human decision, and `handoff/requirements.md` equals the readiness snapshot (AS-v2-4).
- **S06-AC-2** Editing the ticket after ready produces a `requirements` decision with a diff. Approval writes a new readiness record and freezes, and rejection routes to grooming (AS-v2-5).
- **S06-AC-3** A ticket that isn't ready yields a `cp-groom --in-run` skill action, and after the groom handoff and the readiness decision the run reaches `entry`.
- **S06-AC-4** A `doc-change` proposed by `cp-plan` or `cp-implement` blocks until decided. Approval changes only the target section in the worktree, updates `pins.docs`, passes the scope gate at the next checkpoint, and the commit is on the PR branch (AS-v2-7). A rejection leaves the documents untouched.
- **S06-AC-5** Every v1 transition row from `entry` onward still holds. All the existing tests for checkpoints, verify, publish, CI, review, QA, revise, amendments, budgets and recovery pass, reworked only in setup.
- **S06-AC-6** A v1 `run.json` is refused with `workflow-unsupported` and a plain `say`. No v2 command changes it.
- **S06-AC-7** The deleted skills and modules are gone. `grep -r "foundation/prd.md\|roadmap.md\|cp-new\|cp-shape\|cp-prd\|cp-roadmap\|cp-ticket"` over `harness/`, `skills/` and `setup.mjs` finds only migration code (S11) and changelog text.
- **S06-AC-8** `cp-run` passes the skill-text lint, and its test suite (`skills/cp-run/test`) is updated to the action loop.
- **S06-AC-9** `npm test` passes.

## Tests

- **Rework:** `flow`, `light`, `amend`, `revise`, `recovery`, `budgets`, `decision`, `queue-flow`.
- **New:**
  - `harness/test/intake.test.mjs`: ready, not ready, changed since ready, dependency unmet, ticket active
  - `harness/test/doc-change-run.test.mjs`

## Out of scope

- The real tracker status sync and PR links (S07). Here they go through the interface with the `fake` adapter only.
- Parallel runs (S08).

## Handoff to next stages

- S07 hooks the status sync into intake, `cp ready`, `cp close` and `cp close --abandon`.
- S08 relaxes the concurrency rules.
- S10 reads the v2 `run.json`.

## Agent brief

> Work stage S06 of the harness v2 rebuild on branch `v2`. Follow `docs/v2/stages/S06-delivery-workflow.md`. Switch the runner to `cp-workflow@2`: ticket intake with readiness, in-run grooming and the changed-since-ready diff, and in-run doc changes. Remove the v1 discovery stages, skills and modules, and rewrite `cp-run` on the `cp advance` action loop. Keep every guarantee from `entry` onward exactly as in v1. Prove it by keeping those tests green.

## Completion record

_To be filled by the agent._
