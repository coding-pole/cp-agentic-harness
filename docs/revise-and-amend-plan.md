# Late feedback on an open PR: implementation plan

**Status:** implemented on branch `revise-and-amend` (uncommitted, 2026-12-06; full suite 550/550); open questions decided 2026-12-04 · **Drafted:** 2026-12-04 · **Target:** runner and skills `0.3.0` (phases 0, 1, 4, 5) and `0.4.0` (phases 2, 3) · **Contract:** amends `cp-workflow@1` as decision D-10 (D-10 is unclaimed; checked against `semi-automatic-mode-discovery.md`).

Builds on [rule-loosening discovery](rule-loosening-discovery.md) and [contracts](contracts-v1.md). Driven by the PR #1 case: `/code-review` found four real bugs after `cp ready`, and the runner offered only "merge and open a new change" or "abandon".

## Goal

Any feedback on an open PR, whether from a human, `/code-review`, QA or CI, can be fixed **on the same PR, in the same run**, at any point until the merge. A fix that contradicts the approved plan gets a small amendment decision instead of the full replanning route. What gets merged is still exactly what was verified, reviewed and approved.

## What stays fixed

These are the invariants from the discovery doc. Every phase below has to keep them.

- CI is bound to the exact PR head. Review, QA and the local check are bound to the code tree hash. Nothing in this plan relaxes a binding. A revision only makes it cheap to produce fresh evidence.
- A human decides every change to approved requirements or an approved plan.
- Intent comes before action, and `cp resume` reconciles every external step (§8).
- The harness never merges.
- Prohibited and protected paths are hard blocks.

## What the code does today (verified 2026-12-04)

| Fact | Where |
| --- | --- |
| Repairs open only from `routeRepair`, which is called by a failed `cp verify`, failed CI, a blocking I8 review, or a QA fail. | `harness/lib/commands/common.mjs:183`, `pr.mjs:55,318,360,441,608` |
| At `ready-for-human-approval` the only accepted commands are `cp close` (after a merge) and `cp close --abandon`. `cp ready` sets `status: done`. | `pr.mjs:722,761` |
| A repair checkpoint goes straight to `verifying`. Publishing then fast-forwards the same branch and updates the same PR. The publish path can already carry a second round. | `steps.mjs:588-591`, `pr.mjs:146-212` |
| Readiness re-derives every piece of evidence from the current code tree, so stale reviews, QA and CI never count. | `pr.mjs:634-694` |
| Budgets are already split (`checkRepairs`, `reviewRepairs`, `qaRepairs`, max 2 each) and reset when a different plan revision is approved. Discovery item 1 has landed. | `state.mjs:209`, `steps.mjs:625` |
| **Every plan change invalidates every step checkpoint**, because `planSteps` accepts a checkpoint only when `cp.planHash === planRevisionHash(current plan)`. A one-line replan sends every `P<n>` back to "unfinished". | `common.mjs:155-163` |
| Contracts §6.1 already allows checkpoints of unchanged steps to survive a replan "if the operator re-approves". The runner doesn't implement it. | `docs/contracts-v1.md:333` |
| The skill docs still describe the old budgets: "review and QA share 1" and "the run's single review repair". | `skills/cp-implement/SKILL.md:126`, `skills/cp-impl-review/SKILL.md` §5, `references/review-lenses.md` |
| The `gh` adapter can `markReady` but cannot turn a PR back into a draft. | `harness/lib/adapter.mjs:65` |

The checkpoint finding matters most. It is why "plan changes need the full route" feels so expensive: a replan costs a new plan review, a plan approval **and** re-running every implementation step.

## Phases at a glance

| # | Phase | Ships in | Size | Depends on |
| --- | --- | --- | --- | --- |
| 0 | Fix stale budget text in skills; draft D-10 | 0.3.0 | XS | — |
| 1 | `cp revise`: feedback repairs on any open PR | 0.3.0 | L | 0 |
| 4 | Budgets count streaks of failures, not lifetime repairs | 0.3.0 | S | 1 |
| 5 | Counterexample pass in `cp-impl-review`, plus a `Fix route` field | 0.3.0 | M | — (pairs with 2) |
| 2 | Plan amendments approved in place; checkpoints carry forward (2c is independent and can ship in 0.3.0) | 0.4.0 | L | 1 (2c: none) |
| 3 | Show what a revision makes stale and what will re-run | 0.4.0 | S | 1 |

Phases 1 and 2 are the two friction points you hit. Phase 1 on its own unblocks PR #1 for bugs 1, 3, 4 and 5. Bug 2 needs phase 2, or, until phase 2 ships, the full replanning route. That route becomes much cheaper once phase 2c (checkpoint carry-forward) lands.

---

## Phase 0 · Groundwork

1. Correct the stale budget text:
   - `skills/cp-implement/SKILL.md:126` → "local check and CI share 2; review has 2; QA has 2".
   - `skills/cp-impl-review/SKILL.md` §5 "spend the run's single review repair" → "spend one of the run's review repairs".
   - `skills/cp-impl-review/references/review-lenses.md` severity note.
2. Draft **D-10** in `docs/contracts-v1.md` §11. It records that feedback on an open PR goes into the same run, that it opens repairs without spending budgets, and that plan amendments get an in-place approval. Point the §6 table, §6.1 and §10 at it. Each phase below names the contract lines it changes.
3. Add AS-26 to AS-33 (listed per phase) to §10.

**Done when:** `npm test` passes and the contract draft is reviewed.

---

## Phase 1 · `cp revise`: feedback on an open PR

### Behavior

- Open a revision: `cp revise <change-id> --reason "<one-line summary>" [--source human|code-review|ci|qa|other] [--items <file.json>]`
- Drop an item: `cp revise <change-id> --drop <FB-id>[,…] --reason "<why>"`

- `--items` is a JSON array of `{ title, detail, location? }`. `cp-run` converts a pasted review into this file. Without `--items`, the reason becomes the single item. The runner assigns the IDs `FB<r>.<k>`, where `r` is the revision number.
- `--by` names who started the revision. It is a human, or `agent` when the agent acts on findings from a review it ran itself (decided 2026-12-04). An agent-started revision records `initiatedBy: "agent"` and `source: "code-review"`, and the agent tells the user that it opened one. Approvals don't change: a revision is input, not a decision. Every plan or requirements change it leads to still needs a human amendment approval, and `--drop` always needs a human.
- `--drop` records a human decision **not** to act on an open item, such as one that was deferred and won't be amended. Dropped items appear in the PR body.

**Accepted when:**

| Run state | Result |
| --- | --- |
| `pr-checks`, any status except an unrelated `blocked` | Opens revision `r` |
| `pr-checks`, `blocked/budget-exhausted` | Opens revision `r` and clears the blocker. Fresh human direction counts as the override (D-3 wording changes). |
| `ready-for-human-approval`, PR open on the host | Withdraws readiness, then opens revision `r` |
| `ready-for-human-approval`, PR merged | Rejected with `pr-merged`. `next` says to start a follow-up change. |
| `ready-for-human-approval`, PR closed | Rejected with `pr-closed`. `next` says to reopen it on the host first. |
| `implementing` with a feedback repair whose attempt hasn't started | The items are appended to that revision, so it stays one `R` step. |
| Anything else, or an open attempt | Rejected with `out-of-order` or `attempt-open` |

**Effects, in intent-first order (§8):**

1. Write `feedback/rev-<r>.json` (new schema `feedback.schema.json`): `{ schemaVersion, changeId, revision, by, source, reason, items[{id,title,detail,location,status}], prNumber, prHead, codeTree, planHash, withdrewReadiness, at, relay? }`. Item `status` is one of `open | fixed | verified | persists | deferred | dropped`. Record the `FEEDBACK_RECORDED` event.
2. When the run is at `ready-for-human-approval`, begin a `pr` attempt with intent `withdraw readiness` (`PR_DRAFT_INTENDED`), call `ad.markDraft`, then update the PR body with a "Revision r in progress" line (`PR_MARKED_DRAFT`). Set `pr.finalSha = null` and record `INVALIDATED { what: ["readiness"] }`.
3. Open the repair: `run.repair = { kind: "feedback", n, step: "R<n>", mode: "fix-feedback", reason, evidence: ["feedback/rev-<r>.json"], revision: r }`. **No budget is consumed** (see phase 4 for what does happen to the counters). Move to `implementing/active`.
4. From there the existing route takes over: `cp start implement` → checkpoint → `cp verify` → `cp publish` (fast-forward, same PR) → `pr-checks` → `cp ci`, a fresh `cp-impl-review` re-review, QA where the tree changed for `ui-qa` ACs → `cp ready`, which marks the PR ready again.

### Runner changes

| File | Change |
| --- | --- |
| `harness/lib/commands/revise.mjs` (new) | `cmdRevise`, `withdrawReadiness`, `openFeedbackRepair`, `dropItems` |
| `harness/bin/cp.mjs` | `case "revise"` and its usage text |
| `harness/lib/adapter.mjs` | `markDraft` (`gh pr ready --undo`) on the gh adapter and the fake adapter; `viewPr` reports `isDraft` |
| `harness/lib/commands/resume.mjs` | Reconcile an unfinished `withdraw readiness` attempt: if the PR is already a draft, adopt; otherwise retry |
| `harness/lib/commands/common.mjs` | Let `routeRepair` take `kind: "feedback"` without touching the budget, or keep it out of `routeRepair` and add a sibling `openRepair` that both call |
| `harness/lib/commands/steps.mjs` | `checkpoint` reads the handoff's new `feedbackOutcomes` (below) and updates the item statuses; `nextHint` for `ready-for-human-approval` mentions `cp revise` |
| `harness/lib/commands/pr.mjs` | `readinessGaps`: an item that is `open`, `fixed` but not yet `verified`, `persists` or `deferred` is a gap. `prBody`: a "Revisions" section listing every item and its status. `cmdClose`: no change. |
| `harness/lib/commands/decision.mjs` | No new decision kind. Feedback is input, not an approval. A `deferred` item creates the amendment decision in phase 2. |
| Schemas | `run.schema.json`: repair `kind` gains `feedback`, `mode` gains `fix-feedback`, optional `revision`. `event.schema.json`: `FEEDBACK_RECORDED`, `PR_DRAFT_INTENDED`, `PR_MARKED_DRAFT`, `FEEDBACK_ITEMS_UPDATED`. `handoff.schema.json`: optional `feedbackOutcomes[{item, outcome: fixed\|deferred\|out-of-scope, cites?, detail}]`. New `feedback.schema.json`. |

### Skill changes

- **`cp-implement`** gets `fix-feedback` mode, in `SKILL.md` §5 and in `scripts/cp-implement.mjs` (`repairFacts` reads `feedback/rev-*.json` and prints the items). It fixes each open item, and only those. For each item it reports `fixed`, `deferred` or `out-of-scope` in `feedbackOutcomes`:
  - `deferred` means the fix contradicts an approved plan line or an AC. Quote it in `cites`.
  - `out-of-scope` means the fix needs paths outside the plan scope. The existing scope gate and scope-extension wait still apply to anything it touches.
  - If **every** item is deferred, the handoff completes with an empty diff. The runner skips the checkpoint commit and goes straight to the amendment wait from phase 2. Before phase 2 ships, this case returns the existing `needs-replan` blocker.
- **`cp-impl-review`**: `inspect` adds `review.feedback`, the items that are `fixed` and not yet verified. The report gets a `## Feedback Items` section with one row per item: `verified` (cite `path:line`), `persists` (it then becomes a WARNING finding carrying the `FB` ID), or `withdrawn` (only with a recorded human `--drop`). `check` enforces the accounting the same way it does for `mustAccountFor`. The I8 gate sets the item statuses from the accepted report.
- **`cp-run`**: in `SKILL.md` and the stage map, at `pr-checks` and `ready-for-human-approval`, the user may hand over review feedback at any time. Turn it into `--items`, confirm the list once, call `cp revise`, then continue as `next` says. The stage map also gains a `pr-checks` row: "any extra review (`/code-review`, a human) runs here; route its findings through `cp revise`".
- **`cp-queue`**: a ready ticket that gets feedback goes back into the queue at its current position. Don't start a new change for it.

### Tests

New file `harness/test/revise.test.mjs`, using the fixture and fake adapter in `helpers.mjs`:

- **AS-26 (the PR #1 sequence):** reach `ready-for-human-approval` → `cp revise` with three items → PR is a draft → R step fixes all three → verify → publish (same PR number, fast-forward, `createPr` called once) → CI on the new head → re-review accepts every item as `verified` → `cp ready` → PR ready again. Assert that the old review and CI records are still on disk and don't count toward readiness.
- **AS-27:** `cp revise` after the fake PR was merged → `pr-merged` and no state change. After it was closed → `pr-closed`.
- **AS-28:** an item `fixed` by the R step but `persists` in the re-review → the I8 review blocks and a normal review repair opens. Readiness waits while the item is open.
- **AS-29:** a crash after `PR_DRAFT_INTENDED` and before `PR_MARKED_DRAFT` (`crashPoint`) → `cp resume` adopts the draft state without calling `markDraft` twice.
- `cp revise` during `pr-checks` with `ci-pending` works. With an open attempt it is rejected and `run.json` keeps the same bytes.
- `cp revise` while `blocked/budget-exhausted` clears the block and records `by`.
- `--drop` on a deferred item removes the readiness gap. The PR body lists the item as dropped.
- Skill tests: `cp-implement` inspect prints the feedback items. `cp-impl-review` `check` rejects a report that omits a `fixed` item.

### Contract edits

- §6 table: add the row `pr-checks | ready-for-human-approval → feedback recorded → implementing (repair, fix-feedback), no budget`.
- §6.1: add a feedback item lifecycle paragraph.
- §4: the feedback record format.
- §5 I9: open feedback items are a readiness gap.
- §7.3: add the row "Feedback item verified | review of the code tree that fixed it | the tree changes before review".
- D-3 wording: human feedback clears `budget-exhausted`.

**Done when** AS-26 to AS-29 pass and a manual run of PR #1's sequence in a scratch repository reaches ready twice on one PR.

---

## Phase 4 · Budgets count streaks, not lifetime totals

Today a third independent finding competes with two unrelated earlier ones. Proposed rule: a budget limits **consecutive autonomous attempts at the same gate**.

- `budgets.<k>.used` becomes the current streak. It resets to 0 when the gate that charges it passes: `cp verify` exit 0 and green CI reset `checkRepairs`; an accepted I8 review with no blocking finding resets `reviewRepairs`; a QA pass resets `qaRepairs`. Each reset records `BUDGET_STREAK_RESET { counter, gate }`.
- Opening a human revision (`cp revise`) resets every streak, the same way plan approval already does (`BUDGET_RESET { reason: "revision" }`).
- Add a backstop: `repairTotal { used, max: 8 }` per approved plan revision, counting every autonomous repair. When it runs out, the run blocks with `budget-exhausted { counter: "repairTotal" }` and needs an override, so a pass/fail/pass/fail loop can't run forever.
- Files: `common.mjs` `routeRepair`; the pass sites in `pr.mjs` (`cmdVerify`, `routeCi`, `routeImplReview`, `routeQa`, `cmdQaManual`); `state.mjs` `newRepairBudgets`; `run.schema.json` (optional `repairTotal`, so old runs still validate); `steps.mjs` budget-override accepts `repairTotal`.
- Tests: AS-11 and AS-14 stay green unchanged, since they are consecutive streaks. New **AS-30**: review blocks → repair → review passes → a later QA fail and a later CI fail each still get a repair. New **AS-31**: the total cap blocks after 8 alternating repairs.

The open question from the discovery doc about per-repository budgets stays open. This phase keeps the numbers as runner constants.

---

## Phase 5 · A correctness pass in `cp-impl-review`

The PR #1 bugs got through because the three passes check conformance and hygiene, and the plan's own rationale primed the reviewer. Add a fourth pass that starts from the code alone.

- **Pass 4 · Counterexamples** (`references/review-lenses.md`, `SKILL.md` §3). Give the subagent the diff, the snapshot ACs and the worktree path, but **not** the plan rationale or the step handoff summaries. Ask it to derive concrete inputs at the edges and trace each through the code: threshold equality (`ratio == 1.5`), empty, single-item and all-zero inputs, division by zero and NaN, locale, calendar and timezone variants, and cold start (a user with little history). Each failure is reported as *input → actual → expected (cite the AC or the obvious intent)*. Only traced counterexamples count; "might be wrong" is not a finding.
- **Severity:** a traced wrong output for an input inside an AC's domain is CRITICAL (Spec Conformance). A crash or NaN reachable from real data is CRITICAL (Safety & Quality, reliability). Everything else is a WARNING or an OBSERVATION under the existing rules.
- **New finding field `- **Fix route**: code | amendment`** (`references/report-format.md`, the parser in `harness/lib/markdown.mjs` `parseReview`, the `check` script). `amendment` means the code follows the plan and the plan is wrong. That was bug 2: "days without a workout count as zero load".
- **Runner routing** (`pr.mjs` `routeImplReview`):
  - blocking findings that are all `code` → a review repair, as today;
  - any blocking `amendment` finding → the code findings still get a repair, and the amendment findings become `deferred` feedback items in an automatically opened revision, `source: impl-review`.
  - Before phase 2 ships, `amendment` findings block with `needs-replan` and a message that names them.
- **Queue mode:** the lens list gains `counterexamples`, and the receipt schema is unchanged.
- **Tests** (`skills/cp-impl-review/test`): the parser accepts and requires `Fix route` on blocking findings. `check` rejects a blocking finding without one. A fixture diff with a `>` vs `>=` threshold bug is not a runner test, since review quality is judged in pilots, not unit tests. **AS-32** (runner): a blocking `amendment` finding opens a revision with a deferred item instead of a code repair.

---

## Phase 2 · Plan amendments approved in place

### 2a · The amendment flow

Triggered by a `deferred` feedback item, or by an `amendment` review finding, while a run is in `implementing`, `pr-checks` or `ready-for-human-approval`.

1. The runner sets `run.amendment = { n, status: "drafting", items: [FB…], basePlan, baseRequirements }`, moves to `planning/active` and names `cp start <id> plan --amend`.
2. **`cp-plan` gets amend mode.** It edits `plan.md` and writes `amendments/A<n>.json` (D-6: JSON drives the gate) together with `amendments/A<n>.md` for the human. Each changed rule is recorded as *old rule (quoted, with its location) → new rule*, along with the affected ACs (before and after text), the affected phases, any new scope globs, and the new phases or Progress rows. If the change can't be expressed as an amendment, cp-plan reports `needs-replan` and the full route follows.
3. **I2 in amend mode** (`steps.mjs` `routePlan`) validates the plan as usual, plus eligibility. The amendment is refused, and falls back to the full replanning route, when it:
   - changes the PRD, the roadmap, the snapshot Outcome or Exclusions, or needs research;
   - removes or renumbers a phase that already has a checkpoint;
   - changes more than the declared rules and ACs. The gate diffs the old and new plan and compares the changed sections with the declaration.
4. **No fresh plan review by default.** The decision shows the exact diff. A profile option `amendments.review: none|fresh` (default `none`) sends it through `cp-plan-review` first for teams that want that.
5. **Decision:** `cp decision` exposes `kind: approval, subject: amendment`, with the old and new rule per item, the changed ACs and the plan diff. Its refs are the old plan hash, the new plan hash, the amendment JSON hash and, when ACs change, the new requirements hash. `cp approve <id> amendment` and `cp decide` record it. A rejection leaves the item `deferred`, and the human can `cp revise --drop` it or ask for another amendment.
6. **On approval:**
   - Set `pins.plan` to the new hash. `acceptPlanBudgets` resets the budgets, as already happens.
   - If ACs changed, freeze `handoff-r<k+1>/requirements.md` = the old snapshot plus the AC edits, with an `amended-by: A<n>` frontmatter line, and set `pins.requirements` to it. No retire is needed, because this is not a return to discovery: the worktree, branch and PR stay.
   - Carry the checkpoints forward (2c).
   - Open an R step (`fix-feedback`) for the amendment's items. New phases, if any, run as ordinary `P<n>` steps first.
   - Review and QA re-run because the snapshot hash and the code tree change. That is the existing binding.

### 2b · Answer the product question early

The amendment needs a product decision ("what does a new user see while history is short?"). `cp revise` and the phase 5 routing therefore add a **blocking ledger question** for each deferred item right away, owned by the human. `cp-run` asks it at once, while `cp-implement` fixes the other items. cp-plan amend mode then works from the recorded answer, and the amendment approval only confirms the written rule. This gives the "other fixes proceed while the decision is open" ordering without the runner tracking two parallel states.

### 2c · Carry checkpoints forward across plan revisions

This applies to amendments **and** to the existing full replan after `needs-replan`.

- On approval of a new plan revision (`plan`, `light-plan`, `amendment`), for each `P<n>` with a checkpoint under the previous plan hash whose phase still exists with the same ID, record `CHECKPOINT_CARRIED { step, fromPlan, toPlan, approval }` and add `{ planHash, approval }` to a `carried` list in `evidence/checkpoints/P<n>.json`.
- `planSteps` (`common.mjs:155`) accepts a checkpoint when `cp.planHash` **or** any `carried[].planHash` equals the current plan hash.
- A checkpoint carries only when the phase's **text is unchanged**: `evidence/checkpoints/P<n>.json` records `phaseHash` at checkpoint time (`phaseRevisionHash` in `markdown.mjs`: the phase's description and Progress block, with rows and SHAs normalized), and it must equal the hash in the newly approved plan. A changed phase, a new phase, and a legacy checkpoint without `phaseHash` are implemented again (`CHECKPOINT_CARRY_SKIPPED`, reason `P2 changed: re-implement`). `carryCheckpoints(ctx, from, approval, { alsoCarry: [ids] })` is the hook phase 2 uses for changed phases an amendment explicitly keeps.
- This matches what §6.1 already allows ("stay valid only if the new plan keeps their IDs and the operator re-approves"). The contract text only needs tightening.

### Files

`harness/lib/commands/amend.mjs` (new; amendment state and eligibility diff), `steps.mjs` (`routePlan` amend branch, `cmdApprove` `amendment` subject, carry-forward in `acceptPlanBudgets`'s callers), `common.mjs` (`planSteps`), `decision.mjs` (`amendment` kind), `discovery.mjs` (a freeze helper for `handoff-r<k+1>` without retire), schemas (`run.schema.json` `amendment`, `approval.schema.json` subject, `evidence-checkpoint.schema.json` `carried`, new `amendment.schema.json`, events `AMENDMENT_*` and `CHECKPOINT_CARRIED`), `skills/cp-plan` (amend mode, `references/plan-format.md` amendment section, script support), `skills/cp-run` stage map rows.

### Tests

- **AS-33 (bug 2 in full):** ready → a revision with one plan-compatible item and one deferred item → the ledger question is asked and answered → the R step fixes the first item → amend: cp-plan writes A1 with an AC-3 change → I2 accepts → decision → approve → `handoff-r1` frozen, P1 to P4 carried, R step for the deferred item → verify → publish to the same PR → re-review against the new snapshot → ready.
- An amendment that edits Exclusions, or removes a checkpointed phase → I2 refuses, and the run takes the full replan with `needs-replan`.
- A rejected amendment → the item stays `deferred` and readiness waits. A later `--drop` clears it.
- Carry-forward on a full replan: `needs-replan` → new plan keeps P1 and P2 and adds P3 → plan approval → only P3 is unfinished (today all three are).
- Resume: a crash after the amendment approval is recorded and before the freeze → `cp resume` adopts it by hash (as `reconcileFreeze` does).

### As built (2a and 2b)

The flow above is implemented in `harness/lib/commands/amend.mjs`. Where the build refines the plan:

- **Triggers.** The all-deferred feedback repair and the all-amendment impl-review open an amendment. So does a **partial** fixed/deferred repair, right after its checkpoint (`maybeStartAmendment` in `finalizeCheckpoint`), so the fixed items stay checkpointed while the amendment is drafted. The block-per-deferred-item question (2b) is asked in the same call. A run with no approved plan or snapshot pin keeps the old return-to-planning path.
- **Nothing is invalidated while drafting.** `pins.plan` stays on the approved plan; the pending hash is `pendingPlanHash`. `cp approve <id> plan` is refused while an amendment is open.
- **Files.** `amendments/A<n>.base-plan.md` (copy of the plan being amended), `.json` (schema `amendment.schema.json`), `.md`, and `.requirements.md` when ACs change.
- **Refusal vs. another draft.** Eligibility failures (Exclusions, PRD, research, a removed checkpointed phase, changes beyond the declaration) report `amendment-refused` and take the full replan route. A declaration that is merely wrong (an old rule not quoted from the plan) is `amendment-invalid`: the run returns for another draft.
- **Apply.** `applyAmendment` is intent-first with crash points (`amend-after-requirements`, `amend-after-freeze`, `amend-after-pins`); `cp resume` adopts an approval recorded but not applied (`reconcileAmendment`). Items move to `amended` with a `successor`; the R step is `fix-feedback` for the successors, after any new `P<n>` steps.
- **Lineage.** `planLineage` and `approvedScopeExtensions` (`common.mjs`) follow approved amendments so scope extensions and the plan history stay continuous.

**Known limitation.** After a refusal falls back to a full replan, the deferred items stay deferred gaps. The replan does not open an amendment for them automatically; readiness waits until a human drops them or an amendment is approved later.

---

## Phase 3 · Show what a revision costs

The data already exists in the bindings. This phase makes it visible so a revision doesn't feel like starting over.

- `cp status` gets a "Revision r" block: open items by status; **kept** (approvals, plan revision, carried checkpoints, the PR); **stale and will re-run** (local check: tree changes; CI: head moves; review: tree changes; QA: only listed if a `ui-qa` AC's mapped files changed, as an advisory, because readiness still requires it).
- `cp revise --dry-run` prints the same block before anything is recorded.
- The PR body "Revisions" section (phase 1) gets one line per revision linking its feedback record.
- Read-only workspace (`workspace/`): show feedback items on the run page. Optional, after the runner work.
- Files: `resume.mjs` (`cmdStatus`), `revise.mjs`, `pr.mjs` `prBody`.

Evidence reuse across a revision stays exactly as strict as today. Carrying QA forward when no UI file changed is a tempting next step, but it relaxes a binding, so it's out of scope here.

---

## Release and migration

- **0.3.0** (phases 0, 1, 4, 5) and **0.4.0** (phases 2, 3) are compatible features under `docs/versioning.md`: new commands, new enum values and new optional fields. Existing runs resume unchanged, and `cp-workflow@1` stays. D-10 records the new transition out of `ready-for-human-approval`.
- Bump `package.json` and `RUNNER_VERSION` together, and reinstall the skills with the runner. The `cp-implement` and `cp-impl-review` scripts should stop with `runner-too-old` when the vendored runner has no `revise` command, following the existing pattern in `cp-prd.mjs:90`.
- The runner doesn't pin its version per run, so a run already at `ready-for-human-approval` can use `cp revise` after the upgrade.

## For PR #1 specifically

1. Keep PR #1 open and don't close or abandon the run.
2. Ship 0.3.0, upgrade the product repository's harness, then `cp revise` with bugs 1, 3, 4 and the small items (5). Bug 2 goes in as an item too. `cp-implement` marks it `deferred`, the runner asks the cold-start question, and:
   - before 0.4.0: answer it, take the full replan (`needs-replan`). With 2c landed the replan costs a plan review and approval, not a re-implementation. Phase 2c is worth pulling into 0.3.0 for this reason; it's small and independent.
   - after 0.4.0: one amendment decision.
3. Add the lesson to the product repository's `context/foundation/lessons.md`: "run any additional review during `pr-checks`; route its findings through `cp revise`".

## Decisions (2026-12-04)

1. **Draft toggle:** `cp revise` turns a ready PR back into a draft (`markDraft`, reconciled on resume).
2. **Agent-started revisions:** allowed. The agent may open a revision on findings from a `/code-review` it ran itself, without asking first. The record says the agent started it, and the agent tells the user. Human-only steps don't change: amendment approvals, `--drop`, and the merge.
3. **Amendment review:** none by default. The approval shows the diff. `amendments.review: fresh` in the profile turns review on.
4. **Total repair cap:** 8 autonomous repairs per approved plan revision.
5. **Checkpoint carry-forward (2c):** only within planning (replan or amendment). It doesn't carry across a return to shaping or sequencing, which keeps retiring the worktree.
