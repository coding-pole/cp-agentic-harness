# Implementing an approved step

## Locate the work in the actual checkout

Open the pinned plan for the active attempt and inspect the run worktree. Follow the planned edit points into relevant callers and tests. Confirm that the current code has the entry points the plan assumes and that the intended edits fit the step's scope globs. Read far enough to establish those facts.

## Resolve a mismatch before it spreads

If the accepted design still works with a small adjustment inside scope, record a concrete `ADAPT:` line in the handoff. V03 P1 recorded the installation of missing worktree dependencies and then collected fresh red evidence. If the step needs a new design or work beyond its scope, return `needs-replan` so the revised plan can be reviewed. Use a blocking ledger question when the decision belongs to the operator. For repairs, identify the failed check or finding before choosing the edit. V01b stopped a repair and returned an invalid CI requirement to the operator.

## Edit in small, verifiable increments

Follow the local rules and edit through the normal entry points. Run the smallest check that can catch the error you might have just introduced. Keep preparatory refactoring distinguishable from behavior changes so a failing check has a narrow cause.

## Close the step with evidence

Run the checks required by the active step through its skill script. Record which acceptance criteria and Automated Progress rows they cover, flag outstanding Manual rows and include every adaptation. Describe the repaired findings by ID when applicable. Submit one handoff against the pinned plan. The runner evaluates scope and records the checkpoint before the next step starts.

## Sources

- [Anthropic agent workflows](https://www.anthropic.com/engineering/building-effective-agents), [Agentless, 2024](https://arxiv.org/abs/2407.01489) and [SWE-agent, NeurIPS 2024](https://arxiv.org/abs/2405.15793)
- [Google Small CLs](https://google.github.io/eng-practices/review/developer/small-cls.html) and [Fowler's preparatory refactoring example](https://martinfowler.com/articles/preparatory-refactoring-example.html)
- [cp scope and evidence contracts](../../../docs/contracts.md#7--guards-in-detail) and [V01b and V03 pilot artifacts](../../../docs/research/sources-rewrite.md#pilot-provenance-for-b-d-and-g)
