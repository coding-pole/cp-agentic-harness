# Harness v2 target architecture

**Status:** target design for `cp-workflow@2` · Stages implement this document. A stage that has to deviate records a `V2-D<n>` decision in [requirements.md](requirements.md#decisions-log). [README](README.md) · [Glossary](glossary.md)

Contents: [1 Modes](#1--two-modes) · [2 Document model](#2--document-model) · [3 Backlog and tracker model](#3--backlog-and-tracker-model) · [4 Product planning](#4--product-planning-mode) · [5 Grooming](#5--grooming) · [6 Delivery on cp-workflow@2](#6--delivery-on-cp-workflow2) · [7 Runner surface](#7--runner-surface-for-a-conversation) · [8 Skills](#8--skill-inventory) · [9 Profile v2](#9--repository-profile-v2) · [10 Parallel runs](#10--parallel-runs) · [11 Setup and upgrade](#11--setup-and-upgrade) · [12 UI](#12--harness-ui) · [13 Migration](#13--migration-from-cp-workflow1) · [14 Removed](#14--removed-in-v2)

## 1 · Two modes

| | Product planning | Delivery |
| --- | --- | --- |
| Unit | A **release** (`poc`, `mvp`, `release`) | A **ticket** |
| Driven by | `cp-product` skill, in conversation | `cp-run` skill, in conversation, over the runner |
| State | `context/planning/<release>/state.json`. Skills write it, and it has no gates. | `context/changes/<id>/run.json`. The runner owns it and gates it (as in v1). |
| Human decisions | Accept each document, then freeze the package | Approve the plan (or light plan), scope extensions, budget overrides, manual QA, doc changes, a re-approval when a ticket changed after it was marked ready |
| Output | Accepted documents and tickets (draft) in the tracker or files | A PR ready for human approval, and the ticket status moved |
| Commits | One local commit at the package freeze (V2-D5) | Checkpoint commits on `cp/<id>` (as in v1) |

Grooming bridges the two modes. It turns draft tickets into ready tickets and records a readiness approval for each one ([§5](#5--grooming)).

## 2 · Document model

```text
context/
├── product/
│   ├── prd.md                    # vision: stable, short
│   ├── nfr.md                    # non-functional requirements, NFR-n
│   └── releases/
│       ├── mvp.md                # one file per release: scope, epics E-n, success criteria
│       └── r2.md
├── tech/
│   ├── stack.md                  # chosen stack and versions, with rationale
│   ├── architecture.md           # components, data, integrations, cross-cutting concerns
│   └── adr/ADR-0001-<slug>.md
├── backlog/                      # file tracker only (tracker.kind: files)
│   └── <release>/<TICKET-ID>.md  # e.g. mvp/MVP-007.md
├── readiness/<TICKET-ID>.json    # readiness approvals, in every tracker mode (V2-D2)
├── planning/<release>/
│   ├── state.json                # planning state (R-2)
│   └── questions.json            # planning question ledger
├── tracker-cache/                # gitignored: last tracker read, for the UI and offline status
├── lessons.md
└── changes/<change-id>/          # delivery runs (v1 layout, minus discovery/ — §6.4)
```

Every document is Markdown with YAML frontmatter (D-6). Common frontmatter:

```yaml
doc: prd | release | nfr | stack | architecture | adr
version: 3                 # integer, bumped on every accepted change
status: draft | accepted   # accepted = the user accepted this exact revision
accepted_revision: "sha256:…"   # set at acceptance; a later edit makes the doc "changed since accepted"
history:                   # newest last
  - { version: 3, date: 2026-12-08, change: "…", by_change: "<change-id or planning:<release>>", adrs: [] }
```

### 2.1 Content rules (what goes where)

| Document | Holds | Must not hold | Validator limits |
| --- | --- | --- | --- |
| `prd.md` | Vision, problem, users and personas, goals with measurable success signals, product principles, non-goals, the release list (links), open questions | Functional requirements per feature, business rules, field lists, UI, API, data model, access-control matrices, AC | Required sections in order. A warning above 200 lines. The forbidden headings `Functional Requirements`, `Business Logic`, `Access Control` and `User Stories` are an error. |
| `releases/<rel>.md` | `kind`, goal, success criteria for the release, capabilities in scope grouped by **epic** `E-n` (each with outcome, capabilities, dependencies on other epics, order), out of scope, constraints and assumptions, exit criteria, links to the NFRs and architecture sections that apply | Ticket-level AC, implementation steps | Epic IDs are unique and never renumbered. The epic dependency graph is acyclic. Each epic has an outcome. |
| `nfr.md` | `NFR-n`: category (performance, security, privacy, availability, accessibility, observability, compliance, …), a measurable target, scope (a release or all) | Implementation detail | IDs are stable. Each NFR has a measurable target or a `# TODO`. |
| `tech/stack.md` | Languages, frameworks, versions, hosting, data stores, CI, tools, each with its rationale and alternatives considered | Features | — |
| `tech/architecture.md` | Context and component view, module boundaries, data model at entity level, integrations, cross-cutting concerns (auth, errors, logging, i18n), conventions, risks | Per-ticket design | Required sections. A Mermaid diagram is allowed. |
| `adr/ADR-nnnn-<slug>.md` | Context, options, decision, consequences, status (`proposed`, `accepted`, `superseded-by`) | — | Numbering is sequential. |

### 2.2 Required set per release kind (R-5)

| Document | `poc` | `mvp` | `release` (later) |
| --- | --- | --- | --- |
| `prd.md` | required (short form: vision, problem, users, goals, non-goals) | required | reuse; revise only when the vision changes |
| `releases/<rel>.md` | required | required | required (new file) |
| `nfr.md` | optional | required | reuse; add or revise NFRs as needed |
| `tech/stack.md` | required | required | reuse; revise when needed |
| `tech/architecture.md` | optional | required | reuse; revise when needed |
| backlog for the release | required | required | required |

`cp docs check --release <rel>` enforces this table ([§7](#7--runner-surface-for-a-conversation)).

### 2.3 Change at the lowest level (R-12)

| What changes | Where it lands | Who approves |
| --- | --- | --- |
| A detail of one ticket (an AC, an edge case, a field) | The ticket | Re-approval of readiness when the ticket is already ready, else nothing until ready |
| Release scope: add, drop or move a capability or epic | `releases/<rel>.md` | The user, in the conversation (`doc-change` decision) |
| Vision, goals, non-goals, personas | `prd.md` | The user (`doc-change`). The skill must say why a lower level isn't enough. |
| A technical decision with alternatives | ADR (and `architecture.md` when the structure changes) | The user (`doc-change`) |
| An NFR target | `nfr.md` | The user (`doc-change`) |

During planning and grooming the change is written on the primary checkout and committed with the freeze or ready commit. During delivery it is written in the run's worktree, committed with the run, and merged with the PR (R-20). Delivery doc changes are covered in [§6.3](#63--document-changes-during-delivery).

## 3 · Backlog and tracker model

### 3.1 Hierarchy (R-7)

`Release → Epic (E-n, defined in the release document) → Ticket`. Ticket IDs:

- File tracker: `<RELEASE-KEY>-<nnn>`, with `RELEASE-KEY` in upper case from the release ID (`mvp` → `MVP-001`). The numbering is per release and IDs are never reused.
- Linear and GitHub: the tracker's own key (`ENG-123`, `#42`). The harness refers to tickets as `<tracker>:<key>` in `run.json` (`linear:ENG-123`, `github:42`, `files:MVP-001`).

| Harness | Files | Linear | GitHub |
| --- | --- | --- | --- |
| Release | `releases/<rel>.md` and `backlog/<rel>/` | Project (name = release title, description links to the release doc) | Milestone |
| Epic `E-n` | Section in the release doc; `epic: E-n` in the ticket | Project milestone named `E-n · <title>` | Issue labelled `epic` with title `E-n · <title>` in the release milestone; tickets are its **sub-issues** |
| Ticket | `backlog/<rel>/<ID>.md` | Issue in the project, with milestone = epic | Issue in the milestone, a sub-issue of the epic issue |
| Ticket dependency | `dependencies:` frontmatter | Issue relation "blocked by" (via `linear api`) or a `Depends on:` line in the body (fallback, chosen in S07) | `Depends on: #n` line in the body (parsed) |
| Status | Derived (V2-D3) | Workflow state (mapped in the profile) | Open or closed plus a status label `cp:draft`, `cp:ready`, `cp:in-progress`, `cp:in-review` |

### 3.2 Ticket format v2

The ticket format is the same for every adapter. Adapters render it into the tracker body and parse it back.

```markdown
---
id: MVP-007                     # files: the ID; trackers: the key (read-only, set by the adapter)
release: mvp
epic: E-2
status: draft | ready | in-progress | in-review | done | cancelled   # files: derived; trackers: mapped
dependencies: [MVP-003]         # blocking tickets
doc_refs: ["releases/mvp.md#e-2", "nfr.md#nfr-4", "tech/architecture.md#payments"]
design_refs: []
light_candidate: false          # grooming's suggestion for the light route; the run decides
---

# <Title>

## Outcome
## Scope
## Exclusions
## Acceptance Criteria
- **AC-1** <verifiable criterion> _(verify: test | ui-qa | manual)_
## Technical Notes        <!-- optional (R-9): approach hints, affected modules, risks; never a plan -->
## Open Questions         <!-- must be "None." to be ready -->
```

The tracker body carries everything after the frontmatter, plus a fenced `cp-meta` block at the end holding `epic`, `dependencies`, `doc_refs`, `design_refs` and `light_candidate`. Title, release, status and key come from tracker fields.

### 3.3 Readiness (R-9, R-10)

A ticket is **ready** when it passes the readiness check and a readiness record matches its current content.

- **Readiness check (`cp ticket check`).** Outcome, Scope, Exclusions and Acceptance Criteria are present and non-empty. AC IDs are `AC-n`, unique and never renumbered (the check compares against the previous readiness record). Each AC names a verify kind. Open Questions is `None.`. Each listed dependency exists. Each `doc_refs` entry resolves.
- **Content hash.** `sha256` of a canonical rendering: title, sections in a fixed order with whitespace normalized, and the sorted `epic`, `dependencies`, `doc_refs` and `design_refs`. Status, tracker comments, labels other than meta, and timestamps are excluded, so a status sync never invalidates readiness.
- **Readiness record** `context/readiness/<ID>.json`:

```json
{ "schemaVersion": 1, "ticket": "linear:ENG-123", "contentHash": "sha256:…", "acIds": ["AC-1","AC-2"],
  "approvedAt": "…", "source": "cp ticket ready", "relay": "conversation", "snapshot": "readiness/ENG-123.md" }
```

  `snapshot` is the canonical rendering itself (`context/readiness/<ID>.md`). A later run diffs against it.
- **Stale readiness.** When the current content hash differs from the record, the ticket counts as **changed since ready**. Delivery intake shows the diff and asks again (`requirements` decision). Grooming shows it the same way.

### 3.4 Tracker adapter interface (R-14)

The runner module is `harness/lib/tracker/`. It is chosen by the profile's `tracker.kind` (or by `CP_TRACKER=fake` in tests).

```text
listReleases() → [{id, title, ref}]
ensureRelease({id, title, description}) → ref                  # idempotent by id
ensureEpic({release, epicId, title, body}) → ref                # idempotent by (release, epicId)
listTickets({release?, epic?, status?}) → [TicketSummary]
getTicket(ref) → Ticket {ref, key, title, body, meta, status, url, updatedAt}
createTicket({release, epic, title, body, meta, status}) → ref  # idempotent: cp-meta carries a client id; a retry finds it first
updateTicket(ref, {title?, body?, meta?})
setStatus(ref, harnessStatus)                                   # via profile mapping
comment(ref, markdown)                                          # stage comments, deduped by a marker
linkPr(ref, prUrl)
```

- **Errors.** Auth or network failures raise `wait / tracker-unavailable`, as `external-unavailable` does in v1. Exit code 5 from `linear` (unavailable or rate-limited; the write may have happened) leads to a read-back before any retry.
- **Intent first.** Every write records `TRACKER_WRITE_INTENDED` before the call and `TRACKER_WRITE_COMPLETED` after it, in `context/planning/<rel>/events.jsonl` for planning or the run's `events.jsonl` for delivery. Resume reconciles by reading back.
- **Adapters:**
  - `files`: reads and writes `context/backlog/`.
  - `github`: `gh issue`, `gh api` for sub-issues and milestones.
  - `linear`: `linear … --no-input --json`, with `NO_COLOR=1`. It requires linear-cli ≥ 4.0.0 and uses `linear api` for what the CLI lacks: blocked-by relations, workflow-state listing and sub-issue listing (S07 spike).
  - `fake`: a JSON state file.

### 3.5 Status sync (R-15)

| Harness event | Harness status | Default Linear state | GitHub |
| --- | --- | --- | --- |
| Package freeze / ticket created | `draft` | Backlog | open + `cp:draft` |
| Ticket marked ready | `ready` | Todo | open + `cp:ready` |
| Run intake passes | `in-progress` | In Progress | open + `cp:in-progress` |
| `cp ready` marks the PR ready | `in-review` | In Review | open + `cp:in-review` |
| `cp close` after the merge | `done` | Done | closed (completed) |
| `cp close --abandon` | back to `ready` (with a comment) | Todo | open + `cp:ready` |

- **Where sync runs.** The runner command that causes the transition performs the status sync, after its own state is durable.
- **Failure.** A sync failure never fails the delivery transition. It is recorded as `TRACKER_SYNC_PENDING`, and the next runner command retries it. `cp status` shows "tracker sync pending".
- **Comments.** Each stage comment carries a hidden marker `<!-- cp:<change-id>:<event> -->` so it is written only once.
- **PR link.** The PR link is attached at `cp publish`.

## 4 · Product planning mode

Planning is a conversation led by `cp-product` (R-2, R-3). It has no runner gates. A small helper, `cp plan-state` ([§7](#7--runner-surface-for-a-conversation)), validates and writes the state, so the skill never writes JSON by hand.

### 4.1 Flow

```mermaid
flowchart TD
  S[Start: 'plan the MVP' / 'plan next release'] --> K{Release kind + greenfield/brownfield}
  K -->|brownfield, no docs| RE[Reverse: cp-architecture --reverse, cp-tech-stack-selector --reverse, cp-vision --from-docs]
  K --> V[cp-vision → prd.md]
  RE --> V
  V -->|accept| R[cp-release → releases/rel.md with epics]
  R -->|accept| N[cp-nfr → nfr.md]
  N -->|accept| T[cp-tech-stack-selector → stack.md, cp-architecture → architecture.md + ADRs]
  T -->|accept| B[cp-backlog → draft tickets per epic]
  B -->|accept list| F[Freeze: cp docs check, publish tickets, local commit]
  F --> G[Offer grooming of the first epic]
```

Documents the release kind doesn't require are skipped (§2.2). A later release reuses `prd.md`, `nfr.md` and the tech documents. For each one the skill asks "unchanged or revise?" and revises only what the user wants.

### 4.2 Planning state

`context/planning/<release>/state.json`:

```json
{ "schemaVersion": 1, "release": "mvp", "kind": "mvp", "context": "greenfield|brownfield",
  "stage": "vision|release|nfr|tech|backlog|freeze|frozen",
  "documents": { "prd": { "path": "context/product/prd.md", "status": "accepted", "revision": "sha256:…" }, "...": {} },
  "backlog": { "drafted": "context/planning/mvp/backlog-draft.md", "accepted": "sha256:…", "published": [{ "clientId": "…", "ref": "linear:ENG-12" }] },
  "openQuestions": ["PQ-3"], "updatedAt": "…" }
```

- **Resume.** "Continue planning MVP" loads the state and resumes at `stage`, starting with the first open question.
- **Acceptance.** Accepting a document runs `cp plan-state accept <rel> <doc>`, which records the document's hash and sets `status: accepted` in its frontmatter. A document edited after acceptance shows as `changed since accepted` and needs acceptance again before the freeze.
- **Backlog draft.** The draft is one Markdown file with all tickets (`cp-backlog` output), so the user reviews a single list. Tickets in the draft carry title, epic, outcome, rough scope and dependencies. AC are optional at this point, because grooming completes them.
- **Freeze.** `cp plan-state freeze <rel>` runs `cp docs check --release <rel>`, publishes the draft tickets through the tracker adapter, each one idempotent by its client ID, records the refs, sets `stage: frozen` and makes the local commit (V2-D5). A crash during publishing resumes from `published[]`.
- **After the freeze.** A frozen package isn't locked. Later changes follow §2.3. Planning the next release opens a new state folder.

### 4.3 Brownfield (R-6)

The reverse mode reads code, existing docs and the tracker, read-only, through the adapter.

- **Documents.** It drafts `stack.md` and `architecture.md`, and an `nfr.md` from what the code shows (timeouts, auth, CI). It drafts `prd.md` from docs and README.
- **Evidence.** Every inferred statement cites its evidence: a path or a ticket.
- **Questionnaire.** Gaps become a questionnaire, asked one question at a time with a recommended answer, then planning of the next release continues normally.

## 5 · Grooming

`cp-groom` takes one ticket, a list, an epic or a release (R-8). For each ticket:

1. **Read.** Read the ticket through the adapter, its epic in the release document, the referenced documents, and the code where needed (read-only).
2. **Complete.** Fill in Outcome, Scope, Exclusions and AC with verify kinds. Add Dependencies, Technical Notes and `light_candidate` where useful. Product gaps become questions to the user, one at a time, with a recommended answer.
3. **Doc changes.** A change above ticket level is proposed as a doc change (§2.3) and approved separately.
4. **Update.** Write the ticket back through the adapter (`cp ticket update`).
5. **Ready.** Show the ticket summary: outcome, AC one line each, dependencies. The user's "yes" runs `cp ticket ready <ref>`. The runner re-reads the ticket, runs the readiness check, writes `context/readiness/<ID>.json` and `.md`, sets the status to `ready` and commits the readiness record locally (V2-D5).

In batch mode the skill grooms all tickets first. It then presents them one by one, or as a list where the user can confirm several at once ("1–4 ok, 5 needs X"). Each confirmation is bound to the content hash shown.

**Ad-hoc work (R-11).** When the user asks for work that has no ticket ("fix the cart rounding bug"), `cp-run` hands off to `cp-groom --new`:

1. It drafts the ticket from the conversation, with release, epic or `unplanned` (the profile sets the default release for unplanned work).
2. It creates the ticket through the adapter.
3. It grooms the ticket and asks for readiness.
4. Delivery starts on the ready ticket.

## 6 · Delivery on `cp-workflow@2`

### 6.1 Stages

`intake → requirements-approval? → entry → planning ⇄ research → plan-review → plan-approval → implementing → verifying → publishing → pr-checks → ready-for-human-approval → closed`

The v1 stages `new`, `baseline`, `shaping`, `sequencing` and `requirements` are gone. Everything from `entry` onward is **unchanged** from [contracts §6](../contracts.md), apart from these changes:

- The PRD and roadmap pins are replaced by `pins.docs`, a map of the documents the ticket references, with their hashes.
- A return to "discovery" becomes a return to `intake` with re-grooming.
- The light route enters at `intake`.

| Current | Outcome | Next | Actor | Evidence |
| --- | --- | --- | --- | --- |
| — | `cp new --ticket <ref>` | `intake` | Runner | Ticket ref |
| `intake` | Ticket ready, readiness record matches the current content hash, dependencies done | `entry` (snapshot frozen, status → in-progress) | Runner | Readiness record, snapshot |
| `intake` | Ticket not ready (fails the check or has no record) | stays (`waiting`, `grooming-required`) | `cp-groom` in-run (attempt `groom`), then the readiness decision | Groom handoff |
| `intake` | Ready, but content changed since ready | `requirements-approval` (`waiting`, `ready-changed`) | Human: decision shows the diff against `readiness/<ID>.md` | Diff, new hash |
| `requirements-approval` | Approved | `entry` (new readiness record, snapshot frozen) | Runner | Approval |
| `requirements-approval` | Rejected | `intake` (`grooming-required`) | `cp-groom` | Rejection note |
| `intake` | A dependency is not done | stays (`waiting`, `dependency-unmet`, owner operator) | — | Tracker status of the dependency |
| `planning` | Product decision needed (`product-gap`) | `intake` (§6.1 invalidation as v1 "return to discovery") | `cp-groom` re-grooms the ticket, then the readiness decision | Ledger question |
| `planning` | Doc change needed (§6.3) | stays (`waiting`, `doc-change-pending`) | Human `doc-change` decision | Doc delta |
| `intake` | Light candidate (ticket has `light_candidate: true` or `cp-run` screens it) | `entry` with `run.lightRoute` set | Runner; plan approval later binds the route (v1 §6.2) | Route reason |

**Snapshot.** The snapshot is frozen at intake into `handoff/requirements.md`, which holds the canonical rendering. `handoff/handoff.json` records `ticket`, `contentHash`, `readinessRecord` and `docs` (path → sha256 of every `doc_refs` target plus `prd.md` and the release document).

### 6.2 Inputs to planning

`cp-plan` reads:

- the snapshot;
- the release document section for the ticket's epic;
- the NFRs the ticket references, plus every NFR scoped to the release;
- `architecture.md` and `stack.md`;
- the ADRs;
- the profile.

`cp-plan` no longer reads a roadmap. The plan cites the NFRs it addresses. `cp-plan-review` checks those citations.

### 6.3 Document changes during delivery

When planning, implementation, review or feedback shows that a document above the ticket must change (§2.3):

1. **Write the delta.** The skill writes `doc-changes/D<n>.md` in the change folder: the target document and section, old → new text, the reason, and the level justification. It also writes `doc-changes/D<n>.patch`, a unified diff against the pinned revision.
2. **Wait for the decision.** The runner sets `waiting / doc-change-pending` and exposes a `doc-change` decision (`cp decision`).
3. **On approval.**
   - The patch is applied in the worktree.
   - The document's `version` and `history` are bumped, and `pins.docs` is updated.
   - The change is committed in the next checkpoint.
   - The doc paths are added to the plan scope for this change only.
   - It counts as an approved scope extension.
4. **On rejection.** The skill must work within the current documents, or the run goes back to `intake` for re-grooming.
5. **Effect on the ticket.** A doc change that also changes the ticket's AC goes the amendment way (v1 D-10). The ticket is updated through the adapter, the readiness record is re-written, and the snapshot is re-pinned.

### 6.4 Change folder differences from v1

Removed: `discovery/` (shape notes, PRD delta, `source.md`), `requirements/ticket.md`, `requirements/split/`, `handoff/prd.md`, `handoff/roadmap.md`.

Added: `doc-changes/`, `handoff/requirements.md` (the canonical ticket rendering), and `handoff/docs/` (byte copies of the pinned docs).

`questions.json` stays at the change root for planning questions.

## 7 · Runner surface for a conversation

The goal is R-17 and R-18. The agent drives everything with **three verbs**, and skills hide the rest.

| Command | Purpose |
| --- | --- |
| `cp next [<id>] --json` | Returns **one structured action**. Without an ID, it returns project-level actions: setup gaps, planning in progress, ready tickets, open runs. |
| `cp advance <id> --json` | Runs every **runner-owned** step that is allowed now, and repeats until it reaches a skill step, a decision, an external wait, a stop or the end. It returns the same action object as `cp next`, plus `did[]`, a list of plain-language lines for what it ran. It **never** pushes for the first time without a recorded `publish` authorization (see below). |
| `cp decide <id> --key … --response …` | Unchanged (D-9). |

The action object:

```json
{ "kind": "skill | decision | wait | operator | done",
  "skill": "cp-plan", "step": "plan", "stepArg": "P2", "mode": "initial", "fresh": false,
  "decision": { "key": "…", "kind": "approve|answer|manual-qa|doc-change|publish|…", "...": "…" },
  "wait": { "code": "ci-pending", "retryAfterSeconds": 60 },
  "operator": { "code": "…", "say": "…", "offer": "cp-setup onboarding" },
  "say": "One plain-language sentence for the user about the current state." }
```

- **Self-opening attempts (R-18).** Every stage skill begins with `cp attempt <id> <step> --json`. The command is idempotent: it opens the attempt when the stage allows it and reuses an open one. Then it writes its handoff, and finishes with `cp advance <id> --json`, which gates the handoff. A skill invoked outside `cp-run` therefore works the same way. The runner still validates every handoff (the skill boundary "no state changes" becomes "only `cp attempt` and `cp advance`").
- **First-push authorization becomes a decision.** `publish` (kind `publish`) names the repository, base and branch. The user's "yes" is recorded with `cp decide`. That replaces the skill-side rule "ask once before the first push" with a runner-enforced decision.
- **Project-level helpers** for planning and backlog, all `--json` and idempotent:
  - `cp docs check [--release <rel>]`
  - `cp plan-state show|init|set-stage|accept|question|answer|freeze <rel> …`
  - `cp ticket create|update|show|list|check|ready <ref> …`
  - `cp tracker status|test`
- **Plain language.** Every JSON result carries `say`. Errors carry `say` and `fix`, where `fix` is what the agent should do, never "run this command". Human-readable CLI output stays for maintainers.
- **Skill helper.** The skills share `references/runner.md`, installed with each skill. It defines the `cp` alias (`node .cp/harness/bin/cp.mjs`), JSON parsing and the conversation rules: never show a command, summarize `say`, ask decisions with AskUserQuestion. Skill tests assert that no `SKILL.md` instructs the agent to show a command to the user.
- **v1 commands that stay.** `start`, `gate`, `status`, `approve` and the other v1 commands remain for maintainers and tests, but no skill tells the user about them. `cp approve` stays as the human-only path outside a conversation.

## 8 · Skill inventory

| Skill | v2 status | Purpose |
| --- | --- | --- |
| `cp-setup` | **new** | Conversation-led setup after the one command: onboarding (wraps `cp-onboard`), tracker connection and mapping, upgrade, starting the UI. |
| `cp-product` | **new** | Leads planning for a release (§4). Holds the planning state and invokes the document skills. |
| `cp-vision` | **new** (replaces `cp-prd`) | Writes or revises the slim `prd.md`. Brownfield works `--from-docs`. |
| `cp-release` | **new** | Writes `releases/<rel>.md` with epics, success criteria and out of scope. Takes over the epic sequencing from `cp-roadmap`. |
| `cp-nfr` | **new** | Writes or revises `nfr.md`. |
| `cp-tech-stack-selector` | changed | Writes `context/tech/stack.md`. Pinned to the accepted `prd.md` and release. Brownfield works `--reverse`. |
| `cp-architecture` | **new** | Writes `architecture.md` and ADRs. Brownfield works `--reverse`. |
| `cp-backlog` | **new** (takes over the split logic from `cp-ticket`) | Drafts tickets per epic, as vertical slices with dependencies. |
| `cp-groom` | **new** (replaces `cp-ticket`) | Grooms to ready, works in batch, creates ad-hoc tickets (§5). |
| `cp-run` | rewritten | Leads delivery from a ticket on `cp next` and `cp advance`. Routes ad-hoc requests to `cp-groom --new`. |
| `cp-queue` | changed | Proposes ready tickets from the backlog. Runs independent tickets in parallel (§10). |
| `cp-migrate` | **new** | v1 → v2 layout migration (§13). |
| `cp-onboard` | changed | Invoked by `cp-setup`, and adds the tracker section of the profile. |
| `cp-bootstrapper` | changed | Reads `context/tech/stack.md`. |
| `cp-plan`, `cp-plan-review` | changed | Inputs per §6.2, and doc-change proposals per §6.3. |
| `cp-implement`, `cp-tdd`, `cp-impl-review`, `cp-qa`, `cp-research` | changed (light) | Self-opening attempts. `cp-implement` can propose doc changes. The review checks NFR citations. |
| `cp-new`, `cp-shape`, `cp-prd`, `cp-roadmap`, `cp-ticket` | **removed** | Replaced as above. `cp-shape`'s interview technique moves to the shared `references/interview.md`. |

## 9 · Repository profile v2

`schema_version: 2` adds or changes:

```yaml
tracker:
  kind: files | github | linear
  github: { repo: owner/repo }                     # defaults to repository.id
  linear: { team: ENG, workspace: acme }           # auth via LINEAR_API_KEY or `linear auth login`
  status_map:                                      # harness status → tracker state (Linear) or label (GitHub)
    draft: Backlog
    ready: Todo
    in-progress: In Progress
    in-review: In Review
    done: Done
  sync: { comments: true, pr_link: true }
backlog:
  unplanned_release: unplanned                     # release ID for ad-hoc tickets (R-11)
parallel:
  max_active_runs: 3                               # R-20; 1 = sequential
qa:
  port_range: [4300, 4399]                         # per-run QA ports (R-20)
```

`tracker.read_only` is removed.

## 10 · Parallel runs

- **Eligibility.** A run can start when its ticket is ready and every blocking dependency is `done`. Starting a run for a ticket that depends on another ticket in an active run is refused (`dependency-active`).
- **Worktrees and branches.** Each run already has its own worktree and branch (v1). v2 removes the "one change per roadmap" constraint and the roadmap status sync.
- **Shared resources:**
  - QA environments get a per-run port from `qa.port_range`, exposed to the profile's start command as `${port}`. The command must accept it, or QA stays serialized (`qa-env-busy`, as in v1).
  - `cp verify` runs in the run's worktree and needs nothing global.
- **Document changes.** They travel in the PR (§6.3). A merge conflict on a document is resolved like any other conflict in a repair step. When one PR merges a document change, an open run pinned to the old revision gets `docs-drifted` at `cp ready`: the pins are re-taken after rebase and the review re-checks them.
- **Queue.** `cp-queue` with `parallel.max_active_runs > 1` delegates each run to one subagent and keeps the decisions in the main conversation.
- **Run-level lock.** Concurrency on shared runner files is bounded by a lock file per run (`run.lock`) and a project lock for `context/readiness/` and backlog writes.

## 11 · Setup and upgrade

- **One command (R-19).** `node <clone>/setup.mjs <repo>` vendors the runner, installs the skills for the detected agents, writes the template profile, and prints **one** line: "Open your agent in this repository and say: set up the harness."
- **`cp-setup`** then runs in the conversation:
  - onboarding (profile);
  - the tracker choice: files, GitHub or Linear. For Linear it checks that the `linear` CLI exists and is ≥ 4.0.0, and that the user is logged in. Logging in is the only operator action: the user runs `linear auth login` themselves, or sets `LINEAR_API_KEY`, and never pastes the key into the chat.
  - status mapping (`cp tracker test` lists the states);
  - an offer to start planning.
- **Upgrade.** "Upgrade the harness" leads `cp-setup upgrade`. It runs `cp upgrade --from <clone path or git URL@tag> --json`, which fetches the target into a temp directory, installs the runner and skills (with `--force` semantics), and reports the CHANGELOG entries between the two versions. It refuses while a run is mid-attempt. It commits nothing, and the agent offers the commit.
- **UI.** "Show me the UI" makes the agent start `cp ui --open` in the background and share the URL.

## 12 · Harness UI

The Roadmap view is replaced by these views:

- **Product**: the documents with version, status and "changed since accepted".
- **Releases**: release → epics → tickets, with status, readiness and the active run.
- **Backlog**: filters for ready, draft and blocked, plus eligibility for parallel start.

The data comes from the file backlog or from `context/tracker-cache/` (written by every adapter read). The UI never calls a tracker. Changes and Git views stay as they are.

## 13 · Migration from `cp-workflow@1`

`cp-migrate` leads it, and `cp migrate plan|apply --json` does the mechanics:

1. **Refuse while runs are open.** Any open `cp-workflow@1` run blocks the migration (R-22). The refusal lists the runs and what each one needs to close.
2. **Split `prd.md`.**
   - The vision, problem, personas, success criteria, non-goals and open questions go to `product/prd.md`.
   - The NFR section goes to `nfr.md`.
   - Functional requirements, user stories, business logic and access control go to the first release document as epic capability notes. The user decides which release.
3. **Roadmap.**
   - Milestones `M-n` become epics `E-n` (IDs kept as `E-n` with the same number).
   - Slices `S-n` become draft tickets.
   - Done slices are listed in the release document's history, not as tickets.
4. **Tech documents.** `foundation/tech-stack.md` moves to `tech/stack.md`, and the change-folder ADRs are indexed into `tech/adr/` by reference.
5. **Profile.** The profile goes to `schema_version: 2`, and the user chooses the tracker kind.
6. **Accept.** The user accepts each migrated document in the conversation, as in planning. Then a freeze commits the result.

## 14 · Removed in v2

- **Runner stages:** `new` (as a stage), `baseline`, `shaping`, `sequencing`, `requirements`.
- **Runner logic:** the PRD gate (D1), the roadmap gate and its status sync, the one-change-per-roadmap rule, and `context/foundation/`.
- **Skills:** `cp-new`, `cp-shape`, `cp-prd`, `cp-roadmap`, `cp-ticket`.
- **Commands:** `cp gate <id> baseline`, `cp answer` for discovery questions (planning questions go through `cp plan-state`), `cp light` (the light route is decided at intake from the ticket).
- **README content:** "One run, start to finish (runner commands)". It moves to `harness/README.md` as maintainer documentation.
