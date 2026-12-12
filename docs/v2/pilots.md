# Pilots

Release `0.6.0` ships after both pilots reach pull request readiness (R-23, S11-AC-3). The pilots are run with the maintainer in a real conversation, on real repositories. This page is the record. Every field below is left to fill in when the pilot has run. Nothing here has been run yet.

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
| 1 | `node /Users/polszacki/Developer/CodingPole/AgenticHarness/setup.mjs /Users/polszacki/Developer/CodingPole/cp-harness-scratch --agent claude` | The one-command setup (Segment 1). |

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
| 2 | The plan format docs and the installed template do not match the sections `cp-plan.mjs` requires, and `plan-brief.md` has no template. "P1, P2" in one Acceptance Mapping cell fails, and the rule that a Progress row needs a command is undocumented. Hit on #6, #7, #8, #9 and #18. Handoff defect 2 and D-32b are the same defect (Segments 8, 10, 13, 20, 32) | open |
| 3 | Greenfield: the profile requires `full_check` before code exists. The workaround was a failing placeholder, then `node --test`, then `npm test`. Nothing says when to replace it (Segments 2, 5, 9, 12) | open |
| 4 | Greenfield: an empty remote has no base branch, and the publish decision does not mention it. The agent pushed `main` on the user's yes (Segments 10, 11) | open |
| 5 | A profile change made mid-run, even an approved one, cannot be re-pinned (`profile-drift`). `cp close` refuses with `attempt-open` until a blocked handoff is written, and `cp new --ticket` returns the closed run unless a new `--id` is given (Segment 9) | open |
| 6 | The `cp close` `next` hint says pull first, but the pull fails on untracked run files. Closing first works (Segment 12) | open |
| 7 | `cp-setup` does not handle a missing git identity, and `gh auth status` prints a masked token prefix although the skill says no secret is printed (Segments 1, 2) | open |
| 8 | `cp-groom` does not document the JSON input format of `cp ticket update --from` (Segments 7, 30) | open |
| 9 | Planning mode of `cp-tech-stack-selector` points at run-mode commands. Documents are accepted one at a time, and `cp-release` and `cp-product` ask the same epic and accept question twice (Segments 4, 5) | open |
| 10 | Planning state (`context/planning/mvp/events.jsonl`) is left uncommitted on `main` after the freeze and readiness commits (Segments 8, 18, 36) | open |
| 11a | The PR body names the check commit, not the head (Segment 11) | open |
| 11b | "No CI" passes silently, with `requiredChecks: []` (Segments 11, 14, 22, 24) | open |
| 11c | The `operatorRunsNext` command string appears in the handoff output (Segment 8) | open |
| 11d | AC-4's "one-line" error is two lines in practice (Segment 14) | open |
| 11e | The plan-review subagent did not use the Explore subagents the skill asks for. The log does not record this | not recorded |
| 12 | No supported base-sync for code-file merge conflicts. #8's PR #17 conflicted with merged #9 in `src/cli.js`. `cmdReady`'s runner-managed base merge covers only pinned documents, and `cp-implement` forbids Git writes (Segments 27, 28) | open |
| 13 | Upgrade gate: the installed runner treated merged, archived run mirrors (`ticket-6-scaffold-r2`, `ticket-7-add-a-habit`) as open attempts and blocked the upgrade. It could not repair itself (Segments 16 to 19) | `4bbfd71` |
| 14 | `cp doc-change propose --from` input (`doc`, `section`, `reason`, `level_justification`, whole-section `new_text`) is not documented in any skill (Segment 33, D-33a) | open |
| 15 | The cp-implement script refuses to run from the worktree (`not-primary`) (Segment 33, D-33b). The log calls it expected | not a fault per the log. No fix |
| 16 | The reviewer handoff needs a `CI at review:` line that the review skill does not state. Reported by the reviewer and not reproduced (Segment 35, D-35a) | open |
| 17 | `VERSION.json` metadata says `cp-workflow@1`, while `harness/lib/state.mjs` declares `cp-workflow@2`. No change was made (Segment 19) | open |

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
| Date | _to fill in_ |
| Upgraded from / to | _to fill in_ |
| v1 runs finished or closed before the migration | _to fill in_ |
| Migration plan summary (epics, draft tickets, done slices, notes needing an epic) | _to fill in_ |
| Release ID and kind chosen | _to fill in_ |
| Documents accepted as migrated / revised | _to fill in_ |
| Pull request (link), at PR readiness | _to fill in_ |
| Status sync verified in Linear (states, comments, PR link) | _to fill in_ |
| Cost (model usage) | _to fill in_ |

**Commands the user typed** (expected: the setup command and credential logins only):

| # | Command | Why it was needed |
| --- | --- | --- |
| _to fill in_ | | |

**Friction points:** _to fill in_

**Defects found:**

| # | Defect | Fix (commit) or known limitation |
| --- | --- | --- |
| _to fill in_ | | |

**Result:** _pending_

## Final check (phase C)

After both pilots: the full `npm test`, the skill-text lint on the installed skills of a pilot repository, and `cp ui --sample`. Then the tag `v0.6.0` (only with the maintainer's go-ahead).

| Check | Result |
| --- | --- |
| `npm test` on a clean clone | _pending_ |
| Skill-text lint on a pilot repository's installed skills | _pending_ |
| `cp ui --sample` renders the Product, Releases and Backlog views | _pending_ |
| Tag `v0.6.0` matches `package.json` and `VERSION.json` | _pending_ |
