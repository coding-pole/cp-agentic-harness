# `change.md` in the harness

`context/changes/<change-id>/change.md` records the change’s identity and operator notes. Machine state lives in `run.json` (Shared Contracts §3, D-6). `change.md` never drives a transition.

## Shape

```markdown
---
change_id: <kebab-case-id>     # must equal the folder name; cp new rejects a mismatch
title: "<title>"               # JSON-quoted string; cp new --title mirrors it into run.json
status: new                    # runner-owned after cp new
created: YYYY-MM-DD
updated: YYYY-MM-DD            # runner-owned after cp new
archived_at: null              # reserved compatibility field
---

## Notes

Source: <kind> <ref>

<operator intent, verbatim>
```

## Who writes what

| Field | Written by | When |
| --- | --- | --- |
| `change_id`, `title`, `created`, `archived_at`, `## Notes` | `cp-new` | Once, before `cp new`, and only when neither `change.md` nor `run.json` exists |
| `status`, `updated` | The runner (`RunCtx.save`) | On every state save. `status` mirrors `run.json` `stage`, or `blocked` |
| `## Notes` later | The operator, by hand | Any time. Notes are free text and are never read by a guard |

If the operator runs `cp new` without `cp-new`, the runner writes `change.md` itself, with `title` set to `--title` or the source ref and Notes set to `Source: <kind> <ref>`.

## Status vocabulary

The status values are the runner's stages (`baseline`, `shaping`, …, `ready-for-human-approval`, `closed`), plus `blocked`. `new` appears only between `cp-new` and `cp new`. `harness/README.md` decision 19.

The runner resolves an existing ID when the source and repository agree. See the [run layout](../../../docs/contracts.md#3--run-layout-and-canonical-state) for the canonical state and evidence paths.
