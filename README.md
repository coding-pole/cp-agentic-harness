# cp: a planning and delivery harness for coding agents

`cp` takes a product from an idea to pull requests that are ready for a person to approve. You talk to your agent. The agent plans releases with you, grooms tickets, and delivers each ticket through a gated, resumable runner that records evidence at every step. The runner validates each step and decides what is allowed next. It never judges quality and never merges.

> **Status:** experimental, single-maintainer. The workflow `cp-workflow@2` ships as release `0.6.0`. Expect breaking changes before 1.0. Coming from `0.5.x`? See [Upgrade](docs/versioning.md#upgrade-from-05x).

## What it is

- **Skills do the judgment work.** The `cp-*` skills pair instructions in `SKILL.md` with scripts where needed. They plan releases, write documents, groom tickets, plan and implement changes, review and run UI QA.
- **The runner owns state.** `cp` is plain Node ESM (Node 20 or newer) with no dependencies. It owns run state, repair budgets, revision pins, approvals, scope checks, checkpoint commits, the local check, the draft pull request, CI collection and tracker sync.
- **Humans own the decisions.** You accept each planning document, confirm each ticket as ready, approve each plan, record manual QA, authorize the first push and merge the pull request. The agent records only a reply you gave in the conversation, bound to the exact revision it showed you.
- **You never type harness commands.** Apart from the setup command and your own tracker logins, the agent drives the runner.

## The two modes

| | Product planning | Delivery |
| --- | --- | --- |
| Unit | A release: `poc`, `mvp` or `release` | A ticket |
| Led by | `cp-product` | `cp-run`, or `cp-queue` for a queue |
| Output | Accepted documents and a backlog of draft tickets | A pull request ready for human approval |

Grooming turns draft tickets into ready tickets. See [docs/overview.md](docs/overview.md), [docs/product-planning.md](docs/product-planning.md) and [docs/implementation.md](docs/implementation.md).

## Quick start

Requirements: Node.js 20 or newer, Git with worktree support, an agent that loads `SKILL.md` skills (such as Claude Code), and [`gh`](https://cli.github.com/) for pull requests.

```sh
git clone https://github.com/coding-pole/cp-agentic-harness.git cp-harness
node cp-harness/setup.mjs /path/to/your-repo --agent claude,codex
```

The setup command vendors the runner into `.cp/harness/`, copies the `cp-*` skills into each agent's skills directory and creates a template profile if one is missing. To install a tagged release, follow [the versioned install steps](docs/versioning.md#install-or-upgrade-to-a-specific-version). Then open your agent in the repository and say:

> Set up the harness.

`cp-setup` takes it from there: it inspects the repository and confirms the check commands with you, asks where tickets live (files, GitHub Issues or Linear), writes the profile after you confirm, offers one commit of the setup files and offers to plan your first release.

| `--agent` | Skills directory |
| --- | --- |
| `claude` | `.claude/skills/` |
| `codex` | `.agents/skills/` |
| `cursor` | `.cursor/skills/` |
| `gemini` | `.gemini/skills/` |
| `opencode` | `.opencode/skills/` |
| `copilot` | `.github/skills/` |

Pass several agents comma-separated, or `--agent all`. Without `--agent`, the script picks the agents whose files it finds in the repository. Other options: `--skills-dir <dir>` installs into one more directory, `--link` symlinks the skills to the clone (local development only), `--force` replaces a different vendored runner and changed skills, and `--list-agents` prints the table. The skills were written for Claude Code; other agents map the tool names in their frontmatter to their own.

## In a conversation

Say what you want:

- **Plan a release:** "Let's plan the MVP." The agent interviews you, drafts each document, asks you to accept it, drafts the backlog and freezes the package with one local commit.
- **Groom:** "Groom the checkout epic." The agent completes the tickets, asks the product questions, and records your confirmation that each one is ready.
- **Implement a ticket:** "Implement ENG-12." The agent plans, asks you to approve the plan, implements step by step, verifies, opens a draft pull request after your authorization, collects CI, review and QA, and hands you the pull request.
- **Run a queue:** "Work through the ready tickets." `cp-queue` proposes ready tickets whose dependencies are done and, when the profile allows it, runs independent ones in parallel, each in its own worktree.
- **Ad-hoc work:** "Fix the cart rounding bug." The agent drafts a ticket with you first, then delivers it.
- **Continue:** "Continue planning the MVP" or "continue ENG-12", in any session.

## Trackers

Tickets live in the repository (`files`, the default), in GitHub Issues or in Linear. The tracker is the source of truth for tickets; your readiness confirmations and the planning state stay in the repository. The harness mirrors status (in progress, in review, done), pull request links and milestones back to the tracker, and retries a failed write later. The agent connects a tracker in conversation; you install the Linear tool if it is missing and log in to GitHub or Linear yourself. The harness never asks for a key or a token.

## Harness UI

A read-only view of the documents, releases, epics, backlog, changes and Git worktrees. Ask the agent: "Show me the UI". It serves the page on 127.0.0.1, updates itself every two seconds and never changes a file or a run.

![The backlog: readiness, dependencies, runs and what is eligible now](docs/ui-screenshots/backlog.png)

| View | Screenshot |
| --- | --- |
| Changes: needs-attention decisions and waits | [changes](docs/ui-screenshots/changes.png) · [change detail](docs/ui-screenshots/change-detail.png) · [acceptance evidence](docs/ui-screenshots/acceptance.png) · [run history](docs/ui-screenshots/run-history.png) |
| Product: the documents, with version and status | [product](docs/ui-screenshots/product.png) · [a document](docs/ui-screenshots/product-document.png) |
| Releases: release, epics, tickets and runs | [releases](docs/ui-screenshots/releases.png) · [a release](docs/ui-screenshots/release.png) |
| Backlog: ready, draft, blocked, eligible now | [backlog](docs/ui-screenshots/backlog.png) · [blocked tickets](docs/ui-screenshots/backlog-blocked.png) |
| Git status: worktrees and diffs | [git status](docs/ui-screenshots/git-status.png) · [staged diff](docs/ui-screenshots/staged-diff.png) |

The screenshots show a temporary sample project (Order Desk). The UI also works from a linked worktree.

## Why

Agent workflows fail in a few recurring ways. Agents skip steps. Evidence goes stale when the code changes after a check. A plan is approved and then edited. A crashed session loses its place, and a rerun opens a second pull request. `cp` addresses each of these:

| Problem | What `cp` does |
| --- | --- |
| Steps run out of order | A versioned transition table. The runner rejects any step the current stage doesn't allow. |
| Evidence goes stale | Every artifact is pinned by its sha256. A plan edited after approval, a ticket edited after it was confirmed, or a pull request head that moved after review is rejected. |
| Agents drift out of scope | The plan declares the allowed, approval-required and prohibited paths, and every checkpoint diff is checked against them. |
| Sessions crash | Every action records its intent first, and state is written atomically. On resume the runner compares the open attempt with the files, Git and the remote, then adopts the result, repeats the step or blocks. |
| Repair loops run forever | Local checks and CI share two repairs. Implementation review and QA get two each. Exhaustion needs a human override. |
| A decision is recorded for the wrong revision | Every relayed reply is bound to the exact revisions shown to the person. A reply to a stale revision is refused and the agent asks again. Approvals are a policy, not a security boundary. |

## Repository layout

| Path | Contents |
| --- | --- |
| `setup.mjs` | Sets the harness up in a target repository for one or more agents (runner and skills). Tests in `test/`. |
| `harness/` | The runner: `bin/cp.mjs`, `lib/`, JSON schemas, templates, the Harness UI and tests. [`harness/README.md`](harness/README.md) is the maintainer reference, including the runner commands. |
| `skills/cp-*/` | One folder per skill: `SKILL.md`, `references/`, helper scripts in `scripts/` and `test/`. |
| `docs/` | [overview](docs/overview.md), [product planning](docs/product-planning.md), [implementation](docs/implementation.md), [versioning](docs/versioning.md), and the [contracts](docs/contracts.md) for `cp-workflow@2` (the [older contracts](docs/contracts-v1.md) are archived). The rebuild's work orders are in [`docs/v2/`](docs/v2/README.md). |

In the target repository, the product documents are in `context/product/` and `context/tech/`, tickets in `context/backlog/` (files mode), readiness records in `context/readiness/`, planning state in `context/planning/` and each delivery run in `context/changes/<change-id>/`.

## Skills

| Area | Skill | Output |
| --- | --- | --- |
| Setup | `cp-setup` | Onboarding, the tracker connection and status mapping, upgrade, starting the UI |
| | `cp-onboard` | The verified `.cp/repository-profile.yaml` |
| | `cp-migrate` | Moves a repository from the older harness to the v2 layout |
| Planning | `cp-product` | Leads a release to a frozen package |
| | `cp-vision` | `product/prd.md` |
| | `cp-release` | `product/releases/<release>.md` with epics |
| | `cp-nfr` | `product/nfr.md` |
| | `cp-tech-stack-selector` | `tech/stack.md` |
| | `cp-architecture` | `tech/architecture.md` and decision records |
| | `cp-backlog` | The draft ticket list per epic |
| | `cp-bootstrapper` | A scaffolded project (new products) |
| Grooming | `cp-groom` | Ready tickets, and ad-hoc tickets |
| Delivery | `cp-run` | Leads one ticket through the conversation |
| | `cp-queue` | Proposes ready tickets and runs independent ones in parallel |
| | `cp-plan`, `cp-research`, `cp-plan-review` | The plan, pinned research and the fresh-context plan review |
| | `cp-implement`, `cp-tdd` | One plan step, with targeted-check or red/green evidence |
| | `cp-impl-review`, `cp-qa` | Review of the exact head and UI QA per acceptance criterion |

## Tests

```sh
npm test
```

The tests build throwaway Git repositories in the OS temp directory and use fake adapters for the remote and the trackers. They need no network.

## Pilots

| Pilot | What it exercised | Result |
| --- | --- | --- |
| V01 to V03 | The earlier workflow on three real repositories (an existing ticket to a review-ready PR with an interrupt and resume; an idea through to implementation; a second repository with onboarding, research and TDD) | Passed |
| P-v2-1 | v2 on a new repository with GitHub Issues: setup, plan an MVP, groom an epic, two parallel runs, an ad-hoc bug, a doc change | Pending, see [docs/v2/pilots.md](docs/v2/pilots.md) |
| P-v2-2 | The migration of an older repository, with Linear | Pending, see [docs/v2/pilots.md](docs/v2/pilots.md) |

## Limitations

- Trackers: GitHub Issues (through `gh`) and Linear (through `linear` 4.0.0 or newer). There is no Jira adapter. Linear's default workflow has no "In Review" state, so the adapter uses the first state of the same type and says so.
- The only remote host is GitHub (pull requests, CI).
- Approvals are a policy, not a security boundary. Anyone with shell access can write the files, and the agent relays the human's reply.
- Finish or abandon every open `cp-workflow@1` run on `0.5.x` before you upgrade. Once upgraded, [migrate your repository](docs/versioning.md#upgrade-from-05x).
- Not yet exercised in a pilot: the budget override and a second review repair.

## Credits

The workflow adapts ideas and patterns from:

- **10xDevs AI Toolkit**: the artifact chain from product documents to plan, implementation progress and review.
- **[Matt Pocock's skills](https://github.com/mattpocock/skills)**: vertical slices with explicit dependencies, decision interviews and review against both requirements and repository standards.
- **[Open Mercato skills](https://github.com/open-mercato/skills)**: step checkpoints, pull-request-loop recovery that reuses the existing PR, and separate review, CI and QA evidence.

See [`docs/sources.md`](docs/sources.md) for the pinned upstream versions.

## License

Released under the [MIT License](LICENSE). See [THIRD_PARTY.md](THIRD_PARTY.md) for third-party notices.
