# What the migration maps where

The runner does the mapping (`cp migrate plan` shows it, `cp migrate apply` writes it). This page is for the agent that explains it to the user and for the maintainer. The target design is architecture §13.

## PRD sections

| Old section | Goes to | Notes |
| --- | --- | --- |
| Vision & Problem Statement | `product/prd.md`, Vision | The problem is not split out: the Problem section says so, as a placeholder to fill in. |
| Problem Statement & Motivation (brownfield) | `product/prd.md`, Problem | |
| User & Persona | `product/prd.md`, Users and Personas | |
| Success Criteria | `product/prd.md`, Goals | The Primary, Secondary and Guardrails sub-sections are kept. |
| Non-Goals, Open Questions | `product/prd.md` | Open Questions becomes "None." when the old section was empty or absent. |
| Non-Functional Requirements | `product/nfr.md` | One NFR per item, numbered `NFR-1`, `NFR-2` and so on, with a guessed category. A text with a number in it becomes the target; otherwise the target is a placeholder and the text is kept under "Migrated requirement". |
| Functional Requirements, User Stories, Business Logic, Access Control (and the brownfield Scope of Change, Business Logic Changes, Access Control Changes) | The release document, as capability notes under an epic | Each item is one line, tagged FR, US, BL, AC or SC with its old ID. The plan proposes the epic from the old roadmap's own references to requirement IDs; the user decides the rest. |
| Current System Overview (brownfield) | `tech/architecture.md`, Context | A draft for review. |
| Constraints & Compatibility (brownfield) | `tech/architecture.md`, Cross-Cutting Concerns | A draft for review. |
| Any other section | The release document, Constraints and Assumptions | Kept under its own heading, so nothing is lost. |

Architecture and stack documents that the release kind requires but the old files did not have are written as placeholders, so the documents pass the check and the gaps are visible.

## Roadmap

| Old | Becomes |
| --- | --- |
| Milestone `M-n` | Epic `E-n` (same number), with the milestone's outcome and its order. |
| Slice `S-m` with status planned or in-progress | A draft ticket under its epic. The slice's outcome is the ticket's outcome and scope; acceptance criteria stay empty for grooming. The old slice ID and status are kept in the technical notes. |
| Slice with status done | A line in the release document's Release History. No ticket. |
| A slice's "blocks" dependency | A ticket dependency when both slices are tickets; an epic dependency when the slices are in different milestones. A dependency that would close a cycle is dropped and reported. "Relates" links are not carried. |
| A roadmap in a legacy layout (a table or bare slice IDs, no milestone headings) | One epic holding a ticket per slice line, with a warning to check titles, statuses and dependencies. |

## Epics when there is no roadmap

With no roadmap the plan has `epics: []` and the release document gets one epic, `E-1 Migrated scope`, holding every capability note. To use the user's own epics instead, the skill writes entries into the plan file's `epics` (only when the plan has none, only with titles the user agreed): `{ id: "E-n", title, outcome: "TODO: …", order, dependsOn: [] }`. `cp migrate apply` checks the ID pattern, a non-empty title, an integer order, no duplicate IDs and a `dependsOn` list of known epic IDs, and refuses with `plan-invalid` and the reason otherwise. Each capability note's `epic` then names one of them.

## Open runs of the older harness

An open older run blocks the plan. `cp close <id> --abandon --reason "<text>"` retires it after the user's explicit yes: `stage` and `status` become `closed`, `retired` records who, why and when, a `CLOSED` event is appended, and every file stays. Without `--abandon` and `--reason` it refuses.

## Tech documents

- The old tech stack file becomes `tech/stack.md`. The starter fields in its frontmatter are kept; the PRD pin is dropped. A file with no rationale section gets a placeholder for it.
- ADRs written in the old change folders stay where they are. `tech/adr/README.md` lists them with links.

## Profile

`schema_version` goes from 1 to 2 and the tracker section becomes the file backlog. Everything else in the profile is unchanged. The old profile is kept in the archive. A tracker the old profile named (it was read-only) is offered again at the end, through `cp-setup`.

## Archive

The old PRD, roadmap and tech stack move to `context/.v1-archive/foundation/`. A record of the move (the sources' hashes, the tickets created, the warnings) is `context/.v1-archive/migration.json`.
