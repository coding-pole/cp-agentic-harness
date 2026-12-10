# Harness v2 requirements

**Status:** agreed with the maintainer in a Q&A on 2026-12-08 · Every stage cites these IDs. A change to a requirement goes through the [decisions log](#decisions-log).

## Source observations

These are the maintainer's observations that started v2 (translated from Polish):

1. **No clear split between product planning and building.** Without tickets or a roadmap after setup, the work keeps going back to the PRD, which should not contain implementation details.
2. **The documentation is mostly the PRD.** There should be a clear split: broad product requirements (PRD), tech stack, technical requirements (architecture and so on), and the product requirements for the next phases (MVP, post-MVP), tickets, non-functional requirements, and so on.
3. **Initial documentation should be separate from building.** The first phase should produce documentation and tickets for a specific product version (MVP, PoC, or whatever was agreed). Building should work 90% on tickets: groom them until they are ready to develop, with minimal PRD changes when needed. The PRD should not be detailed, because detail makes it change all the time.
4. **Ticket management.** Plain files in the repository are fine when there is no tracker, but a tracker should be possible. Start with adapters for Linear and GitHub Issues.
5. **Scripts.** While working with the harness, the agent keeps pushing the user to call scripts with awkward syntax by hand. A confirmation in the conversation should be enough, without going into which script or command to run.

## Requirements

### Phases

| ID | Requirement |
| --- | --- |
| R-1 | The harness has two modes. **Product planning** works per release and produces documents plus a backlog. **Delivery** works per ticket and produces a PR ready for human approval. |
| R-2 | Product planning is a **lightweight conversational mode** with no runner gates. It is **resumable across sessions** through a small planning state file (stage, open questions, accepted documents with hashes). |
| R-3 | In planning, the user **accepts each document in the conversation** before the next one starts (vision → release → NFR → tech → backlog). At the end, **one package freeze** publishes the tickets to the tracker or to the file backlog. |
| R-5 | The required document set **depends on the release kind**. A `poc` needs a short PRD, the release document and the stack. An `mvp` needs the full set. A later release needs a new release document, plus tech document updates only when needed. |
| R-6 | **Brownfield planning** reverse-engineers `stack.md`, `architecture.md`, `nfr.md` and a PRD draft from the code, the existing docs and the tracker. Gaps go through a questionnaire, then normal release planning follows. |

### Documents

| ID | Requirement |
| --- | --- |
| R-4 | The documentation is split as follows:<br>• `context/product/prd.md`: short and stable. Vision, problem, personas, goals, non-goals.<br>• `context/product/releases/<release>.md`: scope, capabilities, epics, release success criteria.<br>• `context/product/nfr.md`<br>• `context/tech/stack.md`<br>• `context/tech/architecture.md`<br>• `context/tech/adr/`<br>• `context/backlog/`: only without a tracker. |
| R-7 | The **roadmap is removed**. The hierarchy is **Release → Epic → Ticket**, and today's roadmap milestone becomes an epic. Epic order and dependencies live in the release document. |
| R-12 | A product change found during grooming or delivery lands **at the lowest proper level**:<br>• A detail stays in the ticket.<br>• A release scope change goes to the release document.<br>• A change to vision, goals or non-goals goes to the PRD.<br>• A technical decision goes to `architecture.md` or an ADR.<br>Only the changed document is approved, in the conversation. |

### Backlog and tracker

| ID | Requirement |
| --- | --- |
| R-8 | **Grooming is a separate step** and works on one ticket or a batch. A delivery run started on a ticket that isn't ready grooms it as the run's first stage. |
| R-9 | **Definition of ready:**<br>• Required: outcome, scope, exclusions, and acceptance criteria with stable `AC-n` IDs.<br>• Optional: dependencies and technical notes. |
| R-10 | **Confirming a ticket as ready is the requirements approval** for delivery. The approval is bound to a hash of the ticket's content. A run doesn't ask again when the content is unchanged. When someone edited the ticket after it became ready, the run shows the diff and asks. |
| R-11 | **Every run starts from a ticket.** Work from outside the backlog (a bug, an idea, a small fix) first becomes a ticket that the agent creates from the conversation. It gets a quick grooming, then the run starts. |
| R-13 | When a tracker is configured, **the tracker is the source of truth** for tickets. A run works from a frozen snapshot. Without a tracker, the file backlog in the repository plays that role. |
| R-14 | The runner holds the tracker adapters:<br>• **GitHub Issues** through the `gh` CLI<br>• **Linear** through the [`schpet/linear-cli`](https://github.com/schpet/linear-cli) CLI<br>• a **file** adapter<br>Each adapter has a fake for tests. |
| R-15 | **Automatic status sync** moves a ticket Ready → In Progress (run start) → In Review (PR ready) → Done (merge or close). It also adds the PR link and short stage comments. The profile maps the statuses. |

### Delivery

| ID | Requirement |
| --- | --- |
| R-16 | **Delivery rigor stays.** Gates, sha pins, repair budgets and fresh-context review are unchanged. The light route stays: a small ready ticket gets one plan approval and no separate plan review. |
| R-20 | **Parallel runs** are allowed for independent tickets. Each run has its own git worktree. Document changes travel in the ticket's PR and are merged normally. Tickets that depend on each other never run in parallel. |

### Interface

| ID | Requirement |
| --- | --- |
| R-17 | **The agent never asks the user to run a command and never shows command syntax.** The user confirms decisions in the conversation, and the agent calls the runner itself. |
| R-18 | **Stage skills work standalone.** Invoking one (grooming, planning, implementation) needs no manual `cp start`. The attempt opens itself, and the runner still validates the step. |
| R-19 | **Setup is one command.** Onboarding, tracker connection, upgrades and starting the UI then happen in the conversation. |
| R-21 | The **Harness UI** shows the documents, releases, epics and backlog, read from the file backlog or from the tracker cache, instead of the roadmap. |

### Delivery of v2 itself

| ID | Requirement |
| --- | --- |
| R-22 | `cp-workflow@2` is a **breaking** change with an **agent-led migrator**. The migrator splits the PRD into the new documents and turns the roadmap into a release with epics and a backlog. Runs still on `cp-workflow@1` are finished before migrating, and the migrator refuses while any are open. |
| R-23 | v2 ships as **one release**. |

## Decisions log

| ID | Date | Decision | Why |
| --- | --- | --- | --- |
| V2-D1 | 2026-12-08 | Planning is conversational without runner gates (R-2). Delivery keeps the runner. | The maintainer chose a light planning mode, and the runner's value lies in delivery evidence. |
| V2-D2 | 2026-12-08 | The tracker is the source of truth for tickets. Readiness approvals and planning state stay in the repository. | A tracker can't hold a tamper-evident approval, and the repository can. |
| V2-D3 | 2026-12-08 | In file mode, ticket status is **derived** (from readiness records plus run state) rather than written by runs. | Parallel runs in worktrees would otherwise fight over one status file on the primary checkout. |
| V2-D4 | 2026-12-08 | Version `0.6.0`, `cp-workflow@2`. Runs on `cp-workflow@1` are not resumable by the v2 runner. | Pre-1.0 policy allows breaking minors ([versioning.md](../versioning.md)), and the maintainer chose breaking plus migration. |
| V2-D5 | 2026-12-08 | Freezing a planning package and confirming a ticket as ready make a **local commit** of the documents and readiness records. They never push. A push happens only on the user's explicit request. | Readiness hashes must reach the worktrees of later runs, and committing keeps the user away from manual git steps. **Confirmed by the maintainer on 2026-12-08 (S00).** |
| V2-D6 | 2026-12-08 | The freeze and ready commits (V2-D5) take explicit pathspecs of the files they own and carry the trailers `CP-Freeze: <release>` and `CP-Ready: <ticket>`. Recovery adopts a commit that has the trailer. | The user may have unrelated changes in the primary checkout, and recovery needs to recognise a commit that already exists. Raised by S00. |
| V2-D7 | 2026-12-08 | A document change is `doc-changes/D<n>.md` (validated frontmatter plus the old → new text) and `D<n>.patch`, as in the architecture. No separate JSON file. | Keeps the architecture's file list, and `doc-change.schema.json` validates the frontmatter. Raised by S00. |
| V2-D8 | 2026-12-08 | `run.json` for `cp-workflow@2` has `schemaVersion: 2`, `source.kind` is always `ticket`, and `pins.docs` replaces the PRD and roadmap pins. Tracker sync state is derived from `TRACKER_SYNC_PENDING` events and isn't stored in `run.json`. | A schema version that tells the two run formats apart, and no new state to reconcile. Raised by S00. |
| V2-D9 | 2026-12-08 | The first push is a `publish` decision (repository, base, branch), recorded as `approvals/<seq>-publish.json`. `cp publish` refuses the first push without a matching approval (`publish-authorization-required`). Declining blocks the run (`publish-declined`). Later pushes need no approval. Raised by S01. | Makes "ask before the first push" a runner guarantee instead of a skill rule (R-17). |
| V2-D10 | 2026-12-08 | `cp-new` calls `cp new` itself instead of handing the command to the user or to `cp-run`. Confirmed by the maintainer. Raised by S01. | No skill may show or hand a command to the user (R-17, S01-AC-6), and the user's request to start a change is the authorization. It is the one state-changing call a stage skill makes besides `cp attempt` and `cp advance`. |
| V2-D11 | 2026-12-08 | A file-backlog ticket keeps no `client_id` in its frontmatter (the schema has no field, and contracts §4.6 says `cpMeta` is `null` for files). Idempotent creation is backed by a hidden index `context/backlog/.clients.json` (`clientId` → ticket ID), written before the ticket file so a crash retries onto the same ID. Raised by S03. Accepted by the maintainer (2026-12-09). | Keeps the ticket schema unchanged. Tracker adapters carry `client_id` in `cp-meta` as designed. |
| V2-D12 | 2026-12-09 | The planning question ledger (`context/planning/<rel>/questions.json`) is `{schemaVersion: 1, release, questions[]}` with the v1 question fields and `PQ-<n>` IDs (`release` replaces `changeId`), validated in code because no schema file exists yet. A backlog-draft ticket is `### <clientId> · <title>` followed by the labelled lines `Outcome:`, `Scope:`, `Depends on:` and `Light candidate:`; the ticket ID is the client ID. Raised by S04. Accepted by the maintainer (schema to follow when S10 reads the ledger). | The stage file fixes the headings but not the fields. Labelled lines are parseable and readable in one list; the client ID makes a retried freeze idempotent. Awaiting the maintainer's confirmation. |
| V2-D13 | 2026-12-09 | Project-level doc changes (`cp doc-change propose|show|apply|reject`) live in `context/planning/doc-changes/D<n>.md` and `.patch` (a one-hunk unified diff of the whole file against `base_revision`). The ticket that raised the change is kept on a `Ticket:` line in the body because the schema has no field for it. Applying needs `--relay conversation`, leaves an accepted document changed-since-accepted (it needs `cp plan-state accept` again before the next freeze) and is committed by the next readiness commit. Raised by S05. Confirmed by the maintainer. | The stage file fixes the paths but not the patch form, the ticket link or the commit point. |
| V2-D14 | 2026-12-09 | `cp ticket ready` takes several `--ref/--hash` pairs. When any is refused the result is `reject` / `ready-partial` (exit 13) with a per-ticket `results[]`, and the tickets that passed stay recorded. `cp ticket create --ad-hoc` requires an epic, or `none` only in the unplanned release. Raised by S05. Confirmed by the maintainer. | Gives a batch confirmation a defined partial outcome (S05-AC-2) and makes the ad-hoc epic rule (S05-AC-4) a runner check. |
| V2-D15 | 2026-12-09 | A run records the ticket it started from as `source: {kind: "ticket", ref, revision}`. `revision` is the ticket's content hash at the last freeze; the stage file's `source.contentHash` is not used. A ticket edited after its readiness record sends the run back to intake (`reopenIntake`), also on the light route. Raised by S06. | One name for one value across `run.json`, readiness records and the decision diff, and an edited ticket must never reach planning on stale requirements. |
| V2-D16 | 2026-12-09 | In-run grooming is a `cp-groom` skill action with `mode: "in-run"` (the action schema allows no extra fields), and `cp-groom` has a `handoff` subcommand that writes `handoffs/groom-a<n>.json`. A groom handoff has no inputs or outputs; the ticket changes through `cp ticket`. Raised by S06. | Keeps the action schema closed and gives the groom attempt the same validated handoff as every other skill. |
| V2-D17 | 2026-12-09 | A handoff may list `docChanges[]` only with status `needs-input`. The runner then waits (`doc-change-pending`) and shows a `doc-change` decision. Approval applies the patch in the worktree, moves `pins.docs`, and makes the document path a scope extension for this change; rejection leaves the documents untouched. A review Fix route may be `doc-change`. Raised by S06. | A step that needs a document changed cannot also finish, and the document must travel in the PR commit rather than outside it. |
| V2-D18 | 2026-12-09 | Plan checks against the frozen documents are advisory: two NFR checks are warnings (plan) or check M12 notes (plan review), never errors: an NFR in the frozen NFR document that the plan neither cites nor rules out, and an NFR ID the plan cites that is absent from the frozen NFR document. `product-gap` (alias `product-decision`) routes a planning step back to intake. Raised by S06. | The frozen documents are context for the plan, and the user already approved the ticket; a hard error would block delivery on prose style. |
| V2-D19 | 2026-12-09 | A ticket's dependencies are read from both forms on GitHub and Linear: the tracker's native form (a Linear "blocked by" relation, a `Depends on: #n` line at the top of a GitHub body) and the `cp-meta` block. When the native form is present and readable it is authoritative, because it is what a human edits; `cp-meta` is the harness's mirror and the fallback when the native form can't be read (no relation list in the Linear view; a `Depends on:` line with entries but no valid issue number). When they differ the ticket's dependencies are the native ones, and the next harness write brings `cp-meta` back in line. Dependencies are part of the content hash, so a hand edit in the tracker makes a ready ticket changed-since-ready and readiness must be confirmed again: humans decide. Native IDs are validated strictly (Linear issue key, GitHub issue number); malformed ones are ignored and reported as data (`dependenciesIgnored`). Decided by the maintainer (changed from "read cp-meta only"). | A person who adds or removes a dependency in the tracker expects it to count. The hash change is the intended safeguard. A harness-driven change of dependencies is written to the native form too (Linear relations are added and removed). `linear api` is needed only for the client-ID lookup (a database filter, not the search index). |
| V2-D20 | 2026-12-09 | When the Linear team has no workflow state with the name the `status_map` gives (the scratch team has no `In Review`), the adapter uses the first state of the same type (`in-review` → `In Progress`), reads it back as the status it stands for, and `cp tracker test` says so in plain words. A status with no state of that type is a `status-map-invalid` rejection at `cp tracker test`. Raised by S07 (spike). Awaiting the maintainer's confirmation. | Linear's default workflow has no `In Review`; failing every delivery sync would be worse than a coarser state. |
| V2-D21 | 2026-12-09 | Tracker sync state follows V2-D8: the pending queue is derived from `TRACKER_SYNC_PENDING` events in the run's `events.jsonl` (a later `TRACKER_WRITE_COMPLETED` with `op: sync` clears it), not stored as `run.trackerSync[]` in `run.json`. A sync outside a run, or one that must outlive the run folder (the merge, whose folder is archived), is queued in `context/tracker-cache/sync-pending.jsonl`. `context/tracker-cache/` carries its own `.gitignore` (`*`), so no setup edit to the repository's `.gitignore` is needed. The files tracker has no sync and no cache. Raised by S07. Awaiting the maintainer's confirmation. | Reuses the confirmed run format, avoids a second state to reconcile, and makes the cache ignorable without touching a file the harness doesn't own. |
| V2-D22 | 2026-12-09 | Parallel runs: (1) `docs-drifted` is a `check` repair, not a `waiting` blocker (the stage file and AC-5 say "repair"; contracts-v2 §4.2 is updated). At `cp ready` the runner compares each pinned document on the base branch with the one at the branch's fork point; when the base moved it and the branch lacks the change, the runner itself merges the base into the branch (a skill never commits, and the publish step pushes without force, so a merge, not a rebase), opens the repair, and `cp verify` re-takes `pins.docs` from the branch and drops the earlier reviews. A conflict is left unmerged to the repair step. A fresh implementation review of the new head clears it; re-taking the pins alone does not. (2) The run lock and the other project locks live under the git common directory (`cp/locks/`), not in the change folder, so they are never committed and survive `cp close` moving the folder. A lock of a dead process on this host is broken at once; a lock of another host only after `staleAfterSeconds` (600); a live owner's lock is never broken. (3) `qa.port_range` ports are reserved in `<git-common>/cp/qa-ports/<port>.json` and recorded as `port` in `evidence/qa-env-<sha7>.json` (the schema gains an optional `port`). Raised by S08. Confirmed by the maintainer (2026-12-10). | A merge keeps pushed history, which the runner's plain push needs; the skill-never-commits rule and the checkpoint scope gate make an agent-made merge unworkable. Locks outside the change folder avoid committing them or losing them to the archive move. |

Add new decisions below, with the stage that raised them.
