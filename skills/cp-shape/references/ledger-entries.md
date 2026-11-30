# Ledger entries (`discovery/questions.json`)

Shared Contracts §4 fixes the shape. The runner validates it (IDs increase in file order and are never reused, `resolved` needs an answer, `open` has none). Skills append through `scripts/cp-shape.mjs ask`. The runner records answers through `cp answer`.

```json
{
  "id": "Q-3",
  "text": "Can a paid order be cancelled?",
  "recommendedAnswer": "No: only unpaid orders, because the PRD excludes refunds.",
  "blocking": true,
  "status": "open",
  "owner": "approver",
  "askedAt": "2026-11-26T10:00:00Z",
  "answer": null,
  "answeredBy": null,
  "resolvedAt": null
}
```

## Writing a question

- **One decision per question.** If the answer could be "yes to the first, no to the second", split it.
- **Word it so "yes" accepts the recommendation.** The recommended answer is complete enough to stand on its own as the answer, and it says why in a clause. It is a proposal.
- **State the options and what each costs** in the question text when there is more than one real position.
- **Save it before you ask it.** The ledger is the interview's durable state. If the session dies after the save, the next one asks the same question.
- **Blocking** (`--blocking true`, the default) means shaping can't finish without a human decision. The run waits and the owner is the approver. **Non-blocking** (`--blocking false --owner cp-plan`) means a default can carry the work, and the question moves on to a later step. List it under `## Open Questions`.

## Reading the ledger

| Field | Use |
| --- | --- |
| `status: open` | Unresolved. The first one in file order is where a fresh session resumes (`ledger.firstOpen`) |
| `status: resolved` | The `answer` is the decision. Never ask it again, and never contradict it without a new question that cites its ID |
| `status: withdrawn` | Skip it |
| `answeredBy` | The human recorded by `cp answer`. An answer that isn't in the ledger is not an answer |

## Questions the runner records

When planning needs a product decision (AS-17) and no blocking question is open, the runner appends one itself: `text` starts with "Product decision needed (raised by planning):", `recommendedAnswer` is `null`, `blocking` is `true`. Before you ask it, give it a recommendation:

```bash
node <skill-dir>/scripts/cp-shape.mjs ask --id <id> --refine Q-<n> --recommended "<answer>"
```

`--refine` only fills a `null` recommendation on an open question. It never changes the text, and it never appends.

## Re-asking and corrections

- `ask` with the text of an open question returns that entry (`case: exists`).
- `ask` with the text of a resolved question returns the recorded answer (`case: already-resolved`) and appends nothing.
- A human who changes their mind answers a new question that cites the old one (`Q-9 revisits Q-3`). The old answer stays in the ledger.
