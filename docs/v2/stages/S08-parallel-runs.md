---
id: S08
title: Parallel runs for independent tickets
status: done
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

**Commits:** none (the orchestrator commits).

**Proof**

- **S08-AC-1** `harness/test/parallel.test.mjs`, "S08-AC-1 and S08-AC-4: two independent runs go from intake to ready for approval at the same time": two runs (own worktrees and branches) go from `intake` to `ready-for-human-approval`; the pure runner commands (intake gates, verify, `next`) run in separate processes at the same time, the rest interleave. Every event of a run names that run and no state is corrupted. The run lock itself: `harness/test/lock.test.mjs` (four forked processes, 80 read-modify-write cycles, no lost update).
- **S08-AC-2** `parallel.test.mjs` "S08-AC-2: a dependent ticket is refused...": `dependency-active` (exit 13, no run folder created, `say` names the dependency) and `parallel-limit`; also the default limit of one.
- **S08-AC-3** `lock.test.mjs` "S08-AC-3: concurrent cp ticket ready calls never lose a readiness record": six forked `cp ticket ready` processes, six records.
- **S08-AC-4** `parallel.test.mjs`: with `qa.port_range` two environments get the first and second port, `${port}` is substituted in the start command, `ready_url` and `base_url` and both answer; `qa-env down` frees the reservation; no free port gives `qa-env-busy`; without a range the second gets `qa-env-busy` and no port is recorded.
- **S08-AC-5** `parallel.test.mjs` "S08-AC-5: a merged change to a pinned document...": a commit to `releases/mvp.md` on main (standing for run A's merged PR) sends run B's `cp ready` to a `docs-drifted` check repair; after the repair step, verify, publish, CI and a fresh review the run reaches `ready-for-human-approval` with the new pin. Also shown: re-taking the pins alone leaves `evidence-missing` until a fresh review is accepted.
- **S08-AC-6** `test/skill-text.test.mjs` (lint) passes for the new `skills/cp-queue/SKILL.md`; `skills/cp-queue/test/candidates.test.mjs` covers the dependency closure, the independent-set selection, the slot count and a real backlog through `cp ticket list`.

**Deviations from the stage file**

- `cp ticket ready` and plan-state freeze already took the project lock through `harness/lib/tracker/sync.mjs` (S03/S07). `lock.mjs` `withProjectLock(root, "backlog", fn)` delegates to that same lock, so there is one `backlog` lock; other names (`runs`, `qa-ports`) get their own lock file. `sync.mjs` is unchanged.
- The run lock is a file in `<git-common-dir>/cp/locks/run-<id>.lock`, not `run.lock` in the change folder (V2-D22).
- `docs-drifted` merges the base into the branch (V2-D22) instead of a rebase.
- `harness/schemas/evidence-qa-env.schema.json` gained an optional `port` (the stage file records the port in that file, which the closed schema refused).
- `harness/ui/data/test/copies.test.mjs` is deleted: its only subject, the byte-identity of the cp-queue skill's `roadmap-candidates.mjs` and the UI copy, no longer exists because the skill copy is deleted. The UI copy (`harness/ui/data/roadmap-candidates.mjs`) stays for S10.
- `docs/contracts-v2.md` §4.2 `docs-drifted` row rewritten (S00-F2): a fresh implementation review clears it, re-taking pins alone does not.
- The ordered-list mode and the external-evidence entries of the old `candidates.mjs` are gone with the roadmap mode: candidates now come only from the backlog.

**Decisions** (V2-D22, awaiting confirmation): see requirements.md. Smaller choices: a `docs-drifted` repair uses the `check` repair kind and its budget; lock waits time out after 30 s with a `wait` result (`locked`); the run lock is taken by every runner command of a run except `status`, `hash` and `decision` (read-only); `cp new` takes the project lock `runs` so the eligibility check and the run creation are one step; QA ports are reserved with an exclusive file under the project lock `qa-ports`, a reservation of a closed or vanished run is stale; the stop command may also name `${port}` (the run's last recorded port).

**S06-F3:** the three cp-queue exclusions are removed from `ac7.test.mjs`; `harness/lib/roadmap.mjs` and the UI data layer stay listed for S10.

**Notes for later stages**

- S10 shows active runs per ticket and eligibility: `skills/cp-queue/scripts/candidates.mjs` exports `evaluate` and `collectRuns`, and `harness/lib/commands/intake.mjs` exports `assertEligible` and `isActiveRun`.
- Plans embed the pinned document hashes in their frontmatter (`docs:`); after a `docs-drifted` re-pin the approved plan's embedded hashes are the old ones. Nothing re-validates them after approval except a later amendment, which would then see a mismatch.
- If the merge conflicts, the repair step must resolve it, but a skill may not commit and the checkpoint scope gate would classify the base's files against the plan scope. A conflicting merge in a repair is therefore likely to need a scope extension; a runner-owned conflict step may be worth adding.
- `cp-implement` and `cp-run` texts are unchanged (not in this stage's deliverables): `cp-implement` `fix-check` does not yet mention the `docs-drifted` reason, and `cp-run` does not mention `parallel-limit` and `dependency-active` for `cp new`.
- `harness/test/helpers.mjs` hard-codes the change ID `order-cancel`; `parallel.test.mjs` works around it by patching the handoffs' `changeId`.
