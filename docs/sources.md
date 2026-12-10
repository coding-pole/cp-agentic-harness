# Sources

The `cp-*` skills adapt workflows from three upstream skill collections. When adapting a skill, keep the workflow, artifact formats and verification patterns that fit the harness. Leave out anything tied to the upstream's own course, tooling or conventions.

## Pinned upstream versions

| Upstream | Version |
| --- | --- |
| [Matt Pocock's skills](https://github.com/mattpocock/skills) | [`abeeaf9`](https://github.com/mattpocock/skills/tree/abeeaf95660ba9e8b7c753eb38f441ca707a8823) |
| [Open Mercato skills](https://github.com/open-mercato/skills) | [`7e6b9de`](https://github.com/open-mercato/skills/tree/7e6b9de567a73bcc9373b889231bc0efafe1bb30) |
| 10xDevs AI Toolkit | 10xDevs 4.0 course materials (not publicly hosted) |

## What each skill adapts

| Skill | Upstream basis |
| --- | --- |
| `cp-new` | `10x-new` (change identity and change record) |
| `cp-shape` | `10x-shape` (checkpointing); Matt Pocock `grill-with-docs` (decision recording) |
| `cp-prd` | `10x-prd` (versioned baseline and coordinated revisions) |
| `cp-roadmap` | `10x-roadmap`; Matt Pocock `to-tickets` (delivery outcomes and dependencies) |
| `cp-ticket` | Matt Pocock [`to-spec`](https://github.com/mattpocock/skills/blob/abeeaf95660ba9e8b7c753eb38f441ca707a8823/skills/engineering/to-spec/SKILL.md) and [`to-tickets`](https://github.com/mattpocock/skills/blob/abeeaf95660ba9e8b7c753eb38f441ca707a8823/skills/engineering/to-tickets/SKILL.md) |
| `cp-plan` | `10x-plan` |
| `cp-plan-review` | `10x-plan-review` |
| `cp-research` | `10x-research` |
| `cp-implement` | `10x-implement`; Open Mercato step checkpoints |
| `cp-tdd` | `10x-tdd` |
| `cp-impl-review` | `10x-impl-review`; Matt Pocock [`code-review`](https://github.com/mattpocock/skills/blob/abeeaf95660ba9e8b7c753eb38f441ca707a8823/skills/engineering/code-review/SKILL.md); Open Mercato PR loop |
| `cp-qa` | Open Mercato `om-auto-qa-pr`, with state checks and design comparison from `om-ux-review-pr` |
| `cp-tech-stack-selector` | `10x-tech-stack-selector` |
| `cp-bootstrapper` | `10x-bootstrapper` |
| `cp-onboard` | Original. The repository profile follows [Shared Contracts §9](contracts-v1.md#9--minimum-repository-profile) |
| runner (`harness/`) | `10x-new` for change identity; Open Mercato [create](https://github.com/open-mercato/skills/blob/7e6b9de567a73bcc9373b889231bc0efafe1bb30/skills/om-auto-create-pr-loop/SKILL.md) and [continue](https://github.com/open-mercato/skills/blob/7e6b9de567a73bcc9373b889231bc0efafe1bb30/skills/om-auto-continue-pr-loop/SKILL.md) PR loops for checkpoints and reconciliation |

## Adaptation notes

- **Discovery and sequencing.** cp retains familiar product and change paths. Questions and answers live in the run ledger, and delivery sequencing binds to the approved PRD and roadmap hashes.
- **Planning and reviews.** Plans map acceptance criteria to checks. Review reports bind to the reviewed plan or commit, preserve finding IDs, and carry decisions recorded by the operator.
- **Implementation, TDD and QA.** Each skill attempt covers a single runner-defined step. The runner verifies scope, binds evidence to the corresponding revision, and records checkpoints.
- **Greenfield setup.** The selector records a PRD-pinned choice. Bootstrap verifies registry-backed recipes in staging, and onboarding proves the repository profile against the integrated project.

The implementation review lenses also draw on Open Mercato’s `om-auto-review-pr` diff detection patterns at the pinned version above. The [cp contracts](contracts-v1.md) define the accepted formats and runner behavior.

## Sources for the rewritten references

The [rewrite source register](research/sources-rewrite.md) records the evidence and version pins for starter cards, scaffold commands, dependency audits, and the planning and review formats. The [cp contracts](contracts-v1.md) specify the artifact fields and runner gates.

- **Starter selection and setup.** The registry cites the starter publishers' CLI documentation and package metadata. Ecosystem and documentation assessments draw on the [2025 Stack Overflow Developer Survey](https://survey.stackoverflow.co/2025/technology), [State of JavaScript](https://2025.stateofjs.com/en-US/), and the [Python Developers Survey](https://lp.jetbrains.com/python-developers-survey-2024/).
- **Verification and implementation.** The quality criteria draw on [type-constrained generation research](https://arxiv.org/abs/2504.09246) and [LibEvolutionEval](https://aclanthology.org/2025.naacl-long.348/). Implementation guidance draws on [Agentless](https://arxiv.org/abs/2407.01489), [SWE-agent](https://arxiv.org/abs/2405.15793), and [Google’s guide to small changes](https://google.github.io/eng-practices/review/developer/small-cls.html).
- **Planning, review and TDD.** The references use [MADR](https://adr.github.io/madr/), [Design Docs at Google](https://www.industrialempathy.com/posts/design-docs-at-google/), [Conventional Comments](https://conventionalcomments.org/), the [Working Backwards PR/FAQ](https://workingbackwards.com/resources/working-backwards-pr-faq/), and [Fowler’s TDD guide](https://martinfowler.com/bliki/TestDrivenDevelopment.html).
- **Greenfield smoke commands.** The JavaScript case uses the [Hono Node.js starter](https://hono.dev/docs/getting-started/nodejs) with `create-hono@0.19.5`. The Python case uses the [FastAPI generator](https://github.com/fastapi/fastapi-new) at `0.0.10` through the operator-approved custom route.
