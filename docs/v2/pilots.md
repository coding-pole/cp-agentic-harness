# Pilots

Release `0.6.0` ships after both pilots reach pull request readiness (R-23, S11-AC-3). The pilots are run with the maintainer in a real conversation, on real repositories. This page is the record of both pilots and the final check.

**What counts as a user-typed command.** Anything the user typed in a terminal during the pilot, other than the answers given to the agent in the conversation. The target list holds only the setup command and credential logins. Anything else is a friction point and a defect or a known limitation.

## P-v2-1: greenfield, GitHub Issues

**Repository:** `coding-pole/cp-harness-scratch` (a new, small repository). **Tracker:** GitHub Issues.

**Scenario, in order:**

1. Set up the harness (one command, then "set up the harness").
2. Plan a PoC or an MVP: vision, release, requirements, tech, backlog, freeze.
3. Groom one epic in a batch.
4. Two parallel runs, each to PR readiness.
5. One ad-hoc bug.
6. One doc change.

| Field | Value |
| --- | --- |
| Date | 2026-12-11 to 2026-12-12. The log has no start date. The first dated entry is 2026-12-11 (Segments 19 and 21). The last is 2026-12-12, from the archive name of #18 in Segment 36 (epoch `1797086407136`). The rest of the log is not dated |
| Harness version and commit | Version `0.6.0` throughout (Segment 16, 19). The commit at setup is not recorded. Two upgrades were applied from the harness checkout with the fixed runner, both at `0.6.0`: first the closed-runs fix (`5366162`, committed in the pilot repository as `7923084`, Segments 19 and 20), then the upgrade-gate fix (`4bbfd71`, Segments 16 to 19). The log does not say which upgrade used which commit. The upgrade changed five runner and UI files and no skills |
| Agent and model | Claude Code orchestrator driving sonnet pilot subagents (per the orchestrator brief). The log itself does not name a model. It mentions a general-purpose review subagent (Segments 8, 35) |
| Release planned (ID and kind) | `mvp`, kind `mvp`, greenfield (Segment 3). Product: a habit tracker CLI. Three epics (#3, #4, #5) and eight draft tickets (#6 to #13) frozen (Segments 6, 7) |
| Tickets groomed / delivered | Groomed: E-1 in one batch (#6 to #9, Segment 7), plus the ad-hoc #18 (Segment 30). Delivered: #6, #7, #8, #9, #18 (five). #10 to #13 (E-2, E-3) stayed draft |
| Pull requests (links) | [#14](https://github.com/coding-pole/cp-harness-scratch/pull/14) (#6), [#15](https://github.com/coding-pole/cp-harness-scratch/pull/15) (#7), [#16](https://github.com/coding-pole/cp-harness-scratch/pull/16) (#9), [#17](https://github.com/coding-pole/cp-harness-scratch/pull/17) (#8), [#19](https://github.com/coding-pole/cp-harness-scratch/pull/19) (#18). All five reached PR readiness and were merged with merge commits (Segments 11, 12, 14, 15, 27, 29, 35, 36) |
| Status sync checked in GitHub (labels, comments, closed) | Partly. #6: label `cp:in-review`, five comments (started twice, abandoned, PR link, PR ready), then closed with labels cleared (Segments 11, 12). #7: `cp:in-review`, then closed (Segments 14, 15). #8, #9, #18: the runner synced the PR link, and `cp ticket show` reported `status: done` after close (Segments 22, 24, 27, 29, 36). Labels and comments on #8, #9, #18 are not recorded |
| Cost (model usage) | Not measured. The log records no token or cost figures. Segment 31 notes one provider usage limit during the pilot |

**Commands the user typed** (expected: the setup command and credential logins only):

| # | Command | Why it was needed |
| --- | --- | --- |
| 1 | `node /Users/polszacki/Developer/CodingPole/AgenticHarness/setup.mjs /Users/polszacki/Developer/CodingPole/cp-harness-scratch --agent claude` | The initial harness install in the new pilot repository, the one allowed setup command (Step 1). |

The log shows no other user-typed command. Segments 32 to 36 say so explicitly. The merges of #14 and #15 (`gh pr merge`) and the push of `main` (Segments 12, 13) are marked "user-authorized", and the log does not say who typed them. The agent's own push of `main` (Segment 11) is marked "not a user-typed command". No credential login is recorded. `gh` was already logged in (Segment 1).

**Friction points:**

- The empty repository gave onboarding nothing to detect, and `cp-setup` has no empty-repo guidance (Segment 1).
- `cp-vision` skipped its interview because the user had answered up front. The PRD says "Open Questions: None" while PQ-1 was open (Segment 3).
- `cp-release` asks to confirm the epic breakdown and `cp-product` asks for acceptance. It is the same question twice (Segment 4).
- Planning mode of `cp-tech-stack-selector` points at run-mode sections and "change id" ledger commands. There is no path to replace the placeholder `full_check` during planning (Segment 5).
- `cp-groom` does not say that `cp ticket update --from` takes JSON with section keys. The ad-hoc create hit the same problem with camelCase keys, and the doc references needed paths relative to `context/` (Segments 7, 30).
- The freeze left `context/planning/mvp/events.jsonl` modified and `context/changes/` untracked on `main`. They stayed dirty to the end (Segments 8, 36).
- The plan checker demanded sections the template and `plan-format.md` do not list. `plan-brief.md` has no template. "P1, P2" in one Acceptance Mapping cell fails, and a Progress row needs a command. This cost a failed check on nearly every plan (Segments 8, 10, 13, 20, 32).
- `operatorRunsNext` (an agent-only command) appears in the handoff output (Segment 8).
- A profile change approved mid-run could not be re-pinned. The run had to be abandoned and restarted with a new `--id` (Segment 9).
- The publish decision says nothing about a missing `main` on the remote. The agent pushed `main` first, on the user's yes (Segments 10, 11).
- `cp close` says "git pull" first, but the pull fails on untracked run files. Closing first works (Segment 12).
- After close and pull, the merged mirror stayed tracked on `main`, and `cp next` still listed the run as in progress. The slot limit then rejected #8 and #9 (Segments 12, 15).
- A merged PR left the second parallel PR in conflict on `src/cli.js`, with no supported base-sync path for code files. The pilot repaired it with `cp revise` and a hand-placed registration change (Segments 27, 28).
- The installed runner could not repair its own false upgrade blocker. The fix needed the fixed source CLI run from the pilot repository (Segments 16 to 19).
- The `cp-plan` skill could not be invoked through the Skill tool in a subagent session. The agent read the skill file and followed it by hand (Segment 32).
- `cp doc-change propose --from` needs `doc`, `section`, `reason`, `level_justification` and `new_text`. Nothing documents this, and the errors come one field at a time (Segment 33).
- The cp-implement script refuses to run from a worktree and must run from the primary checkout (Segment 33). It is expected behaviour and the message is clear.
- The implementation reviewer's handoff was refused for a missing `CI at review:` line that the skill does not mention (Segment 35).
- The PR body names the check commit (`45cdc17`), not the head (`8255c4b`). "No CI" is treated as passed with an empty list (Segments 11, 14, 22, 24).
- Review observation: the one-line error in AC-4 is two lines in practice (Segment 14).
- `VERSION.json` says `cp-workflow@1` while `state.mjs` says `cp-workflow@2` (Segment 19).

**Defects found:**

| # | Defect | Fix (commit) or known limitation |
| --- | --- | --- |
| 1 | Slot leak. A closed, merged run's mirror stayed tracked on `main`, so `cp next` and `parallel.max_active_runs` counted it as active, and `cp new` for #8 and #9 was rejected with `parallel-limit` (Segments 12, 14, 15) | `5366162` |
| 2 | The plan format docs and the installed template do not match the sections `cp-plan.mjs` requires, and `plan-brief.md` has no template. "P1, P2" in one Acceptance Mapping cell fails, and the rule that a Progress row needs a command is undocumented. Hit on #6, #7, #8, #9 and #18. Handoff defect 2 and D-32b are the same defect (Segments 8, 10, 13, 20, 32) | known limitation, [#1](https://github.com/coding-pole/cp-agentic-harness/issues/1) |
| 3 | Greenfield: the profile requires `full_check` before code exists. The workaround was a failing placeholder, then `node --test`, then `npm test`. Nothing says when to replace it (Segments 2, 5, 9, 12) | known limitation, [#3](https://github.com/coding-pole/cp-agentic-harness/issues/3) |
| 4 | Greenfield: an empty remote has no base branch, and the publish decision does not mention it. The agent pushed `main` on the user's yes (Segments 10, 11) | known limitation, [#3](https://github.com/coding-pole/cp-agentic-harness/issues/3) |
| 5 | A profile change made mid-run, even an approved one, cannot be re-pinned (`profile-drift`). `cp close` refuses with `attempt-open` until a blocked handoff is written, and `cp new --ticket` returns the closed run unless a new `--id` is given (Segment 9) | known limitation, [#4](https://github.com/coding-pole/cp-agentic-harness/issues/4) |
| 6 | The `cp close` `next` hint says pull first, but the pull fails on untracked run files. Closing first works (Segment 12) | known limitation, [#5](https://github.com/coding-pole/cp-agentic-harness/issues/5) |
| 7 | `cp-setup` does not handle a missing git identity, and `gh auth status` prints a masked token prefix although the skill says no secret is printed (Segments 1, 2) | known limitation, [#6](https://github.com/coding-pole/cp-agentic-harness/issues/6) |
| 8 | `cp-groom` does not document the JSON input format of `cp ticket update --from` (Segments 7, 30) | known limitation, [#7](https://github.com/coding-pole/cp-agentic-harness/issues/7) |
| 9 | Planning mode of `cp-tech-stack-selector` points at run-mode commands. Documents are accepted one at a time, and `cp-release` and `cp-product` ask the same epic and accept question twice (Segments 4, 5) | known limitation, [#8](https://github.com/coding-pole/cp-agentic-harness/issues/8) |
| 10 | Planning state (`context/planning/mvp/events.jsonl`) is left uncommitted on `main` after the freeze and readiness commits (Segments 8, 18, 36) | known limitation, [#9](https://github.com/coding-pole/cp-agentic-harness/issues/9) |
| 11a | The PR body names the check commit, not the head (Segment 11) | known limitation, [#10](https://github.com/coding-pole/cp-agentic-harness/issues/10) |
| 11b | "No CI" passes silently, with `requiredChecks: []` (Segments 11, 14, 22, 24) | known limitation, [#10](https://github.com/coding-pole/cp-agentic-harness/issues/10) |
| 11c | The `operatorRunsNext` command string appears in the handoff output (Segment 8) | known limitation, [#11](https://github.com/coding-pole/cp-agentic-harness/issues/11) |
| 11d | AC-4's "one-line" error is two lines in practice (Segment 14) | not a harness defect (the pilot product's own error text) |
| 11e | The plan-review subagent did not use the Explore subagents the skill asks for. The log does not record this | not a defect: not observed in the log, no fix |
| 12 | No supported base-sync for code-file merge conflicts. #8's PR #17 conflicted with merged #9 in `src/cli.js`. `cmdReady`'s runner-managed base merge covers only pinned documents, and `cp-implement` forbids Git writes (Segments 27, 28) | known limitation, [#2](https://github.com/coding-pole/cp-agentic-harness/issues/2) |
| 13 | Upgrade gate: the installed runner treated merged, archived run mirrors (`ticket-6-scaffold-r2`, `ticket-7-add-a-habit`) as open attempts and blocked the upgrade. It could not repair itself (Segments 16 to 19) | `4bbfd71` |
| 14 | `cp doc-change propose --from` input (`doc`, `section`, `reason`, `level_justification`, whole-section `new_text`) is not documented in any skill (Segment 33, D-33a) | known limitation, [#7](https://github.com/coding-pole/cp-agentic-harness/issues/7) |
| 15 | The cp-implement script refuses to run from the worktree (`not-primary`) (Segment 33, D-33b). The log calls it expected | not a fault per the log. No fix |
| 16 | The reviewer handoff needs a `CI at review:` line that the review skill does not state. Reported by the reviewer and not reproduced (Segment 35, D-35a) | known limitation, [#7](https://github.com/coding-pole/cp-agentic-harness/issues/7) |
| 17 | `VERSION.json` metadata says `cp-workflow@1`, while `harness/lib/state.mjs` declares `cp-workflow@2` (Segment 19) | fixed in release review, [#12](https://github.com/coding-pole/cp-agentic-harness/issues/12) |

Environment note (not a harness defect): subagents could not invoke the project skills through the Skill tool (`Unknown skill: cp-plan`), because the skills under `.claude/skills/` were not in the agent's skill list. The agent read the skill file instead (Segment 32, D-32a).

**Result:** PR readiness reached. Both parallel runs (#8 as PR #17, #9 as PR #16) reached PR readiness and were merged, together with the first two tickets (#6, #7), the ad-hoc bug #18 and the NFR-5 doc change D1. All five PRs closed through `cp close` and the pilot defects are listed above.

## P-v2-2: brownfield migration, Linear

**Repository:** the V03 pilot repository, which has `cp-workflow@1` artifacts. **Tracker:** the Linear scratch team `RUN`.

**Scenario, in order:**

1. Finish or close the open v1 runs.
2. Upgrade the harness.
3. Migrate (`cp-migrate`): plan, apply, accept each document, freeze.
4. Connect Linear and move the tickets.
5. Groom.
6. One run to PR readiness.
7. Verify the status sync in Linear.

| Field | Value |
| --- | --- |
| Date | 2026-12-12 to 2026-12-13 (from the orchestrator session; the log itself has no dated entries). Harness at `v2` `fe6ff2d`, version `0.6.0` |
| Upgraded from / to | `0.5.0` (`cp-workflow@1`) to `0.6.0` (Segments 1, 6). Done with the setup command `node .../AgenticHarness/setup.mjs .../runready-v03-pilot --agent claude --force`, run by the agent on the user's behalf and counted as the one allowed setup command. The in-conversation upgrade was not available, because the 0.5.0 install has no `cp-setup` (Segments 1, 5, 6). The harness commit and tag are not recorded (`VERSION.json` source tag is null) |
| v1 runs finished or closed before the migration | One open run, `foundation-baseline` (PR #1 already merged). No runner command could close it (Segments 1 to 4, 6, 7). It was closed only by an approved hand edit of `run.json` (`stage` set to `closed`, attempt `finishedAt` set). `status` was left `active` (Segment 8). Workaround, not a supported path |
| Migration plan summary (epics, draft tickets, done slices, notes needing an epic) | Plan: release `mvp`, 0 epics, 0 draft tickets, 2 non-functional requirements, 12 capability notes, all 12 still needing an epic. Done slices and a roadmap: none recorded (the plan had no roadmap) (Segment 8). The user approved 3 epics (E-1, E-2, E-3). The agent added them to the plan file by hand so that `migrate apply` would accept them (Segments 11 to 13). Apply wrote 7 document files and 0 draft tickets. The agent later drafted 3 tickets, frozen as MVP-001 to MVP-003 and moved to Linear as RUN-5 to RUN-7 (Segments 13, 17, 18) |
| Release ID and kind chosen | `mvp`, kind `mvp`, as the plan proposed (Segment 9). `plan-state init` used `--context greenfield` (Segment 13) |
| Documents accepted as migrated / revised | Accepted as migrated: `prd` (Segment 14). Agent-drafted, then accepted as is: `release` (8 TODOs filled), `nfr` (titles fixed, targets written), `stack` (Stack section filled, duplicate heading removed), `architecture` (all six sections written), `backlog` (3 tickets) (Segments 14 to 17). The user accepted release, nfr and architecture. The orchestrator accepted `stack` and `backlog` under the maintainer's delegation (Segment 17) |
| Pull request (link), at PR readiness | [#3](https://github.com/coding-pole/runready/pull/3) for RUN-5, open, ready for human review, not merged (Segment 22) |
| Status sync verified in Linear (states, comments, PR link) | RUN-5 checked with `linear issue view` (Segment 22). State: In Progress (in-review is mapped to In Progress, because team RUN has no In Review state). PR link: attachment `coding-pole/runready#3`. Comments: "Started: ...", "Draft pull request opened: ...", "PR ready for review: ...". Earlier state Todo after `ticket ready` (Segment 18). RUN-6 and RUN-7 stayed drafts in Backlog |
| Cost (model usage) | Not measured. The log records no token or cost figures |

**Commands the user typed** (expected: the setup command and credential logins only):

| # | Command | Why it was needed |
| --- | --- | --- |
| 1 | `node /Users/polszacki/Developer/CodingPole/AgenticHarness/setup.mjs /Users/polszacki/Developer/CodingPole/runready-v03-pilot --agent claude --force` | The upgrade from 0.5.0. It was run by the agent on the user's behalf, not typed by the user, and counted as the one allowed setup command (Segment 6). |

The log records no command typed by the user in a terminal (every segment says "Typed by human: none"). The maintainer was already logged into the Linear CLI before the pilot (log header). No credential login happened during the pilot.

**Friction points:**

- Docs offered no dry-run for `setup.mjs`, and for a 0.5.x repository the in-conversation upgrade does not exist (Segment 5).
- The docs say to finish v1 runs with 0.5.x first, but the setup replaced 0.5.x. The runner then gave no way out (Segments 6 to 8).
- The setup left the old v1 skills (`cp-new`, `cp-prd`, `cp-roadmap`, `cp-shape`, `cp-ticket`) installed beside the v2 ones (Segment 6).
- `cp-migrate` does not say how to create epics when the plan has none. The epic outcomes, the capability bullets (whole multi-requirement paragraphs with remarks inline) and most document sections came out as TODO or raw text (Segments 10, 13).
- `cp-groom` does not state the JSON shape for `cp ticket update --from` (Segment 18).
- `linear issue list` was removed in linear-cli 4.0 and the tracker reference does not say so (Segment 18).
- The tracker repeat step prints "0 ticket(s) created" for the archive run, which is expected on a repeat (Segment 18).
- Team RUN has no In Review state, so in-review maps to In Progress. The `status_map` handled it (Segments 18, 22).
- The "Started" comment in Linear carries a repo-relative path to `plan.md` that means nothing there (Segment 22).
- The agent pushed `main` (plain push) so that the PR diff held only the ticket's change. It was a delegated workaround and not a user-typed command (Segment 21).
- The Skill tool could not invoke `cp-onboard`, `cp-plan` or `cp-tdd` mid-session. The agent followed their `SKILL.md` files by hand (Segments 19, 20, 21).
- Plan Progress rows without a backticked command needed `--row N.i=<command>` (Segment 21).
- From Segment 17 on, decisions were taken by the orchestrator under the maintainer's standing delegation ("a working solution as soon as possible", with listed exceptions). This covers accepting `stack` and `backlog`, the 3-ticket backlog, connecting Linear, the grooming batch of one ticket, the readiness decision, the local commits, plan approval and the publish decision (Segments 17, 18, 19, 21). Hand edits of harness or run files were not in the delegation, and the maintainer approved that workaround separately (Segment 8).

**Defects found:**

| # | Defect | Fix (commit) or known limitation |
| --- | --- | --- |
| P2-1 | A v1 run mirror cloned to a new machine, with a merged PR and an open `context-commit` attempt, has no runner close path. `close` and `close --abandon` give `attempt-open`, `resume` gives `worktree-missing`, `resume --abandon` gives `no-attempt`, and the status `next` text names a gate that does not exist (`unknown gate "context-commit"`) (Segments 2 to 4) | `2c3313a` |
| P2-2 | `setup.mjs` has no dry-run. It does not check for or warn about open v1 runs. The in-conversation upgrade does not exist for 0.5.x (Segments 5, 6) | known limitation, [#13](https://github.com/coding-pole/cp-agentic-harness/issues/13) |
| P2-3 | After the install, `cp upgrade --dry-run` reports `blocked: true` and `openAttempts` although the install is complete. The old v1 skills stay installed beside the v2 ones (Segment 6) | known limitation, [#13](https://github.com/coding-pole/cp-agentic-harness/issues/13) |
| P2-4 | `VERSION.json` keeps `"workflow": "cp-workflow@1"` after the upgrade, while the runner says `cp-workflow@2`. Same as P-v2-1 #17 (Segment 6) | fixed in release review, [#12](https://github.com/coding-pole/cp-agentic-harness/issues/12) |
| P2-5 | Project-level `cp next` says "done, nothing is waiting" while an open v1 run exists. `cp status` and `cp next <id>` on that run say to finish it with 0.5.x, which was just replaced (Segment 6) | known limitation, [#13](https://github.com/coding-pole/cp-agentic-harness/issues/13) |
| P2-6 | The v2 `cp close` (even with `--abandon`) refuses a v1 run with `workflow-unsupported`, while `cp migrate plan` refuses to start with `v1-runs-open`. The migrator also treats a merged-PR run as open unless `stage` is `closed`. **Workaround: the v1 run was closed by a hand edit of `run.json`** (`stage` to `closed`, attempt `finishedAt` set), approved once by the maintainer, backup kept (Segments 7, 8) | `2c3313a` |
| P2-7 | The migration plan reports `context: greenfield` for an app that already has delivered code (Segment 8) | known limitation, [#14](https://github.com/coding-pole/cp-agentic-harness/issues/14) |
| P2-8 | A repository with a PRD and no roadmap cannot be migrated by following `cp-migrate`. The plan's `epics` is empty and `migrate apply` rejects notes that name an epic (`plan-invalid`). The skill gives no way to define epics. **Workaround: the 3 epics were added to the plan file by hand** (Segments 12, 13) | `2c3313a` |
| P2-9 | Migrated capability notes are raw single lines, often whole multi-requirement paragraphs with remarks inline (Segment 13) | known limitation, [#14](https://github.com/coding-pole/cp-agentic-harness/issues/14) |
| P2-10 | Migrated NFR titles are truncated at 80 characters, and both targets are `# TODO` (Segments 13, 15) | known limitation, [#14](https://github.com/coding-pole/cp-agentic-harness/issues/14) |
| P2-11 | Migrated `stack.md` has an empty `## Stack` section and a duplicated `## Why this stack` heading (Segment 16) | known limitation, [#14](https://github.com/coding-pole/cp-agentic-harness/issues/14) |
| P2-12 | Migrated `architecture.md` is empty although the v1 `architecture.md` exists (Segments 13, 16) | known limitation, [#14](https://github.com/coding-pole/cp-agentic-harness/issues/14) |
| P2-13 | The accepted PRD keeps the `Problem` placeholder, and `docs check` warns `section-todo-only` (Segment 16) | known limitation, [#14](https://github.com/coding-pole/cp-agentic-harness/issues/14) |
| P2-14 | A fresh clone has no git identity, so `plan-state freeze` fails with "Author identity unknown". Same as P-v2-1 #7 (Segment 17) | known limitation, [#6](https://github.com/coding-pole/cp-agentic-harness/issues/6) |
| P2-15 | After the failed freeze, the retry reports "already frozen ... created 0" although the first attempt had created the tickets, and it still makes the commit (Segment 17) | known limitation, [#6](https://github.com/coding-pole/cp-agentic-harness/issues/6) |
| P2-16 | The tracker reference does not mention that `linear issue list` was removed in linear-cli 4.0 (Segment 18) | known limitation, [#15](https://github.com/coding-pole/cp-agentic-harness/issues/15) |
| P2-17 | `cp-groom` does not document the JSON input of `cp ticket update --from`. Same as P-v2-1 #8 (Segment 18) | known limitation, [#7](https://github.com/coding-pole/cp-agentic-harness/issues/7) |
| P2-18 | After upgrade, migration and a tracker change, the first run reports `onboarding-required` ("not set up yet"). The real cause is profile drift against the old `.cp/onboarding.json`, and the `cp-setup` tracker flow does not mention re-running onboarding (Segment 19) | known limitation, [#4](https://github.com/coding-pole/cp-agentic-harness/issues/4) |
| P2-19 | The Skill tool could not invoke `cp-onboard`, `cp-plan` or `cp-tdd` because the skills were installed mid-session. The agent followed the `SKILL.md` files by hand. The log does not call it a harness defect (Segments 19 to 21) | not a fault per the log. No fix |
| P2-20 | `cp-plan check` requires sections that the installed template and `plan-format.md` do not list, and a Progress row needs a command. Same as P-v2-1 #2 (Segments 20, 21) | known limitation, [#1](https://github.com/coding-pole/cp-agentic-harness/issues/1) |
| P2-21 | The PR body says "Local check: passed at 532cb28" while the PR head is 20a71fb. Same as P-v2-1 #11a (Segment 22) | known limitation, [#10](https://github.com/coding-pole/cp-agentic-harness/issues/10) |

**Result:** PR readiness reached. RUN-5 reached PR readiness as PR #3 (not merged), with the status sync verified in Linear. It needed two hand-edit workarounds: the v1 run `foundation-baseline` was closed by editing `run.json`, and the three epics were added to the migration plan file by hand.

## Final check (phase C)

Release review fixed ticket identity and merged dependency handling, dependency preservation when moving a backlog to a tracker, out-of-order tracker status retries and recovery of interrupted document decisions. It also corrected the installer's workflow metadata. The other pilot limitations remain listed above and in the [changelog](../../CHANGELOG.md#known-limitations).

For the release candidate, record the exact commit, full suite totals and skip reasons, whitespace check, fresh setup and 0.5.x upgrade, installed skill lint, and installed sample UI and shutdown in [PR #17](https://github.com/coding-pole/cp-agentic-harness/pull/17). After merge, check that the candidate is on `main` and compare the trees. Repeat verification on the merge commit if its tree differs. With the maintainer's go-ahead, tag the verified merge commit and record the remote tag's resolved SHA and verification in the PR and release evidence.

### Pilot baseline

| Check | Result |
| --- | --- |
| `npm test` on a clean clone | Pass (2026-12-13). A clean clone of `v2` at `8d1ffd2` in a scratch directory: 951 tests, 949 pass, 2 skipped, 0 fail, exit 0 |
| Skill-text lint on a pilot repository's installed skills | Pass (2026-12-13). The rules of `test/skill-text.test.mjs`, applied by a scratch script to P-v2-1's `.claude/skills/cp-*`: 21 installed v2 skills, 0 hits. The only hits are in 5 leftover v1 skills in that repository, a known limitation tracked as [#13](https://github.com/coding-pole/cp-agentic-harness/issues/13). Nothing was changed in either repository |
| `cp ui --sample` renders the Product, Releases and Backlog views | Pass (2026-12-13). `cp ui --sample --background --port 0 --json` started the server. `/api/version`, `/api/project`, `/api/documents` (Product), `/api/releases` (Releases), `/api/backlog` (Backlog) and `/api/planning` returned correct JSON for the sample project `order-desk`. The server was stopped |
