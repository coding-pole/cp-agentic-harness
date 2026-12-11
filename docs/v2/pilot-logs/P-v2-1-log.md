# Pilot P-v2-1 log
## Step 1 setup. USER-TYPED: node /Users/polszacki/Developer/CodingPole/AgenticHarness/setup.mjs /Users/polszacki/Developer/CodingPole/cp-harness-scratch --agent claude
- setup.mjs ok (exit 0): runner in .cp/harness, 21 skills in .claude/skills, template profile, .gitignore. Output: "Open your agent here and say: set up the harness".
- cp next -> operator setup-required offer cp-setup. Followed cp-setup, read tracker-github.md and cp-onboard.
- Read-only checks: gh logged in as coding-pole; remote origin set; branch main (no commits, no origin/HEAD); labels epic/cp:* present; issues #1-2 closed. No manifests (empty repo), so no commands to detect or prove.
- Stopped before writing profile: waiting user answers (commands, tracker confirm, profile confirm).
- Friction: gh auth status output shows masked token prefix (harmless). Empty repo: onboarding has nothing to detect; skill gives no explicit empty-repo guidance.
## Segment 2 (user replies relayed: no commands yet; GitHub; map; max_active_runs 1; commit yes)
- Wrote profile (schema_version 2, tracker github, status_map, parallel 1, no qa). DEFECT: capabilities {} -> cp next: operator profile-invalid "$.capabilities: missing required field \"full_check\"" (offer cp-setup). Workaround: placeholder full_check `echo no-check-configured-yet; exit 1` (fails honestly, flagged as placeholder). Then cp next -> done "The harness is set up and nothing is waiting."
- cp tracker test -> pass, github reachable, labels all present, none missing (no setup-labels needed).
- DEFECT: git commit failed "Author identity unknown ... fatal: empty ident name" (scratch repo has no git identity; cp-setup says nothing). Workaround: one-off -c user.name/-c user.email. Commit 07e44ad "Set up the harness" (local, no push). Commit included .claude, .cp (profile, harness), .gitignore.
- Planning: read cp-product + flow. Not yet init'd; need user to confirm release defaults and answer vision questions (product unknown).
## Segment 3
- User accepted both workarounds; local git config set (coding-pole). Release confirmed mvp/mvp/greenfield; product = habit tracker CLI.
- plan-state init mvp ok (required: prd, release, nfr, stack, architecture; backlog). PQ-1 saved (carry feature detail to release scope).
- cp-vision: wrote context/product/prd.md (38 lines); docs check: prd no errors/warnings (other docs missing, expected). Stage still vision; awaiting user acceptance.
- Self-inflicted: shell function named cp shadowed /bin/cp for one call (my error, not harness).
- Friction: cp-vision's interview was skipped because the user pre-answered; PRD "Open Questions: None." while PQ-1 is open (non-blocking) - minor.
## Segment 4
- User replied Accept to vision. plan-state accept mvp prd -> pass v1 (rev sha256:be4a85a7...). set-stage release.
- cp-release: wrote context/product/releases/mvp.md, 3 epics (E-1 track/check in, E-2 today+streaks dep E-1, E-3 manage dep E-1). PQ-1 resolved by agent ("Added to E-1, E-2 and E-3") per skill instruction. docs check: release no errors/warnings. Awaiting user accept + epic breakdown confirmation.
- Friction: skill asks to confirm epic breakdown AND cp-product asks Accept: effectively same question twice; I merged them.
## Segment 5
- Release accepted (rev sha256:318113ef...). stage nfr. (Self error: quoting `$P` for cp failed twice; no harness issue.)
- Drafted nfr.md (5 NFRs, no errors), stack.md (custom starter, plain Node ESM, node:test, no deps; pinned prd+release revisions; no errors). Registry has no cli/js default (recommended_defaults.cli.js = null) -> custom path per skill.
- Questions saved: PQ-2 stack opening, PQ-3 profile full_check replacement. Architecture NOT drafted (skill: after stack accepted).
- Friction: placeholder full_check replacement has no skill-defined path in planning; cp-setup/cp-onboard setup mode needs commands proven by running once, but no code exists until the bootstrap ticket. Plan: replace after scaffold ticket delivered.
- Friction: tech-stack-selector planning mode refers to run-mode sections for the opening choice, which reference "change id" ledger commands; PQ via plan-state used.
## Segment 6
- Accepted nfr (rev fa7498e8...) and stack (rev c12d8a34...). PQ-2, PQ-3 answered with user's words. stage tech.
- Drafted architecture.md, ADR-0001 (json file atomic writes, proposed), backlog-draft.md (8 tickets: E-1 4, E-2 1, E-3 3; E-2/E-3 deps only on E-1 tickets). docs check clean (0 errors/warnings), all required docs present.
- Not accepted: architecture(+ADR), backlog. Freeze not run; needs explicit user yes.
- freeze ok: epics #3 #4 #5, tickets #6-#13, commit 883013e
## Segment 7
- Accepted architecture (+ADR-0001) rev fa69f222..., backlog rev ccb6712e..., stage freeze. Freeze: "8 draft ticket(s) published (8 new) and committed locally", commit 883013e; epics #3 #4 #5, tickets #6-#13 (scaffold 6, add 7, list 8, check 9, today 10, rename 11, remove 12, undo 13).
- cp next -> skill cp-groom. Groomed E-1 (#6-#9): drafted ticket JSON (cp ticket update --from requires JSON with sections keys, not markdown; not stated in cp-groom SKILL.md -> friction). All 4 pass cp ticket check. Hashes: 6 ad7f6a25, 7 5d49862b, 8 3d33fee8, 9 4381a8d2. Awaiting user readiness.
- Friction: skill told me to ask product questions first; I chose recommended defaults (case-insensitive names, HABIT_TRACKER_FILE, ~/.habit-tracker/habits.json, command habit) and surfaced them for the batch.
- ticket ready 6-9 pass; 4 local commits (one per ticket: d41d483 585df14 462685a 61be759). cp next -> cp-run start. Starting #6
## Segment 8
- ticket ready 6-9 recorded (4 local commits). cp new --ticket github:6 -> change ticket-6-project-scaffold-with-a-working-test-command, worktree ../cp-harness-scratch-cp-worktrees/..., branch cp/ticket-6-..., base 61be759. Left main dirty: context/planning/mvp/events.jsonl modified + context/changes/ untracked (not committed by freeze).
- cp-plan: first check failed: 18 errors for missing required sections (Overview, Current State Analysis, Desired End State, What We're NOT Doing, Implementation Approach, Rollout and Rollback, Testing Strategy, References + brief headings and "> Full plan:" line). DEFECT: plan-format.md and the installed template (.cp/harness/templates/plan.md, a different shape) don't list them; only cp-plan.mjs PLAN_SECTIONS/BRIEF_SECTIONS and test fixtures do. Fixed plan; check ok; handoff written (output includes `operatorRunsNext: node .cp/harness/bin/cp.mjs gate ...`, a command in script output, agent-only).
- Plan review via Agent subagent (fresh context, general-purpose): verdict REVISE, F1 WARNING blocking (placeholder full_check fails runner gate; plan prohibits .cp/**), F2 obs parseArgs strict defaults, F3 obs AC-2 test weak. Decision action: plan approval, only "reject" possible while F1 pending. Stopped: needs user.
## Segment 9
- Profile: set full_check to `node --test` (proved: exit 0, 0 tests) , commit 3437f69 on main (profile only). cp next stayed fine at project level.
- Recorded user's reject of plan r1 (cp decide reject with user's words): run went back to planning. inspect then: case profile-drift: ".cp/repository-profile.yaml changed since entry (pinned 410b016db2c3, now 4d52e34e4cde)", clearedBy "restore the pinned profile, then cp resume ... --clear; otherwise close and restart the run". DEFECT: a user-approved profile change mid-run has no repin path. Workaround: wrote blocked handoff profile-drift (open attempt prevented close: "attempt-open"), then `cp close --abandon --reason` -> "run closed; state and worktree kept" (ticket back to ready; old worktree+branch remain). `cp new --ticket github:6` alone returned the closed run ("resolved existing run at stage closed"); needed `--id ticket-6-scaffold-r2`.
- New run ticket-6-scaffold-r2 base 3437f69; plan r1 (revised for F1/F2/F3) written, check ok, handoff completed.
- r2 plan review SOUND (F1 obs: --bogus / mixed input outcome unstated). Decision: approve plan rev f261a1a7ffa6 pending user.
## Segment 10
- Plan r f261a1a7 approved (cp decide approve, I4 pass). P1 implement (package.json, .gitignore node_modules, tests/package.test.js) row 1.1 passed; row had no backticked command, supplied --row "1.1=npm test" (friction: my plan row text lacked a command; plan check had not caught it).
- P2 implement (src/cli.js, bin/habit.js, .gitkeep x4, tests/cli.test.js), deliberate break pass, row 2.1 passed. Runner: checkpoint commits 19b8c7f, 45cdc17, local check record 8255c4b; full check passed.
- Next action: decision publish: push branch cp/ticket-6-scaffold-r2 to coding-pole/cp-harness-scratch, draft PR against main. key f08808ab. Remote has no refs at all (ls-remote empty). Decision text says nothing about main not existing on remote. Runner pushes only the branch; PR against nonexistent base will fail on GitHub (not yet tested).
## Segment 11
- WORKAROUND (greenfield): agent ran `git push origin main` (plain, no force, user-approved) -> main 3437f69 on remote (7 commits). Not a user-typed command.
- decide approve publish (key f08808ab): "the first push ... is authorized". advance: pushed branch, opened draft PR #14, collected CI: no required checks -> ci-8255c4b.json result "passed", requiredChecks [], checks [] (runner treats no CI as passed with empty list).
- Impl review (fresh subagent): APPROVED, 0 findings. QA: skipped (no ui-qa rows). advance -> done "The pull request is ready for the human review" PR #14 non-draft, base main. Issue #6: cp:in-review, 5 comments (started x2, abandoned, PR link, PR ready). PR body evidence says "Local check: passed at 45cdc17" (head is 8255c4b).
## Segment 12
- USER-AUTHORIZED ACTION (not harness): `gh pr merge 14 --merge` -> merge commit 6ae8d98 at 07:12:17Z.
- `git pull --ff-only origin main` FAILED: "untracked working tree files would be overwritten by merge: context/changes/ticket-6-scaffold-r2/..." (mirror committed on branch). cp close output says next "git pull; git worktree remove ..." (wrong order). Workaround: `cp close` first ("merged; canonical copy ... moved to .git/cp/closed/ticket-6-scaffold-r2-..."), then pull worked, then `git worktree remove`. Issue #6 closed, labels cleared by close.
- After close+pull: cp next says "Also in progress: ticket-6-scaffold-r2" because the merged mirror run.json is tracked on main (stale). DEFECT.
- Profile commit a68233f: full_check npm test (proved: 9 pass) + max_active_runs 2. (Briefly added targeted_test then removed it: not approved.) Local main ahead of origin by a68233f.
- cp new --ticket github:7 -> ticket-7-add-a-habit. Plan written (2 phases), check ok, handoff; advance to plan review.
- #7 plan review r1: REVISE (F1 warn blocking: spawned bin test may write real ~/.habit-tracker; F2 obs AC-7 mapped P1 but e2e in P2, text.js purpose; F3 obs extra args 'add Read a book'). Decision awaits user (reject only).
## Segment 13
- USER-AUTHORIZED: `git push origin main` (plain): 6ae8d98..a68233f.
- #7 plan r1 rejected with user's words (decide reject, I4 return changes-required). plan r2 written: AC-7 mapped with two rows (P1 and P2) because "P1, P2" in one cell fails I2 ('mapping AC-7: step "P1, P2" is not a plan phase (P<N>)'); format allows one step per row only (undocumented). check ok.
- #7 plan r2 review SOUND, 0 findings. Plan approval pending (rev 62f4476603fb).
## Segment 14
- #7 plan r2 approved (rev 62f44766). P1 (store) + P2 (add command) implemented, deliberate breaks pass. Publish decision text exactly matched the user's conditional approval; recorded approve (key 68a211f4). Branch pushed, draft PR #15 opened, CI no checks (passed), impl review APPROVED (2 obs: F1 names starting with dash; F2 AC-4 error is two lines). PR #15 non-draft ready-for-human-approval. Issue #7 cp:in-review.
- max_active_runs check: only stages intake..pr-checks count as active; stale #6 mirror (ready-for-human-approval) is not counted. But #8/#9 depend on #7 (dependency-active until #7 closes).
## Segment 15
- USER-AUTHORIZED: `gh pr merge 15 --merge` -> 2db4927. cp close (moved canonical copy to .git/cp/closed/...), pull ok, worktree removed. Issue #7 closed.
- SLOT LEAK CONFIRMED. cp new --ticket github:8 and github:9 both rejected:
  {"gate":"new","result":"reject","code":"parallel-limit","message":"2 change(s) are active and parallel.max_active_runs is 2: ticket-6-scaffold-r2, ticket-7-add-a-habit","say":"2 changes are already in progress, which is the limit for this project (2 at a time). Finish one of them first, or ask to raise the limit.","fix":"Wait until an active change reaches ready for review, or raise parallel.max_active_runs in the repository profile."}
- cp next: "2 ticket(s) are ready to implement: 9, 8. Pick one to start. Also in progress: ticket-6-scaffold-r2, ticket-7-add-a-habit."
- Stopped per orchestrator; profile unchanged.

## Segment 16 — upgrade false blocker preview
- The installed 0.6.0 preview treated the merged mirrors for `ticket-6-scaffold-r2` and `ticket-7-add-a-habit` as unfinished attempts, despite matching closed archives under the git common directory. This independently blocked safe upgrade.
- After the maintainer-approved source fix, ran the corrected runner's dry-run in this repository: `node /Users/polszacki/Developer/CodingPole/AgenticHarness/harness/bin/cp.mjs upgrade --from /Users/polszacki/Developer/CodingPole/AgenticHarness --dry-run --json`.
- Preview result: `from: 0.6.0`, `to: 0.6.0`, `openAttempts: []`, `blocked: false`, `dryRun: true`, `upToDate: false` (runner files differ). Output said "Nothing was changed." The pilot installation remains unchanged; the preview clears the stale-attempt blocker for the local upgrade.

## Segment 17 — S11 upgrade review fix
- Review finding F1: the already-installed runner cannot repair a false blocker raised by its own archived-mirror check. `docs/versioning.md` now tells the user to ask their agent to use the trusted fixed local harness checkout from the consuming repository. The guidance keeps the dry-run preview, shows it for human approval before apply, and explains that a same-version content change still appears in the preview. The fixed path retains the project-lock recheck, installed-agent discovery and rollback on install failure.
- Review finding F2: archive matching alone was too permissive. A read-only check of the pilot confirmed the actual mirrors are schema v2, ticket refs `github:6` and `github:7`, stage `pr-checks`, status `active`, and PRs 14 and 15. Their git-common-dir archives have the same IDs/refs/PRs, `stage` and `status` `closed`, and matching `CLOSED` events with outcome `merged`. Upgrade now requires this actual closure evidence through an explicit strict-proof option; the regular shared archive matcher keeps its original ticket/PR matching semantics. The upgrade exemption additionally requires a schema-v2 ticket mirror at `pr-checks` with a positive PR number. Tracked-mirror verification is unchanged.
- Added negative CLI fixture cases: v1 with matching archives, v1 with null PR identity, malformed archive event, archive with a non-merged close event, and archive run not closed all remain blocked. Targeted result: `node --test harness/test/upgrade.test.mjs harness/test/closed-runs.test.mjs` — 24 passed, 0 failed.
- No pilot repository files were written in this round. The pilot installation remains unchanged pending the pilot agent's pre/post dry runs and already authorized upgrade using the fixed source CLI.


## Segment 18 — S11 fix round 2
- Replaced the earlier test that accidentally ran the fixed bundled CLI with a consuming fixture whose vendored `upgrade.mjs` has the explicit previous-attempt predicate substituted. The test asserts the replacement, then proves the fixture's own CLI blocks the live attempt even with its matching archive.
- Invoked the trusted source checkout CLI by absolute path with the consuming fixture as cwd for both `--dry-run` and apply. The preview has `openAttempts: []`, `blocked: false`, `upToDate: false` at the same version, and no changed skills; apply succeeds, and the installed version hash changes to the fixed source's `runnerHash()`.
- Added the legacy behavior regression: a matching null-PR legacy archive is still recognized by regular `isClosedRun`, while the upgrade leaves its live attempt blocked. Strict merged-v2 proof is now an opt-in helper option used only by upgrade; default shared archive matching and tracked-mirror fallback are unchanged. Existing v1/v2 negative cases and genuine-open safeguards remain.
- Corrected `docs/versioning.md`: a same-version preview reports content changes but does not enumerate runner files.
- Targeted result: `node --test harness/test/upgrade.test.mjs harness/test/closed-runs.test.mjs` — 25 passed, 0 failed. No actual pilot files were written.
