# Harness v2 rebuild: progress

| Stage | Date | Commit | Tests | Fix rounds | Decisions | Follow-ups |
| --- | --- | --- | --- | --- | --- | --- |
| S00 | 2026-12-08 | (this commit) | harness 425 + schemas-v2 61, all pass | 0 | V2-D5 confirmed; V2-D6, V2-D7, V2-D8 added | S00-F1..F4 |
| S01 | 2026-12-08 | (this commit) | harness 442 pass; skills/setup/ui pass (fixer full run); targeted 52+51 after fix | 1 | V2-D9 (first push = recorded publish decision), V2-D10 confirmed (cp-new runs cp new) | S01-F1 |
| S02 | 2026-12-08 | (this commit) | 762 tests, 760 pass, 2 skipped, 0 fail (fixer full run); targeted 93/93 | 1 | none (schema widened to match contracts §4.5) | S02-F1 |
| S03 | 2026-12-09 | (this commit) | 813 tests, 811 pass, 2 skipped, 0 fail (fixer full run); targeted 51/51 | 1 | V2-D11 accepted (hidden .clients.json clientId index) | S03-F1 |

## Follow-ups

- **S00-F1 (S06):** `doc-change.schema.json` `target` pattern accepts `..` segments (e.g. `context/product/../../x.md`). Tighten the pattern and add a fixture; S06's path check must reject `..` too, since the target is untrusted input.
- **S00-F2 (S08):** `docs-drifted` in contracts-v2 §4.2 doesn't name the actor that clears it. State that a fresh `cp-pr-review` clears it and that re-taking pins alone doesn't.
- **S00-F3 (S01/S06):** `tracker-sync-pending` sits in the §4.2 blocker table but is informational. Move it to a separate note so it is never written into `blocker`.
- **S00-F4:** contracts-v2 refines architecture (`dependency-active`, `docs-drifted`, run.json `schemaVersion: 2`). Optionally point architecture §6.1/§10 at contracts-v2.
- **S00 notes:** `doc-frontmatter` schema can't enforce "accepted needs `accepted_revision`" (S02 validator must). `approval.schema.json` subject enum needs `doc-change` and `publish` (S06). The planning question ledger has no schema yet (S04).
- **S01-F1 (S06):** `userMustAct` isn't in action.schema.json; every `operator` action is treated as must-act (maintainer's choice). Add the field only if S06 needs to tell the cases apart. `cp next` returns `wait` code `runner-step` (retry 0) for runner-owned steps, documented as "call advance now"; consider a dedicated action kind later.
- **S02-F1:** `harness/lib/schema.mjs` has no if/then, so the rule that stack fields are allowed only for `doc: stack` lives in `validateDoc` code (the schema `$comment` says so). The release template's placeholder only gives a warning (`release-placeholder`). Doc-ref resolution doesn't consider symlink escapes.
- **S03-F1 (S07):** S07 owns the TRACKER_WRITE_INTENDED/COMPLETED events and the project lock for readiness and backlog writes. The fake tracker isn't idempotent by clientId and has no createTicketResult; align it when S07 extends the contract suite.
