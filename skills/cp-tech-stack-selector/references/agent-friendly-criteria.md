# Evidence for starter assessments

Record an observation and its source for each flag. Assess the selected starter variant, including its runtime and template, so evidence from a sibling template does not carry over implicitly.

## Feedback from the type checker

Set `typed` when the variant gives the agent a supported way to check the types in its application code. Identify the configuration and the command that consumes it. Check runtime behavior separately. Research on constrained decoding shows that type information can prevent compile failures and that poorly aligned constraints can hurt functional correctness.

## Conventions you can point to

Set `convention_based` when a maintainer can point to a repeatable layout or an extension point in the selected starter. Record one example, such as where a new route goes and how it becomes reachable. Rails explains the value of shared defaults for routine decisions. cp uses concrete starter conventions as a signal for how readily an agent can find its way around.

## Evidence of ecosystem familiarity

Set `popular_in_training` using a relevant language or ecosystem adoption proxy. Name the population and year, and distinguish runtime usage from usage of a specific framework. MultiPL-T found that additional training data improved results for some low-resource languages. Survey responses measure usage in a cohort. Estimating a particular model's training coverage would require model-specific evidence.

## Docs for the installed version

Set `well_documented` when official references cover the operations the project needs using APIs available at the selected pin. Check one representative example against the installed package. LibEvolutionEval found that version-matched references helped with library evolution tasks, with errors remaining after retrieval.

## Instructions that close a gap

Put verifiable file locations, commands and exceptions in the repository instructions for the agent. Link to versioned examples when local instructions need more context. Documentation indexes can help an agent locate examples. Check retrieved examples against the dependency pin. In V03, the repository profile and the actual CI behavior required separate verification. Confirm the recorded commands against the workflow that runs them.

## Sources

- [Mündler et al., Type-Constrained Code Generation, PLDI 2025](https://arxiv.org/abs/2504.09246)
- [The Alignment Problem in Constrained Code Generation, 2026](https://arxiv.org/abs/2606.21619)
- [The Rails Doctrine](https://rubyonrails.org/doctrine#convention-over-configuration)
- [MultiPL-T, September 2024 revision](https://arxiv.org/abs/2308.09895v6) and [Stack Overflow Developer Survey, 2025](https://survey.stackoverflow.co/2025/technology)
- [LibEvolutionEval, NAACL 2025](https://aclanthology.org/2025.naacl-long.348/)
- [AGENTS.md](https://agents.md/), [Claude Code memory](https://code.claude.com/docs/en/memory), [llms.txt proposal](https://llmstxt.org/) and [cp pilot provenance](../../../docs/research/sources-rewrite.md#pilot-provenance-for-b-d-and-g)
