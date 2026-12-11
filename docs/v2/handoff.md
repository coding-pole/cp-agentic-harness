# Orchestrator handoff (2026-12-11)

For the next orchestrator session. Run `docs/v2/orchestrator-prompt.md` as usual: §1 reading, then the resume rule. **The repository wins over this note.** Use **model: sonnet** for every implementer, reviewer, fixer and pilot subagent.

## Where things stand

- **Done and committed on `v2`:** S00–S10, S11 phase A (`ec82632`) and the pre-pilot migrator fixes (`5880fa1`). Decisions V2-D22 to V2-D26 are confirmed. Follow-ups S08-F1 to S11-F1 are in `progress.md`.
- **S11 is `in-progress`.** It was split with the maintainer into three phases:
  - **Phase A (build):** done.
  - **Phase B (pilots, S11-AC-3):** under way.
  - **Phase C (final check, clean clone, tag):** not started.
- **Nothing is pushed** from the harness repository. `v2` doesn't exist on the remote. Never push, tag or merge without the maintainer's explicit yes.

## Uncommitted work: commit this first

**The pilot slot-leak fix.** A merged run's mirror, `context/changes/<id>/run.json`, lands on `main` at stage `pr-checks`/active and stayed there after `cp close`. Each merged ticket therefore leaked an active-run slot. The pilot hit this live: #8 and #9 were refused with `parallel-limit`, naming the closed #6 and #7.

- **The fix:** `isClosedRun` in `harness/lib/commands/intake.mjs`. A run counts as closed when either:
  1. an archive `<git-common-dir>/cp/closed/<id>-<ms>/` exists with the same ticket ref and PR number; or
  2. the mirror is tracked while the primary checkout is on its base branch, and the run's worktree and its local `cp/<id>` branch are both gone.
- **Where it is used:** `assertEligible`, `ticket-active`, `cp next`, the UI `activeRuns`, and the QA-port `holderLive` in `pr.mjs`.
- **Files:** `intake.mjs`, `advance.mjs`, `pr.mjs`, `harness/ui/data/index.mjs`, `harness/ui/data/test/data.test.mjs`, the new `harness/test/closed-runs.test.mjs`, and the S11 Completion record ("Pilot fixes").
- **Status:**
  - The review passed, and its non-blocking findings F1–F4 were all addressed afterwards. That includes 7 negative cases proving that a live run is never classed as closed.
  - The full suite before the last hardening edits: 935 tests, 933 pass, 2 skipped, 0 fail.
  - Targeted tests after the edits: 32/32.
  - A harness-only rerun on the final code (`npm run test:harness`) passed: 600/600, 0 fail. **Still rerun the full `npm test` once before committing**, because the skills, setup and UI suites haven't run on the final code.
- **Also uncommitted (new):** this file and `docs/v2/pilot-logs/P-v2-1-log.md`, the pilot agent's running log copied from `/private/tmp`. Commit them with the fix.
- **Commit message:** `v2: S11 pilot fix: closed runs no longer count as active`. Add a `progress.md` note under S11-F1 or a new S11-F2.

## Pilot P-v2-1: greenfield, GitHub Issues

**Repository and setup**

- The pilot repository is the local clone `/Users/polszacki/Developer/CodingPole/cp-harness-scratch` of `coding-pole/cp-harness-scratch`. The maintainer approved GitHub writes there for this pilot.
- Local git identity in that repository: `coding-pole` / `coding-pole@users.noreply.github.com`.
- The product is a habit tracker CLI: plain JavaScript (ESM), Node 20+, no dependencies, `node:test`.
- Profile: `full_check` = `npm test`, `max_active_runs: 2`, tracker GitHub, with the status labels `cp:draft`, `cp:ready`, `cp:in-progress`, `cp:in-review`, and done = closed issue.

**Done**

- Setup. The setup command is the only command the user typed.
- Planning, with each document accepted by the maintainer: vision, release `mvp` (E-1 track/check in, E-2 today and streaks, E-3 manage), NFR-1..5, stack, architecture and ADR-0001, and a backlog of 8 tickets.
- The freeze published issues #3–#5 (epics) and #6–#13 (tickets).
- E-1 was groomed in one batch, and #6–#9 are ready.
- #6 (scaffold) was delivered as PR #14 and merged. Its first run was abandoned because of the profile re-pin gap and restarted as `ticket-6-scaffold-r2`.
- #7 (add a habit) was delivered as PR #15 and merged.
- Both merges and two plain pushes of `main` were done by the agent, each on the maintainer's explicit yes for that specific PR or push.
- Issues #6 and #7 are closed.
- The `main` of the pilot repository is at `2db4927` and in sync with origin. It has an uncommitted `context/planning/mvp/events.jsonl`, and the abandoned run folder is untracked, kept as evidence.

**Next steps**

1. Upgrade the pilot repository to the fixed harness the way a user would ("upgrade the harness", through `cp-setup` and `cp upgrade --from /Users/polszacki/Developer/CodingPole/AgenticHarness`). This also exercises the upgrade path. Note that the version stays `0.6.0`, so check how `cp upgrade` treats the same version: either it reinstalls, or it needs an explicit choice. Record the outcome.
2. Start **#8 (list habits)** and **#9 (check in)** as two parallel runs. Confirm that `parallel-limit` no longer refuses them.
3. Deliver both to PR readiness. Each needs:
   - the maintainer's plan approval;
   - a publish decision (the maintainer may pre-approve the exact text: repository, base `main`, branch `cp/<id>`);
   - a fresh explicit yes per PR merge.
4. Do one ad-hoc bug (`cp ticket create --ad-hoc` through the skills) and one doc change.
5. Write the P-v2-1 report in `docs/v2/pilots.md`, from `docs/v2/pilot-logs/P-v2-1-log.md`: friction, the user-typed commands (so far only the setup command), cost, and defects with fixes.

**How the pilot was driven**

- One long-lived sonnet subagent played the user's agent inside the pilot repository, following the installed `SKILL.md` files. It stopped at every human decision with `STATUS: needs-human` and the exact question the user would see.
- The orchestrator relayed each question with AskUserQuestion, then sent the answer back with SendMessage.
- That subagent's context is large (about 280k tokens). Start a **fresh** pilot subagent with a brief that points at the log and the state above.
- Rules given to the pilot agent:
  - Never invent a user reply.
  - Never push, merge or force without a fresh yes.
  - Log every defect with its exact output.
  - Don't fix harness code.

## Defects found so far

Each must be fixed or recorded as a known limitation, because S11-AC-3 requires it. Details and exact outputs are in the pilot log.

1. **Fixed (uncommitted):** the slot leak.
2. The plan format docs (`references/plan-format.md` and the plan template) don't match the required sections in `cp-plan.mjs`, so the agent fails `cp-plan check` first. An Acceptance Mapping cell can't hold "P1, P2". The rule that a plan row must carry a command isn't documented.
3. Greenfield: the profile requires `full_check` before code exists (the workaround was a failing placeholder, then `node --test`). The first ticket can't be delivered while the check is a placeholder, and nothing says when to replace it.
4. Greenfield: an empty remote has no base branch, and the publish decision doesn't mention it. The agent pushed `main` first, on the maintainer's yes.
5. A profile change made mid-run, even one the user approved, can't be re-pinned (`profile-drift`), so the run must be abandoned. `cp close` refuses with `attempt-open` until a blocked handoff is written. `cp new --ticket` then returns the closed run, and a new `--id` is needed.
6. The `cp close` `next` hint says pull first, but the pull fails on untracked run files. Closing first, then pulling, works.
7. `cp-setup`'s commit step doesn't handle a missing git identity. `gh auth status` prints a masked token prefix, although the skill says no secret is printed.
8. `cp-groom` doesn't document the JSON input format of `cp ticket update --from`.
9. `cp-tech-stack-selector` planning mode points at run-mode commands. Planning asks for each document's acceptance separately, and there is no batched accept. `cp-release` and `cp-product` ask the same epic and accept question twice.
10. Planning state (`context/planning/mvp/events.jsonl`) is left uncommitted on `main` after the freeze and readiness commits.
11. Minor:
    - The PR body names the check commit, not the head.
    - "No CI" passes silently.
    - The `operatorRunsNext` command string appears in handoff output.
    - The plan-review subagent didn't use the Explore subagents the skill asks for.
    - AC-4's "one-line" error is two lines in practice.

## Pilot P-v2-2: brownfield migration, Linear

Not started. It uses the V03 pilot repository (the maintainer gives its path at the checkpoint) and the scratch Linear team RUN (`runready`). The maintainer runs `linear auth login` themselves. The steps:

1. Finish or close the v1 runs.
2. Upgrade.
3. Migrate.
4. Groom.
5. Take one run to PR readiness.
6. Verify the status sync in Linear.

Ask before any push or write.

## Then phase C and the release

1. Fix the pilot defects in the harness, or record them as known limitations, each change with a review. Fill in `docs/v2/pilots.md`.
2. Run the full `npm test` on a clean clone (S11-AC-6), the skill-text lint on a pilot repository's installed skills, and `cp ui --sample`. Then set S11 to `status: done` and complete its Completion record.
3. With the maintainer's explicit yes only:
   - push `v2`;
   - open a PR to `main`;
   - tag `v0.6.0` (S11-AC-4: `package.json`, `VERSION.json` and the tag must match).

## Working notes

- The full `npm test` takes 15–20 minutes. Run it in the background, redirected to a file in the scratchpad, and sum the results with `grep -E '^ℹ (tests|pass|fail|cancelled|skipped) ' <log> | awk '{s[$2]+=$3} END{for(k in s) print k, s[k]}'`.
- Run `pkill -f "node --test"` before each run. Never pipe the suite into `head` or `tail`.
- Subagents must not `pkill` or run `npm test` while the orchestrator's run is going. Tell them to run targeted files only.
- The S07 leftovers (S07-F1) in Linear team RUN and in `cp-harness-scratch` stay. The scratch repository is now the P-v2-1 pilot repository.
