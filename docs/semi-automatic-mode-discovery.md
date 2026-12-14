# Semi-automatic mode discovery and rollout plan

**Status** · Agreed first-version scope

**Updated** · 2026-12-02 against `94923f3`

**Baseline** · [Shared contracts](contracts-v1.md), [conversational workflow](conversational-workflow-plan.md), and the [current stage map](../skills/cp-run/references/stage-map.md)

## Target workflow

One orchestrator proposes the next unblocked ticket. The user selects it, answers unresolved planning questions, and approves the required artifacts and first publication. Subagents draft requirements and plans, implement, review, and perform applicable UI QA. The orchestrator owns runner commands and relays human decisions. Once the runner marks the PR ready, the orchestrator shares the link and proposes the next eligible ticket. The user retains PR approval and merge. Independent tickets can proceed while earlier PRs await approval.

The runner opens a draft PR after local verification. CI, implementation review, and QA then collect evidence on the published candidate. `cp ready` also requires CI on the final head after its context commit. Use readiness as the handoff point to the user. Moving draft creation after implementation review would require changing the existing publication and evidence gates. [Implementation gates I6–I9](contracts-v1.md#5--artifact-and-guard-matrix)

## Findings after the friction reduction

| Finding | Effect on semi-automatic mode |
| --- | --- |
| The light route handles bounded tweaks, internal renames, UI changes, and test changes with observable verification. It requires exact file paths and evidence mapped to every acceptance criterion. | Reuse the current eligibility checks. One `light-plan` decision approves the route, requirements, scope, and plan. The runner skips separate requirements approval and plan review on this route. Work that requires discovery, broader scope, architecture, research, or sequencing returns to the full workflow. |
| An invalid handoff gets two handoff-only repair passes against the original validation baseline. | Let workers use those passes. Surface the runner's blocker if both fail. |
| Local verification and CI share two repairs. Implementation review and QA each have two of their own. Human approval of a revised plan resets all three and clears overrides. | Route repair attempts through the runner. Park when a budget is exhausted or a revised plan needs approval. |
| The TDD runner can replay scoped test-only cleanup for the exact `node --test ${target}` profile command. | Use the existing replay gate where supported. Other targeted commands still require fresh red evidence after test edits. |
| The first push still requires explicit permission. `plan` and `light-plan` approval each bind the artifacts shown to the user. | Present publication as a distinct authorization in the final planning exchange. Record artifact approval through `cp decide` and ask explicitly about the first push to the named branch, base, and repository. |
| Full-route plan review still calls for a verification subagent. Implementation review still calls for three parallel lenses. | A light plan avoids the first nesting issue. Every ticket still needs a working implementation review path. |

Sources: [light route and repair contracts](contracts-v1.md#62-light-route), [TDD evidence](../skills/cp-tdd/references/red-green-evidence.md), [decision implementation](../harness/lib/commands/decision.mjs), [first-push boundary](../skills/cp-run/SKILL.md), [plan review](../skills/cp-plan-review/SKILL.md), and [implementation review](../skills/cp-impl-review/SKILL.md).

## Agreed first version

1. **Add an opt-in queue skill.** Reuse the current stage map and the runner's `status`, `decision`, and `resume` outputs. Run one ticket through its active stages at a time. Start each worker in a fresh context with the run ID, attempt, worktree, and declared inputs. Gate its handoff before advancing. When a planning worker cannot prompt, have it save its blocking questions and return a `needs-input` handoff. The orchestrator relays the human's reply using the current decision key and starts a fresh worker to continue. Keep ordinary single-ticket `cp-run` behavior intact.
2. **Use repository decisions during planning.** Cite the frozen or provisional requirements, relevant ADRs, repository instructions, and settled ledger answers when they already resolve a choice. Put the resulting constraints, file scope, and verification in the plan so workers can execute them during implementation. Ask the user about genuine gaps. D-9 still governs blocking ledger answers and approvals. Defer any proposal to resolve execution-time ledger questions from pinned documentation until usage shows how often those questions park work. [Authority and ownership](contracts-v1.md#1--actors-and-ownership) · [D-9](contracts-v1.md#11--decisions)
3. **Delegate review lenses directly.** The orchestrator starts the existing review attempt and launches independent, read-only subagents for full-route plan verification and for the three implementation review lenses. A fresh review worker verifies and synthesizes their findings, then writes the existing report and handoff. The runner gates the result.
4. **Select candidates from the roadmap or an ordered list.** For roadmap mode, propose planned slices whose `blocks` dependencies are done and that have no active run. For list mode, accept ordered ticket or spec entries with explicit dependency evidence. Reconcile earlier ready runs with `cp close`. An open PR leaves the ticket pending, and a PR closed without merging leaves its dependents blocked. For a merged PR, confirm the runner actually updated its roadmap slice when applicable because roadmap sync is best-effort. Refresh the configured local base by fast-forward before entry. If local changes, including the roadmap edit from `cp close`, prevent that, surface the Git state and pause the affected entry. [Close behavior](../harness/lib/commands/pr.mjs) · Roadmap sync (`../harness/lib/commands/sequencing.mjs`, removed in v2) · Entry base selection (`../harness/lib/commands/discovery.mjs`, removed in v2)
5. **Authorize publication during planning and park execution blockers.** Ask about the first push and draft PR in the final planning exchange, for the shown target. If a resumed conversation cannot establish that authorization, leave the run at publication and surface it at a planning boundary. After approval, follow the runner through implementation, repair, local verification, draft publication, CI, review, QA, and readiness. Park on an execution-time human decision or operator blocker, including manual QA, out-of-scope edits, exhausted budgets, a return to planning, unavailable QA environments, or CI still pending beyond the queue's wait limit. Keep the existing run state, report the exact blocker and resume action, and propose another eligible ticket. Call out manual QA during planning so the user knows which tickets will need a later handoff.
6. **Validate locally.** Run the existing suite with `npm test` and use local fixtures to cover both ticket sources, light and full planning, orchestrator-delegated review lenses, and an independent ticket proceeding while an earlier PR is open. Use the fake remote adapter to simulate draft publication, final-head CI, and a prerequisite merge that unblocks a dependent ticket. Exercise handoff repair, blocking review repair, and parking and resuming a run with its current decision key. Verify that missing publication authorization, stale decisions, missing QA evidence, and a disabled runner stop at the existing gates.

The first version can use the current stages, run schema, decision types, and publication gates. Persisting publication authorization across conversations would be a separate design if resuming across conversations requires it. The initial skill should require a confirmed authorization in the current conversation before it publishes.

## Queue behavior

- Flag known file overlap with an unmerged PR when proposing a ticket. Recheck after planning, when the allowed paths are available, and surface any overlap for the user's planning decision.
- Keep draft publication before implementation review and use `cp ready` as the user handoff.
- Report parked tickets when proposing the next eligible ticket. Resume each from its saved run when the blocker clears.
