---
id: S09
title: One-command setup and cp-setup
status: todo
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

_To be filled by the agent._
