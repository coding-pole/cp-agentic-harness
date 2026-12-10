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
| Date | _to fill in_ |
| Harness version and commit | _to fill in_ |
| Agent and model | _to fill in_ |
| Release planned (ID and kind) | _to fill in_ |
| Tickets groomed / delivered | _to fill in_ |
| Pull requests (links), all at PR readiness | _to fill in_ |
| Status sync checked in GitHub (labels, comments, closed) | _to fill in_ |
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
