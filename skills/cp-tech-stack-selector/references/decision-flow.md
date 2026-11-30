# Choosing a starter for the pinned PRD

## Read the requirements

Use `inspect` to confirm the approved PRD revision. Establish the product type and feasible implementation language from the requirements and the team's constraints. Resolve an open ledger question before offering a new decision.

## Build the shortlist

Filter by language and product fit. Explain the candidate's actual variant and indicate whether bootstrap can execute it. Offer the standard route only when the registry lists an eligible default backed by all four [assessment gates](agent-friendly-criteria.md). Compare meaningful alternatives on requirements that distinguish them, such as where the application needs to run or what background work it must support.

## Handle a named pick

Ask the operator to confirm a named card that fails any gate. Record the failed gates, the accepted risk and the project instructions that will help close the gaps. Use `--quality-override` only after that decision. For deferred recipes choose the custom path and retain the card ID and provenance in the rationale. A choice with no card uses `starter_id: custom` with the framework name and official docs. Bootstrap asks separately for approval to run a custom generator and its declared output checks.

### iOS recommendations

Use the PRD's target platforms and integration needs to guide the custom choice:

- **iOS and Android, or Android expected later:** Recommend Expo + React Native + TypeScript for a shared codebase. Use the `expo` card on the custom path. Its scaffold evidence is CLI-observed, so bootstrap requires operator approval.
- **iOS only, with native Apple integration as a priority:** Recommend Swift + SwiftUI. Record it as an off-registry choice with `starter_id: custom`, `path_taken: custom`, and Apple's SwiftUI documentation in `custom_starter.docs_url`. Use `swift` as the language family and omit the package manager unless the project requires one.

If the target platforms are unclear, confirm whether Android is planned before recommending a stack.

## Record the trade-off

Use the [handoff format](handoff-format.md) to capture the choice and rationale. Record the package manager allowed by the recipe. Include release constraints when the choice depends on them. Persist the scoped confidence hint and the PRD pin through `write` and `check`.

## Sources

- [Starter evidence](../../../docs/research/sources-rewrite.md#evidence-for-card-fields-and-defaults)
- [MADR 4.0](https://adr.github.io/madr/) and [Design Docs at Google](https://www.industrialempathy.com/posts/design-docs-at-google/)
- [cp selector](../scripts/cp-tech-stack-selector.mjs) and [cp handoff contracts](../../../docs/contracts.md#4--artifact-formats)
