---
id: S02
title: Document model, templates and validators
status: todo
depends_on: [S00]
requirements: [R-4, R-5, R-7, R-12]
size: M
---

# S02 · Document model, templates and validators

## Goal

Give the v2 documents (`prd`, `release`, `nfr`, `stack`, `architecture`, `adr`) templates, a parser and a validator. Add `cp docs check`, which enforces the content rules and the required set per release kind. Every later skill writes against these templates and every gate checks with this validator.

## Read first

- [architecture §2](../architecture.md#2--document-model), `docs/contracts-v2.md` §4 (documents), `harness/schemas/doc-frontmatter.schema.json`
- `harness/lib/markdown.mjs`, `harness/lib/yaml.mjs`, `harness/lib/validators.mjs`
- `skills/cp-prd/references/prd-format.md`: what moves out of the PRD
- `harness/lib/roadmap.mjs`: the ID, dependency and cycle logic to reuse for epics

## Deliverables

| Action | Path |
| --- | --- |
| create | `harness/templates/docs/prd.md`, `prd-poc.md`, `release.md`, `nfr.md`, `stack.md`, `architecture.md`, `adr.md` |
| create | `harness/lib/docs.mjs`: `DOC_PATHS`, `parseDoc(text)`, `validateDoc(kind, text, ctx)`, `requiredSet(releaseKind)`, `parseRelease(text)` (epics with ID, title, outcome, order, `depends_on`), `epicCycle(parsed)`, `docRevision(path)` (reuse the v1 hash), `resolveDocRef(ref)` (`releases/mvp.md#e-2` → a section exists) |
| create | `harness/lib/commands/docs.mjs`: `cmdDocsCheck(root, {release})` → per-document `{path, status, version, changedSinceAccepted, errors[], warnings[]}`, plus the missing required documents |
| change | `harness/bin/cp.mjs`: `cp docs check [--release <rel>] --json` (project-level, no change ID) |
| create | `harness/test/docs.test.mjs` and `harness/test/fixtures/v2/docs/` |

## Work breakdown

1. **Templates.**
   - Write the templates with the exact section headings from architecture §2.1. Each template section carries a one-line HTML comment that tells the writing skill what belongs there and what doesn't.
   - The release template has an `## Epics` section with one `### E-n · <title>` per epic. Each epic has the fields `Outcome:`, `Capabilities:` (list), `Depends on:` (E-ids or `none`) and `Order:` (integer).
2. **Parser.** Read frontmatter plus level-2 and level-3 sections. Reuse `markdown.mjs`.
3. **Validators per kind**, following the "Validator limits" column in architecture §2.1:
   - **Errors:** a required section missing or out of order; a forbidden PRD heading; a duplicate or renumbered epic ID (compare against the frontmatter `history` or the last accepted revision when one is given); an epic dependency cycle; an unknown epic ID in `Depends on`; an NFR without a target or `# TODO`.
   - **Warnings:** PRD over 200 lines; a section that is only a TODO in an accepted document.
4. **"Changed since accepted".** True when `status: accepted` and `docRevision` differs from the frontmatter `accepted_revision`. The revision is computed with `accepted_revision` and `status` masked out of the frontmatter.
5. **`requiredSet(kind)`.** Implements the table in §2.2. `cp docs check --release mvp` reports the missing required documents as errors, and any not-accepted or changed-since-accepted required document as `notAccepted`.

## Acceptance criteria

- **S02-AC-1** Each template, filled with the fixture content, validates with no errors. Each invalid fixture produces exactly the expected error code.
- **S02-AC-2** A PRD that contains `## Functional Requirements` (or the other forbidden headings) is an error, and the `say` names the right target document ("move this to the release document or a ticket").
- **S02-AC-3** Epic parsing returns the IDs, order and dependencies. A cycle, an unknown reference and a renumbered ID are each detected.
- **S02-AC-4** `cp docs check --release <rel>` applies §2.2 per kind. A `poc` without `architecture.md` passes, and an `mvp` without it fails.
- **S02-AC-5** Editing an accepted document flips `changedSinceAccepted` to true, and editing only its `status` does not.
- **S02-AC-6** `resolveDocRef` resolves section anchors (GitHub-style slugs) and reports the ones that don't resolve.

## Tests

`harness/test/docs.test.mjs`: the template round-trip, each error code, the required set per kind, changed-since-accepted, doc refs.

## Out of scope

- Writing skills (S04).
- Doc changes during delivery (S06).
- Migration (S11).

## Handoff to next stages

- S03 uses `resolveDocRef` for tickets' `doc_refs` and `parseRelease` for epic validation.
- S04 skills write the templates and call `cp docs check`.
- S06 pins documents with `docRevision`.

## Agent brief

> Work stage S02 of the harness v2 rebuild on branch `v2`. Follow `docs/v2/stages/S02-document-model.md`. Add the document templates, `harness/lib/docs.mjs` and `cp docs check`, with tests. Reuse the existing markdown, yaml and roadmap helpers where they fit.

## Completion record

_To be filled by the agent._
