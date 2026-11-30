# ADR drafts and how the PRD links them

A change revision links an ADR draft when the decision behind it is **material**: all three tests hold, as in cp-shape.

1. **Hard to reverse.** Changing your mind later has a meaningful cost.
2. **Surprising without context.** A future reader will wonder why the PRD says this.
3. **A real trade-off.** There were genuine alternatives.

If any test fails, no ADR: write `No material decision: <why>.` in `prd-change.md`'s `## ADR` section. Not every PRD edit is material, and a missing ADR is as wrong as an unnecessary one.

## Reuse before writing

`inspect` lists `adrs.existing`: the ADR drafts already in this change folder, usually written by cp-shape for the decisions it recorded (`ADR: ADR-n` on a `D-n` line). **Link an existing draft when it records the decision the PRD change rests on.** Never edit or renumber one. Write a new draft only for a material decision the notes did not record as an ADR.

```bash
node <skill-dir>/scripts/cp-prd.mjs adr --id <id> --slug <kebab> --title "…" --question Q-n --decision "…" \
  --hard-to-reverse "…" --surprising "…" --trade-off "…" [--considered "…"] [--consequences "…"]
```

It writes `discovery/adr/ADR-<n>-<slug>.md` with `status: proposed`. `<n>` is one above the highest ADR number in any change folder. `--question` must be a **resolved** ledger question: an ADR records a decision a human confirmed through `cp answer`. Re-running with the same slug returns the existing file.

## The links

An ADR is cited in three places, and `check` and the runner's gate verify all of them:

| Where | Form |
| --- | --- |
| PRD `history` entry for this version, `adrs` | repo-relative: `context/changes/<id>/discovery/adr/ADR-<n>-<slug>.md` |
| `discovery/prd-change.md` frontmatter `adrs`, and `## ADR` | change-relative: `discovery/adr/ADR-<n>-<slug>.md` (the two lists must be equal) |
| The ticket (cp-ticket, next attempt), `adrs` | change-relative, as cp-ticket already does |

`status` stays `proposed`. A human accepts the ADR by approving the pair (`cp approve <id> requirements`), which cites `prd-change.md`; the skill never marks one accepted.
