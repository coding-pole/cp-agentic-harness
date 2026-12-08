---
id: S08
title: Parallel runs for independent tickets
status: todo
depends_on: [S06]
requirements: [R-20]
size: M
---

# S08 · Parallel runs for independent tickets

## Goal

Several runs can be active at once, each in its own worktree and branch, as long as their tickets don't depend on each other. Document changes travel in each PR and merge normally. Shared resources (QA ports, runner files) don't collide. `cp-queue` can drive several runs at once while keeping every human decision in the main conversation.

## Read first

- [architecture §10](../architecture.md#10--parallel-runs), §9 (`parallel`, `qa.port_range`)
- `harness/lib/commands/intake.mjs` (S06), `harness/lib/commands/pr.mjs` (`cmdQaEnv`, the `qa-env-busy` logic), `harness/lib/state.mjs` (atomic writes), `harness/lib/git.mjs` (worktrees)
- `skills/cp-queue/SKILL.md`, `skills/cp-queue/scripts/candidates.mjs`, `roadmap-candidates.mjs`
- Search for the v1 one-change-per-roadmap rule left after S06: `grep -rn "roadmap" harness/lib`

## Deliverables

| Action | Path |
| --- | --- |
| change | `harness/lib/commands/intake.mjs`: eligibility. It refuses `dependency-active` when a blocking dependency is in an active run, and `parallel-limit` when the count of active runs (stage between `intake` and `pr-checks`) reaches `parallel.max_active_runs`. |
| create | `harness/lib/lock.mjs`: `withRunLock(runDir, fn)` and `withProjectLock(root, name, fn)`, built on exclusive lock files (`open wx`) with a stale-lock timeout and the PID and host recorded |
| change | Every state-changing command takes the run lock. `cp ticket ready`, `cp plan-state freeze`, `cp doc-change apply` and readiness writes take the project lock `backlog`. |
| change | `harness/lib/commands/pr.mjs`: QA env port allocation from `qa.port_range`, recorded in `evidence/qa-env-<sha7>.json`, with `${port}` substituted in `qa.start.command`, `ready_url` and `base_url`. Without `port_range`, it keeps the v1 single-environment behaviour. |
| change | `harness/lib/commands/pr.mjs` (`cmdReady`): the `docs-drifted` check. It fails when `pins.docs` don't match the base branch's current docs after the latest rebase; the fix is a repair step that rebases, re-pins and re-reviews. |
| change | `skills/cp-queue/SKILL.md`, `scripts/candidates.mjs`: candidates come from `cp ticket list --status ready` plus dependency closure. Parallel mode starts up to `max_active_runs` runs, delegating each to one subagent that runs `cp-run` stage work. Decisions bubble up to the orchestrator, which asks the user one at a time and names the ticket. Delete `roadmap-candidates.mjs`. |
| create | `harness/test/parallel.test.mjs`, `harness/test/lock.test.mjs` |

## Work breakdown

1. **Remove the v1 single-run rule.** Find any leftover single-active-run check from the roadmap era and replace it with the eligibility rules.
2. **Eligibility.** A ticket's dependencies come from its `dependencies` meta. A dependency counts as done when its tracker status is `done`, or, in files mode, when its run is `closed` with a merged PR.
3. **Locks.**
   - Prefer short critical sections. A lock older than `staleAfterSeconds` (default 600) with a dead PID on the same host is broken, and the break is recorded as an event.
   - Never hold a lock across a skill invocation, only inside runner commands.
4. **QA ports.** Allocate the lowest free port in the range, recorded per run, and free it at `qa-env down`.
5. **`docs-drifted`.**
   - At `cp ready`, compare `pins.docs` with the docs on the base branch. If the base changed a pinned document after the run pinned it, and the run's branch doesn't contain that change, open a repair. The repair rebases on the base (the agent resolves conflicts in `cp-implement` `fix-check` mode), then re-pins and re-reviews.
   - A doc change made by this run (§6.3) is compared against the run's own pins.
6. **`cp-queue` parallel mode.**
   - **Selection.** List the eligible ready tickets in priority order and propose a set of up to N with no dependencies between them. The user confirms with one question.
   - **Delegation.** Spawn one subagent per run.
   - **Coordination.** Keep a queue of pending decisions. Present them one at a time, naming the ticket, and relay with `cp decide`.
   - **Merges.** When a PR is merged, re-evaluate eligibility and offer the next ticket.
   - **First push.** Each run's `publish` decision stays separate. The user may approve "publish for all of these", which records one `publish` approval per run, each bound to its own branch.

## Acceptance criteria

- **S08-AC-1** Two independent ready tickets can both go from `intake` to `ready-for-human-approval` concurrently in the test. Interleaved runner commands of the two runs never corrupt state (AS-v2-8).
- **S08-AC-2** Starting a ticket whose blocking dependency is in an active run is refused with `dependency-active`, and its `say` names the dependency. Exceeding `max_active_runs` is refused with `parallel-limit`.
- **S08-AC-3** Two concurrent `cp ticket ready` calls never lose a readiness record. This is a lock test with forked processes.
- **S08-AC-4** With `qa.port_range`, two QA environments get distinct ports, and `${port}` is substituted. Without it, the second gets `qa-env-busy` as in v1.
- **S08-AC-5** When run A merges a change to `releases/mvp.md` that run B pinned, run B's `cp ready` opens a `docs-drifted` repair, and after the rebase repair B reaches readiness with the new pins.
- **S08-AC-6** The `cp-queue` skill text passes the lint. The candidate script builds on `cp ticket list`, and its tests cover dependency closure and the selection of an independent set.

## Tests

- **New:** `parallel.test.mjs`, `lock.test.mjs`
- **Updated:** `skills/cp-queue/test/candidates.test.mjs`, `queue-flow.test.mjs`

## Out of scope

- Distributed locks across machines. One machine is assumed.
- Automatic conflict resolution beyond what `cp-implement` does in a repair.

## Handoff to next stages

S10 shows active runs per ticket and their eligibility.

## Agent brief

> Work stage S08 of the harness v2 rebuild on branch `v2`. Follow `docs/v2/stages/S08-parallel-runs.md`. Allow concurrent runs for independent tickets, with dependency and limit checks, file locks, per-run QA ports and `docs-drifted` detection at readiness. Make `cp-queue` able to drive several runs with decisions surfaced one at a time.

## Completion record

_To be filled by the agent._
