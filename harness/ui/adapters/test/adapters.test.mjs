import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createFixture, git } from '../../test/fixture.mjs';
import { listDocuments, listWorktrees, readDocument, readWorktree, worktreeId } from '../index.mjs';

const scratch = [];
after(async () => Promise.all(scratch.map(path => rm(path, { recursive: true, force: true }))));

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-adapters-'));
  scratch.push(dir);
  return createFixture(await realpath(dir));
}

function recordsFor(f) {
  return [
    { id: 'delivery', runPath: 'context/changes/delivery', worktreePath: f.worktree, worktreeBranch: 'cp/delivery' },
    { id: 'ci-wait', runPath: 'context/changes/ci-wait', worktreePath: f.missingWorktree, worktreeBranch: 'cp/ci-wait' },
  ];
}

test('catalog opens the pinned PRD snapshot after the current PRD changes', async t => {
  const f = await fixture(t);
  const records = recordsFor(f);
  const { documents } = await listDocuments(f.root, records);
  const current = documents.find(doc => doc.id === 'context/foundation/prd.md');
  const approved = documents.find(doc => doc.id === 'context/changes/delivery/handoff/prd.md');
  const approvedRequirements = documents.find(doc => doc.id === 'context/changes/delivery/handoff/requirements.md');
  const approvedRoadmap = documents.find(doc => doc.id === 'context/changes/delivery/handoff/roadmap.md');
  const ticket = documents.find(doc => doc.id === 'context/changes/delivery/requirements/ticket.md');

  assert.equal(current?.role, 'current');
  assert.equal(approved?.role, 'approved');
  assert.equal(approved?.counterpartId, current.id);
  assert.equal(current?.counterpartId, approved.id);
  assert.equal(approvedRequirements?.role, 'approved');
  assert.equal(approvedRoadmap?.role, 'approved');
  assert.equal(ticket?.role, 'draft');
  assert.match(approved.revision, /^sha256:[a-f0-9]{64}$/);

  const frozen = await readDocument(f.root, records, approved.id);
  const latest = await readDocument(f.root, records, current.id);
  assert.match(frozen.content, /Send one cancellation notice\./);
  assert.doesNotMatch(frozen.content, /Send a cancellation notice and a receipt\./);
  assert.match(latest.content, /Send a cancellation notice and a receipt\./);
  assert.equal(await readDocument(f.root, records, '../../etc/passwd'), null);
});

test('catalog includes README and leaves an unapproved PRD snapshot labeled draft', async t => {
  const f = await fixture(t);
  const rec = { id: 'delivery', runPath: 'context/changes/delivery' };
  const runPath = join(f.root, rec.runPath, 'run.json');
  const run = JSON.parse(await readFile(runPath, 'utf8'));
  run.pins.prd = 'sha256:wrong-pin';
  await writeFile(runPath, JSON.stringify(run));
  const currentPrdPath = join(f.root, 'context/foundation/prd.md');
  await writeFile(currentPrdPath, (await readFile(currentPrdPath, 'utf8')).replace('status: locked', 'status: draft'));
  const { documents } = await listDocuments(f.root, [rec]);
  assert.ok(documents.some(doc => doc.id === 'README.md'));
  assert.equal(documents.find(doc => doc.id === 'context/foundation/prd.md')?.role, 'draft');
  assert.equal(documents.find(doc => doc.id === 'context/changes/delivery/handoff/prd.md')?.role, 'draft');
  assert.equal(documents.find(doc => doc.id === 'context/changes/delivery/requirements/ticket.md')?.role, 'draft');
});

test('registered worktree views report clean, staged, unstaged, and untracked states', async t => {
  const f = await fixture(t);
  const cleanPath = `${f.root}-clean`;
  git(f.root, 'worktree', 'add', '--detach', cleanPath, 'HEAD');
  const records = recordsFor(f);
  const { worktrees } = await listWorktrees(f.root, records);
  const delivery = worktrees.find(tree => tree.path === f.worktree);
  const primary = worktrees.find(tree => tree.path === cleanPath);
  assert.equal(delivery.available, true);
  assert.equal(delivery.branch, 'cp/delivery');
  assert.equal(primary.available, true);
  assert.equal(primary.detached, true);
  assert.deepEqual((await readWorktree(f.root, records, primary.id, 'status')).entries, []);

  const status = await readWorktree(f.root, records, delivery.id, 'status');
  assert.equal(status.available, true);
  assert.ok(status.entries.some(entry => entry.path === 'app.txt' && entry.index === 'M'));
  assert.ok(status.entries.some(entry => entry.path === 'app.txt' && entry.worktree === 'M'));
  assert.ok(status.entries.some(entry => entry.path === 'new file.txt' && entry.worktree === '?'));
  const staged = await readWorktree(f.root, records, delivery.id, 'staged');
  const unstaged = await readWorktree(f.root, records, delivery.id, 'unstaged');
  assert.match(staged.text, /Committed delivery/);
  assert.match(staged.text, /Staged delivery/);
  assert.match(unstaged.text, /Staged delivery/);
  assert.match(unstaged.text, /Unstaged delivery/);
  assert.equal(staged.truncated, false);
});

test('detached Git worktrees are enumerated as detached and available', async t => {
  const f = await fixture(t);
  const detachedRoot = await realpath(await mkdtemp(join(tmpdir(), 'workspace-detached-')));
  scratch.push(detachedRoot);
  const detachedPath = join(detachedRoot, 'detached');
  git(f.root, 'worktree', 'add', '--detach', detachedPath, 'HEAD');
  const { worktrees } = await listWorktrees(f.root, []);
  const detached = worktrees.find(tree => tree.path === detachedPath);
  assert.equal(detached?.detached, true);
  assert.equal(detached?.branch, '(detached)');
  assert.equal(detached?.available, true);
});

test('missing recorded worktrees remain visible but unavailable', async t => {
  const f = await fixture(t);
  const records = recordsFor(f);
  const { worktrees } = await listWorktrees(f.root, records);
  const missing = worktrees.find(tree => tree.path === f.missingWorktree);
  assert.equal(missing?.available, false);
  assert.equal(missing?.branch, 'cp/ci-wait');
  assert.deepEqual(await readWorktree(f.root, records, missing.id, 'status'), {
    available: false, entries: [], text: '', truncated: false, message: 'This recorded worktree is unavailable.',
  });
});

test('large diffs are bounded and carry the truncation flag', async t => {
  const f = await fixture(t);
  const records = recordsFor(f);
  const { worktrees } = await listWorktrees(f.root, records);
  const delivery = worktrees.find(tree => tree.path === f.worktree);
  await writeFile(join(f.worktree, 'app.txt'), 'x'.repeat(700 * 1024));
  const diff = await readWorktree(f.root, records, delivery.id, 'unstaged');
  assert.equal(diff.available, true);
  assert.equal(diff.truncated, true);
  assert.ok(Buffer.byteLength(diff.text) <= 512 * 1024);
  assert.match(diff.message, /truncated/);
});

test('recorded paths replaced by a symlink or another Git checkout are not read', async t => {
  const f = await fixture(t);
  const other = join(f.root, 'other-repo');
  await mkdir(other);
  git(other, 'init', '-q', '-b', 'main');
  git(other, 'config', 'user.email', 'workspace@example.invalid');
  git(other, 'config', 'user.name', 'Workspace Fixture');
  await writeFile(join(other, 'secret.txt'), 'private tree');
  git(other, 'add', '.');
  git(other, 'commit', '-qm', 'Other repo');
  const records = recordsFor(f);
  const dest = f.missingWorktree;
  await symlink(other, dest);
  const { worktrees } = await listWorktrees(f.root, records);
  const missing = worktrees.find(tree => tree.path === dest);
  assert.equal(missing?.available, false);
  const result = await readWorktree(f.root, records, worktreeId(dest), 'status');
  assert.equal(result.available, false);
  assert.doesNotMatch(result.text, /private tree/);
});

test('Git overrides cannot redirect reads, and configured process filters are never run', async t => {
  const f = await fixture(t);
  const records = recordsFor(f);
  const sentinel = join(f.root, 'filter-ran');
  await writeFile(join(f.worktree, '.gitattributes'), 'app.txt filter=sentinel\n');
  git(f.worktree, 'config', 'filter.sentinel.process', `touch ${sentinel}`);
  git(f.worktree, 'config', 'filter.sentinel.required', 'true');
  const previous = Object.fromEntries(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'].map(key => [key, process.env[key]]));
  Object.assign(process.env, { GIT_DIR: f.root, GIT_WORK_TREE: f.root, GIT_INDEX_FILE: join(f.root, 'bogus-index'), GIT_COMMON_DIR: f.root });
  try {
    const { worktrees } = await listWorktrees(f.root, records);
    const tree = worktrees.find(item => item.path === f.worktree);
    assert.equal(tree.available, true);
    const status = await readWorktree(f.root, records, tree.id, 'status');
    const diff = await readWorktree(f.root, records, tree.id, 'unstaged');
    assert.equal(status.available, true);
    assert.equal(diff.available, true);
    assert.equal((await readFile(sentinel).catch(() => null)), null);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
