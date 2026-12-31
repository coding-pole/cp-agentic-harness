# cp-tdd — red and green evidence

What `scripts/cp-tdd.mjs` records, and the rules it and the runner enforce. Rules marked **(script)** are refused by the script. Rules marked **(runner)** are enforced again by `cp gate <id> tdd` (I5).

Everything else about the step is the `cp-implement` contract (`../../cp-implement/references/checks-and-evidence.md`): which step runs, Progress rows and `check`, the check-round evidence, the budgets, and the handoff fields. This file covers what is different.

## The command

The profile's `capabilities.targeted_test.command_template` has one placeholder, `${target}`. The script replaces it with the test files named in `red --test-file`, space-separated. **(script)** A test file path is limited to letters, digits and `_ . / @ + -`, no leading `/`, no `..`, so a path can't steer the shell. **(runner)** The recorded command must match the template with the named files in place of `${target}`.

## `evidence/targeted/<step>-a<n>.json`

The same file `check` writes, plus a `tdd` block:

```json
{
  "schemaVersion": 1, "changeId": "add-math", "step": "P1", "attempt": 1, "mode": "initial",
  "rounds": [ … ],
  "tdd": { "runs": [
    { "run": 1, "kind": "red", "at": "…", "command": "node --test tests/sum.test.mjs",
      "testFiles": ["tests/sum.test.mjs"], "exitCode": 1, "timedOut": false, "valid": true,
      "log": "evidence/targeted/P1-a1-tdd-1-red.log", "outputHash": "sha256:…",
      "worktreeTree": "<git tree after the run>", "nonTestChanges": [], "redTree": "<git tree id>" },
    { "run": 2, "kind": "green", "…": "exitCode 0, valid true, a later worktreeTree" }
  ] }
}
```

- `run` numbers the runs of the attempt in order. `kind` is `red` or `green`.
- `valid` is the script's verdict: for a red, a non-zero exit that is not a timeout and not 126/127 (command not runnable); for a green, exit 0.
- `log` holds the command, the exit code, and the output. `outputHash` is the sha256 of that log file. The logs stay in the primary checkout (`*.log` is excluded from context commits).
- `worktreeTree` is `git write-tree` over the whole worktree after the run, the same fingerprint `check` uses.
- `nonTestChanges` lists the diff paths that were not tests when the run started (informational; the runner recomputes it from the tree). A test is a path in the profile's `paths.tests`, under a `test/`, `tests/`, `spec/` or `__tests__/` directory, or named with `.test.`, `.spec.`, `_test.`, `_spec.`, `Test.` or `Tests.`; a `test_` prefix counts only under a test directory.
- On resume, the runs of the latest earlier attempt are copied into the new attempt's evidence from its first valid red whose tree the runner accepts (the I5 red-tree check, `redTreeErrors`), renumbered from run 1 with `carriedFrom: "a<k>"` and keeping their original `log` paths. The implementation already exists by then, so the red can't be re-proved. A red the gate would refuse (a red recorded before 0.6.2 in a repository with tracked ignored files, for example) and anything before it is not carried; with no accepted red, nothing is carried and `inspect` answers `resume-without-red`.
- The handoff cites the first valid red whose tree the runner accepts, in a new attempt or the same one. Until such a red exists, production code still blocks `red` (`impl-before-red`) and `green` answers `no-red`.

## The rules

The agent's own flags (`valid`, `nonTestChanges`) are informational. The runner recomputes what it relies on from git and re-runs the tests.

| Rule | Where |
| --- | --- |
| `red` needs at least one `--test-file`; each exists in the worktree and is **changed by this step** | script (`test-not-new`) and runner |
| Each test file is inside the plan's **allowed** scope (not `requires_approval`: deliberate) or an approved extension | script (`test-out-of-scope`) and runner |
| A red cites `redTree`, a git tree the script wrote from the worktree before the run, using a temporary index seeded from `HEAD` (tracked files that `.gitignore` lists stay in the tree, new ignored files stay out); a ref `refs/cp/<id>/…` keeps it from being collected | script |
| The cited red's tree exists, and `git diff --name-only <step parent> <redTree>` lists only test paths and includes every red test file | runner (computed at I5) and script (`impl-before-red`) |
| The red run failed: non-zero exit, no timeout, not 126/127 | script (`not-red`, `red-invalid`) and runner |
| Changed files match their latest red unless the change qualifies for post-green test cleanup. A helper no red names is compared with the latest red tree | runner |
| `green` needs a valid red and re-runs the test files of every valid red together | script (`no-red`) |
| Three failed greens stop the step | script |
| Each red command is the template with exactly its files; the green command is the template with exactly the union of the red test files (`${target}` replaced everywhere, no extra tokens) | runner |
| The handoff cites the first valid red and the latest green after it, with the evidence file as a listed output; the cited runs exist with the same exit code and output hash and their logs hash | script and runner |
| The green's `worktreeTree` is the current tree; the same holds for the last check round | script and runner |
| The runner re-runs the step's targeted test on the final worktree: exit 0, and the tree unchanged afterwards. Recorded as `runnerGreen` (command, exit code, log hash) in `evidence/checkpoints/P<N>.json` | runner |
| Each cited log's first two lines (`$ <command>`, `# exit <n>`) agree with the evidence | runner |
| Every evidence field is type-checked; a malformed file is `tdd-evidence-invalid`, never a crash | runner |
| Red and earlier green evidence carried from a prior attempt must have the same plan pin and step parent. The final green is recorded in the current attempt | script |
| A prohibited path blocks before this gate answers | runner |

A handoff that fails the red and green gate uses the TDD retry flow. The runner finishes the attempt with outcome `tdd-evidence-invalid`, commits nothing, stages nothing, and returns `cp start <id> tdd <step>` in resume mode. The checkpoint-evidence record keeps the `tdd` block (the red's `redTree`, command, exit code, output hash, log, test files) and `runnerGreen`.

## Post-green test cleanup

Replay supports the exact `node --test ${target}` profile template. The earlier passing green must cover all the original red tests. Between that green and the final green, the code, configuration, and targeted test paths must stay fixed. Cleanup can edit scoped test files or fixtures. Every red used for replay must be reproducible with test-only changes to the step parent.

The runner reconstructs each original red tree and a copy with the cleanup overlaid in separate temporary Git worktrees. It compares structured assertion failures by test file, assertion operator, expected and actual values, and any explicit assertion message. Test names and line numbers can change. On the fixed tree, the runner requires the cases that fail in the edited red to run and pass. Setup and hook errors, different assertions, and skipped or todo cases fail the replay.

The checkpoint's `tdd.replay` records the prior green, pre-fix and edited replay trees, assertion hashes, and the final code tree. The replay logs are siblings of the checkpoint evidence. The isolated worktrees contain the tracked files only. If the command requires dependencies or setup unavailable there, or if the profile uses a different command, record a fresh test-first red with the edited tests to proceed.

## The handoff's `tdd` block

```json
"tdd": {
  "command": "node --test tests/sum.test.mjs", "testFiles": ["tests/sum.test.mjs"],
  "evidence": "evidence/targeted/P1-a1.json",
  "red":   { "run": 1, "exitCode": 1, "outputHash": "sha256:…", "log": "…-tdd-1-red.log" },
  "green": { "run": 2, "exitCode": 0, "outputHash": "sha256:…", "log": "…-tdd-2-green.log" }
}
```

A `blocked` handoff carries no `tdd` block.

## What it does not prove

The gate checks that a failing run was recorded against a real tree with no non-test file of the step in it, that every test is the one that failed, and that the final code passes when the runner runs it. It can't prove that the test failed for the right reason, or that a red whose tree is real but whose log and exit code were invented by hand is a real run. The runner never runs the red again (it would need the dependencies at that tree). Those stay with the reviewer: `cp-impl-review` and a human read the tests and the red output.
