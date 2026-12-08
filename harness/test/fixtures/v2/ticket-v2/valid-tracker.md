---
id: ENG-123
release: mvp
epic: E-2
status: draft
dependencies: [MVP-003]
doc_refs: ["releases/mvp.md#e-2", "nfr.md#nfr-4"]
design_refs: []
light_candidate: false
---

# Cancel an order

## Outcome
A customer can cancel an unshipped order.

## Scope
Cancel action on the order page.

## Exclusions
Refund handling.

## Acceptance Criteria
- **AC-1** An unshipped order can be cancelled _(verify: test)_
- **AC-2** A shipped order shows no cancel action _(verify: ui-qa)_

## Open Questions
None.

```cp-meta
epic: E-2
dependencies: [ENG-101]
doc_refs: ["releases/mvp.md#e-2"]
design_refs: []
light_candidate: false
client_id: "mvp-c-0007"
```
