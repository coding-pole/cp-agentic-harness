# Friction reduction plan (harness 0.4.0)

## Part B — Legacy checkpoints survive upgrades

**Status:** shipped in 0.3.1 (`a350229`), which recovers the hashes from the event log and saved plans and records them under `recovered`; see `CHANGELOG.md`. The design below is kept for reference.

**Problem.** 0.3.0 added `requirementsHash` and `phaseHash` to checkpoint records (`steps.mjs` checkpoint writer) and `carryCheckpoints` requires both. Runs checkpointed under 0.2.x had neither, so an amendment approved after the upgrade skipped every finished phase (`CHECKPOINT_CARRY_SKIPPED: "P1 has no recorded requirements hash"`) and sent the run back to P1. A `cp-tdd` phase cannot re-run honestly once its code exists, so the run is stuck.

**Fix.**
1. `carryCheckpoints`: when a checkpoint lacks `requirementsHash` or `phaseHash`, derive them from the plan it was made under, when those bytes are on disk with a hash equal to `cp.planHash` (for an amendment: `amendments/A<n>.base-plan.md`). The requirements hash is that plan's frontmatter `requirements_sha256` (the plan gate guarantees it matched the snapshot); the phase hash is `phaseRevisionHash(baseText, id)`. The carry entry records `derived: "legacy-checkpoint"`. A genuine requirements or phase change is still skipped.
2. `cp resume`: when an applied amendment skipped phases only for missing hashes and the current step is one of them, re-run the carry (event `CHECKPOINT_CARRIED` with `reconciled: true`) and route to the next unfinished step (the R step).
3. `install.mjs`: on upgrade, list in-flight runs whose checkpoints lack the new fields.
4. Tests: legacy upgrade path ends at the R step; a real requirements change still skips.

## Part A — No approver names (decision D-11)

**Status:** shipped in 0.4.0, including `cp disable`/`cp enable`.

The approver name was free text no gate read (D-2). Git history covers traceability. Removed from every human decision: `cp approve --approver`, `cp decide --by`, `cp answer --by`, `cp qa --manual --by`, `cp revise --by`, `cp retire --by`. The old flags are accepted and ignored. Schemas no longer require `approver`, `by`, `answeredBy`; old records still validate.

Kept: the human/agent distinction. `cp revise --agent` marks an agent-initiated revision (replacing `--by agent`); without it the action is a human's. `--drop` and clearing `budget-exhausted` stay human-only (D-3). `source` and `relay` stay on approval records. The `owner: approver` blocker label is a role and stays.

## Part C — Release

Bump to 0.4.0, reinstall into consuming repositories, `cp resume <id>` on in-flight runs.
