---
id: S07
title: Tracker adapters and status sync
status: todo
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

_To be filled by the agent._
