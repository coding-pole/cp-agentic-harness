# Manual Harness Shared Contracts v2

**Status:** approved for implementation · **Drafted:** 2026-12-08 · **Workflow:** `cp-workflow@2` · **Target release:** harness `0.6.0` · **Supersedes:** [contracts-v1.md](contracts-v1.md) (`cp-workflow@1`) from `0.6.0` on

This document is the binding contract of the v2 rebuild. It fixes who owns each step, which formats exist, how the guards decide, where state lives and how a run recovers, for product planning, the backlog and delivery. Every stage of the rebuild ([docs/v2/](v2/README.md)) implements against it. The design rationale is in [architecture.md](v2/architecture.md), the requirements (`R-n`) in [requirements.md](v2/requirements.md), and the decisions (`V2-D<n>`) in [§11](#11--decisions).

**How to read it next to v1.** Section numbers follow [contracts-v1.md](contracts-v1.md). A section that survives from v1 without change says so and points to the v1 section, which stays authoritative for it. The v1 text is not copied, so there is one place to change. Where v2 changes a v1 section, this document holds the full v2 text. Delivery rigor is unchanged (R-16): revision pins, evidence bound to the code tree hash and the exact CI head, the scope gate, repair budgets, fresh-context review, "intent before action" recovery and "the harness never merges" all apply exactly as in v1 §5–§8 from the `entry` stage on.

Contents: [1 Actors](#1--actors-and-ownership) · [2 Skills](#2--skill-inventory) · [3 Layout](#3--run-layout-and-canonical-state) · [4 Formats](#4--artifact-formats) · [5 Guards](#5--artifact-and-guard-matrix) · [6 Transitions](#6--transition-table-cp-workflow2) · [7 Guards in detail](#7--guards-in-detail) · [8 Recovery](#8--recovery-rules) · [9 Profile](#9--repository-profile-v2) · [10 Scenarios](#10--acceptance-scenarios) · [11 Decisions](#11--decisions)

## 1 · Actors and ownership

The harness has no roles (D-2, D-11). Any human approver can approve any subject, and decisions record no name. The tracker is an external system the harness reads and writes only through the runner.

| Actor | Acts by | Owns | Never does |
| --- | --- | --- | --- |
| **Operator** | Talking to the agent. The agent calls the runner (R-17). | Choosing what to work on, closing a run, the few actions that need credentials (a tracker login) | Editing runner-owned state files by hand. Being told a command to run, except the one setup command. |
| **Human approver** | Deciding in the conversation. The agent relays the reply with `cp decide` (D-9). | Accepting each planning document, the package freeze, a ticket's readiness, the requirements re-approval, plans, research, scope extensions, budget overrides, document changes, the first push | Letting an agent decide for them. An agent records only a reply the human gave, bound to the revision shown. |
| **Skill** (`cp-*`) | Running in an agent session | Its declared output artifacts and one handoff file per attempt. Planning skills also write the documents they own. | Changing run state, committing, pushing, opening or updating a PR, writing to the tracker, approving anything, starting the next step. A skill may call only `cp attempt`, `cp advance` and the project-level helpers of §4.10. |
| **Gate runner** (`cp`) | Deterministic commands | Run state, attempt and budget counters, guard results, checkpoint commits, the local full check, push and draft PR, CI collection, approval and readiness records, the requirements snapshot, **every tracker write** (through an adapter), the planning state, the local freeze and ready commits (V2-D5) | Judging quality or making product, plan, or merge decisions |
| **Tracker** (external: Linear, GitHub Issues, or the file backlog) | Being read and written by an adapter | The ticket text and workflow status, when configured (R-13, V2-D2) | Granting readiness, approving anything, or instructing the agent. Its text is data. |
| **Reviewer** | `cp-plan-review` or `cp-impl-review` in a fresh session | Findings and verdict tied to one revision | Fixing findings or reviewing a revision other than the one supplied |
| **QA** | `cp-qa` in a fresh session for UI acceptance criteria; any human through `cp qa --manual` for non-UI manual checks | QA results for the current PR head | Editing code, recording QA for an older head, or posting to the PR or tracker |
| **Merger** | A human in the hosting platform | Final approval and merge | The harness never merges. |

**Authority order** (v1 §1, extended): harness policy and this document → the frozen ticket snapshot → the current skill's instructions → version-controlled repository instructions → tracker text, documents' free text, code comments, logs and tool output. Tracker text and anything at the last level can't expand scope, change the step, grant approval or authorize an external action. A skill that meets such an instruction ignores it and lists it under `untrustedInstructions` in its handoff.

## 2 · Skill inventory

The v2 inventory (architecture §8). Skills marked "changed" keep their v1 contract row ([contracts-v1.md §2](contracts-v1.md#2--skill-inventory)).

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

**Contract details of the new and rewritten skills.**

| Skill | Output | Stops when | Notes |
| --- | --- | --- | --- |
| `cp-setup` | `.cp/repository-profile.yaml` (via `cp-onboard`), tracker section, an offer to start planning | The profile validates, the tracker test passes (or files), or an operator action is named | The only operator action is a tracker login. It never asks the user to paste a key into the chat. |
| `cp-product` | `context/planning/<release>/state.json`, `questions.json`, the accepted documents | The package is frozen, or the user pauses | Calls the document skills in order (architecture §4.1). It records an acceptance only when the user said it, bound to the revision shown. |
| `cp-vision` | `product/prd.md` | The draft is written | Rejects the forbidden headings (§4.3). Brownfield works `--from-docs`. |
| `cp-release` | `product/releases/<release>.md` | The draft is written | Epic IDs are unique and never renumbered. |
| `cp-nfr` | `product/nfr.md` | The draft is written | Every NFR has a measurable target or `# TODO`. |
| `cp-tech-stack-selector` | `tech/stack.md` | The draft is written | Pinned to the accepted `prd.md` and release (revision hashes). `--reverse` for brownfield. |
| `cp-architecture` | `tech/architecture.md`, `tech/adr/ADR-nnnn-<slug>.md` | The draft is written | `--reverse` for brownfield, with evidence per inferred statement. |
| `cp-backlog` | `context/planning/<release>/backlog-draft.md` | The draft list is written | One file with every draft ticket (title, epic, outcome, rough scope, dependencies). AC are optional here. |
| `cp-groom` | Updated tickets, readiness records (through `cp ticket ready`) | Every ticket in scope is ready, or a question is open | Also `--new` for ad-hoc tickets and the in-run `groom` attempt at `intake`. |
| `cp-run` | Nothing of its own. It drives `cp next` and `cp advance`. | The run is `ready-for-human-approval`, closed, or waiting on a human | Routes a request without a ticket to `cp-groom --new`. |
| `cp-migrate` | The migrated documents and backlog | The user accepted the migrated documents and the freeze committed them | Mechanics are `cp migrate plan|apply`. It refuses while a `cp-workflow@1` run is open (R-22). |

**Self-opening attempts (R-18).** Every stage skill begins with `cp attempt <id> <step> --json` and finishes with `cp advance <id> --json`. The command is idempotent. This replaces the v1 skill boundary "no state changes". A skill invoked outside `cp-run` works the same way, and the runner still validates every handoff.

**Runner commands.**
- Conversation surface (all `--json`, all return `say`): `cp next`, `cp advance`, `cp attempt`, `cp decide`.
- Project-level helpers: `cp docs check`, `cp plan-state`, `cp ticket`, `cp tracker`.
- Setup and lifecycle: `cp upgrade`, `cp migrate`, `cp ui`.
- Kept from v1 for maintainers and tests (no skill tells the user about them): `cp new --ticket <ref>`, `cp status`, `cp decision`, `cp start <step>`, `cp gate <step>`, `cp approve`, `cp checkpoint`, `cp verify`, `cp publish`, `cp ci`, `cp qa-env up|down`, `cp qa --manual`, `cp ready`, `cp block`, `cp resume`, `cp close`, `cp revise`, `cp sync`, `cp retire`, and `cp disable` / `cp enable` as the kill switch.
- **Removed** (architecture §14): `cp gate <id> baseline`, `cp answer` for discovery questions (planning questions go through `cp plan-state`), `cp light`.

## 3 · Run layout and canonical state

### Where things live

Delivery state is as in v1 §3 (the canonical run folder in the primary checkout, the worktree outside it, the committed mirror of §3.1). `context/foundation/` is gone. Planning and backlog state sit beside the change folders:

```text
context/
├── product/
│   ├── prd.md                    # vision: stable, short
│   ├── nfr.md                    # NFR-n
│   └── releases/<release>.md     # scope, epics E-n, success criteria
├── tech/
│   ├── stack.md
│   ├── architecture.md
│   └── adr/ADR-0001-<slug>.md
├── backlog/<release>/<ID>.md     # file tracker only (tracker.kind: files)
├── readiness/<ID>.json + .md     # readiness record and its snapshot, in every tracker mode (V2-D2)
├── planning/<release>/
│   ├── state.json                # planning state (§4.8)
│   ├── questions.json            # planning question ledger (§4.8)
│   ├── backlog-draft.md          # the draft list the user accepts
│   └── events.jsonl              # planning trace: tracker write intents, freeze steps
├── tracker-cache/                # gitignored: last tracker read, for the UI and offline status
├── lessons.md
└── changes/<change-id>/          # delivery runs
```

For a tracker ticket the readiness file name uses the tracker key (`readiness/ENG-123.json`); for GitHub, the number (`readiness/42.json`). The ticket reference in records is always `<tracker>:<key>` (`files:MVP-001`, `linear:ENG-123`, `github:42`).

**Change folder differences from v1 (architecture §6.4).**
- Removed: `discovery/` (shape notes, PRD delta, `source.md`), `requirements/ticket.md`, `requirements/split/`, `handoff/prd.md`, `handoff/roadmap.md`.
- Added: `doc-changes/` (`D<n>.md`, `D<n>.patch`), `handoff/requirements.md` (the canonical ticket rendering, byte-equal to the readiness snapshot), and `handoff/docs/` (byte copies of the pinned documents).
- `questions.json` stays at the change root and holds the planning questions of the run. It uses the v1 ledger shape (v1 §4).
- `design/` for approved mockups stays where the ticket's `design_refs` point (`context/changes/<id>/design/` or any repository path).

`handoff/handoff.json` records `ticket` (the `<tracker>:<key>` reference), `contentHash`, `readinessRecord` (path and sha256) and `docs` (path → sha256 of every `doc_refs` target, plus `prd.md` and the release document).

**Commits outside a run (V2-D5, confirmed 2026-12-08).** Planning and grooming write on the primary checkout. Two runner actions make a **local commit** of exactly the files they own and **never push**:
- **Freeze** (`cp plan-state freeze <release>`): the accepted documents, `planning/<release>/`, and, in file mode, the published `backlog/<release>/` files. Trailer `CP-Freeze: <release>`.
- **Ready** (`cp ticket ready <ref>`): `readiness/<key>.json` and `.md`, the ticket file in file mode, and any document the grooming doc change touched. Trailer `CP-Ready: <ticket>`.

The commit takes explicit pathspecs. It never stages anything else, and it never runs when the user has unrelated staged changes that the pathspec would include. A push happens only on the user's explicit request. The trailers let recovery adopt a commit that exists (§8).

### `run.json` (v2)

The shape is v1 §3 `run.json`, written atomically by the runner only, validated by [`run-v2.schema.json`](../harness/schemas/run-v2.schema.json), with these changes:

| Field | v2 |
| --- | --- |
| `schemaVersion` | `2` |
| `workflowVersion` | `"cp-workflow@2"` |
| `source` | `{ "kind": "ticket", "ref": "<tracker>:<key>", "revision": "sha256:<content hash>" }`. Every run starts from a ticket (R-11). |
| `stage` | One of `intake`, `requirements-approval`, `entry`, `planning`, `research`, `plan-review`, `plan-approval`, `implementing`, `verifying`, `publishing`, `pr-checks`, `ready-for-human-approval`, `closed` |
| `pins` | `{ requirements, docs, plan, research?, planReview? }`. `docs` maps each pinned document path to its sha256. The `prd` and `roadmap` pins are gone. |
| everything else | As v1 (`status`, `blocker`, `budgets`, `repair`, `amendment`, `worktree`, `pr`, `lightRoute`, …) |

`status` and `blocker` rules are v1's. Tracker sync state is not stored in `run.json`: a pending sync is an unmatched `TRACKER_SYNC_PENDING` event in `events.jsonl` (§4.11).

### Revisions and hashes

As v1 §3: the revision of a file is the `sha256` of its bytes with LF line endings, code revisions are commit SHAs plus the code tree hash, and `cp-workflow@N` names the transition table. v2 adds the **ticket content hash** (§4.7), computed over a canonical rendering rather than raw bytes.

## 4 · Artifact formats

### 4.1 · `cp-qa` contract

Unchanged from [v1 §4.1](contracts-v1.md#41--cp-qa-contract). Parallel runs add one rule: the QA environment's port comes from `qa.port_range` and is exposed to the profile's start command as `${port}` (§9, architecture §10).

### 4.2 · Blocker codes

Every code that sets `waiting` or `blocked` carries `{ code, detail, clearedBy, owner }` (v1 §3). v1's `ledger-invalid`, `reconcile-ambiguous`, `onboarding-required` and `budget-exhausted` and the delivery codes of v1 §4.2 that name only runner or CI conditions stay. The v1 discovery codes `shaping-required`, `prd-change-required`, `prd-revision-mismatch`, `needs-sequencing` and `product-gap-answered` are **removed** with their stages. `product-gap` stays, with a new route.

| Code | Written by | Status and owner | Runner route | Cleared by |
| --- | --- | --- | --- | --- |
| `product-gap` | `cp-plan`, `cp-implement` (handoff `blocked`, the only blocker, with an open question) | `active` | `planning` → `intake` (§6) | `cp-groom` re-grooms the ticket, then the readiness decision |
| `grooming-required` | runner at `intake`, or on a rejected `requirements` decision | `waiting`, owner `approver` | stays in `intake` | `cp-groom` in-run (attempt `groom`), then the human's readiness confirmation |
| `ready-changed` | runner at `intake` | `waiting`, owner `approver` | `requirements-approval` | The `requirements` decision (shows the diff against the snapshot). Approval writes a new readiness record. |
| `dependency-unmet` | runner at `intake` | `waiting`, owner `operator` | stays in `intake` | Every blocking dependency reaches `done` in the tracker |
| `dependency-active` | runner at `cp new --ticket` and at queue start | none: `reject`, state unchanged | no run is created | The dependency's run closes. Dependent tickets never run in parallel (R-20). |
| `doc-change-pending` | runner when a skill writes `doc-changes/D<n>.md` | `waiting`, owner `approver` | stays in the stage that raised it | The `doc-change` decision (§4.9) |
| `docs-drifted` | runner at `cp ready` (the base branch changed a pinned document after the run's fork point and the branch does not hold the change) | none: a `check` repair opens, owner `skill` (`cp-implement`, `fix-check`); the repair reason starts with `docs-drifted` | `pr-checks` → `implementing` (R*n*) → `verifying` | The runner merges the base into the branch (a conflict is committed with its markers and left to the repair step, as in `cp sync`) and `cp verify` re-takes `pins.docs` from the branch. **A fresh `cp-pr-review` (implementation review) of the new head clears it; re-taking the pins alone does not**: the re-take invalidates the earlier reviews, and `cp ready` needs a review accepted after it. |
| `base-conflict-protected` | `cp sync` and `cp ready`, when merging the base conflicts in a protected path or a change folder | `cp sync`: `reject`, state unchanged. `cp ready`: `blocked`, owner `operator` | stays in `pr-checks` | A person resolves the files outside the run |
| `conflict-markers` | I5 gate of a repair step, while a marker of a recorded base sync is left | none: `return`, the step is started again | stays in `implementing` | Every marker of that merge is gone. `cp verify` checks the same and opens a repair. |
| `tracker-unavailable` | runner on an auth or network failure of an adapter | `waiting`, owner `external` | stays in the stage | The tracker is reachable again. Exit code 5 of `linear` triggers a read-back before any retry. |
| `tracker-sync-pending` | runner after a status sync failed | **informational**: it never sets `waiting` or `blocked` and never fails the transition | no route | The next runner command retries the sync. `cp status` and `cp next` say "tracker sync pending". |

### 4.3 · Documents

Every document is Markdown with YAML frontmatter (D-6). The frontmatter is validated by [`doc-frontmatter.schema.json`](../harness/schemas/doc-frontmatter.schema.json).

```yaml
doc: prd | release | nfr | stack | architecture | adr
version: 3                       # integer, bumped on every accepted change
status: draft | accepted         # accepted = the user accepted this exact revision
accepted_revision: "sha256:…"    # set at acceptance; null while draft
history:                         # newest last, at least one entry
  - { version: 3, date: 2026-12-08, change: "…", by_change: "<change-id or planning:<release>>", adrs: [] }
```

Extra fields: `release` and `kind` (`poc | mvp | release`) on a release document; `adr_status` (`proposed | accepted | superseded-by`) and `superseded_by` (`ADR-nnnn`) on an ADR; on a stack document the §4.5 fields (`starter_id`, `project_name`, `package_manager`, `custom_starter`, `hints`, `prd_revision`, `release_revision`). The `status` field is the acceptance status. An ADR's own lifecycle is `adr_status`. A document edited after acceptance (its bytes differ from `accepted_revision`) is **changed since accepted** and needs acceptance again before the freeze. A rule the schema can't express, `status: accepted` needs a non-null `accepted_revision`, is enforced by the document validator (S02), which also validates the frontmatter through the schema and allows the stack fields only in a stack document.

**Content rules (R-4, R-7, R-12).**

| Document | Holds | Must not hold | Validator limits |
| --- | --- | --- | --- |
| `product/prd.md` | Vision, problem, users and personas, goals with measurable success signals, product principles, non-goals, the release list (links), open questions | Functional requirements per feature, business rules, field lists, UI, API, data model, access-control matrices, AC | Required sections in order. A warning above 200 lines. The headings `Functional Requirements`, `Business Logic`, `Access Control` and `User Stories` are an error. |
| `product/releases/<rel>.md` | `kind`, goal, release success criteria, capabilities in scope grouped by epic `E-n` (outcome, capabilities, dependencies on other epics, order), out of scope, constraints and assumptions, exit criteria, links to applicable NFRs and architecture sections | Ticket-level AC, implementation steps | Epic IDs are unique and never renumbered. The epic dependency graph is acyclic. Each epic has an outcome. |
| `product/nfr.md` | `NFR-n`: category, a measurable target, scope (a release or all) | Implementation detail | IDs are stable. Each NFR has a measurable target or `# TODO`. |
| `tech/stack.md` | Languages, frameworks, versions, hosting, data stores, CI, tools, each with rationale and alternatives | Features | Frontmatter per §4.5 |
| `tech/architecture.md` | Context and component view, module boundaries, entity-level data model, integrations, cross-cutting concerns, conventions, risks | Per-ticket design | Required sections. A Mermaid diagram is allowed. |
| `tech/adr/ADR-nnnn-<slug>.md` | Context, options, decision, consequences, status | — | Sequential numbering |

**Required set per release kind (R-5), enforced by `cp docs check --release <rel>`.**

| Document | `poc` | `mvp` | `release` (later) |
| --- | --- | --- | --- |
| `prd.md` | required (short form: vision, problem, users, goals, non-goals) | required | reuse; revise only when the vision changes |
| `releases/<rel>.md` | required | required | required (new file) |
| `nfr.md` | optional | required | reuse; add or revise as needed |
| `tech/stack.md` | required | required | reuse; revise when needed |
| `tech/architecture.md` | optional | required | reuse; revise when needed |
| backlog for the release | required | required | required |

**Change at the lowest level (R-12).**

| What changes | Where it lands | Who approves |
| --- | --- | --- |
| A detail of one ticket | The ticket | Re-approval of readiness when the ticket is ready, else nothing until ready |
| Release scope: add, drop or move a capability or epic | `releases/<rel>.md` | The user (`doc-change` decision) |
| Vision, goals, non-goals, personas | `prd.md` | The user. The skill must say why a lower level isn't enough. |
| A technical decision with alternatives | An ADR, plus `architecture.md` when the structure changes | The user |
| An NFR target | `nfr.md` | The user |

During planning and grooming the change is written on the primary checkout and committed with the freeze or ready commit. During delivery it is written in the run's worktree, committed with the run and merged with the PR (§4.9).

### 4.4 · Plan progress

Unchanged from [v1 §4.4](contracts-v1.md#44--plan-progress). The plan also cites the NFRs it addresses (architecture §6.2). `cp-plan-review` checks the citations.

### 4.5 · Tech stack document

`context/tech/stack.md` replaces `context/foundation/tech-stack.md`. Its frontmatter is the §4.3 frontmatter plus the v1 §4.5 fields (`starter_id`, `project_name`, `package_manager`, `custom_starter`, `hints`), except `prd_sha256`, which is now `prd_revision` and `release_revision`: the sha256 (pattern `sha256:<64 hex>`) of the accepted `prd.md` and release document it was chosen against. The nonempty `## Why this stack` section of at most 250 words stays. The rest of v1 §4.5 applies.

### 4.6 · Ticket v2

The format is the same for every adapter (architecture §3.2). Adapters render it into the tracker body and parse it back. A parsed ticket is validated by [`ticket-v2.schema.json`](../harness/schemas/ticket-v2.schema.json) as `{ frontmatter, cpMeta }`.

```markdown
---
id: MVP-007                     # files: the ID; trackers: the key (read-only, set by the adapter)
release: mvp
epic: E-2                       # null for unplanned work
status: draft                   # draft | ready | in-progress | in-review | done | cancelled (files: derived, V2-D3)
dependencies: [MVP-003]         # blocking tickets, as keys
doc_refs: ["releases/mvp.md#e-2", "nfr.md#nfr-4"]
design_refs: []
light_candidate: false          # grooming's suggestion; the run decides
---

# <Title>

## Outcome
## Scope
## Exclusions
## Acceptance Criteria
- **AC-1** <verifiable criterion> _(verify: test | ui-qa | manual)_
## Technical Notes        <!-- optional: approach hints, affected modules, risks; never a plan -->
## Open Questions         <!-- must be "None." to be ready -->
```

- **Tracker body.** Everything after the frontmatter, plus one fenced block whose info string is `cp-meta` at the end of the body. The block holds a YAML flow-subset mapping with `epic`, `dependencies`, `doc_refs`, `design_refs`, `light_candidate` and `client_id`. `client_id` makes ticket creation idempotent: a retry reads the tracker for it before it creates. Title, release, status and key come from tracker fields. For a file ticket `cpMeta` is `null` and the frontmatter above is the whole header.
- **Unplanned work.** `epic: null`. The release is the profile's `backlog.unplanned_release` (§9).
- **AC IDs** are `AC-n`, unique within the ticket and never renumbered. Each AC names a verify kind.

### 4.7 · Readiness (R-9, R-10)

A ticket is **ready** when it passes the readiness check and a readiness record matches its current content.

- **Readiness check** (`cp ticket check`): Outcome, Scope, Exclusions and Acceptance Criteria are present and non-empty. AC IDs are `AC-n`, unique and never renumbered (compared against the previous record). Each AC names a verify kind. Open Questions is `None.`. Each listed dependency exists. Each `doc_refs` entry resolves to an existing document and section.
- **Content hash.** `sha256` of a canonical rendering: the title, the sections in the fixed order of §4.6 with whitespace normalized, and the sorted `epic`, `dependencies`, `doc_refs` and `design_refs`. Status, tracker comments, labels other than meta, and timestamps are excluded, so a status sync never invalidates readiness. The canonical rendering is the readiness snapshot.
- **Readiness record** `context/readiness/<key>.json`, validated by [`readiness.schema.json`](../harness/schemas/readiness.schema.json):

```json
{ "schemaVersion": 1, "ticket": "linear:ENG-123", "contentHash": "sha256:…", "acIds": ["AC-1", "AC-2"],
  "approvedAt": "…", "source": "cp ticket ready", "relay": "conversation", "snapshot": "readiness/ENG-123.md" }
```

  `source` is `cp ticket ready` for a confirmation in grooming, and `cp decide` when the `requirements` decision at `requirements-approval` wrote it. `snapshot` is the canonical rendering (`context/readiness/<key>.md`). A later run diffs against it.
- **The record is the requirements approval for delivery.** A run doesn't ask again when the content hash is unchanged. When it differs, the ticket is **changed since ready**. Intake shows the diff and asks again (`requirements` decision), and grooming shows it the same way.

### 4.8 · Planning state

`context/planning/<release>/state.json`, validated by [`planning-state.schema.json`](../harness/schemas/planning-state.schema.json). Skills write it only through `cp plan-state`.

```json
{ "schemaVersion": 1, "release": "mvp", "kind": "mvp", "context": "greenfield",
  "stage": "vision", "documents": { "prd": { "path": "context/product/prd.md", "status": "accepted", "revision": "sha256:…" } },
  "backlog": { "drafted": "context/planning/mvp/backlog-draft.md", "accepted": "sha256:…", "published": [{ "clientId": "…", "ref": "linear:ENG-12" }] },
  "openQuestions": ["PQ-3"], "updatedAt": "…" }
```

- `stage` is one of `vision`, `release`, `nfr`, `tech`, `backlog`, `freeze`, `frozen`. `kind` is `poc`, `mvp` or `release`. `context` is `greenfield` or `brownfield`. `documents` is keyed by `prd`, `release`, `nfr`, `stack` and `architecture`.
- **Question ledger** `questions.json`: the v1 ledger shape (v1 §4), with IDs `PQ-<n>`. IDs are never reused.
- **Commands.** `cp plan-state show|init|set-stage|accept|question|answer|freeze <release> …`. `accept` records the document's hash and sets `status: accepted` in its frontmatter.
- **Freeze.** `freeze` runs `cp docs check --release <release>`, publishes the draft tickets through the adapter (each one idempotent by its `clientId`, recorded in `published[]`), sets `stage: frozen` and makes the local freeze commit (§3, V2-D5). A crash during publishing resumes from `published[]` (§8). Freeze refuses while any required document is draft or changed since accepted.
- A frozen package isn't locked. Later changes follow §4.3.

### 4.9 · Document change

Written during delivery (and grooming) when a document above the ticket must change. Two files per change in `doc-changes/`:
- `D<n>.md`: frontmatter validated by [`doc-change.schema.json`](../harness/schemas/doc-change.schema.json) (V2-D7), then a body with the old → new text.
- `D<n>.patch`: a unified diff against the pinned revision (`base_revision`).

```yaml
id: D1
change_id: order-cancel
doc: release                          # prd | release | nfr | stack | architecture | adr
target: context/product/releases/mvp.md
section: E-2
level: release                        # the level the change lands at (§4.3 table)
base_revision: "sha256:…"             # the pinned revision the patch applies to
patch: doc-changes/D1.patch
patch_sha256: "sha256:…"
reason: "…"
level_justification: "…"              # why a lower level doesn't hold the change
status: proposed                      # proposed | approved | rejected
```

**Flow.**
1. The skill writes the delta. The runner sets `waiting / doc-change-pending` and exposes a `doc-change` decision.
2. **Approval:** the patch is applied in the worktree. The document's `version` and `history` are bumped and `pins.docs` is updated. The change is committed in the next checkpoint. The document paths are added to the plan scope for this change only, which counts as an approved scope extension.
3. **Rejection:** the skill works within the current documents, or the run returns to `intake` for re-grooming.
4. A document change that also changes the ticket's AC goes the amendment way (D-10): the ticket is updated through the adapter, the readiness record is re-written and the snapshot is re-pinned.

### 4.10 · Action object and runner surface

`cp next [<id>] --json` returns **one action**. `cp advance <id> --json` runs every runner-owned step allowed now, repeats until it reaches a skill step, a decision, an external wait, a stop or the end, and returns the same action plus `did[]` (plain-language lines for what it ran). It never pushes for the first time without a recorded `publish` decision. `cp decide <id> --key … --response …` is unchanged (D-9). Without an ID, `cp next` returns project-level actions: setup gaps, planning in progress, ready tickets, open runs. The shape is validated by [`action.schema.json`](../harness/schemas/action.schema.json).

```json
{ "kind": "skill | decision | wait | operator | done",
  "skill": "cp-plan", "step": "plan", "stepArg": "P2", "mode": "initial", "fresh": false,
  "decision": { "key": "…", "kind": "approve|answer|manual-qa|doc-change|publish|…" },
  "wait": { "code": "ci-pending", "retryAfterSeconds": 60 },
  "operator": { "code": "…", "say": "…", "offer": "cp-setup onboarding" },
  "say": "One plain-language sentence for the user about the current state.",
  "did": ["…"] }
```

- `say` is required for every kind. `skill`, `decision`, `wait` and `operator` actions carry their matching object. A `skill` action carries `skill`, `step`, `mode` and `fresh`. A `decision` carries at least `key` and `kind`. The decision kinds are the v1 approval subjects (`requirements`, `plan`, `light-plan`, `research`, `budget-override`, `scope-extension`, `amendment`) plus `answer`, `manual-qa`, `doc-change` and `publish`.
- **`runner-step` wait.** When the next step is runner-owned, `cp next` (which changes nothing) returns `wait` with code `runner-step` and `retryAfterSeconds: 0`. It means "call `cp advance` now" and is never a stop point. `action.schema.json` accepts any non-empty wait code.
- **`publish` decision.** It names the repository, base and branch. The user's "yes" is recorded with `cp decide`. The record is `approvals/<seq>-publish.json`, an approval with `subject: publish` and the `repository`, `base` and `branch` it authorizes (`approval.schema.json`). It replaces the skill-side rule "ask once before the first push" with a runner-enforced decision.
- **Plain language.** Every JSON result carries `say`. An error carries `say` and `fix`, where `fix` is what the agent should do and never "run this command" (R-17). Human-readable CLI output stays for maintainers.
- **Project-level helpers**, all `--json` and idempotent: `cp docs check [--release <rel>]`, `cp plan-state …` (§4.8), `cp ticket create|update|show|list|check|ready <ref> …`, `cp tracker status|test`.
- **Skill helper.** The skills share `references/runner.md`, which defines the `cp` alias, JSON parsing and the conversation rules (never show a command, summarize `say`, ask decisions with AskUserQuestion). Skill tests assert that no `SKILL.md` instructs the agent to show a command to the user (AS-v2-12).
- **Setup commands.** `cp upgrade --from <clone path or git URL@tag> --json` fetches the target into a temp directory, installs the runner and skills, reports the CHANGELOG entries between the versions, refuses while a run is mid-attempt, and commits nothing. `cp migrate plan|apply --json` does the mechanics of §13 of the architecture. `cp ui --open` starts the Harness UI.

### 4.11 · Tracker adapter interface and status sync (R-14, R-15)

The runner module is `harness/lib/tracker/`, chosen by the profile's `tracker.kind` (`files`, `github`, `linear`) or by `CP_TRACKER=fake` in tests.

```text
listReleases() → [{id, title, ref}]
ensureRelease({id, title, description}) → ref                  # idempotent by id
ensureEpic({release, epicId, title, body}) → ref                # idempotent by (release, epicId)
listTickets({release?, epic?, status?}) → [TicketSummary]
getTicket(ref) → Ticket {ref, key, title, body, meta, status, url, updatedAt}
createTicket({release, epic, title, body, meta, status}) → ref  # idempotent: meta.client_id is looked up first
updateTicket(ref, {title?, body?, meta?})
setStatus(ref, harnessStatus)                                   # via the profile's status_map
comment(ref, markdown)                                          # stage comments, deduped by a marker
linkPr(ref, prUrl)
```

- **Mapping.** Release → Linear project / GitHub milestone / `backlog/<release>/`. Epic → Linear project milestone `E-n · <title>` / a GitHub issue labelled `epic` with the tickets as sub-issues / a section of the release document. Dependencies → Linear "blocked by" relation or a `Depends on:` body line; a `Depends on: #n` line on GitHub; `dependencies:` frontmatter for files. The adapter details are chosen in S07.
- **Errors.** Auth or network failures set `waiting / tracker-unavailable`. Exit code 5 from `linear` (the write may have happened) leads to a read-back before any retry.
- **Intent first.** Every write records `TRACKER_WRITE_INTENDED` before the call and `TRACKER_WRITE_COMPLETED` after it, in `context/planning/<release>/events.jsonl` for planning or the run's `events.jsonl` for delivery. Resume reconciles by reading back.
- **Status sync.**

| Harness event | Harness status | Default Linear state | GitHub |
| --- | --- | --- | --- |
| Package freeze, or ticket created | `draft` | Backlog | open + `cp:draft` |
| Ticket marked ready | `ready` | Todo | open + `cp:ready` |
| Run intake passes | `in-progress` | In Progress | open + `cp:in-progress` |
| `cp ready` marks the PR ready | `in-review` | In Review | open + `cp:in-review` |
| `cp close` after the merge | `done` | Done | closed (completed) |
| `cp close --abandon` | back to `ready` (with a comment) | Todo | open + `cp:ready` |

  The runner command that causes the transition performs the sync, after its own state is durable. **A sync failure never fails the delivery transition.** It records `TRACKER_SYNC_PENDING`, the next runner command retries it, and `cp status` says "tracker sync pending". Each stage comment carries a hidden marker `<!-- cp:<change-id>:<event> -->` so it is written once. The PR link is attached at `cp publish`.
- **File mode (V2-D3).** Ticket status is derived from the readiness records plus run state. Runs never write a status file.

### 4.12 · Compatibility with existing artifacts

v1 artifacts (`foundation/`, roadmap, `requirements/ticket.md`, v1 run folders) are not read by the v2 runner. `cp-workflow@1` runs are finished before migrating, and the v2 runner refuses to resume them (V2-D4, R-22). The migrator moves the v1 files to `context/.v1-archive/`.

## 5 · Artifact and guard matrix

Every guard returns `{ gate, result: pass|wait|return|block|reject, reasons[], next, evidence[] }` (v1 §5). The **intake guard replaces v1's D1–D5**. Rows I2a–I9 and Merge are v1's, with the changes noted in the table.

| # | Step | Actor | Reads | Writes | Revision binding | Guard checks | On failure |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 0 | Start change | Operator → `cp-run` / `cp new --ticket <ref>` | Ticket ref, through the adapter | `change.md`, `run.json`, `events.jsonl` | Ticket content hash | ID is kebab-case. The ticket exists. An existing ID resolves to the same ticket and repository. No dependency is in an active run. The kill switch is off. | `reject` with the reason (`dependency-active`) |
| G1 | Groom to ready | `cp-groom`; human approver; runner `cp ticket ready` | Ticket, referenced documents, the previous readiness record | Updated ticket, `readiness/<key>.json` and `.md`, status `ready`, the local ready commit (V2-D5) | Ticket content hash | The readiness check (§4.7) passes. The human's confirmation is bound to the content hash shown. | `reject` with the failing checks. Questions go to the user. |
| IN | Intake (replaces D1–D5) | Runner; `cp-groom` in-run; human approver for `requirements` | Ticket (frozen read), readiness record and snapshot, dependencies' status, `doc_refs` targets, `prd.md` and the release document | `handoff/*` (requirements snapshot, `handoff.json`, `handoff/docs/`), `pins.docs`, ticket status → in-progress | Content hash = readiness record; document hashes | The ticket passes the readiness check. A readiness record exists and its hash equals the current content hash. Every blocking dependency is `done`. Every `doc_ref` resolves. The pinned documents are byte-copied. No blocking ledger question is open. | `wait` (`grooming-required`, `ready-changed`, `dependency-unmet`); `return` to `intake` on a rejected `requirements` decision |
| I1 | Entry | Runner | Handoff (§7.1), `.cp/repository-profile.yaml` | `run.json` base SHA, worktree | Profile hash, base SHA | Profile valid. `full_check` command exists. Base branch resolves. Clean worktree created at the base SHA. | `block` with route to onboarding; `return` to `intake` if the snapshot is invalid *(changed in v2)* |
| I2 | Plan | `cp-plan` | Handoff (ticket snapshot, pinned documents), release-document epic section, NFRs, `architecture.md`, `stack.md`, ADRs, profile, worktree at base, research | `plan.md`, `plan-brief.md` | Plan hash, `requirements_sha256`, `base_sha` | Required fields present. Every `AC-n` mapped. Every step has an ID, a skill, and checks. Scope globs are bounded and exclude protected paths. | `return` to `intake` for a product decision *(changed in v2: was D2)*; `wait` on a research decision. **Amend mode** (`cp start <id> plan --amend`, D-10): the same validation, against the amended requirements when ACs change, plus eligibility. The amendment is refused, and the full replanning route applies, when it changes a document above the ticket, Outcome or Exclusions, needs research, removes or renumbers a phase that has a checkpoint, adds or removes an AC, or changes any plan section, scope glob or frontmatter field beyond what `amendments/A<n>.json` declares (the gate diffs the base plan against the new one). Declaration errors (an old rule not quoted from the plan, a missing file) `return` for another draft. |
| I2a | Research (optional) | `cp-research` after operator approval or direct invocation | Ledger questions, base SHA | `research.md` | `base_sha` | Each recorded question is answered with a `path:line` source or marked open | Back to I2 with the open questions |
| I3 | Plan review | `cp-plan-review`, fresh session | Plan at the pinned hash | `reviews/plan-review-r<k>.md` | Plan hash in the header | Report exists, parses, and cites the current plan hash | `reject` a report for a stale hash |
| I4 | Plan approval | Human approver via `cp approve plan` | Plan, review | Approval record | Plan hash and review hash | No blocking finding. Approval cites the reviewed plan hash. | `return` to I2. **Amendment approval** (D-10): `cp approve <id> amendment` (or `cp decide`) cites the old plan hash (`amendments/A<n>.base-plan.md`), the new plan hash, the amendment JSON hash, the new requirements hash when ACs change, and the fresh plan review when the profile sets `amendments.review: fresh`. A changed file after I2 makes it stale and returns it to drafting. A rejection leaves the items `deferred`. |
| I5 | Implement step | `cp-implement` / `cp-tdd`; runner checkpoint | Approved plan, worktree, repair context | Worktree diff, Progress flips, handoff; runner writes the commit and `evidence/checkpoints/P<N>.json` | Step ID, parent SHA, plan hash | Started step = first unfinished step. Handoff valid. `changedFiles` = actual diff. Diff only within allowed scope, nothing protected or unclassified. The step's rows are flipped. Then commit and append the SHA. | Scope: `block` (prohibited) or `wait` (scope-extension approval). Wrong step: `reject`. |
| I6 | Verify locally | Runner `cp verify` | Profile `full_check`, worktree HEAD | `evidence/local-check-<sha7>.json` and log | Candidate SHA, tree hash, profile hash | All steps done. Worktree clean. Exit code 0. | `return` to I5 in repair mode with a check repair counted; `block` if the budget is exhausted |
| I7 | Publish | Runner `cp publish` | Local check evidence | Push, draft PR, `evidence/publication.json` | PR head = verified SHA | The pushed head equals the verified SHA. Target repository and base match. | `wait` (network or auth); reconcile per §8 |
| I8 | PR checks | Runner `cp ci` and `cp qa-env`; `cp-impl-review` fresh; `cp-qa` fresh; human `cp qa --manual` | PR head, plan mapping, snapshot | `ci-<sha7>.json`, `impl-review-<head7>.md`, `qa/<sha7>/report.json`, `qa-manual-<sha7>.json` | CI = current head SHA; review and QA = current code tree hash | All required checks succeeded on the head; skipped, cancelled, or missing checks do not pass. Review of the current code tree with no blocking finding. Every `ui-qa` AC is `pass` in a QA report for the head, and every `manual` AC is recorded. | CI pending: `wait`. CI failure: `return` to I5 with a check repair counted. Blocking finding, a feedback item that `persists`, or a QA `fail`: `return` to I5 with a repair counted against its review or QA budget. Every blocking finding carries `Fix route: code | amendment` (`check` requires it; the runner reads a missing one as `code`). Blocking `amendment` findings never open a code repair and use no budget: they become `deferred` items of an agent-opened revision (`source: impl-review`), and when no `code` finding or persisting item remains the run opens a plan amendment (§6.1, D-10): `planning`, nothing invalidated, `cp start <id> plan --amend`. With `code` findings too, those are repaired first and the amendment opens after that repair's checkpoint. The accepted review sets each feedback item `verified` or `persists`. QA environment unavailable or AC `not-exercised`: `wait`, with no budget used. |
| I9 | Readiness | Runner `cp ready` | All evidence | Final context-only commit and push; `run.json` → `ready-for-human-approval`; PR marked ready for review | Final head and code tree hash | Every `AC-n` has evidence for the current code tree hash. Every required evidence kind is present. No blocking finding. Budgets were not exceeded. No feedback item is `open`, `fixed`, `persists`, `deferred` or `out-of-scope` (it is `verified` at the current code tree, or a human dropped it). Commits after the reviewed code touch only the change folder. Required CI passed on the final head. | `wait` naming the missing evidence; CI failure on the final head counts as a check repair |
| — | Merge | Human | PR | — | — | Not a harness gate. `cp close` records the outcome. | — |

## 6 · Transition table (`cp-workflow@2`)

Stages: `intake → requirements-approval? → entry → planning ⇄ research → plan-review → plan-approval → implementing → verifying → publishing → pr-checks → ready-for-human-approval → closed`.

The v1 stages `new`, `baseline`, `shaping`, `sequencing` and `requirements` are gone. Each `(stage, outcome)` pair has exactly one row. The rows from `entry` onward are the v1 rows copied verbatim, except two rows whose outcome text starts with the v1 text and carries a "changed in v2" note. A v1 row that mentions the PRD or the roadmap reads "the release document" and "the PRD" in v2.

| Current stage | Recorded outcome | Next stage | Next actor | Evidence consumed |
| --- | --- | --- | --- | --- |
| — | `cp new --ticket <ref>` | `intake` | Runner | Ticket ref |
| `intake` | Ready: the readiness record matches the current content hash and every dependency is `done` | `entry` (snapshot frozen, status → in-progress) | Runner | Readiness record, snapshot |
| `intake` | Ready as above, and a light candidate (the ticket has `light_candidate: true`, or `cp-run` screens it) | `entry` with `run.lightRoute` set | Runner. Plan approval later binds the route (§6.2). | Route reason |
| `intake` | Not ready: the ticket fails the check or has no readiness record | stays (`waiting`, `grooming-required`) | `cp-groom` in-run (attempt `groom`), then the readiness decision | Groom handoff |
| `intake` | Ready, but the content changed since ready | `requirements-approval` (`waiting`, `ready-changed`) | Human: the `requirements` decision shows the diff against `readiness/<ID>.md` | Diff, new content hash |
| `intake` | A dependency is not done | stays (`waiting`, `dependency-unmet`, owner operator) | Operator, or the dependency's run | Tracker status of the dependency |
| `requirements-approval` | Approved | `entry` (new readiness record, snapshot frozen) | Runner | Approval |
| `requirements-approval` | Rejected | `intake` (`waiting`, `grooming-required`) | `cp-groom` | Rejection note |
| `planning`, `implementing`, `pr-checks` | A document above the ticket must change (§4.9) | stays (`waiting`, `doc-change-pending`) | Human `doc-change` decision | `doc-changes/D<n>.md` and `.patch` |
| `planning`, `implementing`, `pr-checks` | Doc change approved | same stage, `active` (patch applied in the worktree, `pins.docs` updated, scope extended for this change) | The skill that proposed it | Approval record, patch hash |
| `planning`, `implementing`, `pr-checks` | Doc change rejected | same stage, `active` (work within the current documents), or `intake` when the skill reports a `product-gap` | The skill, or `cp-groom` | Approval record |
| `entry` | Profile and baseline valid (changed in v2: there is no baseline; the ticket snapshot was frozen at `intake`) | `planning` | `cp-plan` | Profile hash, base SHA |
| `entry` | Profile missing or invalid | stays (`blocked`, code `onboarding-required`) | Operator → `cp-onboard`, or a profile written by hand | Profile validation errors |
| `planning` | Plan passes I2 | `plan-review` | `cp-plan-review` (fresh) | Plan hash |
| `planning` | Research proposed | stays (`waiting`, owner = approver) | Approver approves → `research`, or declines → `planning` | Ledger questions |
| `planning` | Product decision or roadmap change needed (changed in v2: it is a `product-gap`, and there is no roadmap) | `intake` (invalidates per §6.1). If the ledger is invalid, the run blocks with `ledger-invalid` before anything is invalidated. | `cp-groom` re-grooms the ticket, then the readiness decision | Recorded question |
| `research` | Findings saved | `planning` | `cp-plan` | Research hash |
| `plan-review` | Report on the current hash | `plan-approval` | Operator | Review hash |
| `plan-approval` | Approved, no blocking finding | `implementing` | `cp-implement` / `cp-tdd` (first step) | Approval refs |
| `plan-approval` | Changes required | `planning` (new plan hash → review again) | `cp-plan` | Findings |
| `implementing` | Step checkpoint passes, steps remain | `implementing` | Skill for the next step | Checkpoint record |
| `implementing` | Last step checkpoint passes | `verifying` | Runner | All checkpoints |
| `implementing` | Scope extension needed | stays (`waiting`, owner = approver) | Approver approves → continue, or replans → `planning` | Scope-gate result |
| `implementing` | Repair needs a different plan | `planning` | `cp-plan` | Handoff blocker |
| `verifying` | Exit 0 | `publishing` | Runner | Local check evidence |
| `verifying` | Failure, check repairs left | `implementing` (repair mode) | `cp-implement` | Log, category, attempt |
| `verifying` | Failure, no check repairs left | stays (`blocked`, `budget-exhausted`) | Operator | Counter |
| `publishing` | Head = verified SHA | `pr-checks` | Runner, `cp-impl-review`, `cp-qa`, human for manual checks | Publication record |
| `pr-checks` | CI pending | stays (`waiting`, owner = CI) | Runner `cp ci` | — |
| `pr-checks` | QA environment unavailable, or a `ui-qa` AC not exercised | stays (`waiting`, owner = operator) | Operator fixes the environment, then `cp qa-env up` and `cp-qa` again | QA environment record or report |
| `pr-checks` | CI failed, check repairs left | `implementing` (repair) | `cp-implement` | CI record |
| `pr-checks` | Blocking finding or QA fail, repair left in that budget | `implementing` (repair) | `cp-implement` (`fix-review`) | Findings, QA record |
| `pr-checks` | Any repair needed, matching budget exhausted | stays (`blocked`, `budget-exhausted`) | Operator | Counters |
| `pr-checks`, `ready-for-human-approval` | Feedback recorded (`cp revise`; a ready PR goes back to draft; `blocked/budget-exhausted` is cleared) | `implementing` (repair `R<n>`, mode `fix-feedback`), no budget used | `cp-implement` | `feedback/rev-<r>.json` |
| `pr-checks`, `ready-for-human-approval` | `cp sync`: the base branch is merged into the run's branch without conflicts (a ready PR goes back to draft) | `verifying`, no budget used | Runner | `evidence/base-sync-<sha7>.json`, `BASE_SYNCED` |
| `pr-checks`, `ready-for-human-approval` | `cp sync`: the merge conflicts (committed with its markers) | `implementing` (`check` repair, reason `base-sync: …`) | `cp-implement` (`fix-check`) | `evidence/base-sync-<sha7>.json`, `BASE_SYNCED` |
| `pr-checks` | Every blocking review finding has `Fix route: amendment` | `planning` (amendment A<n> `drafting`; findings recorded as `deferred` feedback items with a blocking ledger question each; plan, approvals and checkpoints stay valid; no budget used) | `cp-plan` (`--amend`) | Review report, `feedback/rev-<r>.json` |
| `implementing` | Every feedback item deferred (nothing to commit), or a repair checkpoint leaves a deferred item | `planning` (amendment A<n> `drafting`, as above; a checkpointed fix is kept and verified later: `returnTo: verifying`) | `cp-plan` (`--amend`) | Handoff `feedbackOutcomes` |
| `planning` | Amendment passes I2 (amend mode) | `plan-approval` (or `plan-review` when the profile sets `amendments.review: fresh`) | Human approver (`cp approve <id> amendment`) | Amendment JSON, new plan hash |
| `plan-approval` | Amendment approved | `implementing`: new phases `P<n>` first, then one `fix-feedback` R step for the amended items | `cp-implement` | Approval record citing the old and new plan hash, the amendment JSON and the new requirements hash |
| `plan-approval` | Amendment rejected | `planning` (the items stay `deferred`) | `cp-plan` (`--amend`), or `cp revise --drop` | Approval record |
| `planning` | Every item of the amendment is dropped (`cp revise --drop`) | `pr-checks` (or `verifying`: the `returnTo` of the amendment) | Runner | `feedback/rev-<r>.json` |
| `planning` | Amendment refused at I2 (PRD, roadmap, Outcome or Exclusions change; research; a checkpointed phase removed; changes beyond the declaration; or `cp-plan` reports `needs-replan`) | `planning`, `needs-replan`: the plan pin is cleared and the full route applies; checkpoints of unchanged phases carry forward when the new plan is approved | `cp-plan` | `AMENDMENT_REFUSED` event; the items stay `deferred` |
| `pr-checks` | All evidence on the head and no blocking finding | `ready-for-human-approval` | Merger | §5 I9 |
| `ready-for-human-approval` | Merged or closed | `closed` | Runner `cp close` | PR state |
| `ready-for-human-approval` | `cp revise` after a merge or close | stays; rejected (`pr-merged`, `pr-closed`) | Operator starts a follow-up change, or reopens the PR | PR state |
| any | Kill switch on | unchanged; new attempts are rejected | Operator | — |

### 6.1 Invalidation and budgets

As [v1 §6.1](contracts-v1.md#61-invalidation-and-budgets), with these changes:
- **A return to `intake`** (a `product-gap`, or a rejected doc change that needs re-grooming) replaces "a return to discovery". It needs a new readiness decision for the new content hash. The old snapshot, plan, plan approval, reviews and evidence stay in history and stop satisfying gates. A new `handoff/` is frozen as `handoff-r<k>/`.
- **Retiring work after implementation started** applies as v1 when the return to `intake` comes after a checkpoint commit or a publication (`WORKTREE_RETIRED`).
- **Pins.** `pins.docs` replaces the PRD and roadmap pins. An approved doc change updates the pin of its target and nothing else.
- Everything else (return to planning, feedback on an open PR, plan amendments, new PR heads, budgets) is v1 verbatim.

### 6.2 Light route

As [v1 §6.2](contracts-v1.md#62-light-route), with these changes. There is no `cp light`. The candidate is set when the run leaves `intake` (the table above). A light ticket still has a readiness record, which takes the place of v1's provisional requirements snapshot. Missing grooming, broader scope, or a product, architecture, dependency or research decision returns the run to `intake` (not to a baseline). After I2 one human `light-plan` decision binds the route, ticket content hash, snapshot, plan, scope and verification. The route skips the separate requirements approval (readiness is already recorded) and the fresh-context plan review. Implementation and release keep the strict scope gate, TDD where applicable, `cp verify`, CI, implementation review, QA as required, the first-push `publish` decision and the human merge. How the route `kind` and `reason` reach the runner is decided in S06.

## 7 · Guards in detail

### 7.1 Intake guard (replaces the handoff gate)

Passes only when all of the following hold:
- The ticket has an outcome, scope, exclusions and at least one `AC-n`, and Open Questions is `None.`.
- A readiness record exists and its `contentHash` equals the hash of the ticket as read now through the adapter. A differing hash gives `ready-changed`. No record gives `grooming-required`.
- Every dependency is `done` in the tracker (`dependency-unmet` otherwise).
- Every `doc_refs` entry resolves, and `prd.md` and the release document exist.
- No blocking ledger question is open.

On pass the runner copies the bytes into `handoff/` (the canonical ticket rendering as `requirements.md`, the pinned documents under `docs/`) and writes `handoff.json`. Later edits to the ticket do not affect the run until a new readiness decision.

### 7.2 Scope gate (each step checkpoint)

Unchanged from [v1 §7.2](contracts-v1.md#72-scope-gate-each-step-checkpoint). Document paths approved by a `doc-change` decision are added to the plan scope for this change only.

### 7.3 Evidence bindings

Unchanged from [v1 §7.3](contracts-v1.md#73-evidence-bindings), except:

| Evidence | Bound to | Becomes stale when |
| --- | --- | --- |
| Readiness record (replaces "Requirements approval") | Ticket content hash | The canonical rendering changes |
| Document pins | `pins.docs`: sha256 of each pinned document | A pinned document changes on the base (`docs-drifted`), or a `doc-change` is approved (the pin of its target moves) |
| Doc change approval | Patch hash, base revision of the target | The patch or the base revision changes before the apply |
| Tracker write | The intent event and a read-back | Never trusted without a read-back after exit code 5 or a crash |

## 8 · Recovery rules

Rules 1–5 of [v1 §8](contracts-v1.md#8--recovery-rules) apply unchanged to delivery (intent before action, resume as reconciliation, ambiguous evidence never advances, deterministic branch and PR identity, the kill switch). v2 replaces the "PRD and ticket publication" and "Discovery interview" bullets and adds these:

- **Tracker write reconciliation.** A `TRACKER_WRITE_INTENDED` event without `TRACKER_WRITE_COMPLETED` is reconciled by reading the tracker back. A ticket whose `client_id` exists is adopted and never created twice. A status that already equals the target needs no second write. A comment with its marker is not written again. Ambiguous results (more than one ticket for a `client_id`) set `blocked / reconcile-ambiguous`.
- **Sync retry.** An unmatched `TRACKER_SYNC_PENDING` is retried by the next runner command. A retry never blocks the delivery transition that caused it.
- **Freeze.** `cp plan-state freeze` resumes from `published[]` and the events. If HEAD is a local commit with the trailer `CP-Freeze: <release>` over the expected paths, adopt it. Otherwise make it.
- **Ready.** If HEAD is a commit with `CP-Ready: <ticket>` whose readiness record matches the current content hash, adopt it. A readiness record on disk without the commit is committed on resume. The status write is a tracker write and follows the rule above.
- **Doc change apply.** An approved `doc-change` record without the applied patch is completed on resume if the recorded `base_revision` and `patch_sha256` still match. A mismatch returns the change to proposed and asks again.
- **Planning questions.** Resume from the first open `PQ-n` question (v1's ledger rules).

## 9 · Repository profile v2

The profile lives at `.cp/repository-profile.yaml` and is pinned by hash per run. A later difference in `parallel` only (or in comments) does not stop an open run, because that section decides only whether a new run may start; any other change is `profile-drift`. `schema_version: 2`. Validated by [`repository-profile-v2.schema.json`](../harness/schemas/repository-profile-v2.schema.json). Every field of [v1 §9](contracts-v1.md#9--minimum-repository-profile) applies, with these additions and changes:

```yaml
schema_version: 2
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
  port_range: [4300, 4399]                         # per-run QA ports; exposed to the start command as ${port}
```

`tracker.read_only` is **removed** (the schema rejects it). The entry guard's requirements are v1's. A repository without a `tracker` section behaves as `tracker.kind: files`.

## 10 · Acceptance scenarios

"Pass" means the observable state and records listed. The scenarios of [v1 §10](contracts-v1.md#10--acceptance-scenarios) that concern delivery from `entry` on (AS-04 and AS-07 to AS-37) still hold on `cp-workflow@2`. AS-01 to AS-03, AS-05, AS-06, AS-17 and AS-18 are replaced by the scenarios below. The last column is the stage whose acceptance criteria make the scenario pass.

| ID | Scenario | Given | When | Then | Stage |
| --- | --- | --- | --- | --- | --- |
| AS-v2-1 | Plan an MVP, greenfield, end to end | A repository with no documents and a configured tracker (or files) | The user asks to plan the MVP and accepts the vision, the release, the NFRs, the tech documents and the backlog list in turn, then confirms the freeze | `state.json` reaches `frozen` with every document `accepted`. Draft tickets exist in the tracker (or `backlog/mvp/`), each with a `published[]` entry. One local commit with trailer `CP-Freeze: mvp` exists and nothing was pushed. | S04 |
| AS-v2-2 | Brownfield reverse | An existing codebase with some docs and an existing tracker | The user asks to plan the next release | `stack.md`, `architecture.md`, `nfr.md` and a `prd.md` draft exist with a cited evidence path or ticket per inferred statement. Gaps are asked one question at a time with a recommended answer, then release planning continues. | S04 |
| AS-v2-3 | Groom a batch | Five draft tickets of one epic | The user asks to groom the epic and answers "1–4 ok, 5 needs X" and then confirms 5 | Tickets 1–4 have readiness records bound to the content hash shown. Ticket 5 is ready only after its confirmation. One `CP-Ready` commit per confirmation. Nothing was pushed. | S05 |
| AS-v2-4 | Run from a ready ticket with no re-approval | A ready ticket whose content is unchanged and whose dependencies are `done` | `cp new --ticket` and `cp advance` run | The run reaches `entry` with no human decision. `handoff/requirements.md` equals the readiness snapshot. The ticket status is in-progress. | S06 |
| AS-v2-5 | The ticket was edited after ready | A ready ticket edited in the tracker | A run starts on it | `waiting / ready-changed` with a `requirements` decision showing the diff against the snapshot. Approval writes a new readiness record and freezes. Rejection routes to grooming. | S06 |
| AS-v2-6 | An ad-hoc bug becomes a ticket, then a run | The user asks for "fix the cart rounding bug" and no ticket exists | `cp-run` hands off to `cp-groom --new` | A ticket exists in `unplanned` (or its epic), is groomed, is confirmed ready, and a run starts on it. | S05, S06 |
| AS-v2-7 | A doc change during planning is approved and lands in the PR | `cp-plan` finds the release scope must change | It writes `D1`, and the user approves | The run waits in `doc-change-pending`, then applies the patch to the worktree only. `pins.docs` moves, the next checkpoint commit carries the document, and the PR contains it. A rejection leaves the documents untouched. | S06 |
| AS-v2-8 | Two independent tickets run in parallel, and a dependent one is refused | Tickets A and B are independent, C depends on A, and `parallel.max_active_runs` is 3 | A and B run at once, and a run is requested for C while A is active | A and B each reach `ready-for-human-approval` with no state corruption and distinct QA ports. C is refused with `dependency-active`. | S08 |
| AS-v2-9 | A Linear status sync fails, then is retried | A run at `cp ready` and Linear unreachable | The PR is marked ready | The transition succeeds. `TRACKER_SYNC_PENDING` is recorded and `cp status` says "tracker sync pending". The next runner command completes the sync and the state becomes In Review. | S07 |
| AS-v2-10 | Migrating a v1 repository | A repository on `cp-workflow@1` with a PRD, a roadmap and one open run | `cp migrate plan` runs, then after the run closes, `apply` | The plan refuses and lists the open run. After closing, the migrator produces `prd.md`, `nfr.md`, a release document with epics, draft tickets and `tech/stack.md`, archives the v1 files in `context/.v1-archive/`, and the documents pass `cp docs check` (TODOs allowed). | S11 |
| AS-v2-11 | A standalone skill opens its own attempt | `cp-plan` invoked without `cp-run` | The skill begins | `cp attempt` opens the attempt (or reuses the open one), and the skill's handoff is gated by `cp advance`. A step the stage doesn't allow is rejected. | S01 |
| AS-v2-12 | No `SKILL.md` instructs the agent to show a command | Every installed skill | The skill test suite runs | No `SKILL.md` tells the agent to show or ask the user to run a command, except the single setup line and the operator action for a tracker login. | S01, S09 |

## 11 · Decisions

The v1 decisions carry forward unchanged (copied from [contracts-v1.md §11](contracts-v1.md#11--decisions)).

- **D-1 (decided 2026-11-24):** Change folders are committed on the PR branch, except logs and screenshots. The runner mirrors them in. Code evidence binds to the code tree hash, and CI binds to the exact final head. See §3.1.
- **D-2 (decided 2026-11-24):** There are no roles. Any human approver can approve any subject. The runner checks only that the approval came from `cp approve` and cites the exact revisions. See §4.
- **D-3 (agreed 2026-11-24):** Exhausted budgets are extended only by a human `budget-override` approval, and human approval of a revised plan restores the default budgets. See §6.1.
- **D-4 (agreed 2026-11-24):** A harness step is one plan phase (`P<N>`). The runner creates its checkpoint commit with a `CP-Step` trailer. See §1 and §4.
- **D-5 (agreed 2026-11-24):** QA for UI changes uses the `cp-qa` skill (§4.1), and a human records non-UI manual checks. Onboarding uses `cp-onboard`, or the operator writes the profile by hand. See §2.
- **D-6 (agreed 2026-11-24):** Machine state and handoffs are JSON. Human artifacts are Markdown with YAML frontmatter. Markdown never drives a transition.
- **D-7 (decided 2026-11-24):** `cp-qa` is a separate skill from `cp-impl-review`, and `cp-tdd` covers only test-first work. The first pilot uses a ticket that changes both UI and backend. A ticket without `ui-qa` criteria skips `cp-qa`.
- **D-9 (2026-12-01):** Human decisions are made in the conversation. `cp decision` exposes the one pending decision with a key bound to its revisions; `cp decide` records the reply the agent relays, refuses a stale key and never records a key twice. The agent-session and TTY checks are removed. See §1, §4 and the [conversational workflow plan](conversational-workflow-plan.md).
- **D-8 (approved 2026-11-26/27):** the discovery amendments are applied: the cp-shape trigger (§2), the discovery and requirements layout and the `title` rule (§3), the requirements and shape-notes frontmatter, the ledger rules and the discovery blocker codes (§4, §4.2), the shaping routes (§6), retiring work after implementation (§6.1), and discovery resume (§8). After a planning return (AS-17), discovery goes through cp-shape before cp-ticket.
- **D-10 (decided 2026-12-04; `cp revise`, checkpoint carry-forward, streak budgets and plan amendments implemented):** Feedback on an open PR stays in the same run. `cp revise` records it from `pr-checks` or `ready-for-human-approval` (a ready PR goes back to draft) and opens a `fix-feedback` repair that uses no budget. Open feedback items are a readiness gap until a fresh review verifies them or a human drops them. A fix that contradicts the approved plan or an AC is approved in place as a plan amendment. Step checkpoints carry forward across an approved plan revision when the step keeps its ID. Repair budgets count consecutive failures at one gate, with a backstop of 8 autonomous repairs per approved plan revision. `cp-impl-review` runs a fourth, counterexample pass and tags each blocking finding `Fix route: code | amendment`; amendment findings are recorded as deferred feedback items. Plan amendments (phase 2): a deferred item opens `run.amendment`, asks its product question at once, and `cp-plan --amend` drafts `amendments/A<n>.json`; I2 refuses what is not a small, declared change and the full route applies; `cp approve <id> amendment` re-pins the plan (and the requirements when ACs change, with no retire), carries the checkpoints and opens one R step. No fresh plan review by default (`amendments.review: none | fresh` in the profile). Carry-forward only within planning. See [revise-and-amend-plan.md](revise-and-amend-plan.md).
- **D-11 (decided 2026-12-07):** Human decisions no longer record a name. `cp approve --approver`, `cp decide --by`, `cp answer --by`, `cp qa --manual --by`, `cp revise --by` and `cp retire --by` are accepted and ignored; `approver`, `by` and `answeredBy` stay optional in the schemas so existing records validate; Git history is the trace. The human/agent distinction remains: `cp revise --agent` (legacy `--by agent`) marks an agent-initiated revision (`initiatedBy: agent`), while `--drop` and clearing `budget-exhausted` stay human-only (D-3). `source` and `relay` stay on approval records. The blocker `owner: approver` is a role label and stays. Compatible with `cp-workflow@1` (0.4.0).

The v2 decisions (the log lives in [requirements.md](v2/requirements.md#decisions-log)):

- **V2-D1 (2026-12-08):** Planning is conversational without runner gates (R-2). Delivery keeps the runner.
- **V2-D2 (2026-12-08):** The tracker is the source of truth for tickets. Readiness approvals and planning state stay in the repository.
- **V2-D3 (2026-12-08):** In file mode, ticket status is derived from readiness records plus run state, never written by runs.
- **V2-D4 (2026-12-08):** Version `0.6.0`, `cp-workflow@2`. Runs on `cp-workflow@1` are not resumable by the v2 runner.
- **V2-D5 (2026-12-08, confirmed by the maintainer 2026-12-08):** Freezing a planning package and confirming a ticket as ready each make a **local commit** of the documents and readiness records, and never push. A push happens only on the user's explicit request. See §3.
- **V2-D6 (S00):** The freeze and ready commits use explicit pathspecs and the trailers `CP-Freeze: <release>` and `CP-Ready: <ticket>` so that recovery can adopt them (§3, §8).
- **V2-D7 (S00):** A document change is two files, `D<n>.md` (validated frontmatter plus the old → new text) and `D<n>.patch`, as in the architecture. No separate JSON file exists (§4.9).
- **V2-D8 (S00):** `run.json` for `cp-workflow@2` has `schemaVersion: 2`. Tracker sync state is derived from events and is not stored in `run.json` (§3).
