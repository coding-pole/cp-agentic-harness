---
id: S07
title: Tracker adapters and status sync
status: done
depends_on: [S03, S06]
requirements: [R-13, R-14, R-15]
size: L
---

# S07 · Tracker adapters (GitHub Issues via `gh`, Linear via `linear-cli`) and status sync

## Goal

Tickets can live in GitHub Issues or Linear as the source of truth. Planning publishes releases, epics and tickets there. Grooming and delivery read and update them. Delivery moves their status automatically (Ready → In Progress → In Review → Done), links the PR and leaves short stage comments. Every write is idempotent and reconcilable after a crash.

## Read first

- [architecture §3](../architecture.md#3--backlog-and-tracker-model) (§3.1 mapping, §3.4 interface, §3.5 sync), §9 (profile)
- `harness/lib/tracker/*` and `harness/test/tracker-contract.test.mjs` (S03)
- `harness/lib/adapter.mjs` (the `gh` usage and error-to-`wait` mapping), `harness/lib/commands/pr.mjs` (`cmdPublish`, `cmdReady`, `cmdClose`), `intake.mjs` (S06)
- **linear-cli (schpet), v4.0.0, checked 2026-12-08:**
  - **Commands:**
    - `issue query --json`, `issue view --json`
    - `issue create -t -d --team --project --milestone --label --state --parent`, `issue update … --state --milestone --parent --add-label`
    - `issue comment add --body-file`, `issue link <id> <url>`
    - `project list|view|create`, `milestone list|create --project`, `team list --json`
  - **Global flags:** `--no-input`, `--workspace`.
  - **Auth:** `LINEAR_API_KEY` or `linear auth login`.
  - **Exit codes:** 1 error, 2 usage, 3 not found, 4 auth, 5 unavailable (a write may have happened).
  - **Not documented:** listing sub-issues, listing workflow states, blocked-by relations. Use `linear api` (verify its syntax with `linear api --help` in the spike).
- **gh:** `gh issue create|edit|view|list --json`, `gh api` for milestones (`repos/{o}/{r}/milestones`), sub-issues (`repos/{o}/{r}/issues/{n}/sub_issues`) and labels.

## Deliverables

| Action | Path |
| --- | --- |
| create | `docs/v2/spikes/S07-linear-cli.md`: a spike report with exact commands, JSON shapes and how each interface method maps, including `linear api` queries for the missing pieces |
| create | `harness/lib/tracker/github.mjs` |
| create | `harness/lib/tracker/linear.mjs` |
| create | `harness/lib/tracker/exec.mjs`: shared process runner. It sets env `NO_COLOR=1`, adds `--no-input` (linear) and parses JSON. Its error mapping: auth → `operator/tracker-auth`; unavailable → `wait/tracker-unavailable`; "maybe written" (linear exit 5) → read back before any retry. |
| create | `harness/lib/tracker/sync.mjs`: `syncStatus(ctx, event)`, the pending queue (`run.trackerSync[]`), deduplicated comments (marker `<!-- cp:<change-id>:<event> -->`), `linkPr` |
| change | `harness/lib/commands/intake.mjs`, `pr.mjs` (`cmdPublish` → `linkPr` and a comment; `cmdReady` → `in-review`; `cmdClose` → `done`, or `ready` on `--abandon`), `advance.mjs` (retry pending syncs first, then report "tracker sync pending" in `say`) |
| change | `harness/lib/commands/ticket.mjs`: `cp tracker test` lists the Linear workflow states and GitHub labels and validates `status_map`. `cp tracker setup-labels` creates the `cp:*` labels and the `epic` label on GitHub (idempotent). |
| change | Every tracker read writes `context/tracker-cache/<kind>.json` (ticket summaries, releases, epics, fetched-at). Add the path to `.gitignore` through setup. |
| create | `harness/test/tracker-github.test.mjs`, `tracker-linear.test.mjs`: the contract suite run against **recorded CLI fakes**, shim binaries on `PATH` (`test/bin/gh`, `test/bin/linear`) that replay fixtures and record their argv |
| create | `harness/test/tracker-sync.test.mjs` |

## Work breakdown

1. **Spike, done first and committed.** Install linear-cli 4.x locally (`brew install schpet/tap/linear` or `npm i -D @schpet/linear-cli`). Against a scratch Linear team, verify:
   - each command and its JSON output;
   - `linear api` syntax for the issue relations (blocked-by), sub-issue listing and the workflow states of a team;
   - idempotent creation: search by the `cp-meta` client ID in the description with `issue query --search`, and check the latency of the search index. If search lags, store the client ID → key mapping on the planning or run side before retrying.

   Do the same for `gh` sub-issues and milestones. Write `spikes/S07-linear-cli.md`. If a needed capability is missing, propose the fallback (for example dependencies as a `Depends on:` line in the body) and record a V2-D decision.
2. **`exec.mjs`.** Use `execFileSync` with argv arrays only, never a shell. Set a timeout and a stdout size cap.
3. **The GitHub adapter** (mapping §3.1):
   - **Release:** milestone, found by title.
   - **Epic:** an issue with the label `epic` and the title `E-n · …` in the milestone.
   - **Ticket:**
     - an issue in the milestone, attached as a sub-issue of the epic;
     - the body is the ticket v2 render plus the `cp-meta` block;
     - status is a `cp:*` label plus open or closed;
     - `Depends on: #n` lines.
   - **`linkPr`:** a comment with the PR URL. The PR body already says `Closes #n` when `publication.closes_issue: true`.
4. **The Linear adapter** (mapping §3.1):
   - **Release:** a project.
   - **Epic:** a project milestone `E-n · …`.
   - **Ticket:**
     - an issue with `--project` and `--milestone`;
     - the body is the ticket render plus `cp-meta`;
     - status is the workflow state through `status_map`;
     - dependencies per the spike's outcome.
   - **`linkPr`:** `issue link <key> <prUrl>`.
5. **Status sync.**
   - **Triggers:**
     - intake pass → `in-progress`
     - `cp ready` success → `in-review`
     - `cp close` (merged) → `done`
     - `cp close --abandon` → `ready`, plus a comment
     - `cp ticket ready` → `ready`
     - freeze → `draft`
   - **Order.** The runner records its own transition first, then the intent `TRACKER_WRITE_INTENDED`, then calls the adapter, then records completion. A failure leaves the event in `run.trackerSync[]` and is retried at the start of every later runner command for that run. It never blocks delivery.
   - **Comments:** "Started: <plan link>", "PR ready for review: <url>", "Merged". Each is written once, deduplicated by its marker.
6. **External edits.** Content hashing (S03) excludes status and labels, so these writes never invalidate readiness. Add a test that proves it.
7. **Profile.** Validate `tracker.github` / `tracker.linear` and `status_map` at `cp tracker test`. Entry doesn't require a tracker, because `files` is the default.

## Acceptance criteria

- **S07-AC-1** The spike report exists and maps every interface method to an exact command or API call for both trackers, with the JSON shapes. Decisions taken are logged in requirements.md.
- **S07-AC-2** `tracker-contract.test.mjs` passes for `github` and `linear` against the recorded CLI shims. The argv assertions prove `--no-input` and JSON flags, and that no shell is used.
- **S07-AC-3** The status sync moves a ticket through `draft → ready → in-progress → in-review → done` in a flow test with each adapter shim. The comments are written exactly once, even when a command is re-run.
- **S07-AC-4** A tracker outage at `cp ready` doesn't fail the readiness transition. `cp status` and `cp next` `say` "tracker sync pending", and the next runner command completes the sync (AS-v2-9).
- **S07-AC-5** A linear exit 5 on create is followed by a read-back that finds the created issue by client ID, and no duplicate is created.
- **S07-AC-6** An auth failure yields an `operator` action with a plain `say` ("Log in to Linear in your terminal, then tell me to continue"). The agent never asks for the key in chat.
- **S07-AC-7** A status-only or label-only change made by the adapter doesn't change the ticket's content hash.
- **S07-AC-8** `context/tracker-cache/` is written on reads and gitignored.

## Tests

- **New:** `tracker-github.test.mjs`, `tracker-linear.test.mjs`, `tracker-sync.test.mjs`
- **Shim fixtures:** `harness/test/fixtures/tracker/{gh,linear}/*.json`

## Out of scope

- Jira, and other trackers.
- Two-way merge of edits (the tracker wins: R-13).
- Webhooks.

## Handoff to next stages

- S09's `cp-setup` uses `cp tracker test` and `setup-labels`.
- S10 reads `tracker-cache`.
- S11 pilots one tracker end to end.

## Agent brief

> Work stage S07 of the harness v2 rebuild on branch `v2`. Follow `docs/v2/stages/S07-tracker-adapters.md`. Start with the linear-cli and gh spike against scratch workspaces and commit the spike report. Then implement the GitHub and Linear adapters behind the S03 interface, the status sync with an intent-first pending queue, and the recorded-CLI shim tests. Never use a shell, and never ask for an API key in the conversation.

## Completion record

**Commits:** none made by the agent; the orchestrator commits the stage.

**Proof per acceptance criterion**

- **S07-AC-1** `docs/v2/spikes/S07-linear-cli.md`: the live spike (linear-cli 4.1.0, gh 2.95.0), the exact commands and JSON shapes, and a table mapping every interface method to a command for both trackers. Decisions V2-D19 to V2-D21 are in requirements.md.
- **S07-AC-2** `tracker-contract.test.mjs` runs the contract for `files`, `fake`, `github` and `linear` (the last two against the shims `test/bin/gh` and `test/bin/linear`); `tracker-github.test.mjs` and `tracker-linear.test.mjs` re-run it and add the argv tests: every `linear` call carries `--no-input`, every JSON read carries `--json`, a title full of shell metacharacters and a fake `--state=` arrives as one argv element and creates no file, and the process runner source uses `execFileSync` with `shell: false` and nothing else.
- **S07-AC-3** `tracker-sync.test.mjs` "S07-AC-3 [github|linear]": a real run with each adapter shim goes draft → ready → in-progress → in-review → done, with the PR linked; the comments appear once, also when the sync for the same event is run again.
- **S07-AC-4** "S07-AC-4 [github|linear]": the tracker is down at the last `cp ready`; the transition stands, `TRACKER_SYNC_PENDING` is recorded, `cp status` and `cp next` say "Tracker sync pending." and change nothing, `cp advance` retries (still down: says so, not blocked), then completes it and the comment is written once.
- **S07-AC-5** `tracker-linear.test.mjs` "S07-AC-5 [linear]": exit 5 after the issue was made is read back by client ID (one issue, `created: true`), a later retry finds it; exit 5 with nothing made is a wait and the retry creates exactly one. GitHub has the same read-back from the milestone.
- **S07-AC-6** "S07-AC-6 [github|linear]" (adapter errors and the runner): an auth failure becomes an `operator` action with the say "Log in to Linear in your terminal, then tell me to continue." (GitHub: "…GitHub…") from `cp next` and `cp advance`, and no text asks for a key or token. A missing CLI is the same kind of operator action.
- **S07-AC-7** "S07-AC-7 [github|linear]": every status move, a comment, the PR link and a label added by a person leave the content hash alone; a real edit changes it.
- **S07-AC-8** "S07-AC-8 [github|linear]": `cp tracker status` and `cp ticket list` write `context/tracker-cache/<kind>.json` (tickets, releases, epics, fetchedAt); `git check-ignore` confirms it is ignored and `git status` shows nothing.

**Tests:** see the reply that came with this record (full suite results); new files are `tracker-github.test.mjs`, `tracker-linear.test.mjs`, `tracker-sync.test.mjs`; `tracker-contract.test.mjs` and `tracker-files.test.mjs` were extended.

**Deviations from the stage file (small)**

- The pending queue is derived from `TRACKER_SYNC_PENDING` events, not stored as `run.trackerSync[]` (V2-D8 says so; V2-D21).
- The tracker cache directory carries its own `.gitignore` instead of a setup edit (setup is not in this stage's paths; V2-D21). The files tracker writes no cache.
- A merge's pending sync is carried to `context/tracker-cache/sync-pending.jsonl`, because the run folder is archived at close.
- `cp tracker test` rejects (`status-map-invalid`) a status_map the tracker can't honour. A missing Linear state with a fallback type is a warning (V2-D20).
- `linear api` is used only for the client-ID lookup; the spike found `team states`, `issue relation` and `issue view` (children, relations) in 4.1.0.
- The project lock (S03-F1) and the intent-first events are applied in `ticket.mjs` (`cp ticket create|update|ready`) and, with the maintainer's approval, around the freeze's tracker writes in `plan-state.mjs`.

**Decisions:** V2-D19 (dependencies read from both forms, the native one authoritative, cp-meta the mirror and fallback; decided by the maintainer), V2-D20 (Linear state fallback by type), V2-D21 (sync state from events, queue file, self-ignoring cache).

**Smaller choices:** the stage comments read "Started: context/changes/<id>/plan.md (change <id>)", "Draft pull request opened: <url>" (not on GitHub, where the PR link already is a comment), "PR ready for review: <url>", "Merged", "Abandoned: <reason>. The ticket is ready again."; an auth problem found while waiting becomes an operator action only when nothing else waits on the user (`wait` or `done`), otherwise it is added to the `say`; the `sync.comments` and `sync.pr_link` profile flags are honoured; `kind: none` maps to the files tracker (S06-F1); the fake tracker gained `createTicketResult` (S03-F1); GitHub labels are created lazily on the first write and by `cp tracker setup-labels`.

**Fix round (review findings F1 to F5, V2-D19 change)**

- **F1** `TRACKER_WRITE_INTENDED` for a run sync now carries the whole payload (`status`, `comment`, `prUrl`, event, ticket). `pendingSyncs` treats an intent with no later `COMPLETED` or `PENDING` for the same event as pending (code `interrupted`), so the next `cp advance` redoes it; the redo is idempotent (comment marker check, status no-op). Project-level writes (`cp ticket ready`, `trackedWrite`) record an `intent` line in `sync-pending.jsonl` (with a `redo` payload for backlog writes) and a `done` line after; an orphaned intent is replayed by `retryProjectSyncs`, now under the project lock. Tests: "S07-F1 [github|linear]" (intent kept, completion removed, status reverted on Linear, next `cp advance` completes it, one comment) and the project-level orphan test.
- **F2** stale-lock takeover renames the lock directory to a unique name, checks the owner it moved, and only then creates its own; a live lock grabbed by mistake is put back. Test: six processes start on a stale lock and make 30 read-modify-write updates without a lost one.
- **F3** the GitHub PR-link marker is `cp:pr:<16 hex of sha256(url)>`; PR URLs containing `<`, `>` or `"` are refused on both trackers. I did not restrict to `github.com` URLs: GitHub Enterprise hosts and the shim use other hosts. Test: linking twice writes one comment.
- **F4** Linear `findByClient` pages with `pageInfo` (50 per page) until the pages run out, then requires the exact client ID. Test with a page size of 2 and the exact match on the last page.
- **F5** the freeze's tracker writes run inside `withProjectLock`.
- **V2-D19** both adapters read the native form first (`dependencySource`, `dependenciesIgnored` on the ticket); tests for a hand-added relation or line, a hand-removed one, and an unreadable native form falling back to cp-meta. Linear `updateTicket` prunes relations only when the update names `meta.dependencies`; the shim learned `issue relation delete`.

**Notes for later stages**

- S09: `cp tracker test` returns `statuses`, `states` (Linear) or `labels` and `missingLabels` (GitHub), and `warnings[]`; `cp tracker setup-labels` is idempotent. A login problem arrives as `result: wait`, `code: tracker-auth`, with `say`.
- S10: read `context/tracker-cache/<kind>.json` (`schemaVersion: 1`, `kind`, `fetchedAt`, `releases[]`, `epics[{release,id,tickets}]`, `tickets[]` summaries). It is rewritten by `cp tracker status|test` and `cp ticket list` (unfiltered), not by every read.
- S11: pilot with real credentials; the shims are recorded from the spike but cannot prove GitHub's search or Linear's rate limits.
- Linear's `issue create` and `milestone create` have no `--json`; the adapter parses `Created issue <KEY>` and falls back to a lookup by client ID. If a later linear-cli changes that text, creation fails closed with `tracker-response-invalid`.
- Tests are slow (each flow test runs a whole run, 15 to 20 seconds); `tracker-sync.test.mjs` takes about two minutes.

