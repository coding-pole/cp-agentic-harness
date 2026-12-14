# Versioning policy

Each release ships the installer, runner, schemas, templates and `cp-*` skills together from one Git commit. Git tags use `vMAJOR.MINOR.PATCH`. Keep the version in `package.json` and `RUNNER_VERSION` in `harness/lib/state.mjs` in sync, including for skill-only releases. A version bump on `main` marks a development version until its tag and GitHub Release are published.

| Change | Before `1.0.0` | From `1.0.0` |
| --- | --- | --- |
| Compatible fix | Patch | Patch |
| Compatible feature or deprecation | Minor | Minor |
| Breaking change | Minor | Major |

Treat changes that require users to modify scripts, configuration or existing run artifacts as breaking. This includes incompatible changes to the profile and artifact schemas, to the documents' layout, and to workflow transitions that prevent an existing run from resuming. The workflow identifier names the contract: `cp-workflow@2` from `0.6.0` on. Bump it when the workflow contract changes incompatibly.

## Notes for v2

- **`0.6.0` is a breaking release on purpose.** It introduces `cp-workflow@2` (planning, a backlog, trackers, parallel runs and a conversation-only interface) in one release. The runner and the skills ship together: an older skill with a newer runner, or the reverse, is not supported. Reinstall both if a skill reports `runner-too-old`.
- **Runs do not cross the line.** The `0.6.0` runner does not resume a run started on `cp-workflow@1`. It refuses it with a plain message and leaves its files alone. Finish or abandon such runs on `0.5.x` first.
- **The repository profile has a version.** `schema_version: 2` is the new format. A version 1 profile is converted by the migration; the old profile is kept in the archive.
- **Documents carry their own version.** The product and tech documents have an integer `version` and a `history`. That is a document revision, not a harness version.
- **The contracts.** [contracts.md](contracts.md) is the contract for `cp-workflow@2`. [contracts-v1.md](contracts-v1.md) is archived: it stays authoritative only for the sections that the v2 contract says are unchanged.
- **Pre-1.0 stance.** Breaking minors are allowed before `1.0.0`, as long as the release notes list every breaking change and the migration steps.

## Publish a release

1. Update both version declarations and finish the `CHANGELOG.md` entry with the actual release date. On a clean checkout of the candidate, run `npm test`, check the diff and smoke-test setup and upgrade.
2. Verify the approved merge on `main`. Repeat verification if the merge changed the tested tree. Tag the verified merge commit with the matching `vMAJOR.MINOR.PATCH` tag, push it, and confirm the remote tag resolves to that commit before publishing the GitHub Release. Leave published tags fixed and issue a new version for corrections.
3. In the release notes, list user-facing changes and call out breaking changes, required migration steps and any limits on resuming existing runs. For a release that cannot resume an existing run, document how to finish it on its original revision or migrate it before upgrading.

## Install or upgrade to a specific version

The one command is the setup command. From a harness source clone, fetch tags and check out the tag named in the GitHub Release. Replace `vX.Y.Z` with that tag. Use the same `--agent` and `--skills-dir` options as the original install. This example installs for Claude and Codex.

```sh
git -C /path/to/cp-harness fetch --tags origin
git -C /path/to/cp-harness switch --detach vX.Y.Z
node /path/to/cp-harness/setup.mjs /path/to/your-repo --agent claude,codex --force
```

Before a tagged release is available, check out a specific commit, or switch to `main` and pull the latest development revision. For a fresh install, omit `--force`. For an upgrade, review local edits first because `--force` replaces the vendored runner and changed `cp-*` skills. Review and commit the updated files in the consuming repository so teammates get the same release when they pull.

From `0.6.0` on, a repository that already has the harness can also be upgraded in the conversation: say "upgrade the harness" and name the clone or its address. The agent shows a dry run first (the version change, the changelog highlights, whether an unfinished attempt blocks it), asks, installs the runner and the skills together, and restores the previous version if the install fails. It offers one commit of the changed files and never pushes.

If the installed runner blocks because it mistakes an already-merged pull request for an unfinished attempt, it cannot repair itself. Ask your agent to use the trusted local harness checkout that contains the fix to upgrade this repository. The agent should preview the change from that checkout, show you the result and ask before applying it. This also works when the version number stays the same: if the runner content differs, the preview still reports an upgrade even with an empty changelog and no changed skills. The preview does not list individual runner files, so review the resulting files after the upgrade. The fixed runner still blocks on a genuine unfinished attempt, checks again under its project lock, discovers the installed agents' skill folders, and restores the previous runner and skills if installation fails. Your other uncommitted work remains in place; review the resulting files before deciding whether to commit them.

Check `.cp/harness/VERSION.json` for the installed runner version, workflow, content hashes and source. An install of this release records `0.6.0` and `cp-workflow@2`. Each run records the version and hash it started with in `run.json`.

## Upgrade from 0.5.x

1. **Finish the runs.** Every change started on `cp-workflow@1` must be finished or abandoned with the `0.5.x` runner that started it: merge or close its pull request, then close the change. The `0.6.0` runner refuses to resume such a run, and the migration refuses to start while one is open.
2. **Upgrade.** Run the setup command from a `0.6.0` clone with `--force` and your original agent and custom directory options, as above. The `0.5.x` install predates conversational upgrade. Setup has no preview or open-run check and can leave v1-only skills in the installed directories. Review those directories for obsolete skills before committing the upgrade.
3. **Migrate.** Open your agent in the repository and say "migrate this repository to v2". `cp-migrate` shows what each old file becomes, asks for the release ID and kind, writes the new layout and leads you through accepting the documents. The old files move to `context/.v1-archive/`. If you already upgraded and cannot finish a remaining v1 run, the migration skill can retire it with your explicit approval and a reason. Its files and any pull request stay in place.
4. **Connect a tracker** (optional): say "connect Linear" or "connect GitHub issues". Existing file tickets move to the tracker, and tickets whose content did not change stay ready.
5. **Groom.** Draft tickets from the old roadmap need acceptance criteria before they can be built. Say "groom the first epic".

The [changelog](../CHANGELOG.md) lists every breaking change of a release.
