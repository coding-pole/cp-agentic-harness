---
id: S03
title: Backlog store, ticket v2, readiness records, file adapter
status: todo
depends_on: [S02]
requirements: [R-7, R-9, R-10, R-13, R-14]
size: L
---

# S03 · Backlog store, ticket v2, readiness records, file adapter

## Goal

Make the ticket a first-class runner object that doesn't depend on any tracker. S03 delivers:

- the ticket v2 format with a canonical rendering and a content hash;
- the readiness check and the readiness records;
- the tracker adapter interface with the `files` and `fake` adapters;
- the `cp ticket …` and `cp tracker …` commands.

GitHub and Linear come in S07 on top of the same interface.

## Read first

- [architecture §3](../architecture.md#3--backlog-and-tracker-model), `docs/contracts-v2.md` §4 (ticket, readiness), the `ticket-v2`, `readiness` and `repository-profile-v2` schemas
- `harness/templates/ticket.md`, `harness/schemas/ticket-frontmatter.schema.json`, `skills/cp-ticket/scripts/cp-ticket.mjs` (the v1 ticket self-check to reuse)
- `harness/lib/adapter.mjs` (pattern: real vs fake via env), `harness/lib/util.mjs` (`atomicWriteJson`)
- `harness/lib/docs.mjs` (S02)

## Deliverables

| Action | Path |
| --- | --- |
| create | `harness/lib/tracker/index.mjs`: `getTracker(profile)` that picks `files`, `fake` (`CP_TRACKER=fake`, state in `CP_TRACKER_STATE`), and later `github` and `linear` |
| create | `harness/lib/tracker/files.mjs`: implements architecture §3.4 over `context/backlog/<rel>/<ID>.md`. ID allocation per release (`MVP-001`…, never reused, with a high-water mark in `context/backlog/<rel>/.seq`). Status is derived (V2-D3). |
| create | `harness/lib/tracker/fake.mjs`: in-memory tracker over a JSON file, with knobs to simulate `unavailable`, partial writes and edits by someone else |
| create | `harness/lib/ticket.mjs`: `parseTicket`, `renderTicket` (body and `cp-meta`), `canonical(ticket)`, `contentHash(ticket)`, `checkReady(ticket, ctx)` (architecture §3.3: errors with codes), `diffCanonical(a, b)` (a readable unified diff for decisions) |
| create | `harness/lib/readiness.mjs`: read and write `context/readiness/<ID>.json` and `.md`, `readinessState(ticket)` → `ready`, `not-ready`, `changed-since-ready` (with diff) or `no-record` |
| create | `harness/lib/commands/ticket.mjs`: the `cp ticket` subcommands `create`, `update`, `show`, `list`, `check`, `ready` (the `ready` path records approval from a conversation relay: `--relay conversation`), and `cp tracker status` / `cp tracker test` |
| change | `harness/bin/cp.mjs`: wire the commands (project-level, no change ID) |
| create | `harness/templates/ticket-v2.md` |
| create | `harness/test/ticket.test.mjs`, `harness/test/tracker-files.test.mjs`, `harness/test/readiness.test.mjs` |

## Work breakdown

1. **Ticket model.**
   - **Canonical rendering:** title; the sections in fixed order (Outcome, Scope, Exclusions, Acceptance Criteria, Technical Notes, Open Questions); trimmed lines; LF; sorted meta (`epic`, `dependencies`, `doc_refs`, `design_refs`, `light_candidate`). Missing optional sections render as empty but present, so adding an empty Technical Notes section doesn't change the hash.
   - **Content hash** = `sha256:` of the canonical bytes.
2. **`checkReady`.** Reuse the v1 `cp-ticket` self-check for sections and AC IDs. Also check:
   - the verify kind on each AC (`test`, `ui-qa` or `manual`);
   - Open Questions is `None.`;
   - the dependencies exist (through the tracker);
   - the `doc_refs` resolve (S02);
   - the epic exists in the release document;
   - AC IDs aren't renumbered against the previous readiness record (an ID may be retired, but never reused for different text).
3. **The `files` adapter.**
   - `createTicket` writes `backlog/<rel>/<ID>.md` from the template.
   - `ensureRelease` and `ensureEpic` are no-ops that validate against the release document.
   - Status is derived: `draft` (no readiness record) → `ready` (a matching record) → `in-progress`, `in-review` or `done` (from a `run.json` that references the ticket, read from `context/changes/*/run.json`) → `cancelled` (frontmatter `cancelled: true`).
4. **`cp ticket ready <ref>`.**
   - Re-read the ticket and run `checkReady`.
   - Require `--hash <contentHash>` equal to the current hash. The agent passes the hash it showed the user, so a stale confirmation is refused (`ready-stale`).
   - Write the readiness record and snapshot.
   - Call `setStatus(ref, 'ready')`.
   - Make the local commit (V2-D5, as confirmed in S00): `git add context/readiness/<ID>.* [context/backlog/…]` plus a commit `cp: <ID> ready`. Without a git checkout, it skips the commit and says so.
5. **`cp ticket create`, `update`.**
   - They take a JSON file (`--from <file>`) with `{release, epic, title, sections, meta}`, so skills never compose shell-quoted Markdown.
   - `create` is idempotent through a `clientId` in `cp-meta`.
6. **`cp tracker status`** reports the kind, reachability and the counts per status. **`cp tracker test`** runs a read-only round trip.
7. **Profile v2 loading.**
   - Read `tracker`, `backlog`, `parallel` and `qa.port_range` with defaults: `files`, `unplanned`, `1`, none.
   - A v1 profile keeps working, and the tracker is treated as `files`.

## Acceptance criteria

- **S03-AC-1** `canonical` and `contentHash` are stable under whitespace changes, section reordering in the source, status changes and an added empty optional section. They change on any change to the title, a section text, an AC or the meta.
- **S03-AC-2** `checkReady` returns a specific error code for each DoR rule (missing outcome, scope, exclusions or AC; a bad AC ID; a missing verify kind; open questions; an unknown dependency; an unresolved doc ref; an unknown epic; a renumbered AC).
- **S03-AC-3** `cp ticket ready` writes the record only when the passed hash equals the current content hash. A stale hash is refused, and nothing is written.
- **S03-AC-4** `readinessState` reports `changed-since-ready` with a readable diff after an edit to a ready ticket, and `ready` after an edit that touches only status.
- **S03-AC-5** In the `files` adapter, IDs are allocated per release and never reused (deleting `MVP-003` then creating a ticket gives `MVP-004` or later). The derived status follows the readiness records and runs.
- **S03-AC-6** `cp ticket create` is idempotent: a retry with the same `clientId` returns the same ref and creates nothing new.
- **S03-AC-7** The `fake` adapter passes the same contract test suite as `files` (shared `tracker-contract.test.mjs`, reused in S07).
- **S03-AC-8** `npm test` passes.

## Tests

- **Contract tests:** `harness/test/tracker-contract.test.mjs` (adapter-agnostic, parameterized by adapter) runs against `files` and `fake`.
- **Ticket model:** `ticket.test.mjs`.
- **Readiness:** `readiness.test.mjs`, including the commit behaviour in a temp git repository.

## Out of scope

- GitHub and Linear (S07).
- Grooming conversations (S05).
- Delivery intake (S06).
- UI (S10).

## Handoff to next stages

- S04 publishes the backlog through `createTicket`.
- S05 uses `checkReady`, `cp ticket update` and `cp ticket ready`.
- S06 uses `readinessState` at intake.
- S07 implements the interface for the real trackers and runs `tracker-contract.test.mjs`.
- S10 reads the `files` backlog and the tracker cache.

## Agent brief

> Work stage S03 of the harness v2 rebuild on branch `v2`. Follow `docs/v2/stages/S03-backlog-store.md`. Build the ticket v2 model, readiness records, the tracker interface with the `files` and `fake` adapters, and the `cp ticket` and `cp tracker` commands, with an adapter-agnostic contract test suite.

## Completion record

_To be filled by the agent._
