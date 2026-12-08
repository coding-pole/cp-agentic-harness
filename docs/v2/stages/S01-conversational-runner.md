---
id: S01
title: Conversational runner surface
status: done
depends_on: [S00]
requirements: [R-17, R-18, R-16]
size: L
---

# S01 · Conversational runner surface (`cp next`, `cp advance`, self-opening attempts)

## Goal

The agent drives the runner with three verbs, and stage skills work when invoked on their own. No skill text tells the agent to show a command to the user or to make the user run one. The S01 work goes on `cp-workflow@1` (current stages) first, so it can be tested against the existing suite. S06 then points it at v2 stages.

## Read first

- [architecture §7](../architecture.md#7--runner-surface-for-a-conversation), `docs/contracts-v2.md` §4 (action object), `harness/schemas/action.schema.json`
- `harness/bin/cp.mjs`
- `harness/lib/commands/steps.mjs` (`cmdStart`, `nextHint`, `cmdGateSkill`), `decision.mjs` (`pendingDecision`), `resume.mjs` (`cmdStatus`)
- `skills/cp-run/SKILL.md`, `skills/cp-run/references/stage-map.md`
- Two stage skills as examples: `skills/cp-plan/SKILL.md`, `skills/cp-implement/SKILL.md`

## Deliverables

| Action | Path |
| --- | --- |
| create | `harness/lib/commands/advance.mjs`: `cmdNext`, `cmdAdvance`, `cmdAttempt`, plus the `buildAction(ctx)` mapping from (stage, status, blocker, attempt, decision) to an action object |
| change | `harness/bin/cp.mjs`: the commands `next`, `advance`, `attempt`. A `say` (and `fix` on errors) in every `--json` result. |
| change | `harness/lib/commands/*.mjs`: add `say` strings at result sites. Keep them short and plain, with no command syntax. |
| change | `harness/lib/commands/decision.mjs`: a new decision kind `publish` (first-push authorization: repository, base, branch) |
| change | `harness/lib/commands/pr.mjs`: `cmdPublish` refuses the first push without a recorded `publish` approval matching the repository, base and branch (`publish-authorization-required`) |
| create | `skills/_shared/references/runner.md`: the runner calling convention and the conversation rules. `setup.mjs` copies `_shared/references/*` into each installed skill's `references/`. |
| change | `setup.mjs`, `harness/install.mjs` if needed: install the shared references |
| change | Every `skills/cp-*/SKILL.md` that runs commands: begin with `cp attempt`, end with `cp advance`, never tell the user a command. `cp-run`: the loop becomes `cp advance` → act on the action → repeat. |
| create | `harness/test/advance.test.mjs` |
| create | `test/skill-text.test.mjs`: a lint over all `SKILL.md` files (see Tests) |

## Work breakdown

1. **`buildAction(ctx)`.** Derive the action from existing state. Reuse `nextHint`, but return structure, not strings.
   - Kinds: `skill` (with `skill`, `step`, `stepArg`, `mode`, `fresh`), `decision` (from `pendingDecision`), `wait` (CI pending: `retryAfterSeconds: 60`), `operator` (blocked, not agent-clearable), `done`.
   - The `fresh` flag is true for `plan-review`, `impl-review` and `qa`.
2. **`cp next <id>`**: read-only. Returns the action.
3. **`cp attempt <id> <step> [P<N>|R<n>]`**: idempotent.
   - If an open attempt for the same step exists, return it.
   - If the stage allows the step (same checks as `cmdStart`), open it.
   - Otherwise return `reject` with `say`.
4. **`cp advance <id>`**: a loop with a hard cap of 20 iterations and a loop guard on an unchanged (stage, status, blocker).
   - Open attempt with a handoff: gate it.
   - Runner-owned next steps (`gate baseline` / `entry`, `checkpoint`, `verify`, `publish` when authorized, `ci` once, `ready`, `resume` reconciliation): run them.
   - Stop at `skill`, `decision`, `wait`, `operator` or `done`.
   - Collect `did[]` as plain-language lines.
5. **The `publish` decision.** Expose it when the stage is `publishing` and `run.pr.number` is null with no matching approval. `cp decide … --response approve` records `approvals/<seq>-publish.json`.
6. **Shared `runner.md`.** It covers:
   - the alias;
   - `--json` and parsing the last line;
   - the action loop;
   - how to present `say`;
   - the rules: "never show a command, a flag, a JSON or a file path of runner state to the user; never ask the user to run anything except the operator actions the runner marks as `operator` with `userMustAct: true`".
7. **Skill rewrite.** In every `SKILL.md`, replace instructions like "run `cp start`…" or "the operator runs…" with the attempt/advance pattern. Remove the README-style command walkthroughs from the skills.
8. **`cp-run`.** Its §4 loop becomes `advance → switch(action.kind)`. Keep §5 (decisions) and §8 (feedback) logic, expressed through `cp decide` and `cp revise`. The "ask before first push" rule becomes the `publish` decision.

## Acceptance criteria

- **S01-AC-1** `cp next <id> --json` returns a valid action (per `action.schema.json`) for every stage and status reachable in the existing test suite. A table-driven test covers each `stage-map.md` row.
- **S01-AC-2** `cp attempt` is idempotent. Calling it twice opens one attempt, and calling it for a step the stage doesn't allow rejects without changing state.
- **S01-AC-3** `cp advance` runs runner-owned steps until a skill, decision, wait, operator or done action. In the flow test, a full happy path from approved plan to `ready-for-human-approval` needs only `advance`, skill runs and `decide`. No `start`, `gate`, `verify`, `publish`, `ci` or `ready` is called directly.
- **S01-AC-4** The first push is impossible without a recorded `publish` approval that matches the repository, base and branch. Later pushes need none.
- **S01-AC-5** Every `--json` result carries a non-empty `say`, and every error carries `say` and `fix`. Neither contains `cp `, `--` or `node ` (test-enforced).
- **S01-AC-6** The skill-text lint passes. No `SKILL.md` tells the agent to show or hand a command to the user, and every command-running skill uses `cp attempt` and `cp advance`.
- **S01-AC-7** A stage skill invoked standalone (simulated: `cp attempt`, write the handoff, `cp advance`) reaches the same state as through `cp-run`.
- **S01-AC-8** The existing suite passes. v1 commands still work unchanged for tests and maintainers.

## Tests

- **`harness/test/advance.test.mjs`:** the action per stage, attempt idempotence, the advance loop guard, the publish decision.
- **`flow.test.mjs`:** a variant driven only by `advance`, `decide` and fake skill handoffs.
- **`test/skill-text.test.mjs`:** the lint. It fails when a `SKILL.md` contains phrases matching `/(run|type|execute|paste)[^.\n]{0,40}`cp /i` aimed at the user, or "the operator runs". Each skill must also reference `references/runner.md`.

## Out of scope

- The v2 stages (S06).
- Setup and upgrade (S09).
- Planning helpers (S03, S04).

## Handoff to next stages

S04–S06 build every new skill on `runner.md` and `cp attempt` / `cp advance`. S06 adds the v2 stages to `buildAction`.

## Agent brief

> Work stage S01 of the harness v2 rebuild on branch `v2`. Follow `docs/v2/README.md` and `docs/v2/stages/S01-conversational-runner.md`. Add `cp next`, `cp advance` and `cp attempt`, the `publish` decision and `say` messages. Rewrite the skills to the attempt/advance pattern with the shared `runner.md`. Keep every v1 behaviour and test green.

## Completion record

**Commits.** None made by the agent. The orchestrator commits.

**Proof per acceptance criterion.**

| AC | Proof |
| --- | --- |
| S01-AC-1 | `harness/test/advance.test.mjs`: `S01-AC-1: cp next returns a valid action for every stage-map row` (table-driven over the stage-map rows, each action validated with `validate("action", …)`), `the action names the skill, step, mode and fresh flag`, `cp next changes nothing`. |
| S01-AC-2 | `S01-AC-2: cp attempt is idempotent and rejects a step the stage does not allow without changing state` and `a rejected attempt at the right stage but wrong step leaves the run untouched`. |
| S01-AC-3 | `S01-AC-3: from an approved plan to ready-for-human-approval with only advance, skill runs and decide` (the test records every `cp` verb it calls and asserts the set is `advance`, `attempt`, `decide`). Also `advance runs the entry gate and stops at the plan skill`, `advance returns the same stop point again`, `advance loop guard`, `a handoff the runner rejected goes back to the skill`. |
| S01-AC-4 | `S01-AC-4: the first push needs a recorded publish approval for this repository, base and branch` (a record with another repository, base, branch or a rejection does not authorize; a later push needs none), `declining the first push blocks the run…`, `advance stops at the publish decision and never pushes by itself`. Code: `publishTarget` / `publishApproved` in `pr.mjs`, the `publish` decision in `decision.mjs`. |
| S01-AC-5 | `S01-AC-5: every JSON result carries a plain say, and every error a fix` and `operators and waits carry their object, and the user-facing text hides command syntax` (neither contains `cp `, `--` or `node `). `decorate()` in `advance.mjs` adds `say` (and `fix` on errors) to every `--json` result in `cp.mjs`. |
| S01-AC-6 | `test/skill-text.test.mjs`: per skill, references `references/runner.md`, no instruction to run, type, execute or paste a `cp` command aimed at the user, no "operator runs", no shown command block. Every skill except cp-new, cp-queue and cp-run contains `cp attempt` before `cp advance`. cp-run's loop is checked for the five action kinds. |
| S01-AC-7 | `S01-AC-7: a skill invoked on its own (attempt, handoff, advance) reaches the same state as through the action loop`. |
| S01-AC-8 | Full `npm test` (see the summary line in the report). The v1 commands are untouched; `S01-AC-8: the v1 commands still work next to the new ones`. |

**Deviations from the stage file.**
- `userMustAct: true` (stage work item 6) is not a field of `action.schema.json`. In `runner.md` every `operator` action is one the user must act on, and `operator.offer` names a skill the agent may offer.
- A flow variant driven only by `advance`, `decide` and fake handoffs is in `harness/test/advance.test.mjs`, not `flow.test.mjs` (the stage's Deliverables table lists only `advance.test.mjs`).
- Existing tests changed so the suite keeps passing, in four places that call `cp publish` directly (`harness/test/helpers.mjs`, and the `cp` helpers of `cp-implement`, `cp-impl-review` and `cp-qa` tests): the helper records the `publish` approval first, as the conversation would. `cpRaw` skips it. `skills/cp-run/test/cp-run.test.mjs` asserted the old `node .cp/harness/bin/cp.mjs decide` block, and now asserts the inline `cp decide <id> --key <key> --response` form.
- `skills/cp-*/references/runner.md` are relative symlinks to `skills/_shared/references/runner.md`. `setup.mjs` copies the shared references into each installed skill (real files, and they are part of the skill's content hash). `--link` installs keep whole-directory symlinks, so the symlinked file resolves through the link. `skills/_shared/test/runner-ref.test.mjs` exists only because `npm run test:skills` loops over `skills/*/`, and `_shared` needs a `test/` folder to pass. `harness/install.mjs` needed no change.

**Decisions taken.**
- V2-D9 (logged): the first push is the `publish` decision, recorded as `approvals/<seq>-publish.json` with repository, base and branch. A refusal blocks the run with `publish-declined`.
- V2-D10 (logged, **confirmed by the maintainer**): `cp-new` calls `cp new` itself, because the user's request to start the change authorizes it and the skill may no longer show a command. This is the one state-changing call a stage skill makes besides `cp attempt` and `cp advance`. It changes the "skills never change run state" wording of Shared Contracts §1 for `cp-new` only.

**Fix round.**
- F1: `publish` is now an approval subject, and `approval.schema.json` accepts optional `repository`, `base` and `branch`. `recordPublish` writes through schema validation. Test: `S01-AC-4: the first push needs a recorded publish approval…` validates the record with `validate("approval", …)`. There is no draft v2 approval schema in `harness/schemas`, so nothing else changed. `docs/contracts-v2.md` §4.10 describes the record.
- F2: the three `SKILL.md-E` sed backups were deleted. No other `*-E` files exist.
- F3: the `runner-step` wait code is documented in `skills/_shared/references/runner.md` (the action loop says call `advance` now, never stop) and in contracts-v2 §4.10. The action schema accepts any non-empty wait code.
- The maintainer keeps the mapping where every `operator` action is one the user must act on, so no `userMustAct` field is added.

**Smaller implementation choices.**
- `cp next` and `cp advance` print the action object itself as the one JSON line (exit 0). Other results keep their shape plus `say` and `fix`.
- `advance` runs at most 20 runner-owned steps and stops with an `operator` action when a step leaves (stage, status, blocker) unchanged. CI is collected once per head per call, then `wait` with `retryAfterSeconds: 60`.
- The QA environment is brought up and stopped inside `cp advance`, so cp-run no longer calls `cp qa-env`.
- A rejected handoff gate returns the same `skill` action again with the reasons in `say`, not a loop.
- Skill files: a "Runner" section sits before "Boundaries" in each stage skill. The "Operator runs next" report lines became a "Next" line. Prose telling a person to run a command was reworded to user-neutral text (an answer, an approval or a manual check "in the conversation").
- `skills/cp-run/references/stage-map.md` keeps the `cp start` / `cp gate` rows as a map of what each stage means. Its header says `cp advance` does that work.

**Notes for later stages.**
- S06 adds the v2 stages to `buildAction` (`advance.mjs`) and to `STAGE_TEXT` and `FIX` for their `say` and `fix`.
- S04 to S06 skills should copy the "Runner" section wording of the S01 skills and keep the lint passing (`test/skill-text.test.mjs` lints every `skills/cp-*/SKILL.md`; add a new skill name to `NO_ATTEMPT` only if it never opens an attempt).
- The lint allows a negated "never run `cp x`" and forbids the other `run|type|execute|paste … \`cp ` phrasings. Use "call" for the agent's own calls.
- Any test that calls `cp publish` for a run without a PR needs the `publish` approval first (use `cp` from `helpers.mjs`, not `cpRaw`).

