# Repository profile format (Shared Contracts §9)

`.cp/repository-profile.yaml` is version-controlled and pinned by hash per run. The runner validates it with `lib/validators.mjs` (`validateProfileText`: the JSON schema plus the rules below). Write the YAML subset the runner parses: flow mappings (`{ a: 1 }`), plain or double-quoted scalars, lists, comments. No block scalars (`|`, `>`), no anchors.

```yaml
# template: true   <- only in the installed template; delete it. The template (and the placeholder id owner/repo) is "not a profile" for I1.
schema_version: 1
repository: { id: owner/repo, remote: origin, base_branch: main }
capabilities:
  bootstrap:     { command: "npm ci", timeout_seconds: 900 }        # optional
  full_check:    { command: "npm run check", timeout_seconds: 1800 } # required
  targeted_test: { command_template: "npx vitest run ${target}" }   # required for cp-tdd
  lint:          { command: "npm run lint" }                        # optional extra
  build:         { command: "npm run build" }                       # optional
paths: { source: ["src/**"], tests: ["tests/**"] }
protected_paths: [".cp/**", ".github/workflows/**", "CODEOWNERS"]
context_commit: { exclude: ["**/*.log", "**/*.png"] }
ci: { provider: github-actions, required_checks: ["check"] }       # or ci: { provider: none }
publication: { host: github, branch_prefix: "cp/", draft: true, pr_marker: "<!-- cp-run: ${change_id} -->" }
worktree: { root: "../${repo}-cp-worktrees" }
qa:                                                                 # only when the repository serves a UI
  start: { command: "npm run dev", ready_url: "http://localhost:3000/health", timeout_seconds: 300 }
  base_url: "http://localhost:3000"
  browser: { tool: playwright-mcp }
tracker: { kind: none, read_only: true }
```

## Rules the validator checks

- Required: `schema_version: 1`, `repository` (`id` as `owner/repo`, `remote`, `base_branch`), `capabilities.full_check.command`, `protected_paths` (at least one), `ci.provider`, `publication` (`host: github`, `branch_prefix: "cp/"`, `draft`, `pr_marker` containing `${change_id}`).
- `ci.required_checks` may be empty only with `ci: { provider: none }`, and must be empty then.
- `capabilities.targeted_test.command_template` must contain `${target}`. The proposed command is run against one real test file.
- `qa` needs `start.command`, `start.ready_url`, `base_url`, `browser.tool` (`playwright-mcp`, `claude-in-chrome` or `agent-browser`).
- `repository.base_branch` must resolve (a local branch or `<remote>/<branch>`); in greenfield it must equal the branch the scaffold is committed on.
- `paths.tests`, when set, is the only test-path rule for cp-tdd's scope gate; write it.

## Not in the profile

Secrets, tokens, a QA password (name an environment variable in `qa.test_accounts_env` instead), or anything the repository's CI does not already treat as public.

## Names the runner records for commands

`bootstrap`, `full_check`, `targeted_test`, `lint`, `build`, `qa_start` (`qa.start.command`). Each proposed command appears once in `onboarding/commands.json` under that name.
