---
doc: release
release: mvp
kind: mvp
version: 1
status: draft
accepted_revision: null
history:
  - { version: 1, date: 2026-12-08, change: "Initial", by_change: "planning:mvp", adrs: [] }
---

# Order desk MVP

## Goal
Let staff take and cancel orders.

## Success Criteria
Staff cancel an order in under a minute.

## Epics

### E-1 · Order intake
Outcome: staff can create orders
Capabilities:
- create an order
- list orders
Depends on: none
Order: 1

### E-2 · Cancellation
Outcome: staff can cancel an order
Capabilities:
- cancel an order
Depends on: E-1
Order: second

## Out of Scope
Payments.

## Exit Criteria
Both epics are delivered.
