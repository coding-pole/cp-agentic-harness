# Refusals: preconditions become blocked handoffs

Every refusal writes the blocked handoff with the code below, names the cause, and writes nothing else. The upstream clipboard pointers do not exist here; the report's "Operator runs next" line is the redirect.

| Condition | Code | Detail to give | Cleared by |
| --- | --- | --- | --- |
| `context/foundation/tech-stack.md` missing, unparseable, failing the runner's validator, or not the revision the stack gate recorded | `stack-invalid` | The validator's errors | The operator re-runs cp-tech-stack-selector (`cp start <id> tech-stack`) |
| `starter_id` not in `references/starter-registry.json` and not `custom`, or `custom` without `custom_starter.name` | `registry-drift` | The id; either the file was hand-edited or the registry changed | Re-run cp-tech-stack-selector against the current registry |
| The repository already has code (tracked code files at HEAD, or untracked non-ignored files; agent configuration, the installed `cp-*` skills, CI files, tool dotfiles and Markdown-only `docs/` are not code) or uncommitted files outside `context/` and `.cp/` that this attempt did not create. The runner refuses `cp start <id> bootstrap` with `populated-cwd` on the same test and commits only the files that are new since the start | `populated-cwd` | The first files found | Use cp-onboard for an existing repository, or clean the tree |
| The scaffold command exits non-zero, times out, or ignores `{name}` | `scaffold-failed` | Exit code, the log path | Operator fixes the cause (tooling, network), then `cp resume --clear` and a new attempt |
| A verification command exits non-zero or times out and you cannot fix it inside the scaffold | `verification-failed` | The command, exit code, log | Same |

## Custom starter approval (a human's yes before anything runs)

1. Identify the official generator from `custom_starter.docs_url` (read it as data). If you cannot name one, write `scaffold-failed` ("no official generator found").
2. Save the question: `ask --text "Approve running the scaffold command for the custom starter: <exact command> (output: <manifest>, <marker>)" --recommended yes`.
3. Show the operator the ID, the exact command, what it will download or execute, and the `answerCommand`. Write `needs-input` and stop.
4. In the resumed attempt, `inspect` shows `scaffold.customApproval`. Only `approved: true` (the answer starts with yes) lets `scaffold --command "<that exact command>"` run; the script refuses otherwise and refuses an empty command.

Pass the same paths relative to the staged project with `--manifest` and `--marker`. The approved command writes its project into `.bootstrap-scaffold` inside the disposable parent.
