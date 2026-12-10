import assert from 'node:assert/strict';
import { readFile, utimes } from 'node:fs/promises';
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

});

test('S10-AC-4: editing a document, a ticket, a readiness record, planning state or the tracker cache changes the fingerprint', async t => {
  const { root } = await createFixture(await temp(t));
  let last = await fingerprint(root);
  const edit = async (path, change) => {
    const file = join(root, path);
    const before = await readFile(file, 'utf8').catch(() => '');
    write(file, change(before));
    await bump(file);
    const next = await fingerprint(root);
    assert.notEqual(next, last, path);
    last = next;
  };
  await edit('context/product/prd.md', text => text.replace('small shops', 'small online shops'));
  await edit('context/tech/stack.md', text => `${text}\nMore.\n`);
  await edit('context/product/releases/mvp.md', text => `${text}\nMore.\n`);
  await edit('context/backlog/mvp/MVP-004.md', text => text.replace('Confirm before cancelling', 'Confirm before cancelling an order'));
  await edit('context/readiness/MVP-004.json', text => text.replace('"approvedAt"', ' "approvedAt"'));
  await edit('context/planning/r2/questions.json', text => text.replace('"open"', '"resolved"'));
  await edit('context/tracker-cache/github.json', () => '{"tickets":[]}\n');
  await edit('.cp/repository-profile.yaml', text => `${text}# note\n`);
  assert.equal(await fingerprint(root), last, 'stable when nothing changed');
});
