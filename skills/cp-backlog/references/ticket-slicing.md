# Slicing epics into tickets

## The draft file

```markdown
# Backlog draft: <release>

## E-1 · <epic title>

### mvp-create-order · Create an order
Outcome: staff can create an order
Scope: a form with customer and items, saved and listed
Depends on: none
Light candidate: no

### mvp-list-orders · List orders
Outcome: staff can see all orders
Scope:
- a table with filters
Depends on: mvp-create-order
Light candidate: yes
```

- `## E-n · <title>` matches an epic of the release document, in epic order. Every epic has a section.
- `### <ticket-id> · <title>`: the ID is letters, digits, `.`, `_`, `:` or `-`, unique across the file. Start it with the release ID. It becomes the ticket's client ID, so a retry of the freeze finds the ticket it already created.
- `Outcome:` one sentence. `Scope:` rough scope, on the line or as bullets below it. `Depends on:` ticket IDs of this file, or `none`. `Light candidate:` `yes` or `no`.
- Optional text after Scope (exclusions, acceptance criteria the user gave) stays in the Scope text.

## Vertical slices

- A ticket is a thin end-to-end path ("a staff member cancels an order from the order page, and it shows as cancelled"), not a layer ("add the cancel column").
- It fits one delivery run: one plan, one pull request. When it doesn't, split it again.
- It is demonstrable or testable on its own.
- Prefactoring that unblocks several slices is its own ticket, listed as a dependency.
- A wide mechanical refactor is expand, migrate in batches, contract.

## Dependencies

- Only real blockers. A ticket may depend on tickets of earlier epics. No cycles.
- The freeze creates tickets in dependency order, so a ticket can name its blockers' real IDs.

## Light candidates

Flag `yes` only when the change is obviously small and low-risk: a copy tweak, a rename, a UI-only change, a test-only change. Grooming and the run decide; the flag is a suggestion.

## Size

A typical epic has three to eight tickets. An epic with one ticket is fine. An epic with fifteen should be split in the release document, which is the user's decision.
