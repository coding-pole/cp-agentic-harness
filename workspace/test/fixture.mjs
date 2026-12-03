import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { profileYaml, roadmapText } from '../../harness/test/helpers.mjs';
import { revisionHash } from '../../harness/lib/util.mjs';
import { planRevisionHash } from '../../harness/lib/markdown.mjs';
import { codeTreeHash } from '../../harness/lib/git.mjs';

export const git = (root, ...args) => execFileSync('git', ['--no-optional-locks', ...args], {
  cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
});

export function write(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value, null, 2) + '\n');
}

const date = '2026-11-27T12:00:00Z';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQz/QEAAGsAOIb3MWuAAAAAElFTkSuQmCC', 'base64');

export async function createFixture(directory) {
  const base = realpathSync(directory);
  const root = join(base, 'project');
  const worktree = join(base, 'delivery-tree');
  const missingWorktree = join(base, 'ci-tree');
  mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'workspace@example.invalid');
  git(root, 'config', 'user.name', 'Workspace Fixture');
  git(root, 'config', 'commit.gpgSign', 'false');
  git(root, 'config', 'core.hooksPath', '/dev/null');
  const approvedPrd = '---\nproject: Order Desk\nversion: 1\nstatus: locked\n---\n\n# Product requirements\n\nSend one cancellation notice.\n';
  const currentPrd = approvedPrd.replace('version: 1', 'version: 2').replace('Send one cancellation notice.', 'Send a cancellation notice and a receipt.');
  const roadmap = roadmapText({
    prd: revisionHash(currentPrd),
    statuses: { 'M-1/S-1': 'done', 'M-1/S-2': 'in-progress' },
    deps: { 'M-2/S-1': 'relates M-1/S-2' },
    extra: '### M-2/S-2: Export cancellations\n- Status: planned\n- Outcome: Download cancelled orders.\n- Dependencies: blocks M-1/S-2\n',
  });
  const profile = profileYaml();
  write(join(root, '.cp/repository-profile.yaml'), profile);
  write(join(root, 'context/foundation/prd.md'), currentPrd);
  write(join(root, 'context/foundation/roadmap.md'), roadmap);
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

  function run(id, title, source, extra = {}) {
    write(join(root, 'context/changes', id, 'run.json'), {
      schemaVersion: 1, changeId: id, workflowVersion: 'cp-workflow@1', title, source,
      stage: 'requirements', status: 'active', blocker: null, attempt: null, currentStep: null,
      repository: { id: 'fixture/order-desk', baseSha, baseBranch: 'main', profileHash: revisionHash(profile) },
      pins: {}, worktree: {}, pr: {}, createdAt: date, updatedAt: date, ...extra,
    });
  }
  function artifact(id, file, value) {
    write(join(root, 'context/changes', id, file), value);
  }
  function events(id, rows, partial = false) {
    artifact(id, 'events.jsonl', rows.map(row => JSON.stringify({ at: date, changeId: id, ...row })).join('\n') + '\n' + (partial ? '{"type":' : ''));
  }

  run('foundation', 'Cancel unpaid orders', { kind: 'idea', ref: 'roadmap slice M-1/S-1' }, { stage: 'closed', status: 'closed' });
  events('foundation', [{ type: 'CLOSED', outcome: 'merged' }]);
  run('ci-wait', 'Wait for CI', { kind: 'ticket', ref: 'LIN-33' }, {
    stage: 'ci', status: 'waiting',
    blocker: { code: 'ci-pending', owner: 'ci', detail: 'Required check still running', clearedBy: 'Required check completes' },
    worktree: { path: missingWorktree, branch: 'cp/ci-wait' },
    pr: { headSha },
  });
  artifact('ci-wait', 'requirements/ticket.md', `---
change_id: ci-wait
dependencies: [{ref: "LIN-32", kind: blocks, satisfied: false, evidence: null}]
---

# CI follow-up

## Outcome

Ship the receipt.
`);
  artifact('malformed', 'run.json', '{invalid run json');
  artifact('new-change', 'change.md', '---\nchange_id: new-change\ntitle: Draft the cancellation email\nstatus: new\n---\n\n# Draft the cancellation email\n');

  const requirements = `---
change_id: delivery
source_ref: LIN-32
prd_revision: "${revisionHash(approvedPrd)}"
roadmap_revision: "${revisionHash(roadmap)}"
milestone: M-1
slice: M-1/S-2
dependencies: [{ref: "M-1/S-1", kind: blocks, satisfied: true, evidence: "Merged foundation"}, {ref: "Outside delivery team", kind: relates, satisfied: false, evidence: null}]
---

# Deliver cancellation notices

## Outcome

Customers know their order was cancelled.

## Acceptance Criteria

- **AC-1** See cancellation confirmation.
- **AC-2** Support can confirm delivery.
- **AC-3** See a receipt link.
- **AC-4** Verify the secondary notification manually.
`;
  const requirementsHash = revisionHash(requirements);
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
  run('delivery', 'Deliver cancellation notices', { kind: 'ticket', ref: 'LIN-32' }, {
    stage: 'implementing', status: 'blocked', currentStep: 'P2',
    blocker: { code: 'decision-required', detail: 'Receipt delivery format needs a decision', owner: 'operator', clearedBy: 'Record the chosen receipt format' },
    attempt: { id: 'implement-P2-a2', kind: 'skill', step: 'P2', number: 2, skill: 'cp-implement', startedAt: date, finishedAt: null },
    pins: { requirements: requirementsHash, prd: revisionHash(approvedPrd), roadmap: revisionHash(roadmap), plan: planHash },
    lastApprovedPlan: planHash, handoffRevision: 1,
    worktree: { path: worktree, branch: 'cp/delivery', lastCheckpoint: headSha, verifiedSha: headSha, verifiedTree: tree },
    pr: { headSha },
  });
  artifact('delivery', 'discovery/questions.json', {
    schemaVersion: 1, changeId: 'delivery',
    questions: [{ id: 'Q-1', text: 'Which receipt format should we use?', blocking: true, status: 'open', owner: 'operator', askedAt: date }],
  });
  artifact('delivery', 'requirements/ticket.md', requirements);
  artifact('delivery', 'handoff/requirements.md', requirements);
  artifact('delivery', 'handoff/prd.md', approvedPrd);
  artifact('delivery', 'handoff/roadmap.md', roadmap);
  artifact('delivery', 'handoff/handoff.json', { schemaVersion: 1, changeId: 'delivery', requirements: { path: 'handoff/requirements.md', sha256: requirementsHash }, prd: { path: 'handoff/prd.md', sha256: revisionHash(approvedPrd) } });
  artifact('delivery', 'plan.md', plan);
  artifact('delivery', 'evidence/checkpoints/P1.json', { schemaVersion: 1, changeId: 'delivery', step: 'P1', sha: headSha, parent: baseSha, codeTreeHash: tree, plan: planHash });
  const env = JSON.stringify({ schemaVersion: 1, changeId: 'delivery', headSha, codeTreeHash: tree, health: 'pass', profileHash: revisionHash(profile) }, null, 2) + '\n';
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
    { type: 'SLICE_SELECTED', milestone: 'M-1', slice: 'M-1/S-2' },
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
