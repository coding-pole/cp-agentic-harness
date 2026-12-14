---
id: S10
title: Harness UI for documents, releases, epics and backlog
status: done
depends_on: [S03, S06]
requirements: [R-21]
size: M
---

# S10 · Harness UI: documents, releases, epics, backlog

## Goal

The read-only Harness UI shows the v2 world:

- the product and tech documents, with their acceptance state;
- each release with its epics and tickets (status, readiness, active run);
- the backlog with eligibility to start.

The Roadmap view goes away. The Changes and Git views keep working on v2 runs. The UI never calls a tracker: it reads the file backlog or `context/tracker-cache/`.

## Read first

- [architecture §12](../architecture.md#12--harness-ui), §2, §3
- `harness/ui/contract.md`, `harness/ui/server.mjs`, `harness/ui/data/index.mjs`, `data/parse.mjs`, `data/roadmap-candidates.mjs`, `harness/ui/public/app.mjs`, `index.html`, `styles.css`
- `harness/ui/sample/fixture.mjs` (the Order Desk sample), `harness/ui/test/*`, `harness/ui/data/test/*`, `harness/ui/public/test/views.test.mjs`
- `harness/lib/docs.mjs`, `ticket.mjs`, `readiness.mjs` (S02, S03)

## Deliverables

| Action | Path |
| --- | --- |
| change | `harness/ui/data/index.mjs`, `parse.mjs`: the loaders `loadDocuments()` (path, kind, version, status, changedSinceAccepted, validation warnings), `loadReleases()` (release → epics (order, depends_on) → tickets), `loadBacklog()` (tickets with derived or cached status, readiness state, the active run, eligibility, dependencies) and `loadPlanning()` (planning state per release). Reads the v2 `run.json`. |
| delete | `harness/ui/data/roadmap-candidates.mjs` and its tests |
| change | `harness/ui/public/app.mjs`, `index.html`, `styles.css`: the views **Product** (documents list; a document page with rendered Markdown and a history), **Releases** (release page: success criteria, the epics in order with their tickets, a progress bar) and **Backlog** (filters: ready, draft, changed since ready, blocked, in progress, in review; eligible-now marker). Remove Roadmap. Links: ticket → run (Changes view), run → ticket. |
| change | `harness/ui/contract.md`: the v2 API (`/api/documents`, `/api/releases`, `/api/backlog`, `/api/planning`) |
| change | `harness/ui/fingerprint.mjs`: include `context/product/**`, `context/tech/**`, `context/backlog/**`, `context/readiness/**`, `context/planning/**`, `context/tracker-cache/**` |
| change | `harness/ui/sample/fixture.mjs`: the Order Desk sample on the v2 layout. One MVP release with three epics, a mix of draft, ready, changed-since-ready, in-progress and done tickets, two parallel runs, one planning state for `r2` in progress, and one doc change pending. |
| change | UI tests, plus refreshed `docs/ui-screenshots/` (S11 refreshes the README) |

## Work breakdown

1. **Data layer.** Reuse `docs.mjs`, `ticket.mjs` and `readiness.mjs` from the runner. Don't re-implement parsing.
2. **Tracker cache.** For tracker kinds other than `files`, read `context/tracker-cache/<kind>.json`. Show "cached <time ago>" and "no cache yet: ask the agent to refresh the backlog" when it is missing.
3. **Views.** Follow the existing UI patterns and styles, with no new dependencies. Keep the auto-refresh and the fingerprint mechanism.
4. **Sample.** Update the sample so every new view and state appears in `cp ui --sample`.

## Acceptance criteria

- **S10-AC-1** `/api/documents`, `/api/releases`, `/api/backlog` and `/api/planning` return the shapes defined in `contract.md` for the v2 sample. The data tests assert each ticket state (draft, ready, changed since ready, in progress, in review, done, blocked by a dependency).
- **S10-AC-2** No Roadmap view or roadmap code remains in `harness/ui`.
- **S10-AC-3** The UI makes no network call and never spawns `gh` or `linear`. A test stubs `child_process` and asserts nothing is spawned while serving.
- **S10-AC-4** Editing an accepted document, a ticket or a readiness record changes the fingerprint and the view refreshes.
- **S10-AC-5** `cp ui --sample` shows every view populated. The optional browser walkthrough (`browser.test.mjs`) covers Product → document, Releases → epic → ticket → run, and Backlog filters.
- **S10-AC-6** `npm run test:ui` passes.

## Tests

`harness/ui/**/test/*`, updated and extended.

## Out of scope

- Writing from the UI beyond what v1 already allows (recording decisions).
- Tracker calls.

## Handoff to next stages

S11 takes the new screenshots and updates the README section "Harness UI".

## Agent brief

> Work stage S10 of the harness v2 rebuild on branch `v2`. Follow `docs/v2/stages/S10-harness-ui.md`. Replace the Roadmap view with the Product, Releases and Backlog views over the v2 data, reading the files and the tracker cache only, never a tracker. Update the Order Desk sample to the v2 layout and keep the UI dependency-free.

## Completion record

**Proof**

- S10-AC-1: `ui/data/test/data.test.mjs` (one test per loader; the backlog test asserts draft, ready, changed since ready, in progress, in review, done and blocked by a dependency) and `ui/test/server.test.mjs` "the four v2 endpoints return the contract shapes for the sample".
- S10-AC-2: `ui/test/server.test.mjs` "there is no Roadmap view or roadmap code in the UI" (`/api/roadmap` is 404, no `roadmap` text under `harness/ui` outside `adapters/`, no nav entry).
- S10-AC-3: `ui/test/server.test.mjs` "serving every view spawns no tracker tool and makes no outbound call": PATH shims for `gh`, `linear`, `curl` and `wget` log nothing across the files, github and linear profiles, and a source scan finds no spawn other than `git` and no network module. Done with PATH shims, not a `child_process` stub, because the server runs in its own process and the data layer legitimately runs `git`.
- S10-AC-4: `ui/test/fingerprint.test.mjs` "S10-AC-4": a document, release document, ticket, readiness record, planning ledger, tracker cache and the profile each change the fingerprint. The browser test covers the live refresh.
- S10-AC-5: `ui/test/browser.test.mjs` (run with Chromium: Product to document, Releases to epic to ticket to run and back, every Backlog filter, empty project). `cp ui --sample` serves the new fixture (`harness/test/ui-command.test.mjs`).
- S10-AC-6: `npm run test:ui`, and the full `npm test` (see the report).

**Deviations (all approved)**

- Extra paths: `harness/ui/server.mjs` (new routes, `/api/roadmap` and `readRoadmap` removed, `/api/documents/:id` falls back to the catalog), `harness/test/ac7.test.mjs` (dropped only the exclusions of cleaned or deleted files), `harness/ui/sample/helpers.mjs` (removed `roadmapText`), `harness/ui/test/support.mjs` (`launch` takes an env), `harness/ui/adapters/test/adapters.test.mjs` (its two catalog tests now add the older PRD layout themselves, because the sample no longer has it).
- `adapters/index.mjs` is untouched, so it still names `context/foundation/prd.md` and a `handoff/roadmap.md` snapshot (the change-evidence catalog). It stays in the ac7 exclusions and out of the S10-AC-2 scan.
- `parse.mjs` needed no change. Added to `data/index.mjs`: `loadDocuments`, `readProductDocument`, `loadReleases`, `loadBacklog`, `loadPlanning`, `treeFingerprint`.
- Screenshots: `roadmap.png` and `requirements-comparison.png` are deleted (the views are gone); added `product`, `product-document`, `releases`, `release`, `backlog`, `backlog-blocked`. The README still links the two deleted files (S11 refreshes it).

**Decisions (smaller)**

- V2-D25 recorded in requirements.md.
- Documents are enumerated through the symlink-safe reader and checked with `validateDoc`; `warnings` holds the validator's errors and warnings, one sentence each.
- File tickets are read safely, then `FilesTracker.derivedStatus` and `readinessState` give status and readiness; a merged archived run counts as done (`mergedTickets`). Cached tickets carry no text, so their readiness is `recorded` or `no-record` and their dependencies are unknown.
- "Eligible now" needs a ready, unblocked ticket and then `assertEligible`; an unmet dependency is shown as blocked (the runner would wait at intake).
- S04-F3: duplicate `PQ-n` IDs are a diagnostic in `/api/planning`; no schema or `plan-state.mjs` change.
- The fingerprint also covers `.cp/repository-profile.yaml` (it picks the tracker kind).
- Product pages render Markdown with a small built-in escaping renderer; only http(s) links are anchors.
- A change's blocking dependencies come from `handoff.json` when the frozen snapshot has no frontmatter.

**Notes for later stages**

- S11: update the README "Harness UI" section; `roadmap.png` and `requirements-comparison.png` are gone and the new screenshots are listed above.
- Browser test: `WORKSPACE_PLAYWRIGHT_MODULE=<playwright-core/index.mjs> WORKSPACE_CHROME=<chrome binary> node --test ui/test/browser.test.mjs`.
- `harness/lib/roadmap.mjs` is no longer read by the UI; removing it is outside this stage.
- Fix round (F1): `cachedTickets` now drops cached refs that do not match the runner's `TICKET_REF` (with a diagnostic, so no traversal reaches `readRecord`) and turns a malformed readiness record into a diagnostic instead of a 500. Test added in `data.test.mjs`.
