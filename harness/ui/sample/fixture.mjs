import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { profileYaml } from './helpers.mjs';
import { revisionHash } from '../../lib/util.mjs';
import { planRevisionHash } from '../../lib/markdown.mjs';
import { codeTreeHash } from '../../lib/git.mjs';
import { docRevisionOfText } from '../../lib/docs.mjs';
import { canonical, parseTicket, renderTicket } from '../../lib/ticket.mjs';
import { writeRecord } from '../../lib/readiness.mjs';
import { makeDiff, renderChange } from '../../lib/commands/doc-change.mjs';

export const git = (root, ...args) => execFileSync('git', ['--no-optional-locks', ...args], {
  cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
});

export function write(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value, null, 2) + '\n');
}

const date = '2026-11-27T12:00:00Z';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQz/QEAAGsAOIb3MWuAAAAAElFTkSuQmCC', 'base64');

// ---------------------------------------------------------------- the Order Desk documents (v2 layout)

const historyLines = entries => entries.map(e => `  - { version: ${e.v}, date: ${e.date}, change: ${JSON.stringify(e.change)}, by_change: ${JSON.stringify(e.by)}, adrs: [${(e.adrs ?? []).map(a => JSON.stringify(a)).join(', ')}] }`).join('\n');

/** A document with its frontmatter. An accepted one records the revision it was accepted at. */
function document(kind, extra, entries, body, status = 'accepted') {
  const text = revision => `---\ndoc: ${kind}\n${extra}version: ${entries.length}\nstatus: ${status}\naccepted_revision: ${revision}\nhistory:\n${historyLines(entries)}\n---\n\n${body}`;
  return status === 'accepted' ? text(`"${docRevisionOfText(text('null'))}"`) : text('null');
}

const prdBody = `# Order Desk: product vision

## Vision
Order Desk lets small shops handle their customers' orders without chasing people by email.

## Problem
Customers who change their mind about an unpaid order have to write to support, and support cannot see what was cancelled.

## Users and Personas
**Shopper.** Orders from a small shop and wants to undo a mistake quickly.
**Support agent.** Answers order questions and needs one list of cancellations.

## Goals
Customers cancel an unpaid order alone (target: 80% without a support contact). Support sees every cancellation the same day.

## Non-Goals
Refunds, partial cancellations and shipping changes.

## Releases
The first release is \`releases/mvp.md\`.

## Open Questions
None.
`;

const mvpBody = `# Order Desk MVP

## Goal
Customers cancel unpaid orders themselves, are told about it, and support sees what was cancelled.

## Success Criteria
- 80% of unpaid-order cancellations need no support contact within two weeks.
- Support lists every cancelled order of a day in under a minute.
- Every cancellation sends one notice to the customer.

## Epics

### E-1 · Cancel unpaid orders
Outcome: A customer cancels an unpaid order without contacting support.
Capabilities:
- Cancel action on an unpaid order
- Confirmation before the order is cancelled
Depends on: none
Order: 1

### E-2 · Notify customers
Outcome: A customer is told that the order was cancelled and can open a receipt.
Capabilities:
- Cancellation notice
- Receipt link
Depends on: E-1
Order: 2

### E-3 · Support visibility
Outcome: Support sees which orders customers cancelled and why.
Capabilities:
- Cancelled orders list
- Export and filter by reason
Depends on: E-1
Order: 3

## Out of Scope
Refunds and partial cancellations.

## Constraints and Assumptions
Orders are unpaid until the payment provider confirms them.

## Exit Criteria
All three epics are done and the success criteria were measured for two weeks.
`;

const r2Body = `# Order Desk 2: refunds

## Goal
Customers get a refund for a paid order that support cancels.

## Success Criteria
- Refunds reach the customer within two business days.

## Epics

### E-1 · Refund a paid order
Outcome: Support refunds a paid order in one step.
Capabilities:
- Refund action
Depends on: none
Order: 1

## Out of Scope
Partial refunds.

## Exit Criteria
Support refunds a paid order end to end.
`;

const nfrBody = `# Non-functional requirements

## Requirements

### NFR-1 · Cancel latency
Category: performance
Target: p95 under 300 ms for the cancel action
Scope: mvp

### NFR-2 · Notice delivery
Category: reliability
Target: the cancellation notice is sent within 60 seconds
Scope: all
`;

const stackBody = `# Technology stack

## Stack
Node 20, Express, PostgreSQL 16, hosted on a single container service.

## Why this stack
The team already runs Node services, and one database keeps the first release simple.

## Alternatives Considered
# TODO
`;

const architectureBody = `# Architecture

## Context
Order Desk is a web application with a shop front end and a support console.

## Components
An orders service, a notification worker and the support console.

## Data Model
Orders, customers and cancellations.

## Integrations
A payment provider and an email service.

## Cross-Cutting Concerns
Errors are logged with the order ID. Support access needs a signed-in agent.

## Risks
The email service is the single delivery channel for notices.
`;

const adrBody = `# ADR-0001: One database

## Context
Orders and cancellations need to be read together.

## Options
One PostgreSQL database, or a document store for cancellations.

## Decision
Use one PostgreSQL database.

## Consequences
Support queries join orders and cancellations directly.

## Status
Accepted.
`;

// ---------------------------------------------------------------- the Order Desk backlog

const sections = (outcome, acs, scope = 'The change described in the outcome.') => ({
  outcome, scope: `- ${scope}`, exclusions: '- Refunds.', acceptanceCriteria: acs.map((a, i) => `- **AC-${i + 1}** ${a[0]} _(verify: ${a[1]})_`).join('\n'),
  technicalNotes: '', openQuestions: 'None.',
});

const TICKETS = [
  { key: 'MVP-001', epic: 'E-1', title: 'Cancel action on an unpaid order', deps: [], sections: sections('A customer sees a cancel action on an unpaid order and the order is cancelled.', [['The cancel action is visible on an unpaid order', 'ui-qa'], ['The order shows as cancelled', 'test']]) },
  { key: 'MVP-002', epic: 'E-2', title: 'Deliver cancellation notices', deps: ['files:MVP-001'], sections: sections('Customers know their order was cancelled.', [['See cancellation confirmation', 'ui-qa'], ['Support can confirm delivery', 'manual'], ['See a receipt link', 'ui-qa'], ['Verify the secondary notification manually', 'manual']]) },
  { key: 'MVP-003', epic: 'E-2', title: 'Receipt page for a cancelled order', deps: ['files:MVP-001'], sections: sections('A customer opens a receipt for a cancelled order.', [['The receipt opens from the notice', 'ui-qa']]) },
  { key: 'MVP-004', epic: 'E-1', title: 'Confirm before cancelling', deps: [], sections: sections('A customer confirms before an order is cancelled.', [['A confirmation dialog appears before the cancel', 'ui-qa']]) },
  { key: 'MVP-005', epic: 'E-3', title: 'Cancelled orders list', deps: ['files:MVP-002'], sections: sections('Support lists cancelled orders.', [['The list shows the orders cancelled today', 'ui-qa']]) },
  { key: 'MVP-006', epic: 'E-3', title: 'Export cancellations', deps: ['files:MVP-005'], sections: sections('Support downloads cancelled orders.', [['A CSV download contains the listed orders', 'test']]) },
  { key: 'MVP-007', epic: 'E-3', title: 'Filter cancellations by reason', deps: [], sections: sections('Support filters the list by cancellation reason.', [['The reason filter narrows the list', 'ui-qa']]) },
  { key: 'MVP-008', epic: 'E-1', title: 'Cancelled order disappears from the cart', deps: [], sections: sections('A cancelled order no longer shows in the open orders.', [['Open orders exclude cancelled ones', 'test']]) },
];
// draft: no readiness record. ready: a record that matches. changed-since-ready: a record, then an edit.
const READY = ['MVP-001', 'MVP-002', 'MVP-003', 'MVP-004', 'MVP-005', 'MVP-007', 'MVP-008'];

function ticketFile(spec) {
  return renderTicket({ id: spec.key, release: 'mvp', status: 'draft', title: spec.title, sections: spec.sections,
    meta: { epic: spec.epic, dependencies: spec.deps, doc_refs: [`releases/mvp.md#${spec.epic.toLowerCase()}`], design_refs: [], light_candidate: false } });
}
const ticketOf = spec => ({ ...parseTicket(ticketFile(spec)), id: spec.key, release: 'mvp', ref: `files:${spec.key}` });

export async function createFixture(directory) {
  const base = realpathSync(directory);
  const root = join(base, 'order-desk');
  const worktree = join(base, 'delivery-tree');
  const missingWorktree = join(base, 'ci-tree');
  mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'workspace@example.invalid');
  git(root, 'config', 'user.name', 'Workspace Fixture');
  git(root, 'config', 'commit.gpgSign', 'false');
  git(root, 'config', 'core.hooksPath', '/dev/null');
  const profile = profileYaml().replace('schema_version: 1', 'schema_version: 2').replace('tracker: { kind: none, read_only: true }', 'tracker: { kind: files }\nparallel: { max_active_runs: 3 }');
  write(join(root, '.cp/repository-profile.yaml'), profile);

  // Documents: the vision and release are accepted, the NFR document was edited after acceptance, the stack has a warning
  // (an accepted document with a TODO-only section) and the architecture is still a draft. One doc change is pending.
  const entry = (v, day, change, by = 'planning:mvp', adrs = []) => ({ v, date: `2026-11-${day}`, change, by, adrs });
  const prd = document('prd', '', [entry(1, '20', 'Initial draft'), entry(2, '24', 'Non-goals narrowed', 'groom:files:MVP-002')], prdBody);
  const mvp = document('release', 'release: mvp\nkind: mvp\n', [entry(1, '21', 'Initial draft')], mvpBody);
  const nfr = document('nfr', '', [entry(1, '22', 'Initial draft')], nfrBody).replace('p95 under 300 ms', 'p95 under 250 ms');
  const stack = document('stack', '', [entry(1, '22', 'Initial draft')], stackBody);
  const architecture = document('architecture', '', [entry(1, '23', 'Initial draft')], architectureBody, 'draft');
  const adr = document('adr', 'adr_status: accepted\n', [entry(1, '23', 'Decided', 'planning:mvp', ['ADR-0001'])], adrBody);
  const r2 = document('release', 'release: r2\nkind: release\n', [entry(1, '26', 'Initial draft', 'planning:r2')], r2Body, 'draft');
  write(join(root, 'context/product/prd.md'), prd);
  write(join(root, 'context/product/releases/mvp.md'), mvp);
  write(join(root, 'context/product/releases/r2.md'), r2);
  write(join(root, 'context/product/nfr.md'), nfr);
  write(join(root, 'context/tech/stack.md'), stack);
  write(join(root, 'context/tech/architecture.md'), architecture);
  write(join(root, 'context/tech/adr/ADR-0001-one-database.md'), adr);

  // Backlog files and readiness records (the real writers, so the hashes are the runner's).
  for (const spec of TICKETS) {
    write(join(root, `context/backlog/mvp/${spec.key}.md`), ticketFile(spec));
    if (READY.includes(spec.key)) writeRecord(root, ticketOf(spec), { now: date });
  }
  const edited = TICKETS.find(spec => spec.key === 'MVP-007');
  write(join(root, 'context/backlog/mvp/MVP-007.md'), ticketFile({ ...edited, sections: { ...edited.sections, scope: '- The reason filter and a free-text search.' } }));

  // Planning for the next release is in progress: two questions in its ledger, one answered.
  write(join(root, 'context/planning/r2/state.json'), {
    schemaVersion: 1, release: 'r2', kind: 'release', context: 'brownfield', stage: 'release',
    documents: {
      prd: { path: 'context/product/prd.md', status: 'accepted', revision: docRevisionOfText(prd) },
      release: { path: 'context/product/releases/r2.md', status: 'draft', revision: null },
    },
    backlog: { drafted: null, accepted: null, published: [] }, openQuestions: ['PQ-1'], updatedAt: date,
  });
  write(join(root, 'context/planning/r2/questions.json'), {
    schemaVersion: 1, release: 'r2', questions: [
      { id: 'PQ-1', text: 'Does r2 also refund partially cancelled orders?', recommendedAnswer: 'No, keep partial refunds out of r2.', blocking: true, status: 'open', owner: null, askedAt: date, answer: null, answeredBy: null, resolvedAt: null },
      { id: 'PQ-2', text: 'Which payment provider issues the refunds?', recommendedAnswer: null, blocking: false, status: 'resolved', owner: null, askedAt: date, answer: 'The provider from the MVP.', answeredBy: 'user', resolvedAt: date },
    ],
  });
  const mvpLines = mvp.split('\n');
  const changedLines = mvpLines.map(line => line === 'Orders are unpaid until the payment provider confirms them.' ? 'Orders are unpaid until the payment provider confirms them (up to 30 minutes).' : line);
  const patch = makeDiff('context/product/releases/mvp.md', mvpLines, changedLines);
  const fm = { id: 'D1', change_id: 'delivery', doc: 'release', target: 'context/product/releases/mvp.md', section: 'Constraints and Assumptions', level: 'release',
    base_revision: docRevisionOfText(mvp), patch: 'doc-changes/D1.patch', patch_sha256: revisionHash(patch), reason: 'Payment confirmation can take up to 30 minutes.',
    level_justification: 'The assumption belongs to the release, not to one ticket.', status: 'proposed' };
  write(join(root, 'context/planning/doc-changes/D1.md'), renderChange(fm, { ref: 'files:MVP-002', oldText: mvpLines.join('\n'), newText: changedLines.join('\n') }));
  write(join(root, 'context/planning/doc-changes/D1.patch'), patch);

  write(join(root, 'README.md'), '# Order Desk\n\n<script>alert("repository text")</script>\n');
  write(join(root, 'app.txt'), 'Initial app\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'Initial project');
  const baseSha = git(root, 'rev-parse', 'HEAD').trim();
  git(root, 'worktree', 'add', '-qb', 'cp/delivery', worktree);
  git(root, 'worktree', 'add', '-qb', 'cp/ci-wait', missingWorktree);
  renameSync(missingWorktree, join(base, 'removed-ci-tree'));
  write(join(worktree, 'app.txt'), 'Committed delivery\n');
  git(worktree, 'commit', '-qam', 'Delivery checkpoint');
  const headSha = git(worktree, 'rev-parse', 'HEAD').trim();
  const sha7 = headSha.slice(0, 7);
  const tree = codeTreeHash(worktree, headSha, 'delivery');
  write(join(worktree, 'app.txt'), 'Staged delivery\n');
  git(worktree, 'add', 'app.txt');
  write(join(worktree, 'app.txt'), 'Unstaged delivery\n');
  write(join(worktree, 'new file.txt'), 'Untracked delivery\n');

  const profileHash = revisionHash(profile);
  function run(id, title, ref, extra = {}, dir = join(root, 'context/changes', id)) {
    write(join(dir, 'run.json'), {
      schemaVersion: 2, changeId: id, workflowVersion: 'cp-workflow@2', title, source: { kind: 'ticket', ref, revision: null },
      lightRoute: null, stage: 'intake', status: 'active', blocker: null, attempt: null, currentStep: null,
      repository: { id: 'fixture/order-desk', baseSha, baseBranch: 'main', profileHash },
      pins: { requirements: null, docs: {}, plan: null, planReview: null }, handoffRevision: 0,
      worktree: {}, pr: {}, createdAt: date, updatedAt: date, ...extra,
    });
  }
  function artifact(id, file, value, dir = join(root, 'context/changes', id)) {
    write(join(dir, file), value);
  }
  function events(id, rows, partial = false, dir = join(root, 'context/changes', id)) {
    artifact(id, 'events.jsonl', rows.map(row => JSON.stringify({ at: date, changeId: id, ...row })).join('\n') + '\n' + (partial ? '{"type":' : ''), dir);
  }
  // The runner's frozen snapshot for a ticket: the canonical text, the pins and handoff.json.
  function freeze(id, spec, dir = join(root, 'context/changes', id)) {
    const snapshot = canonical(ticketOf(spec));
    const hash = revisionHash(snapshot);
    const docs = { 'context/product/prd.md': revisionHash(prd), 'context/product/releases/mvp.md': revisionHash(mvp) };
    artifact(id, 'handoff/requirements.md', snapshot, dir);
    artifact(id, 'handoff/docs/product/prd.md', prd, dir);
    artifact(id, 'handoff/docs/product/releases/mvp.md', mvp, dir);
    artifact(id, 'handoff/handoff.json', {
      schemaVersion: 2, changeId: id, revision: 1, dir: 'handoff', requirements: { path: 'handoff/requirements.md', sha256: hash },
      ticket: `files:${spec.key}`, contentHash: null, readinessRecord: null, docs, approval: null, dependencies: spec.deps, adrs: [], frozenAt: date,
    }, dir);
    return { snapshot, hash, docs };
  }

  // Closed and merged, so archived (the runner moves a merged run's folder under the git directory).
  const archive = join(root, '.git/cp/closed/foundation-1795771200000');
  run('foundation', 'Cancel action on an unpaid order', 'files:MVP-001', { stage: 'closed', status: 'closed' }, archive);
  events('foundation', [{ type: 'CLOSED', outcome: 'merged' }], false, archive);

  const waiting = TICKETS.find(spec => spec.key === 'MVP-003');
  const waitingFrozen = freeze('ci-wait', waiting);
  run('ci-wait', 'Receipt page for a cancelled order', 'files:MVP-003', {
    stage: 'pr-checks', status: 'waiting', handoffRevision: 1,
    blocker: { code: 'ci-pending', owner: 'ci', detail: 'Required check still running', clearedBy: 'Required check completes' },
    pins: { requirements: waitingFrozen.hash, docs: waitingFrozen.docs, plan: null, planReview: null },
    worktree: { path: missingWorktree, branch: 'cp/ci-wait' },
    pr: { headSha },
  });
  artifact('malformed', 'run.json', '{invalid run json');
  artifact('new-change', 'change.md', '---\nchange_id: new-change\ntitle: Draft the cancellation email\nstatus: new\n---\n\n# Draft the cancellation email\n');

  const delivering = TICKETS.find(spec => spec.key === 'MVP-002');
  const frozen = freeze('delivery', delivering);
  const requirementsHash = frozen.hash;
  const plan = `---
requirements_sha256: "${requirementsHash}"
base_sha: "${baseSha}"
plan_revision: 1
---

# Delivery plan

## Acceptance Mapping

| AC ID | Step | Verification | Evidence expected |
| --- | --- | --- | --- |
| AC-1 | P1 | ui-qa: /orders | Confirmation screenshot |
| AC-2 | P1 | manual | Support delivery confirmation |
| AC-3 | P1 | ui-qa: /orders | Receipt screenshot |
| AC-4 | P1 | manual | Secondary notification |

## Phase 1: Notify customers

Skill: implement
`;
  const planHash = planRevisionHash(plan);
  run('delivery', 'Deliver cancellation notices', 'files:MVP-002', {
    stage: 'implementing', status: 'blocked', currentStep: 'P2', handoffRevision: 1,
    blocker: { code: 'decision-required', detail: 'Receipt delivery format needs a decision', owner: 'operator', clearedBy: 'Record the chosen receipt format' },
    attempt: { id: 'implement-P2-a2', kind: 'skill', step: 'P2', number: 2, skill: 'cp-implement', startedAt: date, finishedAt: null },
    pins: { requirements: requirementsHash, docs: frozen.docs, plan: planHash, planReview: null },
    lastApprovedPlan: planHash,
    worktree: { path: worktree, branch: 'cp/delivery', lastCheckpoint: headSha, verifiedSha: headSha, verifiedTree: tree },
    pr: { headSha },
  });
  artifact('delivery', 'discovery/questions.json', {
    schemaVersion: 1, changeId: 'delivery',
    questions: [{ id: 'Q-1', text: 'Which receipt format should we use?', blocking: true, status: 'open', owner: 'operator', askedAt: date }],
  });
  artifact('delivery', 'plan.md', plan);
  artifact('delivery', 'evidence/checkpoints/P1.json', { schemaVersion: 1, changeId: 'delivery', step: 'P1', sha: headSha, parent: baseSha, codeTreeHash: tree, plan: planHash });
  const env = JSON.stringify({ schemaVersion: 1, changeId: 'delivery', headSha, codeTreeHash: tree, health: 'pass', profileHash }, null, 2) + '\n';
  const envPath = `evidence/qa-env-${sha7}.json`;
  artifact('delivery', envPath, env);
  const reportPath = `evidence/qa/${sha7}/a1/report.json`;
  const report = {
    schemaVersion: 1, changeId: 'delivery', headSha, qaEnv: { path: envPath, sha256: revisionHash(env) }, snapshot: requirementsHash,
    browserTool: 'browser', result: 'pass',
    criteria: [
      { ac: 'AC-1', result: 'pass', steps: [{ id: 'step-01', action: 'Cancel the order', expected: 'Confirmation', observed: 'Confirmation appeared', screenshot: 'step-01-confirmation.png' }] },
      { ac: 'AC-3', result: 'pass', steps: [{ id: 'step-02', action: 'Open receipt', expected: 'Receipt link', observed: 'Receipt link appeared', screenshot: 'step-02-missing.png' }] },
    ],
  };
  artifact('delivery', reportPath, report);
  artifact('delivery', `evidence/qa/${sha7}/a1/step-01-confirmation.png`, png);
  const oldTree = codeTreeHash(root, baseSha, 'delivery');
  artifact('delivery', `evidence/qa-manual-${baseSha.slice(0, 7)}.json`, {
    schemaVersion: 1, changeId: 'delivery', headSha: baseSha, codeTreeHash: oldTree,
    entries: [{ ac: 'AC-2', result: 'pass', by: 'Fixture operator', note: 'Checked before the retry', at: date }],
  });
  events('delivery', [
    { type: 'FROZEN', dir: 'handoff', ticket: 'files:MVP-002' },
    { type: 'QA_RECORDED', manual: true, ac: 'AC-2', result: 'pass', by: 'Fixture operator', tree: oldTree, plan: planHash },
    { type: 'COMMIT_COMPLETED', kind: 'checkpoint', step: 'P1', sha: headSha },
    { type: 'QA_RECORDED', report: reportPath, sha256: revisionHash(JSON.stringify(report, null, 2) + '\n'), headSha, result: 'pass', tree, plan: planHash },
    { type: 'ATTEMPT_STARTED', attempt: 'implement-P2-a1', kind: 'skill', intent: 'cp-implement P2' },
    { type: 'GUARD_RESULT', gate: 'I5', result: 'return', reasons: ['Receipt format verification failed'] },
    { type: 'ATTEMPT_FINISHED', attempt: 'implement-P2-a1', outcome: 'failed' },
    { type: 'ATTEMPT_STARTED', attempt: 'implement-P2-a2', kind: 'skill', intent: 'cp-implement P2' },
  ], true);
  git(root, 'add', 'context/changes');
  git(root, 'commit', '-qm', 'Record fixture changes in primary checkout');
  return { root, worktree, missingWorktree };
}
