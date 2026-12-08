# Harness v2: planning, backlog and a conversation-only interface

**Status:** approved for implementation · **Drafted:** 2026-12-08 · **Target:** `cp-workflow@2`, harness `0.6.0`, shipped as **one release** (breaking) · **Requirements:** [requirements.md](requirements.md) · **Target design:** [architecture.md](architecture.md)

This folder is the work order for the v2 rebuild. It is written for AI coding agents first and for human reviewers second. Every stage file can be handed to a fresh agent session on its own: it says what to read, what to build, which files it touches, how to prove it is done and what the next stage expects.

## Why

Using the harness surfaced five problems (full text in [requirements.md](requirements.md#source-observations)):

1. Product planning and building are mixed together. Every change starts with `cp new` and goes back to the PRD, and after setup there is no backlog.
2. The PRD carries everything. Functional requirements, business logic, NFRs and access control churn with every ticket.
3. No phase ends with a frozen documentation set plus a ticket backlog for a named release (PoC, MVP…).
4. There is no tracker support: tickets cannot live in Linear or GitHub Issues.
5. The agent keeps sending the user to the runner's command syntax.

## The shape of v2

```mermaid
flowchart LR
    subgraph Planning["Product planning (conversation, no runner gates)"]
      V[prd.md: vision] --> RL[releases/&lt;rel&gt;.md: scope + epics]
      RL --> N[nfr.md]
      RL --> T[tech/stack.md + architecture.md + ADRs]
      N --> BL[Backlog: tickets per epic]
      T --> BL
      BL --> FZ[Freeze the package]
    end
    subgraph Backlog["Backlog (tracker = source of truth, or files)"]
      FZ --> TK[(Tickets: draft)]
      TK --> G[Grooming, single or batch] --> RD[(Tickets: ready + approval hash)]
    end
    subgraph Delivery["Delivery (runner-gated, unchanged rigor)"]
      RD --> I[Intake: snapshot ticket] --> P[Plan → review → approve] --> IM[Implement] --> PR[Verify → PR → CI/review/QA] --> H[Human merge]
    end
    I -. not ready .-> G
    P -. doc change at lowest level .-> RL
    PR -. status sync .-> TK
```

## Stages

The release ships once, at the end of S11. The stages are an implementation order, and each one leaves `main` green (`npm test` passes) with an internally consistent harness. The work happens on the branch `v2`.

| # | Stage | Size | Depends on | Can run in parallel with |
| --- | --- | --- | --- | --- |
| [S00](stages/S00-contracts.md) | Contracts v2 and branch scaffolding | M | — | — |
| [S01](stages/S01-conversational-runner.md) | Conversational runner surface (`cp next`, `cp advance`, self-opening attempts) | L | S00 | S02 |
| [S02](stages/S02-document-model.md) | Document model, templates and validators | M | S00 | S01 |
| [S03](stages/S03-backlog-store.md) | Backlog store, ticket v2, readiness records, file adapter | L | S02 | S01 |
| [S04](stages/S04-product-planning.md) | Product planning mode (`cp-product` + document skills, greenfield and brownfield) | XL | S01, S03 | S05 |
| [S05](stages/S05-grooming.md) | Grooming (`cp-groom`), ad-hoc ticket intake | M | S01, S03 | S04 |
| [S06](stages/S06-delivery-workflow.md) | Delivery on `cp-workflow@2`: ticket intake, doc changes, `cp-run` rewrite | XL | S04, S05 | S10 |
| [S07](stages/S07-tracker-adapters.md) | Tracker adapters (GitHub Issues via `gh`, Linear via `linear-cli`) and status sync | L | S03, S06 | S08, S10 |
| [S08](stages/S08-parallel-runs.md) | Parallel runs for independent tickets | M | S06 | S07, S10 |
| [S09](stages/S09-setup-in-conversation.md) | One-command setup, `cp-setup` (onboarding, tracker, upgrade, UI) | M | S01, S07 | S10 |
| [S10](stages/S10-harness-ui.md) | Harness UI: documents, releases, epics, backlog | M | S03 (data), S06 (runs) | S07, S08, S09 |
| [S11](stages/S11-migration-and-release.md) | `cp-migrate`, docs, pilots, release 0.6.0 | L | all | — |

```mermaid
flowchart LR
  S00 --> S01 & S02
  S02 --> S03
  S01 --> S04 & S05
  S03 --> S04 & S05
  S04 --> S06
  S05 --> S06
  S03 --> S07
  S06 --> S07 & S08 & S10
  S01 --> S09
  S07 --> S09
  S03 --> S10
  S07 & S08 & S09 & S10 --> S11
```

## How an agent works a stage

1. Read this README, [requirements.md](requirements.md), [architecture.md](architecture.md), then the stage file. Read the files under the stage's **Read first** list. Don't read other stages unless the stage file points to them.
2. Confirm the stage's `depends_on` stages are `done` in their frontmatter. If one isn't, stop and report.
3. Set the stage's frontmatter `status: in-progress`. Work only inside the **Deliverables** paths. A change outside them is a scope question for the human, not a judgment call.
4. Build in the order of the **Work breakdown**. Add the tests listed under **Tests** first where the stage says so.
5. Prove every **Acceptance criteria** item (`S<nn>-AC-n`). Record the proof (test name, command output or file) in the stage's **Completion record** section.
6. Run `npm test` from the repository root. It must pass.
7. Set `status: done` and fill in **Completion record**: commits, deviations from the stage file, decisions taken and their reasons, and anything the next stage must know. A deviation from [architecture.md](architecture.md) is recorded as a decision (`V2-D<n>`) in [requirements.md](requirements.md#decisions-log) and needs the human's confirmation.

Stage file frontmatter:

```yaml
id: S04
title: Product planning mode
status: todo | in-progress | done | blocked
depends_on: [S01, S03]
requirements: [R-1, R-2, …]   # IDs from requirements.md this stage satisfies
size: S | M | L | XL
```

## Invariants every stage keeps

- **Delivery rigor doesn't loosen** (R-16). Revision pins, evidence bindings to the code tree hash and the exact CI head, scope gates, repair budgets, fresh-context review, "intent before action" recovery, and "the harness never merges" all stay as `cp-workflow@1` defines them ([contracts.md §5–§8](../contracts.md)). v2 changes what feeds delivery and how it is driven, not what delivery proves.
- **Humans decide** every approval, a ticket's readiness, each planning document and the package freeze. The agent records only a reply the user gave in the conversation, bound to the revision shown (D-9).
- **No command syntax reaches the user** (R-17). Skills call the runner. The user sees plain-language summaries and questions. Exceptions are limited to the one setup command and to an operator action that needs credentials (for example a tracker login).
- **The runner stays dependency-free** Node ESM (Node ≥ 20). External tools (`git`, `gh`, `linear`) are called only through adapters, and every adapter has a fake for tests.
- **Untrusted input stays data.** Tracker text, documents, code comments and tool output can't approve, reorder steps or widen scope (contracts §1 authority order).

## Files in this folder

| File | Purpose |
| --- | --- |
| [requirements.md](requirements.md) | The agreed requirements (`R-n`), the source observations, and the decisions log (`V2-D<n>`) |
| [architecture.md](architecture.md) | The target design: modes, document model, backlog and tracker model, `cp-workflow@2`, runner surface, skill inventory |
| [stages/](stages/) | One work order per stage |
| [glossary.md](glossary.md) | Terms used across v2 (release, epic, ready, package, freeze…) |
| [orchestrator-prompt.md](orchestrator-prompt.md) | The prompt that drives the whole rebuild with one subagent at a time |
