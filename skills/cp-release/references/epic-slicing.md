# Slicing a release into epics

Technique from the v1 roadmap skill, applied to a release.

## An epic is a vertical, demonstrable increment

- It cuts through every layer a user touches and can be shown working on its own ("a customer can place an order and see it listed"), not a layer ("the database schema").
- Its **Outcome** is one sentence a user would recognise.
- It is small enough to deliver in a few tickets and large enough to be worth a demo. Five to eight epics is typical for an MVP; a PoC may have one to three.

## Order and dependencies

- `Depends on:` lists only real blockers: the epic cannot be demonstrated without the other one. Do not chain epics just to give them an order.
- `Order:` is a plain integer. It respects the dependencies and puts the riskiest or most valuable increment as early as the dependencies allow.
- The graph must be acyclic; the validator reports a cycle.
- A mechanical change that fans out over the codebase is sequenced expand, migrate, contract: expand adds the new form beside the old; each migrate epic depends on the expand; the contract epic depends on every migrate epic.

## Stable IDs

`E-n` is never renumbered or reused. To drop an epic, keep its heading in place, say in its Outcome that it is dropped, and list it under Out of Scope. To split one, keep the original ID for the part that continues and add a new ID at the end.

## Success criteria and exit criteria

- Success criteria are measurable signals for the release as a whole ("90% of support staff handle an order in one tool"). They are not acceptance criteria of tickets.
- Exit criteria say when the release is done ("every epic delivered, no open blocker, the criteria measured").

## Capabilities

One line per capability, in user terms. Feature-level detail the user gave (fields, rules, who can do what) goes here as capabilities, at the level of "staff can cancel an order with a reason". Field lists and acceptance criteria wait for the ticket.

## Out of scope

Explicit. Name what a reader might otherwise assume is included.
