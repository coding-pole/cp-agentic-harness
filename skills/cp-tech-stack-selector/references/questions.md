# Questions that affect the stack choice

## Start with the available decision

Read the ledger before asking. Reuse resolved answers, and record a single blocking question at a time. When there is a supported default, name its template and confidence and ask whether to use it or take the custom path. When a default is unavailable, ask which constraints determine a custom selection.

## Ask about constraints that distinguish candidates

Ask about workloads and release controls when the answers could rule out an option. For example, identify where a WebSocket server or queue worker must run, or whether deployments need an environment approval. Record relevant feature signals from `auth`, `payments`, `realtime`, `ai` and `background_jobs`. Use the selector's team, CI and self-check inputs for structured answers, and keep preferences in the rationale.

## Resolve exceptions in the ledger

For a failed gate, identify the gap, a relevant alternative and a concrete mitigation. Ask whether the operator accepts the named choice. For a custom path, collect the five self-check answers required by the handoff and record any gaps. Return `needs-input` while a blocking decision is open. The operator records an answer through `cp answer`.

## Sources

- [cp selector contract](../SKILL.md)
- [Capability evidence for questions](../../../docs/research/sources-rewrite.md#e--stack-decision-flow-questions-and-handoff)
- [GitHub Actions deployment controls](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/control-deployments)
