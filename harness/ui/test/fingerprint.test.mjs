import assert from 'node:assert/strict';
import { utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFixture, git, write } from './fixture.mjs';
import { temp } from './support.mjs';
import { fingerprint } from '../fingerprint.mjs';

const bump = async file => { const t = new Date(Date.now() + 5000); await utimes(file, t, t); };

test('fingerprint is stable without changes and moves with what the readers use', async t => {
  const fixture = await createFixture(await temp(t));
  const { root, worktree } = fixture;
  const base = await fingerprint(root);
  assert.match(base, /^sha256:[0-9a-f]{64}$/);
  assert.equal(await fingerprint(root), base);

  write(join(root, 'notes.txt'), 'not read by the UI\n');
  assert.equal(await fingerprint(root), base, 'unrelated file');

  const runFile = join(root, 'context/changes/delivery/run.json');
  write(runFile, { ...JSON.parse(await (await import('node:fs/promises')).readFile(runFile, 'utf8')), updatedAt: '2027-01-01T00:00:00Z' });
  await bump(runFile);
  const afterRun = await fingerprint(root);
  assert.notEqual(afterRun, base);

  write(join(root, 'added.txt'), 'x\n');
  git(root, 'add', 'added.txt');
  const afterIndex = await fingerprint(root);
  assert.notEqual(afterIndex, afterRun, 'primary index');

  write(join(worktree, 'wt-added.txt'), 'x\n');
  git(worktree, 'add', 'wt-added.txt');
  const afterTree = await fingerprint(root);
  assert.notEqual(afterTree, afterIndex, 'linked worktree index');

  const roadmap = join(root, 'context/foundation/roadmap.md');
  write(roadmap, '# Roadmap changed\n');
  await bump(roadmap);
  assert.notEqual(await fingerprint(root), afterTree, 'roadmap');
});
