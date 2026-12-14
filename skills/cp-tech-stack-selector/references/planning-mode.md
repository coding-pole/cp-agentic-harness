# Planning mode (v2): `context/tech/stack.md`

Used when `cp-product` invokes the skill with a release ID and no change ID. The run-mode rules (attempt, handoff, `context/foundation/tech-stack.md`, the ledger of a change) don't apply.

## What you write

Only `context/tech/stack.md`, from `.cp/harness/templates/docs/stack.md`. Never the PRD, the release, the architecture, the planning state (use `cp plan-state question|answer` for the ledger), or anything under `.cp/`. Never accept the document: `cp-product` asks the user, and `cp plan-state accept` records it. Leave `status`, `accepted_revision`, `version` and `history` as the template has them (revising an accepted document: edit the body and the stack fields only).

## Forward mode (greenfield)

1. Read the accepted `context/product/prd.md` and `context/product/releases/<release>.md`. They are preconditions: when either isn't accepted yet, tell `cp-product` and stop. No mini-PRD, no priors from chat history.
2. Choose the starter exactly as run mode's sections 2 and 3 say (the opening choice, the registry, the four quality gates), reading `references/starter-registry.json` and the references directly. Save each question with `cp plan-state question <release> --text … --recommended …` **before** you ask it, and record the answer with `cp plan-state answer`. A starter that fails a gate needs the user's explicit yes, recorded as `quality_override`.
3. Frontmatter: `doc: stack`, the template's draft header, and the stack fields `starter_id`, `project_name`, `package_manager`, `custom_starter` (for an off-registry pick), `hints` (`language_family`, `path_taken`, `bootstrapper_confidence`, …), `prd_revision` and `release_revision` (the `accepted_revision` of the PRD and of the release document, so the stack is pinned to what the user accepted).
4. Body, in the template's order: `## Stack` (languages, frameworks, versions, hosting, data stores, CI and tools; names and versions only, no features), `## Why this stack` (one paragraph, at most 250 words, naming the bootstrapper confidence), `## Alternatives Considered` (each alternative and why not).
5. Validate with `cp docs check --release <release>` and fix what it reports about the stack.

A change of the PRD or release revision after the stack was written makes the pins stale: say so to `cp-product`, which asks the user whether to revise the stack.

## `--reverse` (an existing project)

Document the stack the project already uses, from its manifests, lockfiles, CI files, Dockerfiles and deployment configuration. Nothing is chosen, so there is no registry decision and no pin to the PRD (the PRD of an existing project may not be accepted yet): omit `prd_revision` and `release_revision`, and use `starter_id: custom` with `custom_starter` unless the project clearly came from a registry starter.

- Fill `## Stack` with the versions the files show.
- Add `## Current State` after the required sections. **Every statement is one list item that ends with `(evidence: <path or ticket>)`**, for example `- TypeScript 5.4 (evidence: package.json:12)`. A tracker ticket counts as evidence when it is read through the tracker (`linear:ENG-12`, `github:42`, `files:MVP-001`).
- Anything you can't show with evidence is a question, saved and asked one at a time with a recommended answer. `## Why this stack` states only what the files and the user's answers show, and `## Alternatives Considered` may say "not recorded" rather than inventing alternatives.
- Self-check before you hand back: call `node <skill-dir>/scripts/evidence-check.mjs context/tech/stack.md` (`<skill-dir>` is this skill's folder) and fix every error it prints. It fails on a list item without a final `(evidence: …)`, on a path that doesn't exist or leaves the repository, and on a missing section.

## Hand back

Report to `cp-product` in a few lines: the stack, the confidence, anything overridden, and the open questions.
