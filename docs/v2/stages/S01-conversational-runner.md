---
id: S01
title: Conversational runner surface
status: todo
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

_To be filled by the agent._
