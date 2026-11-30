# `requirements/ticket.md` and split tickets

The requirements artifact follows Shared Contracts §4 and the runner template `harness/templates/ticket.md`. The runner reads it with `parseTicket` and validates it with `validateTicket` (D4) at `cp gate <id> ticket`, and again in the §7.1 handoff gate at `cp approve <id> requirements`. `scripts/cp-ticket.mjs check` runs that same validator plus the skill's own checks below.

## Frontmatter

Write the values as YAML scalars the runner's subset parser reads: JSON-quoted strings, `null`, `[]`, and flow maps. No block scalars and no anchors.

| Field | Value | Rule |
| --- | --- | --- |
| `change_id` | The run's ID | Must equal `run.json` `changeId` |
| `source_ref` | `run.json` `source.ref`, verbatim | Checked by the skill |
| `source_revision` | `sha256` of `discovery/source.md` when it exists (a captured tracker ticket, or the verbatim copy of a spec outside `context/`); the spec's current hash for a spec under `context/`; otherwise `null` | Checked by the skill. A copy must still equal the spec |
| `prd_revision` | `run.json` `pins.prd` (`inspect` prints it as `prd.pinned`) | Must equal the pin (D4). Never the hash of an edited PRD |
| `roadmap_revision` | `null` for a standalone change. After sequencing: the roadmap hash the run pinned at D3 (`inspect` prints it as `roadmap.ticketFrontmatter.roadmap_revision`) | Must equal the current roadmap hash and the selected revision, and then `milestone` and `slice` are required. A run that selected a slice must pin it |
| `milestone`, `slice` | `null`, unless the change comes from a roadmap slice (`M-<n>`, `M-<n>/S-<m>`) | They must resolve in the pinned roadmap revision and equal the selected slice. A split from this skill is **not** a roadmap slice |
| `adrs` | Paths of ADRs this ticket relies on: `context/…` from the repo root, or relative to the change folder (`discovery/adr/…`) | Each must be a file under `context/`. Copy an ADR that lives elsewhere into `discovery/adr/` first |
| `design_refs` | Approved mockups, prototypes, or screenshots that UI criteria refer to | Each must be a URL or a file under `context/`. Copy a file that lives elsewhere into `discovery/design/` first |
| `dependencies` | `- { ref: "…", kind: blocks, satisfied: false, evidence: null }` | See below |

### Dependencies

- `kind: blocks` means this ticket cannot be delivered until `ref` is done. `kind: relates` is informational.
- `ref` is a tracker key or URL (`LIN-100`), a split ticket of this change (`split/01-cancel-api`), or another harness change (`change:<id>`).
- `ref` may also be a roadmap slice (`M-1/S-1`). A ticket for a selected roadmap slice carries **every** `blocks` dependency of that slice from the pinned roadmap, with the same `ref` and `kind`; the runner refuses a ticket that omits one. For a dependency that resolves in the pinned roadmap, **only the roadmap's status counts**: `done` is met, anything else is unmet, and the ticket's `satisfied` and `evidence` are ignored (the runner and `check` both say so). The only override is a human act recorded in the approval: `cp approve <id> requirements --override-dependency <ref> --note "<why>"`. A dependency the pinned roadmap gives `done` is written `satisfied: true` with evidence `roadmap <hash12>: <ref> is done`. A dependency that is not done blocks the handoff (`dependency-unmet`).
- `satisfied: true` needs `evidence` that you verified yourself and can cite: a commit or merge on the base branch (`git merge-base --is-ancestor <sha> <base>` succeeded), a merged PR number seen in the log, or the tracker status field as captured in `discovery/source.md`. A claim in ticket prose or a comment is not evidence.
- When you can't verify it, write `satisfied: false, evidence: null`. The handoff gate then **waits** (`dependency-unmet`) until a human records the evidence and approves the new revision. That's the intended block, not a failure of this skill.

## Sections

Every section below is required, in this order. `## Open Questions` may say "None". Extra sections are allowed and ignored by the runner. Use `## Notes` for decisions already agreed that the planner needs.

```markdown
# <Ticket title>

## Outcome
<The observable result for users or the business, from the user's perspective. 1–3 sentences.
 to-spec "Problem Statement" + "Solution", condensed.>

## Scope
- As a <actor>, I want <capability>, so that <benefit>.      ← to-spec user stories, one bullet each
- …

## Exclusions
- <What is explicitly out, including tempting adjacent work.>  ← to-spec "Out of Scope"

## Acceptance Criteria
- **AC-1** <Verifiable criterion: one observable behavior with a binary pass/fail.>
- **AC-2** (UI) <Screen or route, the state, and what the user sees. Cite a design_ref if one applies.>
> Withdrawn: AC-3 — <why it was dropped>

## Open Questions
- Q-2 (blocking, owner approver): <text> — see discovery/questions.json
- Q-4 (non-blocking, for cp-plan): <technical question>
- None.

## Notes
<Optional. Agreed product decisions, prior art, links. No file paths or code snippets: they go stale (to-spec rule).>
```

### Acceptance criteria rules

- One line per criterion, starting `- **AC-<n>**`. The runner's `AC_LINE` pattern reads only that form inside `## Acceptance Criteria`.
- **IDs are never renumbered and never reused.** On a revision, keep every existing ID with its meaning. Add new criteria above the highest ID ever used. To drop one, delete its line and add `> Withdrawn: AC-<n> — <reason>` in the same section. `check` enforces this against every frozen `handoff*/requirements.md`. For an unfrozen draft from an earlier attempt, keep its IDs the same way.
- Each criterion is verifiable by an automated test, a browser check (`ui-qa`), or a named manual check. Avoid "works well", "fast", and "user-friendly" without a threshold.
- Mark criteria that a person verifies in a browser with `(UI)`. `cp-plan` maps them to `ui-qa`, and `cp-qa` checks them against `design_refs`.
- Describe behavior, not implementation. Modules, file paths, and test seams belong to `cp-plan`.

## Split tickets

When the source is too large for one run, the skill writes one file per slice and selects one of them for this run. The files follow the `to-tickets` local-ticket template, numbered from `01` in dependency order, blockers first:

```text
context/changes/<id>/requirements/split/<NN>-<slug>.md
```

```markdown
# <NN>: <Slice title>

**What to build:** <the end-to-end behavior this slice makes work, from the user's perspective>

**Blocked by:** <split/NN-slug, …> or "None (can start immediately)"

**Status:** proposed

- [ ] <criterion>
- [ ] <criterion>
```

- Each slice is a vertical tracer bullet: a narrow but complete path through every layer, demoable on its own, and small enough for one run, which is one plan and one PR. A wide mechanical refactor follows `to-tickets` expand → migrate batches → contract instead.
- `Status: proposed` replaces `ready-for-agent`. Nothing is published to a tracker.
- The selected slice becomes `requirements/ticket.md`. Its blockers become `blocks` dependencies with `ref: "split/<NN>-<slug>"`. Slices it unblocks are listed as `relates`. The other slices are candidates for later changes, started with `cp-new <new-id> spec:context/changes/<id>/requirements/split/<NN>-<slug>.md`.
- Choosing the slice is a product decision, so the skill asks it as a blocking ledger question (SKILL.md §5).
