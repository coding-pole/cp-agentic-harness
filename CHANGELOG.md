# Changelog

Release policy and upgrade steps: [docs/versioning.md](docs/versioning.md).

## 0.5.0 — 2026-12-08

Compatible feature. Existing runs resume unchanged; `runnerHash` excludes `ui/`. Reinstall with `setup.mjs --force` (runner and skills together).

### Added

- **`cp ui`** serves the read-only Harness UI (`--port <n>`, default 4317 with a free-port fallback; `--open`). It works from the primary checkout or a linked worktree, which it selects in the Git view.
- **Auto-refresh.** The page updates itself every 2 s, with a Live indicator and a Pause toggle. `GET /api/version` returns a stat-only fingerprint of the displayed data.
- **`cp ui --sample`** serves the temporary Order Desk sample project and removes it on exit.

### Changed

- The UI moved from `workspace/` to `harness/ui/` and installs into `.cp/harness/ui/`.
- `VERSION.json` records `uiHash`, so a UI-only change reinstalls without `--force`.
- The Git page's Refresh button is replaced by the Live indicator.
- User-facing naming is "Harness UI" instead of "workspace".

### Removed

- `npm run workspace` and `npm run test:workspace`, and the README's inline demo recipe. `test:ui` is now part of `npm test`.

## 0.4.0 — 2026-12-07

Compatible change (decision D-11). Existing runs resume unchanged. Reinstall with `setup.mjs --force` (runner and skills together).

### Changed

- **Decisions record no name.** `cp approve`, `cp decide`, `cp answer`, `cp qa --manual`, `cp revise`, `cp retire` and `cp disable`/`cp enable` no longer take `--approver` or `--by`. Approval records, ledger answers, manual QA entries, feedback records, the kill switch and their events no longer carry `approver`, `by` or `answeredBy`. Git history is the trace. Approvals keep `source` (`cp approve` or `cp decide`) and `relay`.
- **The human/agent distinction stays.** `cp revise --agent` marks an agent-initiated revision (`initiatedBy: agent`). `--drop` and clearing `budget-exhausted` stay human-only (D-3).
- Skills no longer ask for the user's name before relaying a decision.

### Compatibility

- The old flags are accepted and ignored. A legacy `cp revise --by agent` means `--agent`.
- The name fields are optional in the schemas, so records written by 0.3.x and earlier still validate and still satisfy every gate.

## 0.3.1 — 2026-12-07

Compatible fix. Existing runs resume unchanged. Reinstall with `setup.mjs --force` (runner and skills together).

### Fixed

- **Checkpoints from before 0.3.0 now carry forward after a plan revision.** Checkpoints made by 0.1.x or 0.2.x record only `planHash`. In 0.3.0 the carry skipped every such checkpoint ("has no recorded requirements hash: re-implement"), so the first replan or amendment after the upgrade restarted the run at P1. An amendment's R step never opened. The runner now recovers the missing hashes from evidence:
  - `requirementsHash`: the last `FROZEN` snapshot before the checkpoint's commit event, with no snapshot invalidation in between. It must agree with the `requirements_sha256` of the plan the checkpoint was made under.
  - `phaseHash`: the plan bytes at the checkpoint's `planHash`, found in `amendments/A<n>.base-plan.md`, in the `plan.md` committed with the checkpoint, or in `plan-history/*.md`. A source counts only when its revision hash matches.

  The recovered hashes are written back onto `evidence/checkpoints/P<n>.json` under a new optional `recovered` field that names the sources, so recovery runs once. `CHECKPOINT_CARRIED` carries `recovered` too. A checkpoint with no such evidence, or made under other requirements, is still re-implemented.
- **`cp status`, `cp resume` and `cp decision` no longer name a command that `cp start` refuses.** At stage `implementing`, the next command was always `cp start <id> implement`, which is refused (`wrong-skill`) on a `Skill: tdd` phase. It now names the phase's declared skill and the step (`cp start <id> tdd P3`), or `cp start <id> implement R<n>` for an open repair.

### Recovering a run that 0.3.0 left at P1

If a run applied an amendment under 0.3.0 over older checkpoints, it sits at `implementing`, `currentStep: P1`, with `amendment.status: repair-pending`. `cp status` now names `cp resume <id>`. That command re-runs the fixed carry against the recorded amendment approval, records `RECONCILED { what: "legacy checkpoint carry" }`, and moves the run to the first phase whose text really changed, or to the amendment's R step. It is idempotent, and you never edit `run.json` by hand.

## 0.3.0 — 2026-12-06

`cp revise`, in-place plan amendments, checkpoint carry-forward and streak budgets. See the commit message of `34c94d0`.
