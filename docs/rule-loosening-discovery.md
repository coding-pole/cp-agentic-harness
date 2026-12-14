# Loosening harness rules: discovery

**Status:** discovery, not approved · **Started:** 2026-12-01 · **Last updated:** 2026-12-02 · Builds on [contracts](contracts-v1.md) (`cp-workflow@1`) and the review notes in `cp-agentic-harness-review.md` (repo root, untracked).

## Context: what we're doing and why

Working with the harness has too much friction. The question: would loosening some rules make it easier to use without losing what makes it trustworthy?

The answer so far is yes, but only selectively. Most of the friction comes from rules that guard against formatting mistakes or small slips, and those rules are as strict as the ones that guard against real failures. The plan is to relax that first group and leave the core invariants alone.

**Sources used so far:** `docs/contracts-v1.md` (§1, §6, §6.1, §7), `skills/cp-run/references/stage-map.md`, `harness/lib/commands/common.mjs`, `harness/lib/commands/tdd.mjs` and `cp-agentic-harness-review.md`. **No pilot logs yet.** We haven't checked which stops or rejections actually happen most often in real runs.

Related work in progress: [semi-automatic mode discovery](semi-automatic-mode-discovery.md). Its "park" approach is easier to live with when fewer things park, so larger budgets and a looser scope gate help it directly.

## Candidates to loosen (roughly in order of payoff)

### 1. Repair budgets (contracts §6.1, D-3)

- **Today:** `checkRepairs` max 2, shared by local check and CI failures. `reviewRepairs` max 1, shared by blocking impl-review findings and QA failures. Counters never reset, even across replans. One blocking finding plus one UI QA bug means `blocked/budget-exhausted`, and the run needs a human `budget-override`.
- **Proposal:**
  - Split review and QA into separate counters, max 2 each.
  - Reset `reviewRepairs` when a replanned plan is re-approved. A human just looked at it, so the protection D-3 gives is already there.
- **Keep:** running out of budget still needs a human decision.
- **Touches:** contracts §6.1 and D-3 wording, the `run.json` budgets shape (schema change, so check the route revision and `runner-too-old` handling), the runner budget logic, AS-11, the tests.

### 2. A light route for small changes

- **Today:** a bugfix needs an approved PRD at `baseline` (for a ticket or spec source the operator writes it), then shaping, requirements, requirements approval, plan, plan review in a fresh context, and plan approval.
- **Proposal:** a `--lite` route (name open) that:
  - skips the PRD requirement and shaping for ticket or spec sources;
  - skips `cp-plan-review` for single-step plans;
  - folds requirements approval and plan approval into one decision.
- **Keep:** the scope gate, `cp verify`, CI, impl-review and the human merge.
- **Size:** the largest change. It touches stages and transitions, so it needs its own design note like the semi-automatic one. It fixes the "Poor" row (quick bugfix) in the review's fit matrix.

### 3. Scope gate: unclassified paths (contracts §7.2, `common.mjs:123-143`)

- **Today:** any changed path outside every plan scope glob is `unclassified`, and the gate returns `wait` with a scope-extension request. Typical triggers: lockfiles, snapshots, generated types, and test helpers next to in-scope code.
- **Proposal:**
  - Add a profile-level `auto_allow` glob list (repository profile schema and template, `cp-onboard` defaults).
  - Optionally, let new files inside an already-allowed directory pass.
- **Keep:** `prohibited` and `protected_paths` stay hard blocks.

### 4. Markdown and YAML strictness (D-6, `harness/lib/yaml.mjs`, `harness/lib/markdown.mjs`, `validators.mjs`)

- **Today:** exact ordered PRD headings, strict 1:1 Progress rows, and `### F<n>` review headers. The YAML subset rejects tabs, anchors and block scalars (`|`, `>`). Only one handoff repair is allowed per attempt.
- **Proposal:**
  - Accept block scalars.
  - Normalize what can be fixed automatically (heading order, whitespace) instead of rejecting it.
  - Raise the handoff repair limit to 2.
- **Rationale:** formatting is not a safety property. D-6 still holds, because Markdown still doesn't drive transitions.

### 5. The TDD byte-freeze (`harness/lib/commands/tdd.mjs:9-10`, `skills/cp-tdd/SKILL.md`)

- **Today:** every changed test file must be byte-identical to its latest red tree. Any test edit after red needs a new failing red, which blocks the normal red → green → tidy-the-test loop.
- **Idea:** allow test edits after green as long as the step's production code doesn't change in that edit and the runner's re-run stays green.
- **Caveat:** this is the hardest one to make airtight against test-after gaming, so it's lowest priority.

## Not loosening (core invariants)

- SHA-256 revision pinning and the freshness checks.
- CI bound to the exact PR head; review and QA bound to the code tree hash.
- Intent-before-action and deterministic PR reconciliation.
- Human approval of the plan, the first push and the merge.
- Prohibited and protected paths.
- A human decision when a budget runs out (with larger budgets).

## Next steps

> **2026-12-04:** Late PR feedback (the PR #1 case) has its own implementation plan: [revise-and-amend-plan.md](revise-and-amend-plan.md). Item 1 (budgets) has already landed in the runner (split counters, reset on plan approval).

1. **Ask the user** which stop or rejection hits most in practice, and re-rank the list if it differs.
2. **Draft contract amendments for 1, 3 and 4.** They're small, mostly config and validator changes, and none of them changes `cp-workflow@1`'s stages. Record them as a new decision (D-10 or later; check whether the semi-automatic doc has claimed D-10 first).
3. **Write a design note for 2** (light route), after 1, 3 and 4 land.
4. **Decide later on 5.**

## Open questions

1. Should budgets be configurable per repository in the profile, or stay as fixed constants in the runner?
2. For `auto_allow`: only a profile list, or also the "new file in an allowed directory" rule?
3. For the light route: what counts as small? A single-step plan, a ticket source, or a flag the operator sets?
