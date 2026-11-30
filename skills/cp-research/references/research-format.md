# research.md format

`context/changes/<id>/research.md` is written in place by cp-research. The runner's gate (I2a) parses it with `lib/research.mjs`; Markdown outside this format is ignored.

```markdown
---
change_id: <id>
base_sha: "<the run's recorded base commit, 40 hex, quoted>"
questions: [Q-1, Q-2]
---
# Research

## Q-1: <the question, copied from the ledger>
Status: answered
Answer: <what the sources show; observed behavior first, inference marked as inference>
Sources:
- src/orders/cancel.js:12
- https://docs.example.com/api/void (pinned: v2.3.1)

## Q-2: <the question>
Status: open
Reason: <why no sourced answer exists: the evidence conflicts, the code is generated, the system is external and undocumented>
Answer: <optional: what the code does show>
Sources:
- src/payments/gateway.js:3
```

## Rules the gate checks

- `change_id` is the run's change ID. `base_sha` is the run's recorded base commit. `questions` is exactly the set of required questions: the open `cp-research` ledger entries at the start of the attempt, the questions the approval cites, and any `cp-research` question appended during the attempt.
- Every recorded question has exactly one `## Q-<n>` section. A section for a question that is not recorded is refused: add it to the ledger first (`ask`).
- `Status` is `answered` or `open`.
- `answered`: `Answer:` text, and at least one source. Every source must resolve (see `sources.md`).
- `open`: a `Reason:` (why no sourced answer exists). It may also carry `Answer:` text and `Sources:` for what the code does show: they are checked like any other source, but the question stays open and cp-plan treats it as unresolved.
- `Answer:` and `Reason:` may continue on the following lines. Quote code, never paste long listings: cite the line.

## What the runner does with it

On a pass the run records `pins.research` (the file's sha256) and returns to planning. cp-plan then cites that hash as `research_sha256` in the plan frontmatter. If `research.md` changes after the gate, `cp start <id> plan`, the plan gate and the plan approval refuse it until the research has been gated again. Questions marked `open` stay open in the ledger (owner `cp-research`), and cp-plan treats them as unresolved: it cites each by ID with the assumption it adopts.

## Runner-kept copies

At each I2a pass the runner keeps `discovery/research-baseline.md`, a copy of the pinned `research.md`. When research is declined or abandoned, a draft that is not the pinned one is set aside as `research.rejected-<hash8>.md`, the pinned copy is restored to `research.md`, and with no pin no `research.md` is left, so `cp start <id> plan` works. If `research.md` changes after the pin, copy `discovery/research-baseline.md` back (or run cp-research again).
