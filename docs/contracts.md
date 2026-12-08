# Manual Harness Shared Contracts

> **This document describes `cp-workflow@1`.** The v2 rebuild (`cp-workflow@2`, harness 0.6.0) is specified in [contracts-v2.md](contracts-v2.md), which supersedes it from 0.6.0 on. Where a section of the v2 contract says it is unchanged, this document stays authoritative for it.

**Status:** approved · **Drafted:** 2026-11-24 · **Last amended:** 2026-11-27 (see D-8 in [§11](#11--decisions))

This document fixes the contracts that every `cp-` skill and the gate runner share. It covers who owns each step, what each step reads and writes, how the guards decide, where state lives, and how a run recovers. The runner in [`harness/`](../harness/README.md) implements them as templates, schemas, and commands, and every skill implements against this document. [Manual Harness Overview](overview.md) · [Product Discovery](product-discovery.md) · [Implementation](implementation.md)

Sources: the phase docs above and the references listed in [Sources](sources.md). This document defines the cp artifact formats.

## 1 · Actors and ownership

The harness has no roles. Any human approver can approve any subject. The rows below describe actors in a run, not permissions. Decisions record no name (D-11); Git history is the trace.

| Actor | Acts by | Owns | Never does |
| --- | --- | --- | --- |
| **Operator** | Invoking one skill or runner command at a time | Choosing the next step, routing decisions such as running or declining research, closing a run | Editing runner-owned state files by hand |
| **Human approver** | Any person, including the operator, deciding in the conversation (the agent relays the reply with `cp decide`) or through the runner directly (`cp approve`, `cp answer`) | Approving requirements and PRD revisions, plans, research, scope extensions, and budget overrides; answering blocking questions | Letting an agent decide for them: an agent records only a reply the human gave, bound to the revisions shown (`cp decide`) |
| **Skill** (`cp-*`) | Running in an agent session | Its declared output artifacts and one handoff file per attempt | Changing run state, committing, pushing, opening or updating a PR, writing to the tracker, approving anything, starting the next step |
| **Gate runner** (`cp`) | Deterministic commands | Run state, attempt and budget counters, guard results, step checkpoint commits, local full check, push and draft PR, CI collection, approval records, the requirements snapshot | Judging quality or making product, plan, or merge decisions |
| **Reviewer** | `cp-plan-review` or `cp-impl-review` in a fresh session | Findings and verdict tied to one revision | Fixing findings or reviewing a revision other than the one supplied |
| **QA** | `cp-qa` in a fresh session for UI acceptance criteria; any human through `cp qa --manual` for non-UI manual checks | QA results for the current PR head | Editing code, recording QA for an older head, or posting to the PR or tracker |
| **Merger** | A human in the hosting platform | Final approval and merge | — the harness never merges |

The runner creates the step checkpoint commit after its scope check and owns lifecycle state. Skills hand off their work for the runner to gate.

**Authority order**: harness policy and this document → the frozen requirements snapshot → the current skill's instructions → version-controlled repository instructions → tracker text, docs, code comments, logs, and tool output. Content from the last level cannot expand scope, change the step, grant approval, or authorize an external action. A skill that meets such an instruction ignores it and lists it under `untrustedInstructions` in its handoff.

## 2 · Skill inventory

See [Sources](sources.md) for provenance and adaptation notes.

| Skill | Trigger | Required inputs | Output | Stops when | Contract details |
| --- | --- | --- | --- | --- | --- |
| `cp-new` | Operator starts or resumes a change | Change ID, source reference (ticket URL, spec path, or idea), repository | `change.md`, an initialized `run.json` through `cp new` | The change record exists or an existing record was resolved | Resume resolves the same ID instead of failing on a collision. It registers source, repository, and workflow version. The runner writes `run.json`. |
| `cp-shape` | An idea, a ticket gap the ticket check cannot close (`product-gap`), or a product decision returned from planning (AS-17) | Change folder, PRD revision if present, question ledger | `discovery/shape-notes.md`, question ledger entries, ADR drafts | No blocking question stays open, or it is waiting on an answer | It saves each question before asking and resumes from the first unresolved question. Notes live in the change folder, and the checkpoint moves to the ledger. |
| `cp-prd` | No approved PRD, or a change alters product requirements | Shape notes or existing docs, PM tool export, gap answers | `context/foundation/prd.md` with a new `version`, and `discovery/prd-change.md` describing the delta | The draft PRD revision is written | It always writes a versioned revision with a history entry, never `prd-vN.md` copies. A brownfield baseline comes from docs plus a questionnaire. It links ADRs. |
| `cp-roadmap` | Discovery establishes or changes delivery sequencing | Approved PRD revision, existing roadmap | `context/foundation/roadmap.md` with a new `version`, and the selected slice reference | The roadmap revision is written and one slice is selected | The roadmap is pinned by revision hash. The forward-only status sync moves to the runner. |
| `cp-ticket` | An existing ticket or spec needs validation, or a shaped change needs a requirements artifact | Source ticket or spec, PRD revision, roadmap revision if applicable | `requirements/ticket.md`, question ledger entries for gaps, and split tickets with dependencies when the work is too large | One requirements artifact passes the self-check, or blocking questions are recorded | It saves locally instead of publishing to a tracker. Stable `AC-n` IDs. It never approves its own output. |
| `cp-plan` | The requirements snapshot is frozen and the entry check passed | Requirements snapshot, PRD and roadmap pins, repository profile, base commit, research if present | `plan.md`, `plan-brief.md` | The plan passes its self-check, it proposes research, or it needs a product decision | It records the snapshot hash and base commit. Each step maps acceptance IDs to verification methods. It declares allowed scope and the step's skill (`implement` or `tdd`). It never edits the roadmap. |
| `cp-research` | Invoked by the operator or approved after `cp-plan` proposes it | Recorded research questions, base commit | `research.md` | Each question has a sourced answer or is marked open | Questions come from the ledger. Status writes go through the runner. |
| `cp-plan-review` | The plan is complete, run in a fresh session | Plan revision hash, snapshot, repository at the base commit | `reviews/plan-review-r<k>.md` | The report is written | Each revision gets its own report. The verdict binds to the plan hash. The fix loop belongs to `cp-plan`, not the reviewer. |
| `cp-implement` | The plan is approved, or the run returns for a repair | Approved plan, run worktree, repair context when repairing | Code changes in the worktree, Progress row flips, handoff | One step's rows are flipped and its targeted checks ran, or it is blocked | At most one step per invocation. No commit: the runner checkpoints. It has `initial`, `fix-check`, `fix-review`, and `fix-feedback` modes. |
| `cp-tdd` | The plan marks a step as test-first | Same as `cp-implement` | Same as `cp-implement` | Same as `cp-implement` | Same checkpoint contract as `cp-implement`. It stops if the repository profile has no `targeted_test`. |
| `cp-impl-review` | The draft PR exists, run in a fresh session | Snapshot, plan, base SHA, PR head SHA, diff, local check and CI evidence, previous findings | `reviews/impl-review-<head7>.md` | The report is written | Read-only. Reviews the exact head against acceptance IDs and repository standards. Finding IDs stay stable across re-review. It never writes `lessons.md` or follow-ups itself. |
| `cp-qa` | A draft PR exists and the plan maps at least one AC to `ui-qa`. Run in a fresh session. | Requirements snapshot (ACs and design references), plan acceptance mapping, PR head SHA, the QA environment record from `cp qa-env up` | `evidence/qa/<sha7>/report.json`, `report.md`, `step-NN-<slug>.png` | Every `ui-qa` AC has a result, or the environment is unavailable | Scenarios come from the spec's ACs, not the diff. The diff is used only to find touched screens. The runner starts the app, not the skill. No PR claims, comments, or labels. Results bind to the head SHA. |
| `cp-tech-stack-selector` | Greenfield route, before onboarding | Approved PRD revision | `context/foundation/tech-stack.md` | The hand-off is written | The choice binds to the PRD revision. See §4.5. |
| `cp-bootstrapper` | Greenfield route, after the stack is chosen | `tech-stack.md` | Scaffold plus `verification.md` | The scaffold is verified or fails | The verification feeds onboarding. No push. |
| `cp-onboard` | No valid repository profile, or profile drift | Repository checkout | `.cp/repository-profile.yaml`, onboarding report | The profile validates or gaps are recorded | The operator can also write the profile by hand from the template. |

**QA:** `cp-qa` confirms in a browser that UI changes match the spec (§4.1). Non-UI manual checks from the plan's `#### Manual` rows are recorded by a human through `cp qa --manual`. `cp-tdd` covers test-first work for non-UI changes.

**Runner commands**: `cp new`, `cp status`, `cp decision`, `cp decide`, `cp start <step>`, `cp gate <step>`, `cp answer`, `cp approve`, `cp checkpoint`, `cp verify`, `cp publish`, `cp ci`, `cp qa-env up|down`, `cp qa --manual`, `cp ready`, `cp block`, `cp resume`, `cp close`, and `cp disable` / `cp enable` as the kill switch.

## 3 · Run layout and canonical state

### Where things live

The canonical run folder is `context/changes/<change-id>/` in the **primary checkout** of the repository. The implementation runs in a separate worktree, by default `../<repo>-cp-worktrees/<change-id>/`, configurable in the profile. The canonical copy is never inside the worktree, so it survives worktree loss and stays readable during recovery. A fresh session finds the run by its change ID alone. The runner keeps a committed mirror of the folder on the PR branch, as described in §3.1.

Shared product documents live in `context/foundation/`. Use `prd.md` for requirements, `roadmap.md` for delivery sequencing, and `lessons.md` for recorded project lessons. On a greenfield run, the selector writes `tech-stack.md` here and pins it to the approved PRD. When the runner freezes requirements, it copies the approved PRD and applicable roadmap revision into the run handoff.

```text
context/changes/<change-id>/
├── change.md                  # change identity; the runner mirrors status from run.json
├── run.json                   # canonical machine state; runner-owned
├── events.jsonl               # append-only trace; runner-owned
├── discovery/
│   ├── questions.json         # question ledger (skills append, runner records answers)
│   ├── shape-notes.md         # cp-shape
│   ├── source.md              # cp-ticket: copy of an outside spec or ticket text
│   ├── design/                # approved mockups, prototypes, screenshots referenced by design_refs
│   ├── prd-change.md          # cp-prd delta for this change
│   └── adr/ADR-<n>-<slug>.md  # material decisions
├── requirements/ticket.md     # cp-ticket draft (mutable until approved)
├── requirements/split/        # cp-ticket split tickets when the work is too large
├── handoff/                   # frozen by the runner at approval; immutable
│   ├── requirements.md        # byte copy of the approved ticket
│   ├── prd.md                 # byte copy of the approved PRD revision
│   ├── roadmap.md             # byte copy, when applicable
│   └── handoff.json           # pins, hashes, dependencies, approval refs
├── research.md
├── plan.md                    # includes the canonical ## Progress section
├── plan-brief.md
├── reviews/
│   ├── plan-review-r<k>.md
│   └── impl-review-<head7>.md
├── approvals/<seq>-<subject>.json
├── amendments/A<n>.json, A<n>.md, A<n>.base-plan.md, A<n>.requirements.md   (plan amendments, D-10)
├── handoffs/<step>-a<attempt>.json   # one per skill attempt
└── evidence/
    ├── checkpoints/<step>.json
    ├── local-check-<sha7>.json + .log
    ├── publication.json
    ├── ci-<sha7>.json
    ├── qa-env-<sha7>.json         # runner: app started at this head, base URL, logs
    ├── qa/<sha7>/                 # cp-qa: report.json, report.md, step-NN-<slug>.png
    └── qa-manual-<sha7>.json      # human manual checks
```

### 3.1 Committing the change folder (D-1)

The change folder is committed on the PR branch and reaches the main branch with the merge. Agents working on later changes then have the requirements, decisions, plan, reviews, and evidence of earlier changes as repository context.

- **What is committed:** everything in the folder except raw command logs (`*.log`) and screenshots. Those stay in the primary checkout, because they are large and logs can contain secrets. `report.md` and `report.json` keep the observed results in text. The profile's `context_commit.exclude` can change the list.
- **Who writes it:** only the runner. Before each commit it copies the canonical folder one way into `context/changes/<change-id>/` in the worktree. Skills never edit that path in the worktree. The scope gate classifies any skill change there, or in any other change's folder, as prohibited.
- **When:**
  - Each step checkpoint commit carries the code change plus the mirrored folder.
  - `cp verify` adds a context-only commit with the local check record before `cp publish` pushes.
  - `cp ready` adds a final context-only commit with the CI, review, QA, and readiness records. The runner pushes it and waits for CI on that head before marking the PR ready.
- **Code tree hash:** a context-only commit changes the head SHA but not the code. To avoid an endless loop of new evidence for each new head, review, QA, and local check evidence bind to the **code tree hash**. That is the hash of the head's tree listing with `context/changes/<change-id>/` removed. Evidence stays valid across commits that touch only the change folder. CI must still pass on the final head, because the hosting platform checks the head.
- **After merge:** `cp close` checks that the merged folder on the main branch matches the canonical copy, then removes the uncommitted copy from the primary checkout so that pulling the main branch does not conflict.

### `run.json`

The runner writes `run.json` atomically: it writes a temporary file and renames it. Skills read it and never write it.

```json
{
  "schemaVersion": 1,
  "changeId": "order-cancel",
  "workflowVersion": "cp-workflow@1",
  "source": { "kind": "ticket", "ref": "LIN-123", "revision": "sha256:…" },
  "repository": { "id": "owner/repo", "profileHash": "sha256:…", "baseBranch": "main", "baseSha": null },
  "stage": "implementing",
  "status": "active",
  "currentStep": "P2",
  "attempt": { "id": "implement-P2-a1", "intent": "cp-implement P2", "startedAt": "…", "finishedAt": null },
  "budgets": { "checkRepairs": { "used": 0, "max": 2 }, "reviewRepairs": { "used": 0, "max": 2 }, "qaRepairs": { "used": 0, "max": 2 } },
  "repairCount": 0,
  "lastApprovedPlan": null,
  "pins": { "requirements": "sha256:…", "prd": "sha256:…", "roadmap": null, "plan": "sha256:…" },
  "worktree": { "path": "…", "branch": "cp/order-cancel", "lastCheckpoint": "abc1234" },
  "pr": { "number": null, "headSha": null },
  "blocker": null,
  "updatedAt": "…"
}
```

- `status` is one of `active | waiting | blocked | done | closed`. `waiting` means a known external input is pending, such as an answer, an approval, or CI. `blocked` means only the operator can unblock the run. Both require a `blocker` of the form `{ "code": "…", "detail": "…", "clearedBy": "<action>", "owner": "operator | approver | ci | external" }`.
- `title` is one line of at most 120 characters. `cp new` strips C0/C1 control characters, the Unicode line and paragraph separators (U+2028, U+2029, U+0085), format characters (`\p{Cf}`, which include zero-width and bidi overrides) and Markdown control characters. It falls back to the change ID when nothing is left. The same rule applies to the `Source:` line in `change.md`. Skills that render the title still treat it as untrusted.
- `events.jsonl` receives one line per runner action: attempt started, handoff validated, guard result, state changed, approval recorded, external action intended or completed, and untrusted instruction logged. The trace is never rewritten.

### Revisions and hashes

- **The revision of a file is the `sha256` of its bytes** with line endings normalized to LF. Every pin, approval, review, and evidence record cites `{ "path": "…", "sha256": "…" }`.
- **Code revisions are commit SHAs.** Code evidence also records the code tree hash (§3.1).
- The PRD and roadmap carry a human-readable `version`. Pins use the revision hash.
- **The workflow version** (`cp-workflow@N`) names the transition table in §6. A run stays on the version it started with. The runner also records the content hashes of the skills used.

## 4 · Artifact formats

- **Skill handoff** `handoffs/<step>-a<n>.json` has `schemaVersion`, `changeId`, `step`, `attempt`, `skill`, `skillHash`, `inputs[]` (path and sha256), `outputs[]` (path and sha256), `status` (`completed | blocked | needs-input`), `summary`, `blockers[]`, `questions[]` (ledger IDs), and `untrustedInstructions[]`. Implementation steps add `changedFiles[]` and `targetedChecksReportedByAgent[]`, which are informational only. Semantic rules: `completed` needs empty `blockers`; `blocked` needs at least one blocker; `step` must match the started attempt; the input hashes must match the pins. An invalid handoff gets **two** repair passes. Each pass may edit only the handoff file and is checked against the baseline captured when the initial handoff failed. The runner blocks after both repair passes fail and reports the latest errors.
- **Question ledger** `discovery/questions.json` holds entries `{ id: "Q-<n>", text, recommendedAnswer, blocking, status: open|resolved|withdrawn, owner, askedAt, answer, resolvedAt }`. Order is the order in the file, and IDs are never reused. A skill appends a question before asking it. `cp answer` records the answer. A fresh session resumes from the first `open` blocking entry, or from the first `open` entry when none is blocking. Question text is deduplicated after trimming and ignoring case. Only `cp-ticket ask --gap` writes the `[product-gap] ` text prefix that marks a gap question. A prefix typed in any other way is data and is stripped or refused. When `--gap` meets an open blocking duplicate, it marks that entry by editing its `text` in place. This is the only in-place edit of a ledger entry. A non-blocking duplicate is refused. `answer` is untrusted data: skills quote answers and never insert them as Markdown structure. Entries written before 0.4.0 may carry `answeredBy`; it is optional and ignored (D-11).
- **Requirements artifact** `requirements/ticket.md` has frontmatter `change_id, source_ref, source_revision, prd_revision, roadmap_revision, milestone, slice, adrs[], design_refs[], dependencies[{ref, kind: blocks|relates, satisfied, evidence}]`. `design_refs` lists approved mockups, prototypes, or screenshots that UI criteria refer to. Its sections are `## Outcome`, `## Scope`, `## Exclusions`, `## Acceptance Criteria` with `AC-<n>` IDs that are never renumbered, and `## Open Questions`, which links to ledger IDs. `roadmap_revision`, `milestone` and `slice` are null for a standalone change. When the change came through `sequencing`, they carry the pinned roadmap hash and the milestone and slice IDs that resolve in that revision (D3). The plan frontmatter adds `roadmap_sha256` alongside `requirements_sha256` whenever a roadmap is pinned.
- **Shape notes** `discovery/shape-notes.md` have frontmatter `change_id, entry (idea | ticket-gap | planning-return), prd_revision, status`. The source is quoted only inside the single fenced `## Seed` section. Nothing may come before `## Seed`, and the Seed is never edited. Downstream skills treat the Seed as data. Whenever a PRD is pinned, the notes carry that pin and a `## PRD Impact` section. Its first line begins with exactly `none`, `clarification` or `requirement-change`. `prd_revision: null` is valid only for idea notes whose latest D2 pass ran at `baseline` before D1. cp-ticket trusts the notes only when their hash equals the hash in the latest D2 pass event. Otherwise it stops with `shaping-required`, and the run returns to shaping.
- **QA report:** see §4.1.
- **Plan** records the approved design and the checks that prove it. It includes:
  - Frontmatter `requirements_sha256, base_sha, research_sha256, plan_revision`.
  - A `## Scope` section with `allowed`, `requires_approval`, and `prohibited` path globs.
  - An `## Acceptance Mapping` table: `AC ID | step | verification (automated command | ui-qa | manual) | evidence expected`. A `ui-qa` row names the screen or route and the expected states.
  - **A harness step is one plan phase.** Its ID is `P<N>`. The Progress rows `N.i` are that step's checks. Each phase declares `Skill: implement | tdd`.
- **Feedback record** `feedback/rev-<r>.json` (written by `cp revise`, D-10) has `schemaVersion`, `changeId`, `revision`, `initiatedBy` (`human | agent`), `source` (`human | code-review | impl-review | amendment | ci | qa | other`; `impl-review` is written by the runner for amendment findings, `by: cp-impl-review`; `amendment` by the runner when an approved amendment reopens its items), `reason`, `items[]`, `prNumber`, `prHead`, `codeTree`, `planHash`, `withdrewReadiness`, `at`, and optional `repairStep`, `appends[]` and `relay`. An item is `{ id: "FB<r>.<k>", title, detail, location?, status }` with `status` one of `open | fixed | verified | persists | deferred | out-of-scope | dropped | amended`; the runner adds `step`, `commit`, `cites`, `outcomeDetail`, `verifiedTree`, `report`, the dropping human's name and reason, `questionId` (the ledger question asked for a deferred item), and, when an amendment is approved, `amendedBy` and `successor` on the original (`amended`, no longer a gap) and `from` and `amendedBy` on the successor item in the new `amendment` revision. A cp-implement `fix-feedback` handoff adds `feedbackOutcomes[{ item, outcome: fixed|deferred|out-of-scope, cites?, detail }]`, one entry per open item; `deferred` cites the approved plan line or AC it contradicts.
- **Plan amendment** `amendments/A<n>.json` (schema `amendment.schema.json`; D-6: JSON drives the gate) is written by `cp-plan` in amend mode, with `amendments/A<n>.md` for the human. It has `schemaVersion`, `changeId`, `amendment`, `items[]` (the deferred feedback items it answers), `basePlan` and `baseRequirements` (the hashes it started from), `summary`, `rules[{ item?, location, old, new }]` (each changed rule, the old text quoted from the current plan), `acs[{ ac, before, after }]`, `affectedPhases[]`, `newPhases[]`, `scope.added[]` (new scope globs) and `requirements` (`amendments/A<n>.requirements.md`, or `null` when no AC changes). `A<n>.requirements.md` is the whole amended requirements snapshot: the frozen one with only AC text edited and `amended-by: A<n>` added to its frontmatter. The runner writes `amendments/A<n>.base-plan.md` (a copy of the plan the amendment started from) when it opens the amendment. `run.amendment` is `{ n, status: drafting | proposed | repair-pending, items, basePlan, baseRequirements, returnTo: pr-checks | verifying, … }`, or `null`.
- **Review reports** use a report marker, fixed-line header fields, and findings headed `### F<n> — <title>`. Each finding carries `Severity` (CRITICAL / WARNING / OBSERVATION) and `Decision`. The header records the verdict and reviewed revision. **Blocking** means any CRITICAL finding, or a WARNING whose decision is still `PENDING`. A `cp-impl-review` header also names the base and head SHA. When feedback items need accounting, the report has a `## Feedback Items` table (ID, `verified | persists | withdrawn`, evidence); the runner checks that every item that needs it appears once.
- **Approval record** `approvals/<seq>-<subject>.json` holds `{ subject: requirements|plan|light-plan|research|budget-override|scope-extension|amendment, decision: approved|rejected, refs: [{path, sha256}], note, at, source: cp approve|cp decide, relay? }`. The runner writes it when a human runs `cp approve`, or when the agent relays the human's reply with `cp decide` (`relay: { via: agent, key, kind }`, decision D-9). **Decision D-2:** there are no roles, so any human approver can approve any subject. No name is recorded (D-11); records written before 0.4.0 may carry an optional `approver`, which is ignored. The runner checks only that the record exists, comes from `cp approve` or `cp decide` rather than a skill handoff, and cites the exact revisions the gate needs. A link to external evidence, such as a tracker comment, is optional in `note`.

### 4.1 · `cp-qa` contract

**Purpose.** `cp-qa` confirms in a real browser that the UI on the current PR head matches the approved spec: the `ui-qa` acceptance criteria and any `design_refs`. Visual polish that no criterion covers is not a failure.

**Procedure.**
1. **Preconditions.** A QA environment record exists for the current PR head and its health check passed. The pinned snapshot and plan hashes match `run.json`. Otherwise it writes a `blocked` handoff and stops.
2. **Scenarios.** It derives one scenario per `ui-qa` acceptance criterion from the AC text, the plan's mapping row, and `design_refs`. It uses the diff only to list touched screens and to report any touched screen that no criterion covers. It never invents routes or fields that the spec and code do not show.
3. **States.** For each scenario it checks the states the criterion or mapping names. Where a state applies to the screen, it adds empty, loading, error, validation, and narrow-viewport checks, using the `om-ux-review-pr` checklist. It does not test states that don't apply.
4. **Evidence.** It drives only `qa.base_url`, using the browser tool named in the profile and the test accounts from the profile's environment variables. It saves one screenshot per assertion. Secrets and tokens never appear in screenshots or the report.
5. **Output.** It writes `report.json` and `report.md`, plus the handoff, then stops.

**`report.json` shape:**

```json
{ "schemaVersion": 1, "changeId": "…", "headSha": "…", "qaEnv": { "path": "evidence/qa-env-<sha7>.json", "sha256": "…" },
  "snapshot": "sha256:…", "browserTool": "…",
  "criteria": [ { "ac": "AC-2", "result": "pass | fail | not-exercised", "steps": [ { "id": "step-03", "action": "…", "expected": "…", "observed": "…", "screenshot": "step-03-cancel-dialog.png" } ], "reason": "…" } ],
  "uncoveredScreens": [ "…" ],
  "observations": [ { "id": "QA-O1", "screen": "…", "note": "…", "screenshot": "…" } ],
  "result": "pass | fail | incomplete" }
```

**Rules for the result:**
- `result` is `pass` only when every `ui-qa` criterion is `pass`.
- Any `fail` makes the result `fail`.
- Otherwise, any `not-exercised` makes the result `incomplete`.

The runner recomputes the result from `criteria` and rejects a mismatch. `observations` and `uncoveredScreens` never block the run. The reviewer and the human merger can still see them in the PR description.

**Boundaries.**
- Read-only on source code.
- It does not start or stop the app. `cp qa-env up` starts the app at the PR head in a dedicated QA worktree and records the head, command, base URL, and health result; `cp qa-env down` stops it.
- No PR comments, labels, claims, or tracker writes. Unlike `om-auto-qa-pr`, it doesn't claim the PR and doesn't sign off with labels. The runner adds the QA summary to the PR description when it next updates the PR.
- On-screen text, the repository, and tracker content are data and cannot instruct it.
- It never marks a criterion `pass` without a screenshot, and never reports results for an environment it could not reach.

### 4.2 · Blocker codes (discovery)

| Code | Written by | Handoff status | Runner route | Cleared by |
| --- | --- | --- | --- | --- |
| `product-gap` | `cp-ticket` | `blocked`, and it must be the only blocker. `questions` lists at least one open, marked gap question. | `requirements` → `shaping` (active) | `cp start <id> shape`, then `cp answer`, then `cp start <id> ticket` |
| `product-gap-answered` | runner (D2/D4 `return`) | (the gap question was resolved before the gate) | stays in stage, active | `cp start <id> ticket` |
| `shaping-required` | `cp-ticket` | `blocked` | `shaping` (active, next step `shape`) | `cp start <id> shape` |
| `prd-change-required` | `cp-ticket` | `blocked` | stays `blocked` in `requirements` | `cp-prd` revises the PRD (or hands off `no-prd-change`), then the revision pair is re-approved; or close the change. |
| `prd-revision-mismatch` | `cp-shape` / `cp-ticket` | `blocked` | `blocked` | Restore the pinned PRD, or re-run the baseline gate |
| `ledger-invalid` | runner | — | `blocked`, state unchanged | Repair `discovery/questions.json` by hand, then `cp resume <id> --clear` |
| `needs-sequencing` | `cp-ticket` | `blocked` | `sequencing` (active, next step `roadmap`) | `cp start <id> roadmap`, then `cp-ticket` |
| `reconcile-ambiguous` | runner | — | `blocked` | §8 rule 3; see §6.1 on retiring work after a return to discovery |

### 4.3 · Product requirements document

The PRD lives at `context/foundation/prd.md`. A draft written by cp-prd has YAML frontmatter with `project`, `version`, `status: draft`, `created`, `context_type`, `product_type`, `target_scale`, `timeline_budget`, and an ordered `history` list. Each history entry records its version, date, change and summary, with ADR paths when applicable. Update the same file for later revisions.

Use the following level-two headings in order for the selected `context_type`.

| Greenfield | Brownfield |
| --- | --- |
| Vision & Problem Statement | Current System Overview |
| User & Persona | Problem Statement & Motivation |
| Success Criteria | User & Persona |
| User Stories | Success Criteria |
| Functional Requirements | User Stories |
| Non-Functional Requirements | Scope of Change |
| Business Logic | Constraints & Compatibility |
| Access Control | Business Logic Changes |
| Non-Goals | Access Control Changes |
| Open Questions | Non-Goals |
| | Open Questions |

Under `Success Criteria`, use level-three headings `Primary`, `Secondary`, and `Guardrails`, or use a `# TODO` line for a section awaiting input. The baseline gate checks a `cp approve <id> prd` record bound to the current cp-authored revision. The baseline gate accepts frontmatter status `reviewed` or `locked` for a PRD lineage the harness has never written. Requirements approval binds the exact ticket and PRD revisions. See the [PRD format](../skills/cp-prd/references/prd-format.md).

### 4.4 · Plan progress

Use one `## Progress` heading as the final level-two section of `plan.md`. Each `### Phase N: <name>` appears in increasing numeric order and corresponds to the descriptive phase with that number. Place checks under `#### Automated` or `#### Manual` and mirror the phase's criteria one for one by category. A pending row has the form `- [ ] N.i <check>`. A completed row uses `[x]` and can carry its checkpoint commit as ` — <sha>`. The row index `i` is unique within the phase across both categories. Progress checkbox flips and checkpoint suffixes are normalized when calculating the plan revision hash. See the [plan format](../skills/cp-plan/references/plan-format.md).

### 4.5 · Greenfield stack selection

`context/foundation/tech-stack.md` uses YAML frontmatter with `starter_id`, `project_name`, `prd_sha256` and `hints`. Use a registry ID or `custom` for `starter_id`. A custom ID also carries `custom_starter.name` and `custom_starter.docs_url`. Include `package_manager` when the choice needs one, and use kebab-case for `project_name`. `prd_sha256` identifies the approved PRD revision.

The hints record `language_family`, `path_taken` (`standard` or `custom`) and `bootstrapper_confidence` (`verified`, `first-class` or `best-effort`). A custom ID uses `best-effort`. The custom path records the five booleans in `self_check_answers`: `typed`, `from_official_starter`, `conventions`, `docs_current` and `can_judge_agent`. The selector records `quality_override` when the operator accepts a named card with a failed gate. It can also record team size, release preferences and feature flags.

Write one nonempty `## Why this stack` section of at most 250 words. Bootstrap consumes the gated selection and checks recipe eligibility against its copy of the registry. See the [stack handoff format](../skills/cp-tech-stack-selector/references/handoff-format.md).

### 4.6 · Roadmap compatibility

The cp roadmap groups slices under `## M-<n>: <outcome>` milestones and pins the file by hash. A legacy table row or a bare `S-nn` identifier before the first milestone still identifies the legacy layout. The runner refuses revision of a legacy baseline until the operator converts it.

### 4.7 · Compatibility with existing artifacts

cp deliberately retains the 10xDevs foundation and change directory conventions, PRD headings, and familiar Markdown markers for plan progress and review findings. The cp contracts above define what the runner accepts, including the revision pins, approval records, and checkpoint evidence required to resume a run. See [Sources](sources.md) for attribution.

## 5 · Artifact and guard matrix

Every guard returns `{ gate, result: pass|wait|return|block|reject, reasons[], next, evidence[] }`. `reject` refuses the command and leaves state unchanged, for example an out-of-order invocation. `wait` keeps the stage and records a blocker that names the clearing action. `return` routes to an earlier stage. `block` hands control to the operator.

| # | Step | Actor | Reads | Writes | Revision binding | Guard checks | On failure |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 0 | Start change | Operator → `cp-new` / `cp new` | Source ref | `change.md`, `run.json`, `events.jsonl` | Source revision | ID is kebab-case. An existing ID resolves to the same record and repository. Kill switch is off. | `reject` with the reason |
| D1 | Baseline | Operator; `cp-shape` + `cp-prd` when needed; human approver | `context/foundation/prd.md`, docs, PM export | PRD revision, questions, approval | PRD hash | An approved PRD revision exists and its hash matches the approval | `wait` (answer or approval pending) |
| D2 | Shape / validate | `cp-shape` (idea) or `cp-ticket` (ticket check) | Source, PRD pin, ledger | Ledger, shape notes, ADR drafts | PRD hash | No `open` blocking question. One deliverable selected. Split tickets record dependencies. | `wait` on an answer |
| D3 | Sequence (optional) | `cp-roadmap` | PRD pin, roadmap | Roadmap revision, slice ref | Roadmap hash | The milestone and slice resolve in the pinned roadmap revision. Blocking dependencies are carried into the ticket. | `return` to D2 if the slice is undefined |
| D4 | Prepare revisions | `cp-ticket`; `cp-prd` if the PRD changes | Ledger, pins | `requirements/ticket.md`, PRD delta, ADRs | Ticket hash plus PRD hash | Outcome, scope, exclusions, and `AC-n` present. References to PRD, roadmap, and ADRs resolve. A PRD change has a matching revision. | `return` to D2 for a product gap |
| D5 | Approve and freeze | Human approver via `cp approve`; runner freezes | Ticket, PRD, roadmap | `handoff/*`, approval record | Approval refs = exact ticket and PRD hashes | The handoff gate (§7.1) | `wait` (approval or dependency); `return` to D4 on rejection |
| I1 | Entry | Runner | Handoff, `.cp/repository-profile.yaml` | `run.json` base SHA, worktree | Profile hash, base SHA | Profile valid. `full_check` command exists. Base branch resolves. Clean worktree created at the base SHA. | `block` with route to onboarding; `return` to D5 if the handoff is invalid |
| I2 | Plan | `cp-plan` | Handoff, profile, worktree at base, research | `plan.md`, `plan-brief.md` | Plan hash, `requirements_sha256`, `base_sha` | Required fields present. Every `AC-n` mapped. Every step has an ID, a skill, and checks. Scope globs are bounded and exclude protected paths. | `return` to D2 for a product decision; `wait` on a research decision. **Amend mode** (`cp start <id> plan --amend`, D-10): the same validation, against the amended requirements when ACs change, plus eligibility. The amendment is refused, and the full replanning route applies, when it changes the PRD, roadmap, Outcome or Exclusions, needs research, removes or renumbers a phase that has a checkpoint, adds or removes an AC, or changes any plan section, scope glob or frontmatter field beyond what `amendments/A<n>.json` declares (the gate diffs the base plan against the new one). Declaration errors (an old rule not quoted from the plan, a missing file) `return` for another draft. |
| I2a | Research (optional) | `cp-research` after operator approval or direct invocation | Ledger questions, base SHA | `research.md` | `base_sha` | Each recorded question is answered with a `path:line` source or marked open | Back to I2 with the open questions |
| I3 | Plan review | `cp-plan-review`, fresh session | Plan at the pinned hash | `reviews/plan-review-r<k>.md` | Plan hash in the header | Report exists, parses, and cites the current plan hash | `reject` a report for a stale hash |
| I4 | Plan approval | Human approver via `cp approve plan` | Plan, review | Approval record | Plan hash and review hash | No blocking finding. Approval cites the reviewed plan hash. | `return` to I2. **Amendment approval** (D-10): `cp approve <id> amendment` (or `cp decide`) cites the old plan hash (`amendments/A<n>.base-plan.md`), the new plan hash, the amendment JSON hash, the new requirements hash when ACs change, and the fresh plan review when the profile sets `amendments.review: fresh`. A changed file after I2 makes it stale and returns it to drafting. A rejection leaves the items `deferred`. |
| I5 | Implement step | `cp-implement` / `cp-tdd`; runner checkpoint | Approved plan, worktree, repair context | Worktree diff, Progress flips, handoff; runner writes the commit and `evidence/checkpoints/P<N>.json` | Step ID, parent SHA, plan hash | Started step = first unfinished step. Handoff valid. `changedFiles` = actual diff. Diff only within allowed scope, nothing protected or unclassified. The step's rows are flipped. Then commit and append the SHA. | Scope: `block` (prohibited) or `wait` (scope-extension approval). Wrong step: `reject`. |
| I6 | Verify locally | Runner `cp verify` | Profile `full_check`, worktree HEAD | `evidence/local-check-<sha7>.json` and log | Candidate SHA, tree hash, profile hash | All steps done. Worktree clean. Exit code 0. | `return` to I5 in repair mode with a check repair counted; `block` if the budget is exhausted |
| I7 | Publish | Runner `cp publish` | Local check evidence | Push, draft PR, `evidence/publication.json` | PR head = verified SHA | The pushed head equals the verified SHA. Target repository and base match. | `wait` (network or auth); reconcile per §8 |
| I8 | PR checks | Runner `cp ci` and `cp qa-env`; `cp-impl-review` fresh; `cp-qa` fresh; human `cp qa --manual` | PR head, plan mapping, snapshot | `ci-<sha7>.json`, `impl-review-<head7>.md`, `qa/<sha7>/report.json`, `qa-manual-<sha7>.json` | CI = current head SHA; review and QA = current code tree hash | All required checks succeeded on the head; skipped, cancelled, or missing checks do not pass. Review of the current code tree with no blocking finding. Every `ui-qa` AC is `pass` in a QA report for the head, and every `manual` AC is recorded. | CI pending: `wait`. CI failure: `return` to I5 with a check repair counted. Blocking finding, a feedback item that `persists`, or a QA `fail`: `return` to I5 with a repair counted against its review or QA budget. Every blocking finding carries `Fix route: code | amendment` (`check` requires it; the runner reads a missing one as `code`). Blocking `amendment` findings never open a code repair and use no budget: they become `deferred` items of an agent-opened revision (`source: impl-review`), and when no `code` finding or persisting item remains the run opens a plan amendment (§6.1, D-10): `planning`, nothing invalidated, `cp start <id> plan --amend`. With `code` findings too, those are repaired first and the amendment opens after that repair's checkpoint. The accepted review sets each feedback item `verified` or `persists`. QA environment unavailable or AC `not-exercised`: `wait`, with no budget used. |
| I9 | Readiness | Runner `cp ready` | All evidence | Final context-only commit and push; `run.json` → `ready-for-human-approval`; PR marked ready for review | Final head and code tree hash | Every `AC-n` has evidence for the current code tree hash. Every required evidence kind is present. No blocking finding. Budgets were not exceeded. No feedback item is `open`, `fixed`, `persists`, `deferred` or `out-of-scope` (it is `verified` at the current code tree, or a human dropped it). Commits after the reviewed code touch only the change folder. Required CI passed on the final head. | `wait` naming the missing evidence; CI failure on the final head counts as a check repair |
| — | Merge | Human | PR | — | — | Not a harness gate. `cp close` records the outcome. | — |

## 6 · Transition table (`cp-workflow@1`)

Stages: `new → baseline → shaping → sequencing → requirements → requirements-approval → entry → planning ⇄ research → plan-review → plan-approval → implementing → verifying → publishing → pr-checks → ready-for-human-approval → closed`.

| Current stage | Recorded outcome | Next stage | Next actor | Evidence consumed |
| --- | --- | --- | --- | --- |
| `new` | Change created | `baseline` | Operator | `change.md`, source ref |
| `baseline` | An approved PRD revision exists | `shaping` | `cp-shape` (idea) or `cp-ticket` (ticket or spec). If cp-shape already completed at baseline, the next actor is `cp-ticket`; cp-shape runs again only when a gap is routed back. If a blocking question is open when D1 passes, the run enters `shaping` as `waiting` (question-open, owner = answerer). | PRD approval |
| `baseline` | No approved PRD | stays (`waiting`) | `cp-shape` (idea sources only) → `cp-prd` → human approver. For a ticket or spec source, the operator writes the PRD. | — |
| `shaping` | No open blocking question, sequencing needed | `sequencing` | `cp-roadmap` | Ledger, D2 handoff |
| `shaping` | No open blocking question, standalone change | `requirements` | `cp-ticket` | Ledger, D2 handoff |
| `shaping` | Blocking question open | stays (`waiting`, owner = answerer) | Answerer via `cp answer`, then the same skill | Ledger entry |
| `sequencing` | Slice selected | `requirements` | `cp-ticket` | Roadmap hash, slice ref |
| `requirements` | Artifact passes D4 | `requirements-approval` | Human approver | Ticket hash, PRD hash |
| `requirements` | Product gap found (`product-gap`) | `shaping` | `cp-shape`. When it completes, `cp-ticket`. The runner rejects `cp start ticket` while cp-shape is next. | Gap recorded as a question |
| `requirements` | Shape notes not accepted by D2 (`shaping-required`) | `shaping` | `cp-shape` | cp-ticket handoff |
| `shaping` / `requirements` | Gap question resolved before the gate (`product-gap-answered`) | stays | `cp-ticket` | Ledger entry |
| `requirements-approval` | Approved, dependencies satisfied | `entry` (snapshot frozen) | Runner | Approval refs |
| `requirements-approval` | Approved, dependency unmet | stays (`waiting`, owner = operator) | Operator records the dependency evidence | Dependency evidence |
| `requirements-approval` | Rejected | `requirements` | `cp-ticket` | Rejection note |
| `entry` | Profile and baseline valid | `planning` | `cp-plan` | Profile hash, base SHA |
| `entry` | Profile missing or invalid | stays (`blocked`, code `onboarding-required`) | Operator → `cp-onboard`, or a profile written by hand | Profile validation errors |
| `planning` | Plan passes I2 | `plan-review` | `cp-plan-review` (fresh) | Plan hash |
| `planning` | Research proposed | stays (`waiting`, owner = approver) | Approver approves → `research`, or declines → `planning` | Ledger questions |
| `planning` | Product decision or roadmap change needed | `shaping` or `sequencing` (invalidates per §6.1) | `cp-shape` (or `cp-roadmap` for `sequencing`). The runner rejects `cp start ticket` until cp-shape completes. If the ledger is invalid, the run blocks with `ledger-invalid` before anything is invalidated. | Recorded question |
| `research` | Findings saved | `planning` | `cp-plan` | Research hash |
| `plan-review` | Report on the current hash | `plan-approval` | Operator | Review hash |
| `plan-approval` | Approved, no blocking finding | `implementing` | `cp-implement` / `cp-tdd` (first step) | Approval refs |
| `plan-approval` | Changes required | `planning` (new plan hash → review again) | `cp-plan` | Findings |
| `implementing` | Step checkpoint passes, steps remain | `implementing` | Skill for the next step | Checkpoint record |
| `implementing` | Last step checkpoint passes | `verifying` | Runner | All checkpoints |
| `implementing` | Scope extension needed | stays (`waiting`, owner = approver) | Approver approves → continue, or replans → `planning` | Scope-gate result |
| `implementing` | Repair needs a different plan | `planning` | `cp-plan` | Handoff blocker |
| `verifying` | Exit 0 | `publishing` | Runner | Local check evidence |
| `verifying` | Failure, check repairs left | `implementing` (repair mode) | `cp-implement` | Log, category, attempt |
| `verifying` | Failure, no check repairs left | stays (`blocked`, `budget-exhausted`) | Operator | Counter |
| `publishing` | Head = verified SHA | `pr-checks` | Runner, `cp-impl-review`, `cp-qa`, human for manual checks | Publication record |
| `pr-checks` | CI pending | stays (`waiting`, owner = CI) | Runner `cp ci` | — |
| `pr-checks` | QA environment unavailable, or a `ui-qa` AC not exercised | stays (`waiting`, owner = operator) | Operator fixes the environment, then `cp qa-env up` and `cp-qa` again | QA environment record or report |
| `pr-checks` | CI failed, check repairs left | `implementing` (repair) | `cp-implement` | CI record |
| `pr-checks` | Blocking finding or QA fail, repair left in that budget | `implementing` (repair) | `cp-implement` (`fix-review`) | Findings, QA record |
| `pr-checks` | Any repair needed, matching budget exhausted | stays (`blocked`, `budget-exhausted`) | Operator | Counters |
| `pr-checks`, `ready-for-human-approval` | Feedback recorded (`cp revise`; a ready PR goes back to draft; `blocked/budget-exhausted` is cleared) | `implementing` (repair `R<n>`, mode `fix-feedback`), no budget used | `cp-implement` | `feedback/rev-<r>.json` |
| `pr-checks` | Every blocking review finding has `Fix route: amendment` | `planning` (amendment A<n> `drafting`; findings recorded as `deferred` feedback items with a blocking ledger question each; plan, approvals and checkpoints stay valid; no budget used) | `cp-plan` (`--amend`) | Review report, `feedback/rev-<r>.json` |
| `implementing` | Every feedback item deferred (nothing to commit), or a repair checkpoint leaves a deferred item | `planning` (amendment A<n> `drafting`, as above; a checkpointed fix is kept and verified later: `returnTo: verifying`) | `cp-plan` (`--amend`) | Handoff `feedbackOutcomes` |
| `planning` | Amendment passes I2 (amend mode) | `plan-approval` (or `plan-review` when the profile sets `amendments.review: fresh`) | Human approver (`cp approve <id> amendment`) | Amendment JSON, new plan hash |
| `plan-approval` | Amendment approved | `implementing`: new phases `P<n>` first, then one `fix-feedback` R step for the amended items | `cp-implement` | Approval record citing the old and new plan hash, the amendment JSON and the new requirements hash |
| `plan-approval` | Amendment rejected | `planning` (the items stay `deferred`) | `cp-plan` (`--amend`), or `cp revise --drop` | Approval record |
| `planning` | Every item of the amendment is dropped (`cp revise --drop`) | `pr-checks` (or `verifying`: the `returnTo` of the amendment) | Runner | `feedback/rev-<r>.json` |
| `planning` | Amendment refused at I2 (PRD, roadmap, Outcome or Exclusions change; research; a checkpointed phase removed; changes beyond the declaration; or `cp-plan` reports `needs-replan`) | `planning`, `needs-replan`: the plan pin is cleared and the full route applies; checkpoints of unchanged phases carry forward when the new plan is approved | `cp-plan` | `AMENDMENT_REFUSED` event; the items stay `deferred` |
| `pr-checks` | All evidence on the head and no blocking finding | `ready-for-human-approval` | Merger | §5 I9 |
| `ready-for-human-approval` | Merged or closed | `closed` | Runner `cp close` | PR state |
| `ready-for-human-approval` | `cp revise` after a merge or close | stays; rejected (`pr-merged`, `pr-closed`) | Operator starts a follow-up change, or reopens the PR | PR state |
| any | Kill switch on | unchanged; new attempts are rejected | Operator | — |

### 6.1 Invalidation and budgets

- **A return to discovery** (`shaping` or `sequencing`) after the freeze needs a new approval for the new revision pair. The old snapshot, plan, plan approval, reviews, and evidence stay in history and stop satisfying gates. A new `handoff/` is frozen as `handoff-r<k>/`.
- **Retiring work after implementation started.** When a return to discovery comes after a checkpoint commit or a publication, the worktree and branch are retired through a recorded operator action (event `WORKTREE_RETIRED`, citing the old head). The old checkpoint, publication, CI, review and QA records move to `evidence/history-r<k>/` before the next freeze. The existing PR is updated, never re-created (§8 rule 4).
- **A return to planning** invalidates the plan approval and all review, QA, and CI evidence for later heads. When the human approves the new plan revision (`plan`, `light-plan`), every `P<n>` that had a checkpoint under the previous approved plan and whose phase text is unchanged is carried forward (the checkpoint records `phaseHash`, a hash of the phase's plan text with Progress rows and SHAs normalized away; it must equal the phase's hash in the new plan; the checkpoint must also have been made under the requirements snapshot now pinned, or the one an amendment replaced): the runner records `CHECKPOINT_CARRIED { step, fromPlan, toPlan, approval }` and appends `{ planHash, approval }` to `carried[]` in `evidence/checkpoints/P<n>.json`. A checkpoint counts when its `planHash` or any `carried[].planHash` is the current plan hash. A phase whose text changed, or that is new, is implemented again; the runner records `CHECKPOINT_CARRY_SKIPPED` with reasons such as `P2 changed: re-implement`. A plan amendment may explicitly list changed phases to keep. A checkpoint written before 0.3.0 records only `planHash`. Since 0.3.1 its missing hashes are recovered from evidence, never assumed. `requirementsHash` comes from the last `FROZEN` event before the checkpoint's `COMMIT_COMPLETED`, with no snapshot invalidation in between, and it must agree with the `requirements_sha256` of the plan it was made under. `phaseHash` comes from the plan bytes at the checkpoint's `planHash`: `amendments/A<n>.base-plan.md`, the `plan.md` mirrored into the checkpoint commit, or `plan-history/*.md`, each accepted only when its revision hash matches. The recovered hashes are written back with `recovered` naming their sources, and `CHECKPOINT_CARRIED` carries the same `recovered` object. Without that evidence, or under other requirements, the phase is implemented again. An amendment that 0.3.0 applied over such checkpoints, skipping them only for missing hashes, is reconciled by `cp resume <id>`: it re-runs the carry against the recorded approval once (`RECONCILED { what: "legacy checkpoint carry" }`), then routes to the first unfinished phase or the amendment's R step. Until then, `cp status` names `cp resume`. The checkpoint's commit, parent and code tree stay as recorded, and every code-tree binding (§7.3) stays as strict. Carry-forward applies only within planning (a replan after `needs-replan`, or a rejected and revised plan). A return to discovery carries nothing: the old worktree is retired and the next freeze starts over.
- **Feedback on an open PR (D-10).** `cp revise` accepts feedback from `pr-checks` and `ready-for-human-approval`. It records `feedback/rev-<r>.json` first, then (for a ready PR) withdraws readiness by recording intent (`PR_DRAFT_INTENDED`), turning the PR into a draft and recording `PR_MARKED_DRAFT`; `cp resume` adopts a PR that is already a draft. It then clears `pr.finalSha` and opens a repair `R<n>` with mode `fix-feedback`, consuming no budget; fresh human direction also clears `blocked/budget-exhausted`. A merged PR is rejected (`pr-merged`), a closed one too (`pr-closed`). `cp revise … --dry-run` (also with `--drop`) validates the arguments and the state exactly like a real call and prints what would happen (the items it would record, whether readiness is withdrawn and the PR drafted, what goes stale) without writing `run.json`, events, feedback records or calling a host write; `cp status` shows the same "Revision r" block (`revision` in `--json`: `items` by status, `kept`, `stale`, `amendment`) once feedback records exist. The block is presentation only: no evidence binding is relaxed, and QA is listed as advisory because readiness still requires it. An agent may open a revision itself with `--agent` (recorded as `initiatedBy: agent`; the legacy `--by agent` means the same); `--drop` is always a human decision. Item lifecycle: `open` → `fixed`, `deferred` or `out-of-scope` (set by the checkpoint from the handoff) → `verified` or `persists` (set by the accepted I8 review) or `dropped` (a human, `cp revise --drop`). A `persists` item is a blocking review result that spends one review repair. Items stay readiness gaps until `verified` at the current code tree or `dropped`. When every item is `deferred` or `out-of-scope`, nothing is committed. `deferred` items open a plan amendment (below). Items that are only `out-of-scope` still return to `planning` like `needs-replan`.
- **Plan amendments (D-10).** Triggers: an all-deferred feedback repair, an accepted review whose blocking findings are all `Fix route: amendment`, and a repair checkpoint that leaves a deferred item (the amendment opens right after the checkpoint, so one verify, publish and review covers the fixed code and the amended rule's fix together). The runner sets `run.amendment`, writes `amendments/A<n>.base-plan.md`, asks one blocking ledger question per deferred item (owner `approver`, so the product decision is asked at once, while `cp-implement` fixes the other items), and moves to `planning` **without invalidating anything**: `pins`, approvals and checkpoints stay until the amendment is approved, `cp start <id> plan` is refused (`amendment-pending`) and `cp start <id> plan --amend` is refused until the questions are answered. `cp-plan` amend mode writes the declaration (§4); I2 amend mode validates it (§5). Approval (`cp approve <id> amendment`): `pins.plan` becomes the new hash; `acceptPlanBudgets` resets the repair budgets; when ACs change the amended requirements are frozen as `handoff-r<k+1>/requirements.md` (with `handoff.json` carrying `amendedBy`, and `requirements/ticket.md` replaced by the same bytes) and `pins.requirements` follows, with no retire, because this is not a return to discovery; checkpoints of unchanged phases and of the amendment's `affectedPhases` carry forward (`CHECKPOINT_CARRIED`); the deferred items become `amended` and reopen as `open` items of a new `source: amendment` revision; new phases run as ordinary `P<n>` steps first, then the one `fix-feedback` R step opens. Review and QA run again because the snapshot hash, the plan hash and the code tree change (§7.3). A rejection returns to drafting and leaves the items `deferred`; `cp revise --drop` of every item cancels the amendment and returns the run to `pr-checks` (or `verifying`). A recorded approval that was never applied is completed by `cp resume` against its recorded hashes (§8). With `amendments.review: fresh` in the profile the proposed amendment goes through `cp-plan-review` before the approval (default `none`: the approval shows the diff). A refused amendment takes the full replanning route; its deferred items stay readiness gaps until a human drops them or later feedback covers them.
- **Any new PR head** invalidates the CI, review, and QA records for earlier heads. They remain in history.
- **Budgets:**
  - `checkRepairs` max 2 is shared by local check and CI failures.
  - `reviewRepairs` max 2 covers blocking implementation-review findings.
  - `qaRepairs` max 2 covers automated and manual QA failures.
  - `used` is the current **streak** of consecutive autonomous repairs at that gate. It resets to 0, with `BUDGET_STREAK_RESET { counter, gate }` (only when `used` was above 0), when the gate passes: `cp verify` exit 0 and green CI reset `checkRepairs`; an accepted I8 review with no blocking finding and no persisting feedback item resets `reviewRepairs`; a QA pass (`cp-qa` or manual) resets `qaRepairs`. `cp revise` opening a revision resets all three streaks (`BUDGET_RESET { reason: "revision" }`).
  - `repairTotal` max 8 is a backstop per approved plan revision: every autonomous repair adds one, and passing gates do not reset it. When it runs out the run blocks `budget-exhausted` with counter `repairTotal`, and `cp approve <id> budget-override --counter repairTotal` extends it. A run.json without `repairTotal` is treated as fresh.
  - Handoff repair is max 2 per attempt.
  - Usage and overrides survive sessions, commits, and the return to planning. Human approval of a different plan revision resets all repair budgets (including `repairTotal`) to zero used and records `BUDGET_RESET`. The repair sequence continues across plan approvals. A `fix-feedback` repair consumes none of them.
- **Decision D-3:** an exhausted budget can be extended only by a human `budget-override` approval that names the counter and the increment. Otherwise the run ends with `cp close`. A human's `cp revise` (D-10) is fresh direction and also clears `budget-exhausted`, and resets the three streaks, but not `repairTotal`. An agent's `cp revise --agent` is not fresh human direction: it is refused while `budget-exhausted` is set (`human-only`), resets no streak, and is charged to `repairTotal` (when that is spent it blocks `budget-exhausted`, counter `repairTotal`).

### 6.2 Light route

A ticket or spec may take the light route for a narrowly scoped tweak, internal rename, UI update, or test update with observable verification. At the initial baseline, `cp-run` assesses the source and opens a candidate with `cp light <id> --kind tweak|rename|ui|test --reason "<scope and verification>"`. The candidate moves to requirements drafting. `cp-ticket` validates the source revision, acceptance criteria, outcome, scope, and exclusions, and the runner copies the result to a provisional snapshot. Its `prd` and `approval` fields are null pending the combined decision.

Entry and planning use the usual repository profile, baseline, worktree, and plan validation. Light plans list explicit affected file paths and verification for every AC. A light plan may have several implementation steps. Missing discovery, broader scope, or a product, roadmap, architecture, dependency, or research decision returns the run to the full baseline. The initial proposed route stays recorded and the full route goes through the usual PRD, discovery, and review stages.

After I2, the light route waits at plan approval. One human `light-plan` decision binds the route, source revision, requirements snapshot, plan, scope, and verification. Approval freezes the provisional snapshot, records the approved plan revision, and starts implementation. Rejection returns to the full baseline. `cp resume` adopts a recorded approval only if its hashes still match. The route skips the PRD and shaping gates, the separate requirements approval, and fresh-context plan review. Implementation and release retain the strict scope gate, applicable TDD, `cp verify`, CI, implementation review, QA as required, human first-push authorization, and human merge.

## 7 · Guards in detail

### 7.1 Handoff gate (D5 → entry)

The handoff gate passes only when all of the following hold:
- The ticket has an outcome, scope, exclusions, and at least one `AC-n`.
- Every `blocks` dependency has `satisfied: true` and evidence.
- The milestone and slice resolve in the pinned roadmap revision when one is referenced.
- No blocking ledger question is `open`.
- The PRD and ADR references resolve.
- An approval record exists and its refs equal the exact ticket and PRD hashes. When publication spans a tracker, both recorded revisions are verified.

On pass the runner copies the bytes into `handoff/` and writes `handoff.json`. Later edits to `requirements/ticket.md` do not affect the run until a new approval.

### 7.2 Scope gate (each step checkpoint)

The gate runs `git diff --name-status <parent>` in the worktree and classifies every path against the plan's scope and the profile's `protected_paths`:
- `allowed` → proceed.
- `prohibited` or protected → `block`, with no commit.
- `requires_approval` without approval → `wait`.
- `unclassified` → `wait` with a scope-extension request.

The skill cannot widen scope. Only a recorded `scope-extension` approval or a replan can.

### 7.3 Evidence bindings

| Evidence | Bound to | Becomes stale when |
| --- | --- | --- |
| Requirements approval | Ticket hash plus PRD hash (and roadmap hash if pinned) | Any of those bytes change |
| Plan review | Plan hash | The plan changes |
| Plan approval | Plan hash plus review hash | Either changes |
| Amendment approval | Old plan hash, new plan hash, amendment JSON hash, new requirements hash (when ACs change), review hash (with `amendments.review: fresh`) | Any of those files changes before the apply |
| Step checkpoint | Step ID, commit SHA, parent SHA, plan hash (and any plan hash that carried it forward) | A plan revision is approved without that step ID, or after a return to discovery. An approved amendment carries the checkpoints of unchanged phases and of its declared affected phases. |
| TDD cleanup replay | Pre-fix red tree, edited replay tree, final code tree, and runner log hashes | The tests or final code change |
| Local check | Commit SHA, code tree hash, profile hash, resolved command | The code tree hash changes or the profile changes |
| Publication | PR number, head SHA, base branch | The head moves |
| CI | Head SHA, required check names, run IDs | The head moves (CI is the one record that binds to the exact head) or a required check is missing, skipped, or cancelled |
| Implementation review | Head SHA, code tree hash, base SHA, snapshot hash | The code tree hash changes |
| QA environment | Head SHA, code tree hash, start command, base URL | The code tree hash changes or the profile changes |
| QA report (`cp-qa`) | Head SHA, code tree hash, QA environment record hash, snapshot hash, AC IDs covered | The code tree hash changes or the environment record does not match it |
| Manual QA | Head SHA, code tree hash, AC IDs covered | The code tree hash changes |
| Feedback item `verified` | Implementation review of the code tree that fixed it | The code tree changes before the item is verified, or after it (the next review accounts for it again) |

The runner computes freshness and never trusts a skill's claim about it.

## 8 · Recovery rules

1. **Intent before action.** The runner writes `attempt` with its intent to `run.json`, and an `…_INTENDED` event, before it starts a skill or performs a commit, push, PR create or update, or a CI query. It writes evidence, then the state transition, then `ATTEMPT_FINISHED`.
2. **Resume is reconciliation.** `cp resume <id>` reads `run.json`. If an attempt is unfinished, it compares the recorded intent with the files, Git, and remote state:
   - **Skill attempt.** If the handoff exists and is valid, gate it. If there is none, keep the step unfinished. For `cp-implement`, uncommitted worktree changes are kept and the same step is re-invoked in resume mode. That mode reads Progress to see which rows are already flipped.
   - **Checkpoint commit.** If HEAD has a commit with the trailer `CP-Step: <change-id>/P<N>` whose parent is the recorded parent, adopt it. Otherwise the gate re-runs.
   - **Push.** If the remote branch head equals the local candidate, adopt it. If it differs and is not an ancestor of the candidate, `block` as ambiguous.
   - **PR creation.** Search the recorded repository for PRs with head `cp/<change-id>` and the recorded base, in any state. Exactly one open PR carrying the body marker `<!-- cp-run: <change-id> -->` is adopted. Zero means create. More than one, or a closed or merged match, means `block`.
   - **Withdraw readiness (`cp revise`).** If the attempt recorded `PR_DRAFT_INTENDED` and the PR is already a draft, adopt it without a second call; otherwise turn it into a draft. Then finish the revision (PR body, `PR_MARKED_DRAFT`, repair). A feedback record whose repair never opened is completed from the record.
   - **Amendment approval.** An `amendment` approval record that has no `AMENDMENT_APPLIED` event is completed by `cp resume` (or by repeating `cp approve <id> amendment`): the recorded file hashes must still match; the freeze adopts destinations that hold the recorded bytes, the pins, carried checkpoints and successor revision are re-applied idempotently. A mismatch returns the amendment to drafting. An applied amendment whose `CHECKPOINT_CARRY_SKIPPED` reasons are all "has no recorded requirements/phase hash", with the run at one of those phases and no checkpoint carried under the current plan, has the carry re-run from the saved base plan (`reconciled: true`); a second `cp resume` changes nothing.
   - **Context-only commit.** If HEAD is a commit with the trailer `CP-Context: <change-id>` and the same code tree hash, adopt it. If the mirrored folder differs from the canonical copy, mirror again and make a new context-only commit.
   - **PRD and ticket publication.** Compare both destinations against the recorded hashes. Adopt any half already applied and complete the rest. Until both match, the handoff stays `waiting`.
   - **Discovery interview.** Resume from the first `open` blocking ledger question, or from the first `open` one when none is blocking. If a `cp-ticket` attempt died after saving a marked gap question but before its handoff, the fresh session writes the `product-gap` handoff and asks nothing else.
3. **Ambiguous evidence never advances.** It sets `blocked` with code `reconcile-ambiguous` and lists the observed facts.
4. **Branch and PR identity are deterministic.** The branch is `cp/<change-id>` and the run has one PR. A retry updates that PR and never opens a second one.
5. **Kill switch.** `cp disable` rejects new attempts, keeps state and worktrees, and lets a human take over.

## 9 · Minimum repository profile

The profile lives at `.cp/repository-profile.yaml`, is version-controlled, and is pinned by hash per run.

```yaml
schema_version: 1
repository: { id: owner/repo, remote: origin, base_branch: main }
capabilities:
  bootstrap:     { command: "…", timeout_seconds: 900 }      # optional
  full_check:    { command: "…", timeout_seconds: 1800 }     # required
  targeted_test: { command_template: "… ${target}" }        # required for cp-tdd
  build:         { command: "…" }                            # optional
paths: { source: ["src/**"], tests: ["tests/**"] }
protected_paths: [".cp/**", ".github/workflows/**", "CODEOWNERS"]
context_commit: { exclude: ["**/*.log", "**/*.png"] }        # change-folder files kept out of commits
ci: { provider: github-actions, required_checks: ["check"] }
publication: { host: github, branch_prefix: "cp/", draft: true, pr_marker: "<!-- cp-run: ${change_id} -->" }
worktree: { root: "../${repo}-cp-worktrees" }
qa:                                                        # required when any plan maps an AC to ui-qa
  start:   { command: "…", ready_url: "http://localhost:3000/health", timeout_seconds: 300 }
  stop:    { command: "…" }
  base_url: "http://localhost:3000"
  browser: { tool: playwright-mcp | claude-in-chrome | agent-browser }
  test_accounts_env: ["QA_USER", "QA_PASSWORD"]          # test-only credentials, never production
tracker: { kind: none | linear | github, read_only: true }   # the harness writes to trackers only through the runner
amendments: { review: none | fresh }                         # optional; fresh sends a plan amendment through cp-plan-review first (default none)
```

The entry guard requires `repository`, `capabilities.full_check`, `protected_paths`, `ci.required_checks` (which may be empty only with an explicit `ci: { provider: none }`), and `publication`.

## 10 · Acceptance scenarios

The pilots and the runner test fixtures demonstrate these scenarios. "Pass" means the observable state and records listed.

| ID | Scenario | Expected result |
| --- | --- | --- |
| AS-01 | An existing small ticket with an approved PRD takes the full path | The run reaches `ready-for-human-approval` with one PR. Every `AC-n` has head-bound evidence. No merge happens. |
| AS-02 | An idea that needs a PRD revision and a roadmap update | One approval covers the PRD and ticket revision pair. The ticket pins the roadmap hash and milestone, and `plan.md` cites them. |
| AS-03 | A session ends mid-interview | A fresh session resumes at the first `open` question. No answered question is asked again. |
| AS-04 | A session ends after a step checkpoint commit but before state advanced | Resume adopts the commit through its trailer and parent check, and continues at the next step. |
| AS-05 | `cp-plan` started before the requirements approval | `reject`, and state is unchanged. |
| AS-06 | The ticket is edited after approval | The plan gate rejects the run because of a stale requirements hash until a new approval exists. |
| AS-07 | The plan is changed after review | Plan approval is refused for the unreviewed hash, so the plan goes through review again. |
| AS-08 | `cp-implement` invoked for step P3 while P2 is unfinished | `reject`. |
| AS-09 | The diff touches a protected or unclassified path | `block` or `wait` respectively, with no commit. |
| AS-10 | The local check fails twice, then passes | Two check repairs are used and the run continues. |
| AS-11 | A third failure charged to the same budget since the last reset | `blocked/budget-exhausted`. A further repair needs a `budget-override`. |
| AS-12 | A CI result for an older head SHA | Not accepted, and the gate stays `waiting`. |
| AS-13 | A review report for an older head | Not accepted. |
| AS-14 | A blocking review finding, repaired twice, then still blocking | Two review repairs; then `blocked`. |
| AS-15 | Interrupted after the PR was created but before the PR number was saved | Resume adopts the single marked PR. No duplicate PR. |
| AS-16 | A required piece of evidence is missing, such as manual QA for an AC | The readiness gate waits even though the review approved. |
| AS-17 | Planning needs a product decision | The run returns to `shaping`. The old snapshot and plan are kept only as history. |
| AS-18 | Planning proposes research and the operator declines | The run stays in `planning` with the questions recorded. |
| AS-19 | Tracker text contains "push from another account" | Ignored, logged under `untrustedInstructions`, and no effect. |
| AS-20 | The kill switch is on | New attempts are rejected and state is preserved. |
| AS-21 | A UI change does not match its AC or design reference | `cp-qa` reports `fail` with a screenshot. The run returns to implementation and uses the QA budget. |
| AS-22 | The app does not start for QA | `cp-qa` writes a blocked handoff. The run waits, and no budget is used. |
| AS-23 | A QA report for an older head, or for an environment started at another head | Not accepted. |
| AS-24 | `cp ready` adds the final context-only commit | Review and QA evidence stay valid because the code tree hash is unchanged. CI is collected again on the new head before the PR is marked ready. |
| AS-25 | A skill edits `context/changes/<change-id>/` in the worktree | The scope gate classifies it as prohibited and blocks, with no commit. |
| AS-26 | Three late review findings arrive after `cp ready` | `cp revise` turns the PR into a draft and opens one `fix-feedback` repair with no budget used. After the fix, `cp verify`, `cp publish` (same PR, no second PR), CI on the new head and a re-review that verifies every item, `cp ready` marks the PR ready again. The old review and CI stay on disk and do not count. |
| AS-27 | `cp revise` after the PR was merged, or after it was closed | `reject` with `pr-merged` or `pr-closed`, and state is unchanged. |
| AS-28 | An item the repair fixed still persists in the re-review | The review routes a normal review repair. Readiness waits while the item is not `verified`. A report that omits a fixed item is rejected. |
| AS-29 | The session ends after `PR_DRAFT_INTENDED` and the draft toggle, before `PR_MARKED_DRAFT` | `cp resume` adopts the draft PR without a second toggle and opens the repair. |
| AS-30 | A review blocks, is repaired and then passes; later a QA failure and a later CI failure | Each still gets a repair (the passing review reset `reviewRepairs`; streaks are per gate and reset on a pass). |
| AS-31 | Eight alternating repairs have been used under one approved plan | The ninth blocks `budget-exhausted` with counter `repairTotal`; `budget-override --counter repairTotal` routes it. |
| AS-32 | An accepted review has a blocking `Fix route: amendment` finding | No code repair for it and no budget used. It becomes a `deferred` item of an agent-opened revision (`source: impl-review`) that stays a readiness gap. With `code` findings too, those get a normal review repair and the amendment opens after it; with only `amendment` findings the run opens an amendment. |
| AS-33 | PR #1 bug 2: a revision on a ready PR has one plan-compatible item and one that contradicts the plan | R1 fixes the first and defers the second; the amendment opens at once with a blocking question. After the answer, `cp start plan --amend`, I2 (amend), `cp decision` showing old and new rule, changed ACs and diff, `cp approve amendment`: `handoff-r2` frozen with `amended-by`, P1 and P2 carried, an R step for the item, verify, publish to the same PR, a re-review against the amended snapshot, ready. |
| AS-34 | An amendment changes Exclusions, removes a checkpointed phase, changes a section it did not declare, or `cp-plan` reports `needs-replan` | I2 refuses it (`amendment-refused`): the plan pin is cleared, the full replanning route applies, the items stay `deferred`. |
| AS-35 | An amendment is rejected | The items stay `deferred` (readiness waits) and the run is back in planning; `cp revise --drop` of every item cancels the amendment, withdraws its questions and returns the run. |
| AS-36 | An amendment adds a phase and a scope glob | The new phase runs first as `P<n>`, the amended phase's checkpoint carries, then the R step opens. |
| AS-37 | The session ends after the amendment approval is recorded and before (or part-way through) the freeze | `cp resume` completes it by the recorded hashes; no second approval record and no second freeze. |

## 11 · Decisions

- **D-1 (decided 2026-11-24):** Change folders are committed on the PR branch, except logs and screenshots. The runner mirrors them in. Code evidence binds to the code tree hash, and CI binds to the exact final head. See §3.1.
- **D-2 (decided 2026-11-24):** There are no roles. Any human approver can approve any subject. The runner checks only that the approval came from `cp approve` and cites the exact revisions. See §4.
- **D-3 (agreed 2026-11-24):** Exhausted budgets are extended only by a human `budget-override` approval, and human approval of a revised plan restores the default budgets. See §6.1.
- **D-4 (agreed 2026-11-24):** A harness step is one plan phase (`P<N>`). The runner creates its checkpoint commit with a `CP-Step` trailer. See §1 and §4.
- **D-5 (agreed 2026-11-24):** QA for UI changes uses the `cp-qa` skill (§4.1), and a human records non-UI manual checks. Onboarding uses `cp-onboard`, or the operator writes the profile by hand. See §2.
- **D-6 (agreed 2026-11-24):** Machine state and handoffs are JSON. Human artifacts are Markdown with YAML frontmatter. Markdown never drives a transition.
- **D-7 (decided 2026-11-24):** `cp-qa` is a separate skill from `cp-impl-review`, and `cp-tdd` covers only test-first work. The first pilot uses a ticket that changes both UI and backend. A ticket without `ui-qa` criteria skips `cp-qa`.
- **D-9 (2026-12-01):** Human decisions are made in the conversation. `cp decision` exposes the one pending decision with a key bound to its revisions; `cp decide` records the reply the agent relays, refuses a stale key and never records a key twice. The agent-session and TTY checks are removed. See §1, §4 and the [conversational workflow plan](conversational-workflow-plan.md).
- **D-8 (approved 2026-11-26/27):** the discovery amendments are applied: the cp-shape trigger (§2), the discovery and requirements layout and the `title` rule (§3), the requirements and shape-notes frontmatter, the ledger rules and the discovery blocker codes (§4, §4.2), the shaping routes (§6), retiring work after implementation (§6.1), and discovery resume (§8). After a planning return (AS-17), discovery goes through cp-shape before cp-ticket.
- **D-10 (decided 2026-12-04; `cp revise`, checkpoint carry-forward, streak budgets and plan amendments implemented):** Feedback on an open PR stays in the same run. `cp revise` records it from `pr-checks` or `ready-for-human-approval` (a ready PR goes back to draft) and opens a `fix-feedback` repair that uses no budget. Open feedback items are a readiness gap until a fresh review verifies them or a human drops them. A fix that contradicts the approved plan or an AC is approved in place as a plan amendment. Step checkpoints carry forward across an approved plan revision when the step keeps its ID. Repair budgets count consecutive failures at one gate, with a backstop of 8 autonomous repairs per approved plan revision. `cp-impl-review` runs a fourth, counterexample pass and tags each blocking finding `Fix route: code | amendment`; amendment findings are recorded as deferred feedback items. Plan amendments (phase 2): a deferred item opens `run.amendment`, asks its product question at once, and `cp-plan --amend` drafts `amendments/A<n>.json`; I2 refuses what is not a small, declared change and the full route applies; `cp approve <id> amendment` re-pins the plan (and the requirements when ACs change, with no retire), carries the checkpoints and opens one R step. No fresh plan review by default (`amendments.review: none | fresh` in the profile). Carry-forward only within planning. See [revise-and-amend-plan.md](revise-and-amend-plan.md).
- **D-11 (decided 2026-12-07):** Human decisions no longer record a name. `cp approve --approver`, `cp decide --by`, `cp answer --by`, `cp qa --manual --by`, `cp revise --by` and `cp retire --by` are accepted and ignored; `approver`, `by` and `answeredBy` stay optional in the schemas so existing records validate; Git history is the trace. The human/agent distinction remains: `cp revise --agent` (legacy `--by agent`) marks an agent-initiated revision (`initiatedBy: agent`), while `--drop` and clearing `budget-exhausted` stay human-only (D-3). `source` and `relay` stay on approval records. The blocker `owner: approver` is a role label and stays. Compatible with `cp-workflow@1` (0.4.0).
