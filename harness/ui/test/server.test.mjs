import assert from 'node:assert/strict';
import { get } from 'node:http';
import { mkdir, readFile, realpath, rename, symlink, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFixture, git, write } from './fixture.mjs';
import { launch, snapshot, temp } from './support.mjs';

const api = async (url, path) => {
  const response = await fetch(url + '/api/' + path);
  assert.equal(response.status, 200, `${path}: ${response.status === 200 ? '' : await response.text()}`);
  return response.json();
};

test('real change agrees with its canonical run', {
  skip: !process.env.WORKSPACE_REAL_ROOT || !process.env.WORKSPACE_REAL_CHANGE,
}, async t => {
  const root = await realpath(process.env.WORKSPACE_REAL_ROOT);
  const id = process.env.WORKSPACE_REAL_CHANGE;
  assert.match(id, /^[a-z0-9][a-z0-9-]*$/);
  const runFile = join(root, 'context', 'changes', id, 'run.json');
  const before = await readFile(runFile);
  const expected = JSON.parse(before);
  const url = await launch(t, root);
  const { changes } = await api(url, 'changes');
  assert.ok(changes.some(change => change.id === id));
  const detail = await api(url, 'changes/' + id);
  assert.equal(detail.stage, expected.stage);
  assert.equal(detail.status, expected.status);
  if (expected.blocker) {
    const { code, detail: message, clearedBy, owner } = expected.blocker;
    assert.deepEqual(detail.blocker, { code, detail: message, resolution: clearedBy, owner });
  } else {
    assert.equal(detail.blocker, null);
  }
  if (expected.worktree?.path) {
    const { worktrees } = await api(url, 'worktrees');
    assert.equal(worktrees.find(tree => tree.id === detail.worktreeId)?.path, expected.worktree.path);
  }
  assert.deepEqual(await readFile(runFile), before);
});

test('normal launch reads all six operator workflows without changing either checkout', async t => {
  const fixture = await createFixture(await temp(t));
  write(join(fixture.root, '.cp/harness/lib/roadmap.mjs'), 'throw Error("Selected checkout code was executed");\n');
  const before = await snapshot(fixture);
  const url = await launch(t, fixture.root);
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(await page.text(), /Harness workspace/);
  assert.equal((await fetch(url, { method: 'POST' })).status, 405);
  const foreignHostStatus = await new Promise((resolve, reject) => {
    get(url, { headers: { Host: 'external.invalid' } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(foreignHostStatus, 403);

  const { changes } = await api(url, 'changes');
  assert.equal(changes.find(change => change.id === 'delivery').blocker.owner, 'operator');
  assert.equal(changes.find(change => change.id === 'ci-wait').blocker.owner, 'ci');
  assert.ok(changes.some(change => change.id === 'new-change'));
  const detail = await api(url, 'changes/delivery');
  assert.equal(detail.stage, 'implementing');
  assert.equal(detail.status, 'blocked');
  assert.match(detail.decision.question, /Which receipt format/);
  assert.match(detail.blocker.resolution, /chosen receipt format/);
  assert.ok(detail.prerequisites.some(edge => edge.changeId === 'foundation'));
  assert.ok(detail.dependents.some(edge => edge.changeId === 'ci-wait'));
  assert.ok(detail.prerequisites.some(edge => edge.label === 'Outside delivery team' && !edge.changeId));

  const { milestones } = await api(url, 'roadmap');
  assert.deepEqual(milestones.map(milestone => milestone.slices.length), [2, 2]);
  const slices = milestones.flatMap(milestone => milestone.slices);
  assert.deepEqual(slices.map(slice => slice.status), ['done', 'in-progress', 'planned', 'planned']);
  assert.deepEqual(slices.filter(slice => slice.eligibility.eligible).map(slice => slice.id), ['M-2/S-1']);
  assert.deepEqual(slices.find(slice => slice.id === 'M-2/S-1').changeIds, []);

  const byAc = Object.fromEntries(detail.acceptance.map(row => [row.id, row]));
  assert.match(byAc['AC-1'].criterion, /confirmation/i);
  assert.match(byAc['AC-1'].plan.check, /ui-qa/);
  assert.equal(byAc['AC-1'].status, 'passing');
  assert.equal(byAc['AC-2'].status, 'stale');
  assert.equal(byAc['AC-3'].status, 'missing-screenshot');
  assert.equal(byAc['AC-4'].status, 'missing');
  const screenshot = byAc['AC-1'].evidence.find(item => item.documentId?.endsWith('.png'));
  assert.ok(screenshot);
  assert.equal((await api(url, 'documents/' + encodeURIComponent(screenshot.documentId))).mediaType, 'image/png');

  const attempts = detail.attempts.filter(attempt => /^implement-P2/.test(attempt.id));
  assert.deepEqual(attempts.map(attempt => attempt.id), ['implement-P2-a1', 'implement-P2-a2']);
  assert.match(attempts[0].summary, /verification failed/i);
  assert.equal(detail.checkpoint, git(fixture.worktree, 'rev-parse', 'HEAD').trim());
  assert.ok(detail.diagnostics.length);

  const catalog = await api(url, 'documents');
  const current = catalog.documents.find(document => document.path === 'context/foundation/prd.md');
  assert.match((await api(url, 'documents/' + encodeURIComponent(current.id))).content, /notice and a receipt/);
  const approved = detail.documents.find(document => document.role === 'approved' && document.path.endsWith('/prd.md'));
  assert.equal(approved.counterpartId, current.id);
  assert.match((await api(url, 'documents/' + encodeURIComponent(approved.id))).content, /one cancellation notice/);
  const waiting = await api(url, 'changes/ci-wait');
  assert.ok(waiting.documents.some(document => document.role === 'draft'));
  assert.ok(!waiting.documents.some(document => document.role === 'approved'));

  const { worktrees } = await api(url, 'worktrees');
  assert.equal(worktrees.find(tree => tree.id === detail.worktreeId).path, fixture.worktree);
  assert.equal(worktrees.find(tree => tree.primary).path, fixture.root);
  const treePath = id => 'worktrees/' + encodeURIComponent(id);
  const status = await api(url, treePath(detail.worktreeId) + '/status');
  assert.ok(status.entries.some(entry => entry.path === 'app.txt' && entry.index === 'M' && entry.worktree === 'M'));
  assert.ok(status.entries.some(entry => entry.path === 'new file.txt' && entry.index === '?'));
  assert.match((await api(url, treePath(detail.worktreeId) + '/staged')).text, /\+Staged delivery/);
  assert.match((await api(url, treePath(detail.worktreeId) + '/unstaged')).text, /\+Unstaged delivery/);
  assert.equal((await api(url, treePath(waiting.worktreeId) + '/status')).available, false);
  assert.deepEqual(await snapshot(fixture), before);
});

test('empty root, missing ID, and an out-of-root symlink remain isolated', async t => {
  const dir = await temp(t);
  const root = join(dir, 'empty');
  write(join(root, 'README.md'), '# Empty project\n');
  const url = await launch(t, root);
  assert.deepEqual((await api(url, 'changes')).changes, []);
  assert.deepEqual((await api(url, 'roadmap')).milestones, []);
  assert.equal((await fetch(url + '/api/changes/absent')).status, 404);
  const outside = join(dir, 'private.md');
  write(outside, 'outside workspace');
  const symlinkPath = join(root, 'context/foundation/prd.md');
  write(join(root, 'context/foundation/.keep'), '');
  await symlink(outside, symlinkPath);
  const documents = await api(url, 'documents');
  assert.ok(documents.documents.every(document => document.path !== 'context/foundation/prd.md'));
  for (const path of ['context/foundation/prd.md', '../private.md', '/etc/passwd']) {
    assert.equal((await fetch(url + '/api/documents/' + encodeURIComponent(path))).status, 404);
  }
});

test('merged archive preserves a dependency identity beside a malformed run', async t => {
  const { root } = await createFixture(await temp(t));
  const archive = join(root, '.git', 'cp', 'closed');
  await mkdir(archive, { recursive: true });
  await rename(join(root, 'context/changes/foundation'), join(archive, 'foundation-1795771200000'));
  write(join(root, 'context/changes/malformed/run.json'), {
    changeId: 'malformed', source: { kind: 'idea', ref: 42 }, stage: { unexpected: true },
  });
  const url = await launch(t, root);
  const { changes } = await api(url, 'changes');
  assert.equal(changes.find(change => change.id === 'malformed').status, 'malformed');
  const delivery = await api(url, 'changes/delivery');
  const dependency = delivery.prerequisites.find(edge => edge.label === 'M-1/S-1');
  assert.equal(dependency.changeId, 'foundation');
  assert.equal((await api(url, 'changes/' + dependency.changeId)).status, 'closed');
  assert.ok((await api(url, 'roadmap')).milestones[0].slices[0].changeIds.includes('foundation'));
});

test('/api/version returns a fingerprint that changes after a run-file change', async t => {
  const { root } = await createFixture(await temp(t));
  const url = await launch(t, root);
  const first = await api(url, 'version');
  assert.equal(typeof first.version, 'string');
  assert.deepEqual(await api(url, 'version'), first);
  const runFile = join(root, 'context/changes/delivery/run.json');
  write(runFile, { ...JSON.parse(await readFile(runFile, 'utf8')), updatedAt: '2027-01-01T00:00:00Z' });
  const later = new Date(Date.now() + 5000);
  await utimes(runFile, later, later);
  assert.notEqual((await api(url, 'version')).version, first.version);
});
