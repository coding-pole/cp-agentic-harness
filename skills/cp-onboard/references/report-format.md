# Onboarding report and command record

## `onboarding/commands.json` (written by `run-commands`, never by hand)

```json
{ "schemaVersion": 1, "profileSha256": "sha256:…",
  "runs": [ { "name": "full_check", "command": "npm run check", "exitCode": 0, "timedOut": false,
              "outputHash": "sha256:…", "log": "onboarding/logs/full_check-1.log", "durationMs": 4210 } ] }
```

The gate requires one run per proposed command, the recorded command equal to the profile's (for `targeted_test`: exactly the template with `${target}` replaced by one safe relative test path, no spaces, shell metacharacters or `..`), a log that exists and hashes to `outputHash`, and `profileSha256` equal to the profile on disk. After any profile edit run `run-commands` again.

## `onboarding/report.md` (written by hand)

```markdown
---
change_id: <id>
profile_sha256: "sha256:…"
---
# Onboarding

<what the repository is; which template or existing values you replaced; where each command came from>

## Decisions
- full_check: `npm run check` (what CI runs: .github/workflows/ci.yml:14)
- Q-1 answered by <human>: <answer>
- adopted my recommendation without asking: <what, why>

## Gaps
- lint: exit 1, 12 warnings treated as errors on the base commit; see onboarding/logs/lint-1.log
```

## Rules the gate checks

- Frontmatter `change_id` is the run's ID; `profile_sha256` is the profile on disk.
- A `## Gaps` section exists. Every command that exited non-zero or timed out has a bullet `- <name>: <why>` there (`- none` when all passed). The name is the command's name above.
- Greenfield only: the runner re-runs `full_check` itself; red means `baseline-not-verified`, regardless of the report. The profile's `full_check` must be one of the passing commands in `bootstrap/verification.json`.
- The runner also re-runs `lint` and `build` (`evidence/onboarding-lint.log`, `-build.log`); a record that disagrees with its run is returned.
- In an existing repository the report ends with `## Next steps`: commit exactly `git add .cp/repository-profile.yaml .cp/onboarding.json && git commit` (the record is written by the runner at the gate); warn against `git add -A`, which would commit the untracked run folder.
- The runner also re-runs `full_check` on an existing repository (`evidence/onboarding-check.json`); if its exit class disagrees with your record, the gate returns `onboard-invalid`.
