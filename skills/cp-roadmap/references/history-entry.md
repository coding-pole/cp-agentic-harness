# Roadmap `version` and `history`

Every revision adds the entry for its version to the frontmatter `history` list. The gate (`validateRoadmapText`) checks all of the following, and `check` reports them before you write the handoff.

```yaml
history:
  - { version: 1, date: "2026-11-20", change: "order-desk", summary: "Initial roadmap", prd_revision: "sha256:…" }
  - { version: 2, date: "2026-11-27", change: "order-cancel", summary: "Split cancellation notice from the cancel action", prd_revision: "sha256:…" }
```

| Field | Rule |
| --- | --- |
| `version` | Integer, strictly increasing down the list. The last entry's version equals the frontmatter `version`. |
| `date` | `YYYY-MM-DD`, today. |
| `change` | The change ID of this run. |
| `summary` | One line, at most 300 characters, in your own words: what this revision changes. Never a pasted ledger answer. |
| `prd_revision` | The PRD revision (`sha256:`) this entry's roadmap was built from: the run's pin. |

**First roadmap.** `version: 1` with one entry. While a draft of this run that the runner returned is repaired, the version stays 1.

**Revision.** The runner records the baseline when it starts your attempt (`attempt.roadmapBefore` in `inspect`: version, hash, IDs, statuses). A roadmap that differs from the baseline is the next revision: `version` is the baseline's plus exactly one, every earlier history entry stays, and you add yours. The frontmatter `prd_revision` is the pin, so a revision after a PRD change links the new PRD.

**No revision.** When the existing roadmap already contains the slice this change delivers and the PRD link is current, write nothing: the file is byte-for-byte unchanged, its version stays, and the handoff only carries the selection. A roadmap that links an older PRD revision than the pin is not current: revise it (one history entry, the new link).

Bumping `version` without the entry, removing an old entry, repeating a version, or changing the version of an unchanged roadmap is a gate failure (`roadmap-invalid`), and the run stays in sequencing.
