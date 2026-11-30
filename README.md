# cp — a gated, resumable agentic SDLC harness

`cp` takes one change from an idea, a ticket or a spec to a pull request that is ready for a human to approve. The operator invokes one agent skill at a time. Each skill reads its inputs from disk, writes its outputs and a handoff, then stops. A small deterministic gate runner checks the handoff and moves the run forward. The runner validates the step and decides what is allowed next. It never judges quality and never merges.

- **Skills do the judgment work.** There are 15 `cp-*` skills (`SKILL.md` plus scripts) for shaping, PRDs, roadmaps, tickets, planning, plan review, implementation, TDD, research, PR review, UI QA, onboarding and greenfield setup.
- **The runner owns state.** `cp` is plain Node ESM (Node ≥ 20) with no dependencies. It owns run state, attempt and repair budgets, revision pins, approvals, scope checks, checkpoint commits, the local full check, draft PR publication and CI collection.
- **Humans own the decisions.** People approve the requirements and PRD revisions and the reviewed plan, record manual QA, and merge the PR. The agent can't record an approval.

> **Status:** experimental, single-maintainer. The workflow `cp-workflow@1` is complete: every step in the contract is built and gated. It has been piloted end to end on two real repositories (see [Pilots](#pilots)). Expect breaking changes before 1.0.

**Quick start:** `node setup.mjs /path/to/your-repo --agent claude,codex` sets up the harness in a repository for Claude Code, Codex, Cursor, Gemini CLI, OpenCode or GitHub Copilot. See [Setup](#setup).

## Why

Agent workflows tend to fail in a few recurring ways. Agents skip steps. Evidence goes stale when the code changes after a check. A plan is approved and then edited. A crashed session loses its place, and a rerun opens a second PR. `cp` addresses each of these:

| Problem | What `cp` does |
| --- | --- |
| Steps run out of order | A versioned transition table. `cp start` and `cp gate` reject any step the current stage doesn't allow. |
| Evidence goes stale | Every artifact is pinned by its sha256. A plan edited after approval, a ticket edited after the freeze, or a PR head that moved since review is rejected. |
| Agents drift out of scope | The plan declares the allowed, approval-required and prohibited paths, and every checkpoint diff is checked against them. |
| Sessions crash | Every action records its intent first, and state is written atomically. `cp resume <id>` compares the open attempt with the files, Git and the remote, then adopts the result, re-runs the step or blocks. |
| Repair loops run forever | Local and CI failures share two repair attempts. Blocking review and QA findings share one repair cycle. Then the run hands control back to a human. |
| The agent approves itself | `cp approve`, `cp answer` and `cp qa --manual` refuse inside an agent session and need an interactive TTY. This is a speed bump, not a security boundary. |

## The flow

```mermaid
flowchart TD
    A[Idea, ticket or spec] --> P[PRD baseline: cp-shape, cp-prd]
    P --> B[Shape and validate requirements: cp-shape, cp-ticket]
    B -->|needs sequencing| R[Roadmap and slice: cp-roadmap]
    R --> C[Human approves and freezes requirements]
    B -->|standalone change| C
    C --> O{Repository onboarded?}
    O -->|no code yet| G[cp-tech-stack-selector, cp-bootstrapper, cp-onboard]
    O -->|existing repo, no profile| OB[cp-onboard]
    G --> D
    OB --> D
    O -->|yes| D[Plan: cp-plan, optional cp-research]
    D --> E[cp-plan-review, then a human approves the plan]
    E --> F[cp-implement or cp-tdd, one step per checkpoint commit]
    F --> V[cp verify: full local check]
    V --> H[cp publish: draft PR]
    H --> I[cp ci, cp-impl-review, cp-qa]
    I --> J[cp ready: PR ready for human approval]
    D -. product decision .-> B
    D -. roadmap change .-> R
    V -. check fails .-> F
    I -. blocking finding .-> F
```

## Requirements

- Node.js ≥ 20 and Git, with worktree support.
- [GitHub CLI](https://cli.github.com/) (`gh`), authenticated against the target repository. It is used only by `cp publish`, `cp ci` and `cp ready`. All other commands are local.
- An agent that loads `SKILL.md` skills, such as Claude Code. The skills use Read, Write, Edit, Bash, Glob, Grep and Agent.

## Setup

```sh
git clone https://github.com/coding-pole/cp-agentic-harness.git cp-harness
node cp-harness/setup.mjs /path/to/your-repo --agent claude,codex

cd /path/to/your-repo
git add .cp .claude/skills .agents/skills && git commit -m "Set up cp harness"   # .cp/** is protected: skills can't change it
alias cpr='node .cp/harness/bin/cp.mjs'   # optional; avoids shadowing the cp(1) copy command
```

`setup.mjs` does three things:

1. Vendors the runner into `.cp/harness/` (through `harness/install.mjs`) and writes `.cp/repository-profile.yaml` from a template.
2. Copies the `cp-*` skills (without their `test/` folders) into each agent's project skills directory.
3. Sets the agent guard, `CP_AGENT_SESSION=1`, wherever the agent has a project setting for it.

| `--agent` | Skills directory | Agent guard |
| --- | --- | --- |
| `claude` | `.claude/skills/` | `env` in `.claude/settings.local.json` (not committed) |
| `codex` | `.agents/skills/` | `[shell_environment_policy.set]` in `.codex/config.toml` (Codex loads it for trusted projects only) |
| `cursor` | `.cursor/skills/` | export it yourself |
| `gemini` | `.gemini/skills/` | export it yourself |
| `opencode` | `.opencode/skills/` | export it yourself |
| `copilot` | `.github/skills/` | export it yourself |

Pass several agents comma-separated, or `--agent all`. Without `--agent`, the script picks the agents whose files it finds in the repository (`CLAUDE.md`, `AGENTS.md`, `.cursor/` and so on). Other options:

- `--skills-dir <dir>` installs the skills into one more directory.
- `--link` symlinks the skills to the clone instead of copying them. Use it for local development only, and don't commit the links.
- `--force` replaces a different vendored runner and any `cp-*` skill that differs from the clone. Without it, a re-run leaves changed skills alone and exits with code 3.
- `--no-agent-guard` skips step 3.
- `--list-agents` prints the table above.

`cp approve`, `cp answer` and `cp qa --manual` refuse to run when `CP_AGENT_SESSION=1`, so answer and approve from a separate terminal. The skills were written for Claude Code. Their `allowed-tools` frontmatter and the AskUserQuestion step are Claude Code names, and other agents map them to their own tools.

The template profile isn't accepted as a profile: run `cp-onboard` to inspect the repository and fill in the real one (base branch, check commands, paths, CI). Each run records the runner's content hash. To upgrade, pull the clone and run `setup.mjs <repo> --force`. Skills refuse with `runner-too-old` when the vendored runner is behind them.

To install by hand instead: `node cp-harness/harness/install.mjs <repo> [--agent-guard]` vendors the runner, then copy `cp-harness/skills/cp-*` into your agent's skills directory.

## One run, start to finish

The operator runs every command. Skills run in agent sessions between `cpr start` and `cpr gate`.

```sh
cpr new order-cancel --source ticket:LIN-123 --title "Cancel an order"
cpr gate order-cancel baseline                 # PRD reviewed or approved → shaping
cpr start order-cancel ticket                  # agent: /cp-ticket order-cancel
cpr gate order-cancel ticket                   # → waits for requirements approval
cpr approve order-cancel requirements --approver "Pat"   # human; freezes the snapshot
cpr gate order-cancel entry                    # profile and base SHA → creates the worktree
cpr start order-cancel plan                    # agent: /cp-plan
cpr gate order-cancel plan
cpr start order-cancel plan-review             # fresh session: /cp-plan-review
cpr gate order-cancel plan-review
cpr approve order-cancel plan --approver "Pat"
cpr start order-cancel implement P1            # agent: /cp-implement, in the worktree
cpr gate order-cancel implement                # scope check → checkpoint commit
cpr verify order-cancel                        # full check on the exact candidate
cpr publish order-cancel                       # push and create or adopt the draft PR
cpr ci order-cancel                            # required checks on the exact head
cpr start order-cancel impl-review             # fresh session: /cp-impl-review
cpr gate order-cancel impl-review
cpr ready order-cancel                         # final evidence → PR marked ready
cpr close order-cancel                         # after a human merges
```

`cpr status <id>` always names the next allowed command. After any interruption, run `cpr resume <id>`.

## Repository layout

| Path | Contents |
| --- | --- |
| `setup.mjs` | Sets the harness up in a target repository for one or more agents (runner, skills, agent guard). Tests in `test/`. |
| `harness/` | The runner: `bin/cp.mjs`, `lib/`, 17 JSON schemas, templates, tests and `install.mjs`. See [`harness/README.md`](harness/README.md) for the design decisions and blocker codes. |
| `skills/cp-*/` | One folder per skill: `SKILL.md`, `references/`, helper scripts in `scripts/` (usually `cp-<name>.mjs`; `cp-new` uses `inspect.mjs`, and `cp-bootstrapper` adds `scaffold-stage.mjs`) and `test/`. |
| `docs/` | The workflow design: [overview](docs/overview.md), [product discovery](docs/product-discovery.md), [implementation](docs/implementation.md), and the [shared contracts](docs/contracts.md) (actors, artifact formats, guard matrix, transition table, recovery rules, acceptance scenarios). |

Each run lives in `context/changes/<change-id>/` in the target repository (`run.json`, `events.jsonl`, requirements, plan, reviews and evidence). Shared product artifacts live in `context/foundation/` (`prd.md`, `roadmap.md`, `tech-stack.md`).

## Skills

| Phase | Skill | Output |
| --- | --- | --- |
| Start | `cp-new` | Change record and the `cp new` command |
| Discovery | `cp-shape` | Shape notes, question ledger, ADR drafts |
| | `cp-prd` | Versioned `prd.md` (greenfield or brownfield) and PRD deltas |
| | `cp-roadmap` | Versioned roadmap with milestones, slices and dependencies, plus the slice selection |
| | `cp-ticket` | One implementable ticket with stable `AC-n` IDs |
| Setup | `cp-onboard` | Verified `.cp/repository-profile.yaml` |
| | `cp-tech-stack-selector` | `context/foundation/tech-stack.md` (greenfield) |
| | `cp-bootstrapper` | Scaffolded project and a verification log (greenfield) |
| Implementation | `cp-plan` | `plan.md` with scope, steps `P<N>` and an AC → verification map |
| | `cp-research` | `research.md` with pinned sources |
| | `cp-plan-review` | Findings against the exact plan hash |
| | `cp-implement` | One plan step or repair, with targeted-check evidence |
| | `cp-tdd` | One test-first step with red and green evidence the runner re-checks |
| Verification | `cp-impl-review` | Fresh-session PR review against the exact head |
| | `cp-qa` | UI QA evidence per acceptance criterion |

## Tests

```sh
cd harness && node --test test/*.test.mjs          # runner: 281 tests
for s in skills/*/; do (cd "$s" && node --test test/*.test.mjs); done   # skills: 169 tests
node --test test/*.test.mjs                        # setup.mjs: 6 tests
```

The tests build throwaway Git repositories in the OS temp directory and use a fake remote adapter (`CP_ADAPTER=fake`). They need no network.

## Pilots

| Pilot | What it exercised | Result |
| --- | --- | --- |
| V01 | An existing ticket on a web app taken to a review-ready PR, including an interrupt and resume after a checkpoint, a repair, and UI QA | Passed after four runner fixes |
| V02 | An idea through shape, PRD revision, roadmap, ticket, plan and implementation | Passed, ~$9 in model usage |
| V03 | A second repository (onboarding, research, TDD, recovery) reaching PR readiness | Passed, ~$6 in model usage |

## Limitations

- The only remote adapter is GitHub. There is no tracker write: PRDs, tickets and slices are not published to Linear or Jira.
- There is one operator and one change per roadmap at a time. Concurrent runs on one roadmap are not built.
- Approvals are a policy, not a security boundary. Anyone with shell access can write the files.
- Not yet exercised in a pilot: the `budget-override` path and a second review repair.

## Credits

The workflow adapts ideas and patterns from:

- **10xDevs AI Toolkit**: the artifact chain from shaping and PRD to change folder, plan, implementation progress and review.
- **[Matt Pocock's skills](https://github.com/mattpocock/skills)**: vertical slices with explicit dependencies (`to-tickets`), decision interviews (`grill-with-docs`), and review against both requirements and repository standards (`code-review`).
- **[Open Mercato skills](https://github.com/open-mercato/skills)**: step checkpoints, PR-loop recovery that reuses the existing PR, and separate review, CI and QA evidence.

See [`docs/sources.md`](docs/sources.md) for the pinned upstream versions.

## License

Released under the [MIT License](LICENSE). See [THIRD_PARTY.md](THIRD_PARTY.md) for third-party notices.
