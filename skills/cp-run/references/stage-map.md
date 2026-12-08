# cp-run stage map (cp-workflow@1)

`cp advance <id>` does the work this table describes: it runs every runner-owned step (gates, checkpoint, verify, publish, CI, QA environment, ready) and returns the one action the run waits on (SKILL.md §4). Use this table to understand what a stage and a blocker mean, and what the commands in the Action column stand for. A pending decision always comes first (SKILL.md §5). The first push is the `publish` decision.

When the table and the action disagree, follow the action. It knows about routes this table summarizes (product gaps, PRD changes, re-shaping).

| Stage | Status / blocker | Action | Continue on your own? |
| --- | --- | --- | --- |
| `new` | — | `cp gate <id> baseline` | yes |
| `baseline` | active | Screen a ticket or spec for a light candidate (SKILL.md §4). When eligible, run `cp light <id>` with the kind and reason. Otherwise run `cp gate <id> baseline`. | yes |
| `baseline` | waiting `prd-missing` | idea source: `cp start <id> shape` → `cp-shape`, then `cp start <id> prd` → `cp-prd`; ticket or spec source: `cp start <id> prd` → `cp-prd` (brownfield). Gate each. | yes: writing the PRD draft serves the request, and its approval is a decision |
| `baseline` | waiting `prd-not-approved` | decision: approve the PRD | ask |
| `shaping` | active | `next` names `cp start <id> shape` or `cp start <id> ticket` → that skill → gate | yes |
| `shaping` | waiting `question-open` | decision: answer | ask |
| `sequencing` | active | `cp start <id> roadmap` → `cp-roadmap` → gate | yes |
| `requirements` | active | `next`: `cp start <id> ticket` (or `cp start <id> prd` when a PRD change is pending) → skill → gate | yes |
| `requirements` | blocked `prd-change-required` | `cp start <id> prd` → `cp-prd` → gate, then `cp start <id> ticket` | yes |
| `requirements-approval` | waiting `approval-pending` | decision: approve the requirements | ask |
| `requirements-approval` | waiting `dependency-unmet` | operator: the blocking dependency must be done first | stop |
| `requirements-approval` | `retire-required` | operator: `cp retire` after a return to discovery | stop |
| `entry` | active | `cp gate <id> entry` | yes |
| `entry` | blocked `onboarding-required` | offer `cp start <id> onboard` → `cp-onboard` (greenfield: `tech-stack-selector`, then `bootstrapper`, then `onboard`), as `next` names them; after the gate, `cp gate <id> entry` | ask first: it writes the repository profile |
| `entry` | blocked, other | operator action named in `clearedBy` | stop |
| `planning` | active | `cp start <id> plan` → `cp-plan` → gate | yes |
| `planning` | active, `run.amendment` set (feedback items were deferred; D-10) | `cp start <id> plan --amend` → `cp-plan` in amend mode → `cp gate <id> plan`. The runner refuses a plain `cp start <id> plan`. `amendment-refused` or `cp-plan` `needs-replan`: the full route, `cp start <id> plan` | yes |
| `planning` | waiting `research-proposed` | decision: approve or decline research | ask |
| `planning` | waiting `question-open` | decision: answer (for an amendment, the product question of a deferred item; then `cp start <id> plan --amend`) | ask |
| `research` | active | `cp start <id> research` → `cp-research` → gate | yes |
| `plan-review` | active | `cp start <id> plan-review` → `cp-plan-review` **in a fresh context** → gate (also a proposed amendment when the profile sets `amendments.review: fresh`) | yes |
| `plan-approval` | — | decision: approve the reviewed plan, or confirm the light route, requirements, scope and verification together; for an amendment (`run.amendment`), approve the old → new rules, changed ACs and plan diff (`cp approve <id> amendment`) | ask |
| `implementing` | active | `next`: `cp start <id> implement P<N>` or `cp start <id> tdd P<N>` (repairs: `cp start <id> implement` for `R<n>`) → `cp-implement` / `cp-tdd` → `cp gate <id> implement|tdd`; repeat for each step | yes |
| `implementing` | waiting `scope-extension-required` | decision: extend the scope; after an approval, `cp checkpoint <id>` | ask |
| `implementing` | waiting `question-open` | decision: answer; then `cp resume <id> --clear` and the same step again (resume mode) | ask |
| `implementing` | blocked `budget-exhausted` | decision: budget override | ask |
| `verifying` | active | `cp verify <id>`; a failure returns to `implementing` with a repair step | yes |
| `publishing` | active, no PR yet (`run.pr.number` null) | ask once, then `cp publish <id>` (pushes `cp/<id>`, opens the draft PR) | ask first |
| `publishing` | active, PR exists | `cp publish <id>` | yes |
| `publishing` | waiting `external-unavailable` | `cp publish <id>` once more; if it waits again, report the error and stop | yes, once |
| `pr-checks` | active or waiting `ci-pending` | 1. `cp ci <id>` (poll about every 60 s, at most ~15 min). 2. `cp start <id> impl-review` → `cp-impl-review` **in a fresh context** → `cp gate <id> impl-review`. 3. Only with `ui-qa` ACs: `cp qa-env <id> up` → `cp start <id> qa` → `cp-qa` **in a fresh context** → `cp gate <id> qa` → `cp qa-env <id> down`. 4. Manual ACs: decisions. 5. `cp ready <id>` | yes; manual QA asks |
| `pr-checks` | any | Any extra review (`/code-review`, a human reviewer) runs here, before `cp ready`. Route its findings through `cp revise` (SKILL.md §8): same PR, same run. | yes; the user confirms the item list |
| `pr-checks` | waiting `ci-not-passing` | operator: a required check was skipped or cancelled; re-run CI | stop |
| `pr-checks` | waiting `qa-env-unavailable`, `qa-env-busy`, `browser-unavailable` | operator: fix the QA environment or the browser tool | stop |
| `pr-checks` | waiting `qa-incomplete` | `cp qa-env <id> up`, then cp-qa again in a fresh context | yes, once |
| `pr-checks` | waiting `evidence-missing` | read the listed gaps; run the missing step from items 1–4 above, then `cp ready <id>` | yes |
| `pr-checks` | waiting `ci-pending-final` | `cp ready <id>` (poll as for CI) | yes |
| `pr-checks` | blocked `budget-exhausted` | decision: budget override | ask |
| `ready-for-human-approval` | — | give the PR link; after the user merged it, `cp close <id>`. Feedback instead of a merge (the user decides when to hand it over): `cp revise <id> …` (SKILL.md §8) turns the PR back into a draft and opens a feedback repair | stop; close only when the user says it is merged |
| `closed` | — | nothing to do | stop |
| any | blocked (other) | report `blocker.code`, `detail` and `clearedBy` | stop |
| any | waiting, no decision pending | report the blocker and its owner | stop |

Gate commands use the step name as `cp start` took it: `cp gate <id> shape|prd|roadmap|ticket|plan|research|plan-review|onboard|tech-stack-selector|bootstrapper|implement|tdd|impl-review|qa`.

A repair (`R<n>`) comes from a failed `cp verify`, failed CI, a blocking review finding, a QA fail or `cp revise` (late feedback, mode `fix-feedback`, no budget). `cp status` shows it in `run.repair` (`step`, `mode`, `reason`), and the runner's `next` names it.
