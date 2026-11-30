# The stack handoff

## Bind the choice to the approved requirements

The selector writes `context/foundation/tech-stack.md`. The frontmatter carries `starter_id`, `project_name`, `prd_sha256` and `hints`. Supply `package_manager` where there is a choice. Use the registry key for a named card and the operator's kebab-case project name. An off-registry pick uses `starter_id: custom` and a `custom_starter` map containing `name` and `docs_url`.

In `hints`, record `language_family`, `path_taken` and `bootstrapper_confidence`. Record `quality_override` after the operator confirms a named card with a failed gate. The custom route includes a `self_check_answers` map with booleans for `typed`, `from_official_starter`, `conventions`, `docs_current` and `can_judge_agent`. The selector can also emit team size, deployment and CI preferences and feature flags when applicable.

## Explain the choice

Use a single `## Why this stack` section with up to 250 words. Explain which requirements drove the decision, why the chosen template fits and which trade-off the operator accepted. Include the source and execution limits of a deferred or off-registry starter so bootstrap can take the correct route.

## Check and hand off

Run the selector's `check` before completing the handoff and include the PRD input hash and the stack file's output hash. The confidence hint is `verified` for pilot-verified recipes, `first-class` for staging-verified recipes and `best-effort` otherwise. Bootstrap uses the card's recipe eligibility and toolchain constraints to decide what can run. A custom generator needs explicit approval and staged output checks.

## Sources

- [Runner handoff validation](../../../harness/lib/commands/onboard.mjs) and [selector writer](../scripts/cp-tech-stack-selector.mjs)
- [MADR decision context](https://adr.github.io/madr/)
