# ADR drafts (`discovery/adr/ADR-<n>-<slug>.md`)

An ADR draft records one decision that a human already confirmed through `cp answer`. The ticket cites it in `adrs` as `discovery/adr/ADR-<n>-<slug>.md`, and a human accepts it with the requirements approval. The format follows Matt Pocock's `domain-modeling` `ADR-FORMAT.md`: a short title and a paragraph, with optional sections only when they add value.

## When

Write one only when all three hold. `scripts/cp-shape.mjs adr` refuses without a reason for each.

1. **Hard to reverse.** Changing your mind later has a meaningful cost.
2. **Surprising without context.** A future reader will wonder why it was done this way.
3. **A real trade-off.** There were genuine alternatives, and the choice was made for specific reasons.

If any one is missing, record a `- **D-n**` line in the notes and stop. Candidates: a boundary or scope decision ("customer data stays with the Customer context"), a constraint that code won't show, a deliberate deviation from the obvious path, a rejection of an alternative whose rejection isn't obvious, a technology lock-in the product requires. Not every library choice, and not a technical design (`cp-plan`).

## Format

```markdown
---
adr: 5
change_id: order-cancel
status: proposed
decided_in: Q-1
date: 2026-11-26
hard_to_reverse: "user accounts depend on it"
surprising: "everyone expects passwords"
trade_off: "no password reset vs email dependence"
---

# ADR-5: Passwordless login

## Decision

Use passwordless email login. Passwords would add a reset flow the product does not want to own.

## Considered options

Passwords; social login.

## Consequences

Email delivery becomes a dependency of sign-in.
```

- `adr` is the number in the file name. It is one above the highest ADR number found in any `context/changes/*/discovery/adr/`, so numbers never collide across changes. A number is never reused.
- `status` is `proposed`. Never `accepted`: acceptance is the human's, recorded by the approval of the ticket or the PRD revision that cites it.
- `decided_in` is a `resolved` ledger question.
- `## Considered options` and `## Consequences` are optional, and only worth writing when the rejected options or non-obvious effects are worth remembering.
- A decision line in the notes cites the ADR (`ADR: ADR-5`). `check` verifies that the file exists.
- A decision that supersedes an earlier ADR gets a new ADR that says so in `## Decision`. Don't edit the earlier one.
