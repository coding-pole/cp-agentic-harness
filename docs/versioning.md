# Versioning policy

Each release ships the installer, runner, schemas, templates, and `cp-*` skills together from one Git commit. Git tags use `vMAJOR.MINOR.PATCH`. Keep the version in `package.json` and `RUNNER_VERSION` in `harness/lib/state.mjs` in sync, including for skill-only releases. A version bump on `main` marks a development version until its tag and GitHub Release are published.

| Change | Before `1.0.0` | From `1.0.0` |
| --- | --- | --- |
| Compatible fix | Patch | Patch |
| Compatible feature or deprecation | Minor | Minor |
| Breaking change | Minor | Major |

Treat changes that require users to modify scripts, configuration, or existing run artifacts as breaking. This includes incompatible changes to CLI commands or output, profile and artifact schemas, and workflow transitions that prevent an existing run from resuming. `cp-workflow@1` identifies the workflow contract. Bump that identifier when the workflow contract changes incompatibly.

## Publish a release

1. Update both version declarations and run `npm test`.
2. Commit the release to `main` and tag that commit with the matching `vMAJOR.MINOR.PATCH` tag. Push the tag and publish a GitHub Release from it. Leave published tags fixed and issue a new version for corrections.
3. In the release notes, list user-facing changes and call out breaking changes, required migration steps, and any limits on resuming existing runs. For a release that cannot resume an existing run, document how to finish it on its original revision or migrate it before upgrading.

## Install or upgrade to a specific version

From a harness source clone, fetch tags and check out the tag named in the GitHub Release. Replace `vX.Y.Z` with that tag. Use the same `--agent` and `--skills-dir` options as the original install. This example installs for Claude and Codex.

```sh
git -C /path/to/cp-harness fetch --tags origin
git -C /path/to/cp-harness switch --detach vX.Y.Z
node /path/to/cp-harness/setup.mjs /path/to/your-repo --agent claude,codex --force
```

Before a tagged release is available, check out a specific commit, or switch to `main` and run `git pull --ff-only` to install the latest development revision. For a fresh install, omit `--force`. For an upgrade, review local edits first because `--force` replaces the vendored runner and changed `cp-*` skills. Review and commit the updated files in the consuming repository so teammates receive the same release when they pull. Reinstall the runner and skills together if a skill reports `runner-too-old`.

Check `.cp/harness/VERSION.json` for the installed runner version and content hash. Each run records the version and hash it started with in `run.json`. For an untagged install, record the source commit separately if you need to reproduce the runner and skills together.
