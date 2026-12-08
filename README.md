# cp — a gated, resumable agentic SDLC harness

`cp` takes one change from an idea, a ticket or a spec to a pull request that is ready for a human to approve. By default one conversation runs the change: the `cp-run` skill leads it stage by stage and asks the user whenever a decision is theirs. Underneath, one agent skill runs at a time. Each skill reads its inputs from disk, writes its outputs and a handoff, then stops. A small deterministic gate runner checks the handoff and moves the run forward. The runner validates the step and decides what is allowed next. It never judges quality and never merges.

- **Skills do the judgment work.** The `cp-*` skills pair instructions in `SKILL.md` with scripts where needed. `cp-run` leads a single change, `cp-queue` leads a queue, and stage skills do shaping, PRDs, roadmaps, tickets, planning, plan review, implementation, TDD, research, PR review, UI QA, onboarding and greenfield setup.
- **The runner owns state.** `cp` is plain Node ESM (Node ≥ 20) with no dependencies. It owns run state, attempt and repair budgets, revision pins, approvals, scope checks, checkpoint commits, the local full check, draft PR publication and CI collection.
- **Humans own the decisions.** People approve the requirements and PRD revisions and the reviewed plan, answer blocking questions, record manual QA, and merge the PR. They decide in the conversation: the agent shows the pending decision (`cp decision`) and records the reply with `cp decide`. The runner refuses a reply to a stale revision and never records the same decision twice.

> **Status:** experimental, single-maintainer. The workflow `cp-workflow@1` is complete: every step in the contract is built and gated. It has been piloted end to end on two real repositories (see [Pilots](#pilots)). Expect breaking changes before 1.0.

**Quick start:** `node setup.mjs /path/to/your-repo --agent claude,codex` sets up the harness in a repository for Claude Code, Codex, Cursor, Gemini CLI, OpenCode or GitHub Copilot. See [Setup](#setup).

## Harness UI (`cp ui`)

From the target repository, where the runner is installed, run:

```sh
node .cp/harness/bin/cp.mjs ui      # or: cpr ui, with the installer's alias
```

It serves a read-only view of the project's changes, roadmap, documentation, and Git worktrees on 127.0.0.1:4317 (if that port is taken it picks a free one and prints it). `--open` opens the browser and `--port <n>` sets the port. It also works from a linked worktree: it shows the primary checkout's data with that worktree selected in Git status. It records decisions and evidence without advancing runs or changing files, updates itself every 2 s (a Live indicator with a Pause toggle), and stops with Ctrl+C.

`npm test` includes the UI checks; `npm run test:ui` runs them alone. To include the Chromium walkthrough, set `WORKSPACE_PLAYWRIGHT_MODULE` to an installed Playwright module and optionally set `WORKSPACE_CHROME` to a Chrome executable.

### Try it with sample data

```sh
node .cp/harness/bin/cp.mjs ui --sample    # from the harness checkout: node harness/bin/cp.mjs ui --sample
```

The screenshots use the temporary Order Desk sample project. It is built in a temporary directory and removed on exit. Open the printed URL. In **Changes**, find the receipt-format decision under **Needs attention** and open the `delivery` change. The change shows who owns the decision, what clears it, and which work depends on it.

![Changes view showing the operator decision and a separate CI wait](docs/workspace-screenshots/changes.png)

1. Open the **delivery** change to inspect its blocker and dependencies. Under **Acceptance**, follow the approved requirements, plan, and evidence links. Expand the failed attempt and retry under **Run history**. [Change detail](docs/workspace-screenshots/change-detail.png) · [Acceptance evidence](docs/workspace-screenshots/acceptance.png) · [Run history](docs/workspace-screenshots/run-history.png)
2. Go to **Roadmap → Ready to start**. The eligible **Cancelled orders list** slice has no ticket, and overall progress still shows one of four slices complete. [Filtered roadmap](docs/workspace-screenshots/roadmap.png)
3. From **delivery**, open the approved PRD and choose **Compare with counterpart** to see how the shared requirements changed. [PRD comparison](docs/workspace-screenshots/requirements-comparison.png)
4. Follow **View file changes** from **delivery** to its linked worktree. Check **File status**, **Staged diff**, and **Unstaged diff**. Switch to the primary checkout to see how its state differs. [Worktree status](docs/workspace-screenshots/git-status.png) · [Staged diff](docs/workspace-screenshots/staged-diff.png)

## Why

Agent workflows tend to fail in a few recurring ways. Agents skip steps. Evidence goes stale when the code changes after a check. A plan is approved and then edited. A crashed session loses its place, and a rerun opens a second PR. `cp` addresses each of these:

| Problem | What `cp` does |
| --- | --- |
| Steps run out of order | A versioned transition table. `cp start` and `cp gate` reject any step the current stage doesn't allow. |
| Evidence goes stale | Every artifact is pinned by its sha256. A plan edited after approval, a ticket edited after the freeze, or a PR head that moved since review is rejected. |
| Agents drift out of scope | The plan declares the allowed, approval-required and prohibited paths, and every checkpoint diff is checked against them. |
| Sessions crash | Every action records its intent first, and state is written atomically. `cp resume <id>` compares the open attempt with the files, Git and the remote, then adopts the result, re-runs the step or blocks. |
| Repair loops run forever | Local checks and CI share two repairs. Implementation review and QA each get two. Exhaustion requires a human override. Human approval of a revised plan resets all three budgets and clears overrides. |
| A decision is recorded for the wrong revision | `cp decide` binds every relayed reply to the exact revisions shown to the human. If an artifact changed while the question was open, the reply is refused and the agent asks again. Approvals are a policy, not a security boundary. |

## The flow

```mermaid
flowchart TD
    A[Idea, ticket or spec] --> P[PRD baseline: cp-shape, cp-prd]
    A -->|bounded ticket or spec| L[Light route: draft requirements and plan]
    L -->|human confirms route and plan| F
    L -->|declined or broader scope| P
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

`setup.mjs` does two things:

1. Vendors the runner into `.cp/harness/` (through `harness/install.mjs`) and writes `.cp/repository-profile.yaml` from a template.
2. Copies the `cp-*` skills (without their `test/` folders) into each agent's project skills directory.

| `--agent` | Skills directory |
| --- | --- |
| `claude` | `.claude/skills/` |
| `codex` | `.agents/skills/` |
| `cursor` | `.cursor/skills/` |
| `gemini` | `.gemini/skills/` |
| `opencode` | `.opencode/skills/` |
| `copilot` | `.github/skills/` |

Pass several agents comma-separated, or `--agent all`. Without `--agent`, the script picks the agents whose files it finds in the repository (`CLAUDE.md`, `AGENTS.md`, `.cursor/` and so on). Other options:

- `--skills-dir <dir>` installs the skills into one more directory.
- `--link` symlinks the skills to the clone instead of copying them. Use it for local development only, and don't commit the links.
- `--force` replaces a different vendored runner and any `cp-*` skill that differs from the clone. Without it, a re-run leaves changed skills alone and exits with code 3.
- `--no-agent-guard` is retired and ignored.
- `--list-agents` prints the table above.

Human decisions are made in the conversation: the agent reads the pending decision with `cp decision <id>`, asks you, and records your reply with `cp decide`. You can still run `cp approve`, `cp answer` and `cp qa --manual` yourself. The skills were written for Claude Code. Their `allowed-tools` frontmatter and the AskUserQuestion step are Claude Code names, and other agents map them to their own tools.

The template profile isn't accepted as a profile: run `cp-onboard` to inspect the repository and fill in the real one (base branch, check commands, paths, CI). For an existing installation, see [Install or upgrade to a specific version](docs/versioning.md#install-or-upgrade-to-a-specific-version).

To install by hand instead: `node cp-harness/harness/install.mjs <repo>` vendors the runner, then copy `cp-harness/skills/cp-*` into your agent's skills directory.

## Versioning

The runner and skills ship together from a single Git tag. The version on `main` can be ahead of the latest release. See the [versioning policy](docs/versioning.md) for version bumps, release steps, and pinned installs.

## In a conversation

Start a change in your agent and answer its questions:

```text
/cp-run implement LIN-123
```

`cp-run` registers the change, runs each stage skill, gates its handoff, and summarizes every stage. It uses fresh contexts for plan review on the full route, implementation review, and UI QA. When a decision is yours, it asks in chat and records your reply with `cp decide`. If the artifact changes while the question is open, it shows you the current version and asks again. An invalid handoff gets two handoff-only repair passes under the same validation rules.

After plan approval, `cp-run` leads implementation and local verification, then asks before the first push and draft PR creation. It collects CI, review, and any required QA evidence before handing you the PR for review and merge. After an interruption, say `/cp-run continue order-cancel` in any session.

### Run a queue of tickets

Use `cp-queue` in an agent with subagent delegation to work through roadmap slices or an ordered list of tickets and specs. The orchestrator proposes one eligible ticket and waits for your selection. During planning, it asks about unresolved decisions and requests explicit authorization for the first push. Subagents then implement and review the change, and the orchestrator runs the existing checks. When the PR is ready for human approval, the orchestrator shares it and proposes the next eligible ticket. If execution needs your input, it reports the blocker and keeps the run available to resume. You approve and merge PRs.

See the [queue skill](skills/cp-queue/SKILL.md) for invocation and recovery.

## One run, start to finish (runner commands)

The operator runs every command. Skills run in agent sessions between `cpr start` and `cpr gate`.

```sh
cpr new order-cancel --source ticket:LIN-123 --title "Cancel an order"
cpr gate order-cancel baseline                 # PRD reviewed or approved → shaping
cpr start order-cancel ticket                  # agent: /cp-ticket order-cancel
cpr gate order-cancel ticket                   # → waits for requirements approval
cpr approve order-cancel requirements   # human; freezes the snapshot
cpr gate order-cancel entry                    # profile and base SHA → creates the worktree
cpr start order-cancel plan                    # agent: /cp-plan
cpr gate order-cancel plan
cpr start order-cancel plan-review             # fresh session: /cp-plan-review
cpr gate order-cancel plan-review
cpr approve order-cancel plan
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

### Light route for small changes

`cp-run` can suggest the light route for a bounded tweak, internal rename, UI update, or test update from a ticket or spec. The plan names the affected files and how to verify every acceptance criterion. One human approval confirms the route, requirements, scope, and plan. The route skips the PRD, shaping, separate requirements approval, and plan review. Implementation and release still use the same scope, verification, review, and publication gates.

To try it directly on an onboarded repository, use the following sequence after `cpr new`. Run the ticket and plan skills between their respective start and gate commands.

```sh
cpr light cart-copy --kind ui --reason "Update the cart label and verify it on the cart screen"
cpr start cart-copy ticket
cpr gate cart-copy ticket
cpr gate cart-copy entry
cpr start cart-copy plan
cpr gate cart-copy plan
cpr approve cart-copy light-plan
```

Add `--reject` to the approval command to return to the full route.

For TDD steps using the exact `node --test ${target}` profile command, scoped test-only cleanup after green is allowed when the runner can reproduce the expected assertion failure on the pre-fix code and pass the edited tests on the fixed code. Other targeted test commands require a fresh red after test edits.

## Repository layout

| Path | Contents |
| --- | --- |
| `setup.mjs` | Sets the harness up in a target repository for one or more agents (runner and skills). Tests in `test/`. |
| `harness/` | The runner: `bin/cp.mjs`, `lib/`, 17 JSON schemas, templates, tests and `install.mjs`. See [`harness/README.md`](harness/README.md) for the design decisions and blocker codes. |
| `skills/cp-*/` | One folder per skill: `SKILL.md`, `references/`, helper scripts in `scripts/` (usually `cp-<name>.mjs`; `cp-new` uses `inspect.mjs`, and `cp-bootstrapper` adds `scaffold-stage.mjs`) and `test/`. |
| `docs/` | The workflow design: [overview](docs/overview.md), [product discovery](docs/product-discovery.md), [implementation](docs/implementation.md), and the [shared contracts](docs/contracts.md) (actors, artifact formats, guard matrix, transition table, recovery rules, acceptance scenarios). |

Each run lives in `context/changes/<change-id>/` in the target repository (`run.json`, `events.jsonl`, requirements, plan, reviews and evidence). Shared product artifacts live in `context/foundation/` (`prd.md`, `roadmap.md`, `tech-stack.md`).

## Skills

| Phase | Skill | Output |
| --- | --- | --- |
| Lead | `cp-run` | Leads one change through the conversation with runner calls, stage skills, and relayed decisions |
| Queue | `cp-queue` | Proposes eligible tickets and delegates each selected change through PR readiness |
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
npm test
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
- Approvals are a policy, not a security boundary. Anyone with shell access can write the files, and the agent relays the human's reply.
- Not yet exercised in a pilot: the `budget-override` path and a second review repair.

## Credits

The workflow adapts ideas and patterns from:

- **10xDevs AI Toolkit**: the artifact chain from shaping and PRD to change folder, plan, implementation progress and review.
- **[Matt Pocock's skills](https://github.com/mattpocock/skills)**: vertical slices with explicit dependencies (`to-tickets`), decision interviews (`grill-with-docs`), and review against both requirements and repository standards (`code-review`).
- **[Open Mercato skills](https://github.com/open-mercato/skills)**: step checkpoints, PR-loop recovery that reuses the existing PR, and separate review, CI and QA evidence.

See [`docs/sources.md`](docs/sources.md) for the pinned upstream versions.

## License

Released under the [MIT License](LICENSE). See [THIRD_PARTY.md](THIRD_PARTY.md) for third-party notices.
