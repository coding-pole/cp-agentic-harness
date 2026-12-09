---
id: S03
title: Backlog store, ticket v2, readiness records, file adapter
status: done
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

**Proof**

- S03-AC-1: pass. `ticket.test.mjs`: "hash is stable under whitespace, status, ID, section order in source and an added empty optional section", "hash changes on title, section text, an AC and meta".
- S03-AC-2: pass. `ticket.test.mjs`: "each DoR rule has its own error code" (16 cases), "renumbered AC is refused; a retired ID is allowed".
- S03-AC-3: pass. `readiness.test.mjs`: "ready writes the record only for the current hash; a stale hash writes nothing" (`ready-stale`, exit 13, no files), plus the missing-hash and missing-relay usage errors and "ready refuses a ticket that fails the check".
- S03-AC-4: pass. `readiness.test.mjs`: "readinessState reports ready, changed-since-ready with a diff, status-only edits stay ready".
- S03-AC-5: pass. `tracker-files.test.mjs`: "IDs are per release and never reused after a delete" (MVP-003 deleted, next is MVP-004; survives losing `.seq`), "status is derived from cancelled flag, readiness record and runs".
- S03-AC-6: pass. `readiness.test.mjs`: "cp ticket create is idempotent by clientId"; `tracker-files.test.mjs`: crash-retry test; contract test "createTicket is idempotent by client_id".
- S03-AC-7: pass. `tracker-contract.test.mjs` runs the same 10 contract tests against `files` and `fake`, and exports `runContract(name, make)`, `ADAPTERS`, `tempRoot` and `FULL` for S07.
- S03-AC-8: pass. Full `npm test` (summary in the stage report).

**Deviations:** none from architecture. Small additions beyond the stage file: `cp ticket` also prints in the standard `--json` shape through `cp.mjs`; the ready commit is skipped (and says so) without a git checkout, as specified, but the CLI itself requires a git repository because `cp.mjs` resolves the primary checkout first.

**Decisions (implementation choices)**

- V2-D11 (logged in requirements.md, accepted by the maintainer): hidden `context/backlog/.clients.json` for `clientId` idempotency in the files adapter.
- Ticket key for a file ticket is the release ID upper-cased with hyphens removed plus a 3-digit number (`v1-beta` gives `V1BETA-001`), so it fits the `ticketKey` schema pattern. `.seq` holds the high-water mark; the next ID is max(`.seq`, highest existing file) + 1, and `.seq` moves before the ticket file is written.
- Canonical rendering: `# title`, the six sections in fixed order with every line trimmed (both ends), blank runs collapsed and HTML comments removed, then a fenced `cp-meta` block with `epic`, sorted `dependencies`, `doc_refs`, `design_refs` and `light_candidate`. `light_candidate` is hashed (stage file lists it; architecture §3.3 does not). Status, ID and release are excluded.
- `cp ticket ready` requires `--hash` and `--relay conversation` (usage error otherwise). Order: readiness check (`not-ready`), then hash (`ready-stale`), then record, `setStatus`, local commit. The commit uses explicit pathspecs (`git commit -- <paths>`, V2-D6) and a `CP-Ready: <ref>` trailer; a failed commit is reported in the result, not raised. A re-confirmation writes a new `approvedAt`, so it commits again.
- Derived status (files): `cancelled: true` first, then a run in `context/changes/*/run.json` whose `source.ref` is the ticket (stage `closed` with status `done` is `done`; `closed` otherwise is an abandoned run and ignored; `pr-checks` and `ready-for-human-approval` are `in-review`; any stage other than `intake` and `requirements-approval` is `in-progress`), then a matching readiness record (`ready`), else `draft`. `setStatus` on the files adapter stores only `cancelled`.
- `readinessState(root, ticket, ctx?)` returns `no-record`, `ready`, `changed-since-ready` (with `diff`) or, only when `ctx` is passed and a matching record no longer passes `checkReady`, `not-ready` (with `errors`).
- Check codes: `title-missing`, `outcome-missing`, `scope-missing`, `exclusions-missing`, `ac-missing`, `ac-id-invalid`, `ac-id-duplicate`, `verify-missing`, `verify-invalid`, `ac-text-missing`, `open-questions`, `dependency-unknown`, `doc-ref-unresolved`, `epic-unknown`, `ac-renumbered`. The renumber check compares each AC in the previous snapshot with the same ID now; a retired ID is allowed.
- `cp ticket create|update --from <file.json>`: `{release, epic, title, sections, meta, clientId}`; sections use the keys `outcome, scope, exclusions, acceptanceCriteria, technicalNotes, openQuestions`. A missing `release` becomes `backlog.unplanned_release`. `ensureRelease` and `ensureEpic` run first, so an unknown epic is refused at creation.
- The fake tracker keeps refs in the `files:` form so its records satisfy `readiness.schema.json`. Knobs in the state file: `fail { op | "*" }` (raises `tracker-unavailable` before acting), `partial { op }` (acts, then raises); `foreignEdit(ref, patch)` simulates an edit by someone else.
- `getTracker(profile, root)` accepts raw or already-normalised profile settings. `loadProfileSettings(root)` reads `.cp/repository-profile.yaml` as data with defaults (`files`, `unplanned`, 1, none), without v1 schema validation, so v1 and v2 profiles both load. `github` and `linear` raise `tracker-unsupported` until S07.
- The test helpers (`tempRoot`, `FULL`, `ADAPTERS`, `runContract`) live in `tracker-contract.test.mjs`; its tests register only when it is the test entry point, so other files can import it.

**Notes for later stages**

- S04/S05: `createTicket` takes `sections` (or a `body` of sections Markdown) plus `meta.client_id`. `cp ticket show` returns the canonical text and hash a skill should show the user before `cp ticket ready`.
- S06: intake can call `readinessState(root, ticket, ctx)`; the snapshot is `context/readiness/<key>.md`. Run state is read from `run.json` `source.ref`, `stage` and `status`.
- S07: run `runContract` from `tracker-contract.test.mjs` for `github` and `linear`; the `TRACKER_WRITE_INTENDED/COMPLETED` events and the project lock for readiness and backlog writes (architecture §3.4, §10) are not implemented in S03 because the planning and run event streams do not exist yet.
- S10: ticket comments of the files adapter live in `<ID>.comments.md` next to the ticket; `.seq` and `.clients.json` are hidden files in the backlog.

**Fix round (review findings F1-F6)**

- F1: release IDs are validated at every entry point (`releaseDir`, `nextId`, `ensureRelease`, `createTicket`, `cp ticket create`) against the `releaseId` pattern of `ticket-v2.schema.json`; a bad one is `release-invalid`. Tests: "F1" in `tracker-files.test.mjs` and `readiness.test.mjs` (CLI).
- F2: the clientId index is read into a `Map`; `clientId` must match `^[A-Za-z0-9_][A-Za-z0-9._:-]{0,127}$` (`client-id-invalid`); a stored ID that is not a ticket ID, or an unreadable index, is `clients-index-corrupt`. Test covers `constructor`, `__proto__`, `toString`.
- F3: `createTicketResult()` returns `{ ref, created }`; `createTicket` returns the ref; the CLI uses `created` from it.
- F4: `parseAcs` treats only unindented bullets as ACs and folds indented lines into the AC above; the canonical form is unchanged.
- F5: unknown `##` headings are returned as `unknownSections` and `checkReady` reports `section-unknown` (added to the check codes).
- F6 (Out of scope / handoff): S07 owns the `TRACKER_WRITE_INTENDED/COMPLETED` events and the project lock for readiness and backlog writes. S03 does not implement either.
