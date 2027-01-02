# Changelog

Release policy and upgrade steps: [docs/versioning.md](docs/versioning.md).

## 0.7.2 — 2027-01-02

### Fixed

- **Browser QA works with per-run ports.** With `qa.port_range`, the runner starts the app on a port it picks and fills it in for `${port}` in the profile. `cp-qa` compared the app's address with the unfilled `qa.base_url`, so every browser check blocked with `qa-env-mismatch` before it opened a browser. The skill now uses the runner's own rule for the expected address (`qaBaseUrl`, exported from `harness/lib/commands/pr.mjs`), and `inspect` also prints the port. An app at another address still blocks. The runner and skill must be installed together.

Upgrading from 0.7.1 needs no migration. A run whose browser check stopped for this reason continues with a new check.

## 0.7.1 — 2027-01-01

### Fixed

- **The limit of parallel runs can change while runs are open** (part of [#4](https://github.com/coding-pole/cp-agentic-harness/issues/4)). A run pins the whole repository profile, so raising `parallel.max_active_runs` stopped every open run with `profile-drift`, and only abandoning it helped. `parallel` decides only whether a new run may start, so the runner and the skills now ignore a difference in that section (and in comments). They compare with the profile at the run's base commit, whose hash must be the pin. A change to any other section still stops the run.

Upgrading from 0.7.0 needs no migration.

## 0.7.0 — 2027-01-01

### Added

- **`cp sync <id>` brings the base branch into an open pull request** ([#2](https://github.com/coding-pole/cp-agentic-harness/issues/2)). Until now a pull request that conflicted with its base after another one merged had no supported way out: skills may not commit, and the runner refuses a head it did not make. The runner now makes the merge commit itself, in `pr-checks` and `ready-for-human-approval` (a ready pull request goes back to a draft). A clean merge continues with the full check. A conflict is committed with its markers and opens a `check` repair; its checkpoint and `cp verify` refuse while a marker of that merge is left, so nothing unresolved is pushed. CI, the implementation review and every QA result are repeated on the merged code. A conflict in a protected path is refused before anything changes. `--dry-run` shows the result without writing. `cp-run`, `cp-queue` and `cp-implement` describe when and how to use it.

### Fixed

- **A conflict during a `docs-drifted` merge can be resolved.** The runner aborted the merge and asked the repair step to resolve a conflict it had no way to see or commit. It now uses the same merge as `cp sync`.
- **After a base merge the review covers only the change.** `cp-impl-review` and `cp-qa` compared with the frozen base commit, so merged work of other changes appeared in the diff and failed the scope check (M4). They now compare with the merged base commit (`repository.syncedBaseSha`, shown as `base.diffFrom`).

Upgrading from 0.6.x needs no migration. Runs that are open can continue and can use `cp sync`. Merging the base needs Git 2.38 or newer.

## 0.6.3 — 2026-12-31

### Fixed

- **A red the gate refuses is never carried or cited.** cp-tdd carried every valid red of the latest earlier attempt into a new attempt and cited the first one. A red recorded before 0.6.2 in a repository with tracked ignored files has a tree the I5 gate refuses, so it was carried, cited again, and the step could not pass even after a fresh red. The script now applies the gate's own red-tree check (`redTreeErrors`, exported from `harness/lib/commands/tdd.mjs` and used by the gate for the cited red): it carries runs only from the first red whose tree the gate accepts, drops a carried red whose tree is not a git tree, and cites the first accepted red, in a new attempt or the same one. Until an accepted red exists, production code still blocks `red` (`impl-before-red`), `green` answers `no-red`, and the handoff names the refused red. The gate is as strict as before. The runner and skill must be installed together (the skill needs `TDD_GATE_REV` 9.3).

Upgrading from 0.6.2 or 0.6.1 needs no migration. For a `Skill: tdd` step refused with "red run N's tree changes files that are not test paths" because of tracked ignored files: upgrade, then start a new attempt of the step (or stay in the open one). The refused red is no longer carried or cited, so `inspect` answers `resume-without-red`: revert the step's production edits, record the red again, implement again, then run green and check. The new red is the one the handoff cites.

## 0.6.2 — 2026-12-31

### Fixed

- **Red trees keep tracked files that `.gitignore` lists.** cp-tdd wrote a red run's `redTree` from an empty temporary index, so a file tracked at `HEAD` that also matches `.gitignore` (an Expo repository's `expo-env.d.ts`, for example) was left out of the tree. The I5 gate then read it as a deleted non-test path and refused every red run in such a repository ("red run 1's tree changes files that are not test paths"). The temporary index is now seeded from `HEAD` before `git add -A`, so the red tree holds the same content the real index would stage: tracked files stay, new ignored files stay out, and modifications and deletions are still recorded. The gate is unchanged and still refuses a red tree that changes a non-test path.

Upgrading from 0.6.1 needs no migration. A red run recorded before the upgrade keeps the tree it cited, and the gate still refuses it. On 0.6.2 that red was carried into later attempts and cited first, so the step could not recover; upgrade to 0.6.3, which drops it (see 0.6.3 for what to do).

## 0.6.1 — 2026-12-23

### Fixed

- **Greenfield detection ignores the installed skills.** `codeFiles()` counted the installed `cp-*` skills (`.claude/skills/cp-*/scripts/`, everything under `.agents/skills/cp-*`) as application code, which turned off the greenfield route in a freshly set-up empty repository. `<skills dir>/cp-<name>` for every supported agent is now exempt, symlinks from `setup.mjs --link` included. Other files in those directories still count as code. A custom `--skills-dir` is not recorded anywhere and is still counted ([#19](https://github.com/coding-pole/cp-agentic-harness/issues/19)).

Upgrading from 0.6.0 needs no migration.

## 0.6.0 — 2026-12-14

**Breaking.** The workflow is `cp-workflow@2`. The runner and skills must be installed together. Finish or abandon open `cp-workflow@1` runs on their original runner before upgrading. The v2 runner cannot resume them.

### Breaking

- **A run starts from a ticket.** `cp new --ticket <ref>` takes `files:MVP-001`, `github:42` or `linear:ENG-12`. `run.json` has `schemaVersion: 2` and `workflowVersion: cp-workflow@2`, `source.kind` is always `ticket`, and `pins.docs` (the documents the ticket references, with their hashes) replaces the PRD and roadmap pins. A run of the older format is refused with `workflow-unsupported` and left untouched.
- **Runner stages removed:** `new`, `baseline`, `shaping`, `sequencing` and `requirements`. The run now begins at `intake`, with `requirements-approval` only when a ticket changed after it was confirmed as ready. A product gap returns the run to `intake` for re-grooming.
- **Runner logic removed:** the PRD gate, the roadmap gate and its status sync, the one-change-per-roadmap rule, and `context/foundation/`. The documents now live in `context/product/` and `context/tech/` (see Added).
- **Commands removed:** `cp gate <id> baseline`, `cp light` (the light route is decided at intake from the ticket) and `cp answer` for discovery questions (planning questions go through `cp plan-state`).
- **Skills removed:** `cp-new`, `cp-shape`, `cp-prd`, `cp-roadmap` and `cp-ticket`. `cp-vision`, `cp-release`, `cp-backlog` and `cp-groom` replace them, and the interview technique of `cp-shape` moved to a shared reference.
- **Change folder.** `discovery/`, `requirements/ticket.md`, `requirements/split/`, `handoff/prd.md` and `handoff/roadmap.md` are gone. `doc-changes/`, `handoff/requirements.md` (the canonical ticket rendering) and `handoff/docs/` (byte copies of the pinned documents) are new.
- **Repository profile `schema_version: 2`.** `tracker.read_only` is removed. `tracker.kind` is `files`, `github` or `linear` (with `github`, `linear`, `status_map` and `sync`), and `backlog.unplanned_release`, `parallel.max_active_runs` and `qa.port_range` are new. A version 1 profile is converted by the migration.
- **The first push needs a recorded decision.** The `publish` decision names the repository, base and branch. Without it the runner refuses the first push with `publish-authorization-required`; declining blocks the run. Later pushes need none.
- **Tickets have a new format and a readiness record.** A ticket has an outcome, scope, exclusions and acceptance criteria with verify kinds. Confirming it as ready writes `context/readiness/<id>.json` and a snapshot bound to the content hash; a ticket edited afterwards is no longer ready. A batch confirmation that is partly refused answers `ready-partial` and keeps the tickets that passed.
- **Run and project locks** live under the Git common directory (`cp/locks/`), not in the change folder. QA ports are reserved per run from `qa.port_range`.
- **The Harness UI.** The Roadmap view and `/api/roadmap` are gone. `/api/documents` returns the product and tech documents (`path, kind, version, status, changedSinceAccepted, warnings`), and the Documents page is the Product view.
- **README and docs.** The README describes v2 only. The runner command walkthrough moved to `harness/README.md`. `docs/contracts.md` is now the `cp-workflow@2` contract, and the old one is `docs/contracts-v1.md`. `docs/product-discovery.md` is `docs/product-planning.md`.

### Added

- **Two modes.** Product planning (`cp-product`) leads a release (`poc`, `mvp` or `release`) to accepted documents and a frozen backlog. Delivery (`cp-run`, `cp-queue`) works one ticket at a time, or independent tickets in parallel.
- **Document model.** `product/prd.md` (the vision), `product/releases/<release>.md` (scope and epics `E-n`), `product/nfr.md` (`NFR-n`), `tech/stack.md`, `tech/architecture.md` and `tech/adr/`. Each has a version, a history and an acceptance that a later edit invalidates. Skills: `cp-vision`, `cp-release`, `cp-nfr`, `cp-architecture`, `cp-backlog`, and `cp-tech-stack-selector` now writes `tech/stack.md`. A product that already exists is documented from its code and docs, with evidence for each statement.
- **Grooming.** `cp-groom` completes tickets in a single run or a batch, asks the user the product questions, proposes document changes above ticket level, and records the user's confirmation. A request with no ticket is drafted as one (the `unplanned` release by default).
- **Document changes during delivery.** A run can propose a change to a document above the ticket. The user decides, the patch is applied in the worktree and travels in the pull request.
- **Trackers.** The file backlog, GitHub Issues (through `gh`) and Linear (through `linear`, 4.0.0 or newer), with status sync (in progress, in review, done), the pull request link and comments, a retry queue for failed writes, and `cp tracker migrate` to move a file backlog into a tracker.
- **Parallel runs** for independent tickets, with per-run QA ports, a refusal while a blocking ticket is in an active run (`dependency-active`), a limit from the profile (`parallel-limit`) and a repair when a merged document change drifts a pinned document (`docs-drifted`).
- **A conversation-only interface.** `cp next`, `cp advance` and `cp attempt` give the agent one structured action at a time, and skills open and close their own attempts. A lint over every `SKILL.md`, the README and the user-facing docs enforces that no skill or doc tells the user to type a runner command.
- **One-command setup and `cp-setup`.** `node setup.mjs <repo>` prints one line; the rest (onboarding, tracker, status mapping, upgrade, the UI) is a conversation. `cp upgrade` backs up, installs and rolls back on failure.
- **`cp-migrate`** and `cp migrate plan|apply` for repositories that used `cp-workflow@1` (see Migration).
- **`cp close <id> --abandon --reason "…"` retires an open `cp-workflow@1` run** (marked closed, files kept, who and why recorded), so it no longer blocks the migration; the agent asks the user first.
- **A PRD-only repository can be migrated with the user's own epics:** the plan's `epics` may be written by `cp-migrate` and are validated (`plan-invalid`).
- **Harness UI.** Product, Releases (release, epics, tickets, runs) and Backlog (ready, draft, blocked, eligible now) views, read from the file backlog or the tracker cache, and a refreshed `cp ui --sample`.
- **Maintainer commands:** `cp docs check`, `cp plan-state`, `cp ticket`, `cp doc-change`, `cp tracker`, `cp upgrade`, `cp migrate`.

### Changed

- `cp-run` is rewritten around `cp next` and `cp advance` and routes unticketed requests to `cp-groom`. `cp-queue` proposes ready tickets from the backlog. `cp-plan` and `cp-plan-review` read the ticket snapshot, the release's epic, the NFRs, the architecture and the decision records, and cite the NFRs they address. `cp-onboard` has a setup mode and writes the version 2 profile.
- Delivery rigor is unchanged: revision pins, evidence bound to the code tree and the exact CI head, scope gates, repair budgets, fresh-context review, intent-before-action recovery and "the harness never merges".

### Removed

- The pieces listed under Breaking (stages, gates, commands, skills, `context/foundation/`, the Roadmap view). `harness/lib/roadmap.mjs` stays only as a parser for the UI's change-evidence catalog.

### Migration

From `0.5.x` (details in [docs/versioning.md](docs/versioning.md#upgrade-from-05x)):

1. **Finish the runs.** Merge or close each open change's pull request and finish or abandon the change with the `0.5.x` runner that started it.
2. **Upgrade.** Run `node setup.mjs <repo> --force` from a `0.6.0` clone with the original agent and custom skills directory options. Review and commit the updated runner and skills.
3. **Migrate.** Tell your agent "migrate this repository to v2". `cp-migrate` splits the PRD (vision, non-functional requirements, capability notes in a release document), turns milestones into epics, open slices into draft tickets and done slices into the release history, moves the tech stack, links the ADRs, converts the profile, and archives the old files in `context/.v1-archive/`. You accept each document and freeze the package.
4. **Optionally connect a tracker** ("connect Linear"), then **groom** the draft tickets.

If you already installed v2 with a v1 run open, migration lists the remaining runs. With your approval and a reason, the agent can retire each run with `cp close <id> --abandon --reason "…"`. Its files and pull request stay in place.

### Fixed in review

- Run intake, queue selection, readiness and the UI match bare and qualified ticket references in the appropriate tracker namespace. Merged run records, including committed mirrors in fresh clones, satisfy file backlog dependencies.
- Backlog moves to GitHub or Linear preserve and verify blocking dependencies, including on retries and tickets created in an earlier move. Additive repairs preserve existing issue content and relations. The file backlog stays available when any dependency remains unresolved.
- Tracker retries preserve the latest ticket status across runs and queues while still sending pending comments and pull request links.
- Resuming an interrupted document-change decision completes the recorded approval or rejection. An approved patch is applied once and the run's document pin is brought up to date.
- The installer writes `cp-workflow@2` to `VERSION.json` from the runner's shared workflow constant. Repeating setup also repairs stale metadata when the installed content already matches ([#12](https://github.com/coding-pole/cp-agentic-harness/issues/12)).

### Known limitations

Found in the two v2 pilots ([docs/v2/pilots.md](docs/v2/pilots.md)). None blocks delivery; each has a workaround and a tracking issue.

- **Plan format.** The plan template and `plan-format.md` don't list every section the plan check requires, so the first check of a plan usually fails and names what is missing ([#1](https://github.com/coding-pole/cp-agentic-harness/issues/1)).
- **Code merge conflicts.** There is no runner-managed way to resolve a conflict with the base branch in code files. Repair the change on the same pull request through feedback ([#2](https://github.com/coding-pole/cp-agentic-harness/issues/2)).
- **Greenfield start.** The full check must be set before code exists, and an empty remote needs `main` pushed before the first pull request ([#3](https://github.com/coding-pole/cp-agentic-harness/issues/3)).
- **Profile drift.** An approved profile change mid-run can't be re-pinned, so the run is abandoned and restarted; after a migration, the first run may ask for onboarding again ([#4](https://github.com/coding-pole/cp-agentic-harness/issues/4)).
- **Closing a merged run.** Close the change before pulling the base branch ([#5](https://github.com/coding-pole/cp-agentic-harness/issues/5)).
- **Git identity.** Set a git user name and email before setup and the planning freeze ([#6](https://github.com/coding-pole/cp-agentic-harness/issues/6)).
- **Agent-facing inputs.** Some JSON inputs and report fields are not described in the skills, so agents find them through the runner's error messages ([#7](https://github.com/coding-pole/cp-agentic-harness/issues/7)).
- **Planning.** Documents are accepted one at a time, and some questions are asked twice ([#8](https://github.com/coding-pole/cp-agentic-harness/issues/8)); the planning event log stays uncommitted after the freeze ([#9](https://github.com/coding-pole/cp-agentic-harness/issues/9)).
- **Pull request evidence.** The body names the checked commit rather than the head, and a repository with no CI passes the CI gate ([#10](https://github.com/coding-pole/cp-agentic-harness/issues/10)); one handoff field can show a runner command ([#11](https://github.com/coding-pole/cp-agentic-harness/issues/11)).
- **Upgrade from 0.5.x.** The upgrade has no preview, doesn't warn about open runs, and leaves the old v1 skills installed ([#13](https://github.com/coding-pole/cp-agentic-harness/issues/13)).
- **Migrated documents.** Capability notes come over as raw paragraphs, and the stack and architecture documents need filling in with their skills ([#14](https://github.com/coding-pole/cp-agentic-harness/issues/14)).
- **Linear CLI 4.0.** The tracker reference doesn't mention that `linear issue list` was removed ([#15](https://github.com/coding-pole/cp-agentic-harness/issues/15)).
- **Migration plan checks.** Some edge cases in plan epics and in retiring an old run are not yet validated ([#16](https://github.com/coding-pole/cp-agentic-harness/issues/16)).

## 0.5.0 — 2026-12-08

Compatible feature. Existing runs resume unchanged; `runnerHash` excludes `ui/`. Reinstall with `setup.mjs --force` (runner and skills together).

### Added

- **`cp ui`** serves the read-only Harness UI (`--port <n>`, default 4317 with a free-port fallback; `--open`). It works from the primary checkout or a linked worktree, which it selects in the Git view.
- **Auto-refresh.** The page updates itself every 2 s, with a Live indicator and a Pause toggle. `GET /api/version` returns a stat-only fingerprint of the displayed data.
- **`cp ui --sample`** serves the temporary Order Desk sample project and removes it on exit.

### Changed

- The UI moved from `workspace/` to `harness/ui/` and installs into `.cp/harness/ui/`.
- `VERSION.json` records `uiHash`, so a UI-only change reinstalls without `--force`.
- The Git page's Refresh button is replaced by the Live indicator.
- User-facing naming is "Harness UI" instead of "workspace".

### Removed

- `npm run workspace` and `npm run test:workspace`, and the README's inline demo recipe. `test:ui` is now part of `npm test`.

## 0.4.0 — 2026-12-07

Compatible change (decision D-11). Existing runs resume unchanged. Reinstall with `setup.mjs --force` (runner and skills together).

### Changed

- **Decisions record no name.** `cp approve`, `cp decide`, `cp answer`, `cp qa --manual`, `cp revise`, `cp retire` and `cp disable`/`cp enable` no longer take `--approver` or `--by`. Approval records, ledger answers, manual QA entries, feedback records, the kill switch and their events no longer carry `approver`, `by` or `answeredBy`. Git history is the trace. Approvals keep `source` (`cp approve` or `cp decide`) and `relay`.
- **The human/agent distinction stays.** `cp revise --agent` marks an agent-initiated revision (`initiatedBy: agent`). `--drop` and clearing `budget-exhausted` stay human-only (D-3).
- Skills no longer ask for the user's name before relaying a decision.

### Compatibility

- The old flags are accepted and ignored. A legacy `cp revise --by agent` means `--agent`.
- The name fields are optional in the schemas, so records written by 0.3.x and earlier still validate and still satisfy every gate.

## 0.3.1 — 2026-12-07

Compatible fix. Existing runs resume unchanged. Reinstall with `setup.mjs --force` (runner and skills together).

### Fixed

- **Checkpoints from before 0.3.0 now carry forward after a plan revision.** Checkpoints made by 0.1.x or 0.2.x record only `planHash`. In 0.3.0 the carry skipped every such checkpoint ("has no recorded requirements hash: re-implement"), so the first replan or amendment after the upgrade restarted the run at P1. An amendment's R step never opened. The runner now recovers the missing hashes from evidence:
  - `requirementsHash`: the last `FROZEN` snapshot before the checkpoint's commit event, with no snapshot invalidation in between. It must agree with the `requirements_sha256` of the plan the checkpoint was made under.
  - `phaseHash`: the plan bytes at the checkpoint's `planHash`, found in `amendments/A<n>.base-plan.md`, in the `plan.md` committed with the checkpoint, or in `plan-history/*.md`. A source counts only when its revision hash matches.

  The recovered hashes are written back onto `evidence/checkpoints/P<n>.json` under a new optional `recovered` field that names the sources, so recovery runs once. `CHECKPOINT_CARRIED` carries `recovered` too. A checkpoint with no such evidence, or made under other requirements, is still re-implemented.
- **`cp status`, `cp resume` and `cp decision` no longer name a command that `cp start` refuses.** At stage `implementing`, the next command was always `cp start <id> implement`, which is refused (`wrong-skill`) on a `Skill: tdd` phase. It now names the phase's declared skill and the step (`cp start <id> tdd P3`), or `cp start <id> implement R<n>` for an open repair.

### Recovering a run that 0.3.0 left at P1

If a run applied an amendment under 0.3.0 over older checkpoints, it sits at `implementing`, `currentStep: P1`, with `amendment.status: repair-pending`. `cp status` now names `cp resume <id>`. That command re-runs the fixed carry against the recorded amendment approval, records `RECONCILED { what: "legacy checkpoint carry" }`, and moves the run to the first phase whose text really changed, or to the amendment's R step. It is idempotent, and you never edit `run.json` by hand.

## 0.3.0 — 2026-12-06

`cp revise`, in-place plan amendments, checkpoint carry-forward and streak budgets. See the commit message of `34c94d0`.
