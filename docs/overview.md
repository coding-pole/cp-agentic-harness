# Harness overview

The harness takes a product from an idea to pull requests that are ready for a person to approve. It works in two modes. You talk to an agent in both, and the agent drives the harness for you: you answer questions and make decisions, and you never type harness commands apart from the one setup command and your own tracker logins.

| | Product planning | Delivery |
| --- | --- | --- |
| Unit of work | A **release**: a proof of concept (`poc`), an `mvp`, or any later `release` | One **ticket** |
| Led by | `cp-product` | `cp-run` (one ticket) or `cp-queue` (a queue of tickets) |
| Rigor | A conversation with no gates. You accept each document. | Gated by the runner, which records evidence and refuses to skip steps |
| Output | Accepted documents and a backlog of draft tickets | A pull request ready for human approval, and the ticket's status moved |

Grooming sits between the two. It turns draft tickets into ready tickets, and you confirm each one.

```mermaid
flowchart LR
    subgraph Planning["Product planning (conversation)"]
      V[Product vision] --> R[Release: scope and epics]
      R --> N[Non-functional requirements]
      R --> T[Tech stack, architecture, decisions]
      N --> B[Backlog of draft tickets]
      T --> B
      B --> F[Freeze the package]
    end
    subgraph Backlog["Backlog (files, GitHub Issues or Linear)"]
      F --> D[(Draft tickets)]
      D --> G[Grooming] --> RD[(Ready tickets)]
    end
    subgraph Delivery["Delivery (runner-gated)"]
      RD --> I[Intake] --> P[Plan, review, approve] --> IM[Implement] --> PR[Verify, PR, CI, review, QA] --> H[A person merges]
    end
    P -. a document must change .-> R
    PR -. status sync .-> D
```

## What is where

| What | Where it lives | Why |
| --- | --- | --- |
| The product vision (short and stable) | `context/product/prd.md` | The reason the product exists. It carries no feature lists. |
| A release: goal, success criteria, epics, scope | `context/product/releases/<release>.md` | One file per release, with stable epic IDs (`E-1`, `E-2`). |
| Non-functional requirements | `context/product/nfr.md` | One measurable target per requirement (`NFR-1`, `NFR-2`). |
| Stack, architecture, decisions | `context/tech/` | `stack.md`, `architecture.md` and one file per decision in `adr/`. |
| Tickets | The tracker, or `context/backlog/<release>/` in files mode | The tracker is the source of truth for tickets. |
| A person's "this ticket is ready" | `context/readiness/` | A tracker cannot hold a tamper-evident approval, and the repository can. |
| One delivery run | `context/changes/<change-id>/` | State, plan, reviews and evidence for one ticket. |

Every document is Markdown with a short header that records its version, whether you accepted it and its history. A change is made at the lowest level that holds it: a ticket change stays in the ticket, a scope change goes to the release document, and a product change goes to the vision. A document change that comes up during delivery is proposed to you and travels in the same pull request.

## Who decides what

- **You** accept each planning document and the frozen package, confirm each ticket as ready, approve each plan, answer product questions, record manual QA, authorize the first push of a branch and merge the pull request.
- **The agent** asks the questions, drafts documents and tickets, writes plans and code, and records only a reply you gave in the conversation. It records it against the exact revision it showed you.
- **The runner** owns delivery state, scope checks, evidence, repair budgets, the local checks, the draft pull request and the tracker sync. It never judges quality and never merges.

## Delivery in one paragraph

A run starts from a ready ticket. Intake checks that the ticket's readiness record still matches its content and that its blocking tickets are done. The agent then plans from the ticket, the release's epic, the referenced requirements and the architecture, and a fresh reviewer checks the plan. After you approve the plan, the agent implements one step at a time, and the runner checks each step's scope and records a checkpoint. The runner verifies the exact candidate locally, pushes it as a draft pull request, collects CI, and the agent reviews the exact head and runs UI QA where it applies. When all evidence is current, the pull request is marked ready and the ticket moves to review. You approve and merge. [implementation.md](implementation.md) has the steps.

Independent tickets can run in parallel, each in its own worktree and branch. A ticket whose blocking ticket is still active waits.

## Gates and recovery

- **One owner for transitions.** A versioned workflow (`cp-workflow@2`) maps the current step and the validated result to one allowed destination. People and reviewers give decisions as structured inputs, and the routing rules stay deterministic.
- **One durable record per change.** The change folder holds the state, the ticket snapshot, the plan, the findings and the evidence. Each artifact is pinned by its hash, so a plan edited after approval, a ticket edited after it was marked ready, or a pull request head that moved after review is refused.
- **Checkpoint before moving on.** The runner records the intent before it acts. After an interruption it compares the recorded intent with the files, Git and the remote, then adopts the result, repeats the step or stops with a reason.
- **Waiting is explicit.** A missing approval, pending CI or an unavailable tool keeps the run at its gate with the reason and what clears it. Each repair loop has a budget, and only a person can extend it.

The full design is in [contracts.md](contracts.md) (the binding contract for `cp-workflow@2`) and, for the parts that did not change, [contracts-v1.md](contracts-v1.md).

## Source decisions

- **10xDevs** supplies the artifact chain from product documents through plan, implementation progress and review. Stable step IDs and Git evidence at phase close come from its implementation skill.
- **Matt Pocock** adds verifiable vertical slices with explicit dependencies, decision interviews, and review against both requirements and repository standards. [To Tickets](https://github.com/mattpocock/skills/blob/abeeaf95660ba9e8b7c753eb38f441ca707a8823/skills/engineering/to-tickets/SKILL.md) · [Code Review](https://github.com/mattpocock/skills/blob/abeeaf95660ba9e8b7c753eb38f441ca707a8823/skills/engineering/code-review/SKILL.md)
- **Open Mercato** shows how step checkpoints make interrupted runs recoverable, how a resumed run reuses its pull request, and how review, CI and QA contribute separate evidence. [Create PR Loop](https://github.com/open-mercato/skills/blob/7e6b9de567a73bcc9373b889231bc0efafe1bb30/skills/om-auto-create-pr-loop/SKILL.md)
- **The harness design** supplies the responsibility boundaries: skills produce one outcome, the runner enforces transitions and publishes the draft pull request, and a person approves and merges.

See [sources.md](sources.md) for the pinned versions.
