# PRD `version` and `history`

Every cp-prd write adds the entry for its version to the frontmatter `history` list. The gate (`validatePrdText`) checks all of the following, and `check` reports them before you write the handoff.

```yaml
history:
  - { version: 1, date: "2026-11-20", change: "order-desk", summary: "Initial PRD", adrs: [] }
  - { version: 2, date: "2026-11-27", change: "order-cancel", summary: "Customers may cancel unpaid orders", adrs: ["context/changes/order-cancel/discovery/adr/ADR-3-cancel-window.md"] }
```

| Field | Rule |
| --- | --- |
| `version` | Integer. Strictly increasing down the list. The last entry's version equals the frontmatter `version`. |
| `date` | `YYYY-MM-DD`, today. |
| `change` | The change ID of this run. |
| `summary` | One line, at most 300 characters, in your own words: what this revision changes. Never a pasted ledger answer. |
| `adrs` | Repo-relative paths `context/changes/<id>/discovery/adr/ADR-<n>-<slug>.md` of the ADR drafts this revision links, or `[]`. Each file must exist. |

**Baseline PRD (greenfield or brownfield).** `version: 1` and one entry for version 1 when no PRD exists. While a draft that this run's cp-prd wrote is not approved (a rejection, a second attempt), its version stays and its entry is rewritten, not appended. A baseline write over an existing PRD that this run did not write (a hand draft, or one approved in another change) is a revision of it: the version is `attempt.prdBefore.version + 1` (`prdBefore.bump: true`), old history entries stay.

**Change revision.** `version` is the pinned PRD's version plus exactly one. The runner records that version when it starts your attempt (`attempt.prdBefore` in `inspect`), so the check cannot be satisfied by editing the number alone. Every history entry that existed stays; you only add yours. A PRD with no `history` yet (written by hand before the harness) gets the entry for the new version only.

Bumping `version` without the matching entry, removing an old entry, repeating a version or listing an ADR that does not exist is a gate failure (`prd-invalid`), and the run stays where it was.
