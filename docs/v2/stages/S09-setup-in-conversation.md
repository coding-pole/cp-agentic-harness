---
id: S09
title: One-command setup and cp-setup
status: done
depends_on: [S01, S07]
requirements: [R-17, R-19]
size: M
---

# S09 · One-command setup, `cp-setup` (onboarding, tracker, upgrade, UI)

## Goal

After one shell command, everything else (onboarding, tracker connection and status mapping, upgrades, starting the UI) happens by talking to the agent. The only remaining operator actions are those that need the user's own credentials, such as `linear auth login`. Even then, the agent says plainly what to do and why.

## Read first

- [architecture §11](../architecture.md#11--setup-and-upgrade), §9
- `setup.mjs`, `harness/install.mjs`, `harness/README.md`, `docs/versioning.md`, `test/setup.test.mjs`
- `skills/cp-onboard/SKILL.md`, `harness/lib/commands/onboard.mjs`, `harness/lib/commands/ui.mjs`
- `harness/lib/commands/ticket.mjs` (`cp tracker test`, `setup-labels`, from S07)

## Deliverables

| Action | Path |
| --- | --- |
| change | `setup.mjs`: the default output is a short success block ending with one line, "Open your agent here and say: set up the harness". It also installs `_shared` references and adds `context/tracker-cache/` to `.gitignore`. Flags are unchanged. |
| create | `harness/lib/commands/upgrade.mjs`: `cp upgrade --from <path or git-url[@tag]> [--dry-run] --json`. It clones or copies to a temp directory, checks the version, refuses while any run has an open attempt, runs the install with replace semantics for runner and skills, and returns `{from, to, changelog: [entries between], changedSkills}`. It never commits. |
| change | `harness/install.mjs`: record `source` (path or URL and tag) in `VERSION.json` so that "upgrade the harness" works without arguments |
| create | `skills/cp-setup/SKILL.md`, `references/tracker-linear.md`, `references/tracker-github.md`, `test/` |
| change | `skills/cp-onboard/SKILL.md`: invoked from `cp-setup`. It writes `schema_version: 2` profiles with the `tracker`, `backlog`, `parallel` and `qa.port_range` sections (asks or uses defaults). |
| change | `harness/lib/commands/ui.mjs`: `--json` mode prints `{url, pid}` and supports a background start for the agent |
| change | `harness/lib/commands/advance.mjs`: `cp next` with no ID reports project-level actions: profile missing or invalid → offer `cp-setup`; tracker unreachable; planning in progress; ready tickets; open runs |
| change | `test/setup.test.mjs`, new `harness/test/upgrade.test.mjs` |

## Work breakdown

1. **`cp-setup` flows** (all in conversation):
   - **"Set up the harness".**
     - Onboard: `cp-onboard`, then confirm the detected commands.
     - Tracker: ask files, GitHub or Linear.
       - GitHub: check `gh auth status`; offer to create the labels (`cp tracker setup-labels`).
       - Linear: check the binary and its version (≥ 4.0.0). If it is missing, give the install line as an operator action (the only command shown, and only because the user must run it outside the agent's permissions; or the agent installs it with permission). Check the auth with `linear auth whoami`. If it is missing, ask the user to log in themselves. Then pick the team and map the statuses from `cp tracker test`'s state list (propose a mapping, and the user confirms).
     - Write the profile: show a summary and confirm.
     - Offer to commit the setup files (the user says yes, the agent commits).
     - Offer "plan your first release" (hands over to `cp-product`).
   - **"Upgrade the harness".** Run `cp upgrade --dry-run`, then summarize the version change and the changelog highlights, plus whether any open run blocks it. On yes, run the upgrade, then offer the commit.
   - **"Connect Linear / switch tracker".** Do the tracker part only. When tickets already exist in files, offer to move them: a migration of the file backlog into the tracker through `createTicket`, idempotent, with the readiness records kept (the content hashes are unchanged because the canonical rendering doesn't depend on the tracker).
   - **"Show the UI".** Run `cp ui --json` in the background and give the URL.
2. **`cp upgrade`.**
   - It uses `git clone --depth 1 --branch <tag>` for URLs, and a copy for local paths.
   - Before the install it compares `VERSION.json` and refuses a downgrade unless `--allow-downgrade`.
   - On failure, its rollback restores the previous `.cp/harness` from a temporary backup.
3. **Project-level `cp next`.** This lets a fresh conversation ("what's next?") get a useful answer in any state.

## Acceptance criteria

- **S09-AC-1** `setup.mjs` on a fresh repository prints exactly one next-step line, and the tests assert the shared references are installed into each skill.
- **S09-AC-2** `cp upgrade --from <local clone>` upgrades runner and skills, reports the changelog entries between the versions, refuses while an attempt is open, and restores the old runner when the install fails midway (a crash-point test).
- **S09-AC-2 fix round (F1)** `harness/lib/commands/upgrade.mjs`: a location or tag that starts with `-`, or a `<transport>::` form such as `ext::`, is refused with `from-invalid` before git runs (in `parseFrom` and again in `fetchSource`, which also covers a `source` recorded in `VERSION.json`); the clone is `git clone ... --branch=<tag> -- <location> <dir>`. Test: "F1: a --from or tag that git could read as an option..." (a git shim proves no `clone` ran).
- **S09-AC-3** `cp next` with no ID returns `operator`/`offer: cp-setup` on a repository with the template profile, and returns planning, backlog or run actions otherwise.
- **S09-AC-4** The `cp-setup` skill text passes the lint, never asks for an API key or token in the conversation, and names the credential operator actions explicitly (the Linear login, `gh auth login`).
- **S09-AC-5** The file backlog → tracker move is idempotent, keeps the readiness records valid (same content hashes), and leaves the files mode backlog archived under `context/backlog/.moved/` after the user confirms.
- **S09-AC-6** `npm test` passes, including the updated `test/setup.test.mjs`.

## Tests

- **Updated:** `test/setup.test.mjs`
- **New:** `harness/test/upgrade.test.mjs`, `skills/cp-setup/test/`

## Out of scope

- Packaging as an agent plugin or marketplace entry. The maintainer chose "one command and the rest in the conversation".

## Handoff to next stages

S11 documents setup in the README and pilots it.

## Agent brief

> Work stage S09 of the harness v2 rebuild on branch `v2`. Follow `docs/v2/stages/S09-setup-in-conversation.md`. Reduce setup to one command with one next-step line. Add `cp upgrade` with rollback, project-level `cp next` and the `cp-setup` skill for onboarding, tracker connection and status mapping, upgrade and UI. Credentials are always entered by the user outside the chat.

## Completion record

**Commits:** none (the orchestrator commits).

**State:** done. S09-Q1 was approved and fixed: `validateProfileText` picks the schema by `schema_version`; the targeted tests pass (the orchestrator runs the full `npm test`).

**Proof**

- **S09-AC-1** `test/setup.test.mjs`: "S09-AC-1: a fresh repository gets a short success block that ends with exactly one next-step line" (last line is exactly the next step, said once, at most 8 lines, no runner command shown, same on a re-run); "a conflict replaces the next step with the one re-run line"; "the shared references are installed into every skill, and cp-setup is installed" (every `references/*.md` of `_shared` is a real copy in each installed skill, for claude and codex). Also: `.gitignore` gets `context/tracker-cache/` once; `VERSION.json` records `source`.
- **S09-AC-2** `harness/test/upgrade.test.mjs`: a dry run reports versions, changelog entries (0.6.0 and 0.5.1) and changed skills (`cp-run`) and changes nothing; the real upgrade replaces runner and skills, records the source and commits nothing; "an open attempt blocks the upgrade" (`attempts-open`, exit 13; a dry run reports `blocked`); crash-point test (the clone's `setup.mjs` throws after the runner is replaced, runner and skills are restored byte for byte); downgrade refused unless `--allow-downgrade`; `file://` git address with `@tag`; recorded source used without `--from`. Done against a temporary clone with a patched `RUNNER_VERSION` and CHANGELOG (the real version is not bumped).
- **S09-AC-3** `harness/test/setup-commands.test.mjs`: template profile, no profile and invalid profile all return `operator` / `offer: cp-setup`; a schema 2 profile is judged by its own schema; draft tickets give `cp-groom`, ready tickets `cp-run`, planning in progress `cp-product` (first), and an open run gives that run's action prefixed "Change <id>:"; an unreachable tracker is a `wait`. Every action is validated against `action.schema.json` and shows no command syntax.
- **S09-AC-4** `skills/cp-setup/test/cp-setup.test.mjs` (no credential is ever requested or accepted; `linear auth login`, `LINEAR_API_KEY`, `gh auth login`, the Linear install and the own-terminal rule are named) and `test/skill-text.test.mjs` (the lint covers `cp-setup`).
- **S09-AC-5** `harness/test/setup-commands.test.mjs`: dry run changes nothing; tickets are created once (client ID `files:<ID>`), a ready ticket's record is rewritten under the new key with the same content hash (and `cp ticket show` calls it `ready`); a re-run creates nothing; `--archive` moves the backlog to `context/backlog/.moved/` (with `migration.json`) and a further run is a no-op; refused while a run is open or before the profile names the tracker.
- **S09-AC-6** full `npm test`: 851 tests, 849 pass, 0 fail, 2 skipped.

**Deviations from the stage file** (approved scope extensions marked)

- (approved) `harness/bin/cp.mjs`: the `cp upgrade` case, USAGE text and the `allow-downgrade` boolean flag; project-level `cp next` routed before the per-change lock; `cp tracker` now passes `opts` (for migrate); USAGE lines for `cp tracker migrate`, `cp next [<id>]` and `cp ui --json --background`; `upgrade` is excluded from the per-run state lookup.
- (approved) New `harness/lib/commands/migrate-backlog.mjs` (`cp tracker migrate --to <kind> [--dry-run] [--archive]`) and `migrate` in the `cmdTracker` list of `harness/lib/commands/ticket.mjs`. `--archive` is an addition to the approved syntax: it is the confirmed second step.
- (approved, S09-Q1) `harness/lib/validators.mjs`: `validateProfileText` validates `schema_version: 2` against `repository-profile-v2` and anything else against the v1 schema (the `ci` and `protected_paths` rules are kept). Test: "validateProfileText picks the schema by schema_version" in `harness/test/setup-commands.test.mjs`. The stopgap is gone: `cp-onboard` writes version 2 in both modes, and project-level `cp next` no longer re-validates.
- (approved) No runner version bump; `state.mjs` untouched.
- Extra test files: `harness/test/setup-commands.test.mjs` (the stage lists only `upgrade.test.mjs` and `setup.test.mjs`) for project-level `cp next`, the migration and `cp ui --json/--background`.
- `cp ui --json` prints `{url, pid}`; `--background` starts a detached child, prints `{url, pid, background: true}` and returns (`--background` has no BOOLEAN entry in `cp.mjs`; it works unless a positional follows it).
- The `cp upgrade` JSON also carries `source`, `dryRun`, `upToDate`, `openAttempts`, `blocked`, besides `{from, to, changelog, changedSkills}`.

**Decisions** (V2-D23, V2-D24 in requirements.md, confirmed): see there. Smaller choices: `setup.mjs` hides `install.mjs`'s detail output (only a legacy-runs note is passed on); a conflict ends with one `--force` line instead of the next step; setup records `source` as the clone path (`CP_INSTALL_SOURCE` carries the user's `--from` through the child installs); the upgrade runs the target's own `setup.mjs --force --agent <agents whose skills dir holds cp-* skills>` (or `install.mjs --force` when none), backs up `.cp/harness` and every installed cp-* skill dir, and restores them on a failed or wrong-version install; symlinked skills are refused (`skills-linked`); the upgrade takes the project lock `runs`; project-level `cp next` lists planning, then ready tickets (not already taken by a run), then drafts, then runs (open runs are named in the say of the others), a schema 2 profile is checked with `repository-profile-v2`; migration skips cancelled tickets, remaps dependencies to the new keys (a ready ticket whose hash changes because of that is reported as `needs-confirmation` and not marked ready), and carries `approvedAt`, `relay` and `source` of the old record.

**Questions for the human** (all answered 2026-12-10)

- S09-Q1: approved and fixed (see the deviations). S09-Q2 and V2-D23 / V2-D24: confirmed as written.

**Notes for later stages**

- S11: document setup and upgrade in the README; bump `RUNNER_VERSION` to 0.6.0 and add the CHANGELOG entry (the upgrade reads `## <version>` sections of the target's CHANGELOG.md). `VERSION.json` still says `workflow: "cp-workflow@1"` (install.mjs, unchanged).
- `cp-setup` also covers the migration offer; `cp-migrate` (S11) is a different thing (v1 runs and roadmaps).
- `cp upgrade` only knows the six agents' default skills directories (`--skills-dir` custom installs are not upgraded; re-run `setup.mjs --force` for those).
- `.cp/onboarding.json`: after `cp-setup` edits the profile's `tracker` section in a repository that was onboarded before, the next run sees profile drift and re-onboards; the skill says so.
- The migration leaves the old readiness records (`context/readiness/<old key>.*`) in place.
