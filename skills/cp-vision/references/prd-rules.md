# PRD content rules

Mirrors `docs/v2/architecture.md` §2.1. The validator is `cp docs check` (`validateDoc("prd")`).

## Sections, in this order

Required: `Vision`, `Problem`, `Users and Personas`, `Goals`, `Non-Goals`. Optional, keeping their place: `Product Principles` (after Goals), `Releases` (after Non-Goals), `Open Questions` (last). Extra sections are allowed after the required ones (`Current State` in reverse mode).

PoC short form: `Vision`, `Problem`, `Users and Personas`, `Goals`, `Non-Goals` only.

## Must not hold

Functional requirements per feature, business rules, field lists, UI, API, data model, access-control matrices, acceptance criteria. The headings `Functional Requirements`, `Business Logic`, `Access Control` and `User Stories` are errors. A warning above 200 lines.

## Where detail goes instead

| The user says… | It belongs in |
| --- | --- |
| "Staff can cancel an order, with a reason" | the release capabilities (`cp-release`) |
| "Only managers can refund" | a ticket's scope, or an NFR (security) when it is a rule for the whole product |
| "Pages must load in 2 s" | `nfr.md` (`cp-nfr`) |
| "We'll use PostgreSQL" | `tech/stack.md` and an ADR |

## Goals

Each goal has a measurable signal, or `# TODO` with an open question. "Better UX" is not a goal; "a new user places an order in under 2 minutes" is.

## Current State (`--from-docs`)

A section `## Current State` after the required sections. Every list item ends with `(evidence: <ref>[, <ref>])`, where a ref is a repository path (`README.md`, `src/app.ts:40`) or a tracker ticket (`linear:ENG-12`, `github:42`, `files:MVP-001`). `scripts/evidence-check.mjs` enforces it.
