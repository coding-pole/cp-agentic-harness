# Harness v2 rebuild: progress

| Stage | Date | Commit | Tests | Fix rounds | Decisions | Follow-ups |
| --- | --- | --- | --- | --- | --- | --- |
| S00 | 2026-12-08 | (this commit) | harness 425 + schemas-v2 61, all pass | 0 | V2-D5 confirmed; V2-D6, V2-D7, V2-D8 added | S00-F1..F4 |
| S01 | 2026-12-08 | (this commit) | harness 442 pass; skills/setup/ui pass (fixer full run); targeted 52+51 after fix | 1 | V2-D9 (first push = recorded publish decision), V2-D10 confirmed (cp-new runs cp new) | S01-F1 |
| S02 | 2026-12-08 | (this commit) | 762 tests, 760 pass, 2 skipped, 0 fail (fixer full run); targeted 93/93 | 1 | none (schema widened to match contracts §4.5) | S02-F1 |
| S03 | 2026-12-09 | (this commit) | 813 tests, 811 pass, 2 skipped, 0 fail (fixer full run); targeted 51/51 | 1 | V2-D11 accepted (hidden .clients.json clientId index) | S03-F1 |
| S04 | 2026-12-09 | (this commit) | 911 tests, 909 pass, 2 skipped, 0 fail (implementer full run); targeted 18+69+15 | 0 | V2-D12 accepted (planning ledger + backlog-draft format) | S04-F1..F3 |
| S05 | 2026-12-09 | (this commit) | harness 555/555 (fixer); skills+setup+ui 364 tests, 362 pass, 2 skipped, 0 fail (orchestrator) | 1 | V2-D13 confirmed (applied doc change needs re-acceptance), V2-D14 accepted (batch ready, ready-partial) | S05-F1 |
| S06 | 2026-12-09 | (this commit) | 715 tests, 713 pass, 2 skipped, 0 fail (orchestrator, before fix round); fix-round targeted 25+20+58 | 1 | V2-D15 (source.revision, edited ticket reopens intake), V2-D16 (in-run groom), V2-D17 (in-run doc changes), V2-D18 (advisory NFR checks) | S06-F1..F4 |
| S07 | 2026-12-09 | (this commit) | harness 531/531, setup 64/64, ui 30 pass + 2 skipped (fixer); skills 175/175 (orchestrator) | 1 | V2-D19 changed by maintainer (deps read from tracker native form first, cp-meta mirror/fallback), V2-D20 confirmed (status fallback by type), V2-D21 confirmed (sync state from events) | S07-F1 |

## Follow-ups

- **S00-F1 (S06):** `doc-change.schema.json` `target` pattern accepts `..` segments (e.g. `context/product/../../x.md`). Tighten the pattern and add a fixture; S06's path check must reject `..` too, since the target is untrusted input.
- **S00-F2 (S08):** `docs-drifted` in contracts-v2 §4.2 doesn't name the actor that clears it. State that a fresh `cp-pr-review` clears it and that re-taking pins alone doesn't.
- **S00-F3 (S01/S06):** `tracker-sync-pending` sits in the §4.2 blocker table but is informational. Move it to a separate note so it is never written into `blocker`.
- **S00-F4:** contracts-v2 refines architecture (`dependency-active`, `docs-drifted`, run.json `schemaVersion: 2`). Optionally point architecture §6.1/§10 at contracts-v2.
- **S00 notes:** `doc-frontmatter` schema can't enforce "accepted needs `accepted_revision`" (S02 validator must). `approval.schema.json` subject enum needs `doc-change` and `publish` (S06). The planning question ledger has no schema yet (S04).
- **S01-F1 (S06):** `userMustAct` isn't in action.schema.json; every `operator` action is treated as must-act (maintainer's choice). Add the field only if S06 needs to tell the cases apart. `cp next` returns `wait` code `runner-step` (retry 0) for runner-owned steps, documented as "call advance now"; consider a dedicated action kind later.
- **S02-F1:** `harness/lib/schema.mjs` has no if/then, so the rule that stack fields are allowed only for `doc: stack` lives in `validateDoc` code (the schema `$comment` says so). The release template's placeholder only gives a warning (`release-placeholder`). Doc-ref resolution doesn't consider symlink escapes.
- **S03-F1 (S07):** S07 owns the TRACKER_WRITE_INTENDED/COMPLETED events and the project lock for readiness and backlog writes. The fake tracker isn't idempotent by clientId and has no createTicketResult; align it when S07 extends the contract suite.
- **S04-F1:** the human check for `cp plan-state accept`/`freeze` lives in the skills, by the maintainer's choice (no `--relay` flag at the CLI, unlike `cp ticket ready`).
- **S04-F2:** `plan-state.mjs` `appendHistory` frontmatter regex is LF-only; CRLF docs fail with a misleading `history-unsupported`. Normalize CRLF.
- **S04-F3 (S10):** `loadLedger` doesn't reject duplicate `PQ-n` ids; add `planning-questions.schema.json` when S10 reads the ledger. Note: `node --test` on `skills/cp-tech-stack-selector/test/` as a directory fails to load; run its files individually.
- **S05-F1:** the stale-ready diff is taken against the last readiness snapshot, not the text the user was shown (null when there's no snapshot; the canonical text is returned). The doc-change crash-resume check is heuristic: the patch's new-side lines are present and history names `groom:<ref>`. The `cp-tdd` skill suite is occasionally cancelled ("Promise resolution is still pending") and passes when rerun alone.
- **S06-F1 (S07/S09):** `lib/tracker/index.mjs` rejects `kind: none` while the profile schema allows `none`; map `none` to the files tracker.
- **S06-F2:** V2-D18 makes the NFR citation checks advisory (cp-plan warning, plan-review M12 note). The reviewer suggests making an uncited security, privacy or compliance NFR a blocking M12 finding. Needs a maintainer decision.
- **S06-F3 (S08/S10):** `harness/test/ac7.test.mjs` has 11 listed v1-string exclusions (roadmap.mjs and others), and each one is checked to still be needed. S08/S10 remove them. `roadmap.mjs` stays until the UI data layer and cp-queue move off it.
- **S06-F4:** one-off flakes seen: flow AS-06 `reconcile-ambiguous` (not reproduced), ui/data `ENOTEMPTY` temp cleanup. If they recur, log the git state in the block detail.
- **S07-F1:** live-spike leftovers: in Linear team RUN (runready), issues RUN-2..4 and project `cp-spike MVP` are canceled; in GitHub `coding-pole/cp-harness-scratch`, issues #1-2 and milestone `cp-spike mvp` are closed, and the labels `epic` and `cp:*` remain. The scratch repo can be deleted. PR URLs aren't limited to github.com (GHE); URLs containing `<>"` are refused. Both Linear and GitHub are reached through argv-only execFile with recorded shims in tests.
