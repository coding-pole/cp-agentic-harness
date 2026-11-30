# bootstrap/verification.json and verification.md

Both are written by `scaffold` and `verify`; never by hand. The runner reads `verification.json` at the bootstrap gate (`validateVerification`).

```json
{ "schemaVersion": 1, "techStackSha256": "sha256:…", "starter_id": "hono",
  "result": "verified",
  "scaffold": { "command": "npm create hono@0.19.5 tiny-greeter --yes -- --template nodejs --pm npm --install", "exitCode": 0,
                "strategy": "directory-argument", "integrated": true, "moved": 11, "siblings": [], "dropped": 0, "log": "bootstrap/logs/scaffold.log", "outputHash": "sha256:…" },
  "commands": [ { "name": "install", "command": "npm install", "exitCode": 0, "outputHash": "sha256:…", "log": "bootstrap/logs/install.log" } ],
  "audit": { "command": "npm audit --json", "exitCode": 0, "summary": "…" },
  "gitignoreAdded": ["node_modules/"] }
```

- `result` is `verified` only when the scaffold exited 0 and at least one command ran and every recorded command exited 0. Otherwise `scaffolded` (no command yet) or `failed`. Only `verified` completes.
- `techStackSha256` is the `tech-stack.md` the stack gate recorded.
- Each command's `log` exists in the change folder and hashes to `outputHash`: rerunning a `--name` replaces its record and log.
- `audit` is informational and not part of `commands`.

`verification.md` has frontmatter (`change_id`, `starter_id`, `result`, `tech_stack_sha256`) and the sections Hand-off, Scaffold, Verification commands (a table), Audit, Hints recorded but not acted on (deployment, CI, team size, `quality_override`, feature flags), Next steps. cp-onboard reads it to propose `bootstrap`, `full_check` and `build` commands.

## What the gate also checks

`changedFiles` in the handoff equals the working tree's difference from HEAD outside `context/` and `.cp/` (modified, deleted, untracked and not ignored); `node_modules`, `.venv`, `target`, `.bootstrap-scaffold` and similar are ignored, not present as changes; `context/` and `.cp/` are unchanged; `tech-stack.md` is unchanged; the outputs are exactly `bootstrap/verification.md` and `bootstrap/verification.json`.

New scaffold records include the staging parent and marker outcomes. Verification resumes once `integrated` is true. Legacy records use the recorded process outcome. Audit records can include `profileId`, `toolVersion`, `inputs`, `coverage`, `status`, `reason`, `log` and `outputHash`. An audit profile needs matching inputs and toolchain. Untested report formats stay `unknown` and audit status remains informational.
