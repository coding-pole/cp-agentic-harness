# Architecture and ADR format

## architecture.md

Required sections, in order: `Context`, `Components`, `Data Model`, `Integrations`, `Cross-Cutting Concerns`, `Risks`. `Conventions` is optional and sits before `Risks`. A Mermaid diagram is allowed.

| Section | Holds | Does not hold |
| --- | --- | --- |
| Context | the system, its users and neighbouring systems | features |
| Components | components and module boundaries, what each owns | per-ticket design |
| Data Model | entities and their relationships | field lists, column types |
| Integrations | external systems, protocols, failure behaviour | vendor marketing |
| Cross-Cutting Concerns | auth, errors, logging, i18n, configuration | one feature's logic |
| Conventions | naming, layout, patterns every ticket follows | |
| Risks | technical risks and what contains each | |

Hold the sections to what a planner needs to place a ticket: where does this belong, what may it touch.

## ADRs

`context/tech/adr/ADR-<nnnn>-<slug>.md`: four digits, sequential and never reused; the slug is lowercase words with hyphens. Frontmatter `doc: adr` and `adr_status: proposed | accepted | superseded-by`. Sections: Context, Options (each with its trade-offs), Decision (one or two sentences), Consequences, Status (kept in step with `adr_status`).

- Write an ADR only for a decision with real alternatives. "We use Git" is not an ADR.
- New ADRs are `proposed`. They become `accepted` when the architecture is accepted.
- An accepted ADR is never edited. To change a decision, write a new ADR and mark the old one `superseded-by` (that edit is a document change the user approves).

## Reverse mode

Add `## Current State` after the required sections. Each statement is a list item ending `(evidence: <path or ticket>)`; `scripts/evidence-check.mjs` enforces it. What the code can't show (intent, rejected options) is a question, not a statement.
