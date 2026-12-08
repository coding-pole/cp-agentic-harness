---
id: S02
title: Document model, templates and validators
status: done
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

**Proof**

- S02-AC-1: pass. `docs.test.mjs`: "every template validates as written", "filled fixtures validate with no errors", one test per invalid fixture in `fixtures/v2/docs/invalid/` asserting exactly the expected code.
- S02-AC-2: pass. "forbidden PRD headings name the target document".
- S02-AC-3: pass. "epic parsing returns IDs, order and dependencies", "cycle, unknown reference and renumbered ID are detected".
- S02-AC-4: pass. "requiredSet follows the table", "a poc without architecture passes, an mvp without it fails", CLI test for `cp docs check --release rel --json`.
- S02-AC-5: pass. "editing an accepted document flips changedSinceAccepted; editing status does not".
- S02-AC-6: pass. "resolveDocRef resolves slugs and IDs and reports misses".
- The S00 note is enforced: `status: accepted` without a valid `accepted_revision` gives `accepted-revision-missing` (fixture `prd-accepted-no-revision.md`).

**Deviations:** `doc-frontmatter.schema.json` gained the §4.5 stack fields (`starter_id`, `project_name`, `package_manager`, `custom_starter`, `hints`, `prd_revision`, `release_revision`; both revisions match `sha256:<64 hex>`) as optional top-level properties, not an if/then branch, because the harness validator (`lib/schema.mjs`) has no if/then. `validateDoc` rejects them outside `doc: stack`. Contracts §4.3 and §4.5 name the fields.

**Decisions (implementation choices)**

- Exact section headings (architecture lists contents, not headings). PRD: Vision, Problem, Users and Personas, Goals, [Product Principles], Non-Goals, [Releases], [Open Questions]; `prd-poc.md` and `releaseKind: poc` require only Vision, Problem, Users and Personas, Goals, Non-Goals. Release: Goal, Success Criteria, Epics, Out of Scope, [Constraints and Assumptions], Exit Criteria, [Related Documents]. NFR: Requirements (with `### NFR-n · title` blocks holding `Category:`, `Target:`, `Scope:`). Stack: Stack, Why this stack, Alternatives Considered. Architecture: Context, Components, Data Model, Integrations, Cross-Cutting Concerns, [Conventions], Risks. ADR: Context, Options, Decision, Consequences, Status. Brackets mean optional. Extra headings are allowed (except forbidden PRD ones).
- `requiredSet` returns `required | optional | reuse` per document. `reuse` (kind `release`) is validated when present and never reported missing, because a project that began with a poc may lack an nfr. The backlog row is not checked here (S03).
- `cp docs check`: `ok` depends on errors and missing documents only. `notAccepted` (draft or changed-since-accepted, required documents and release docs) is informational for the freeze (S04). Without `--release` it validates every document present.
- The release kind comes from the release document's `kind`, else the release ID when it is `poc`/`mvp`, else `release`.
- A renumbered epic is one whose title now appears under a different ID than in `ctx.previous` (text of the last accepted revision). Dropping an epic is not flagged.
- `docRevision` masks `status` and `accepted_revision` in the frontmatter, then applies the v1 `revisionHash`. `docRevisionOfText` and `changedSinceAccepted(text)` are exported too.
- `resolveDocRef(ref, root)` tries `context/product/<path>` then `context/<path>`. The anchor matches a GitHub slug or the leading ID of a heading (`#e-2`, `#nfr-4`). `..` and absolute paths are refused.
- `validateDoc` validates frontmatter with `doc-frontmatter.schema.json` (history shape, date pattern, `superseded_by`, revision patterns) and keeps the semantic checks in code (accepted needs `accepted_revision`, kind rules, stack-only fields). A literal `release: <release-id>` template placeholder is a warning (`release-placeholder`), not an error. ADR numbering is checked in `cmdDocsCheck` (across files).
- Epic cycle detection reuses `blocksCycle` from `roadmap.mjs`.

- Stack `## Why this stack` must be nonempty with comments stripped and at most 250 words (`why-empty`, `why-too-long`); the stack template carries `# TODO` there, like the NFR template, so it validates as written.
- A `.md` file in the ADR directory that does not match `ADR-nnnn-<slug>.md` is reported as `adr-numbering` (reused, no new code) via `strayAdrFiles`.
- "reuse" documents (`requiredSet`) are validated only when present and are never reported missing.

**Notes for later stages**

- S03: `parseRelease(text).epics` gives `{id, title, outcome, capabilities, dependsOn, order}`; use `resolveDocRef(ref, root)` for `doc_refs`. Ticket refs like `releases/mvp.md#e-2` resolve.
- S04: skills copy `harness/templates/docs/*.md`; the release template's `release:` placeholder must be replaced. At acceptance write `accepted_revision = docRevisionOfText(text)`. Freeze should refuse while `notAccepted` is non-empty.
- S06: pin documents with `docRevision(path)`.
- `cp docs check` exits 13 (reject) on problems; with `--json` the result object is always on stdout.
