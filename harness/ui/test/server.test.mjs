import assert from 'node:assert/strict';
import { get } from 'node:http';
import { chmod, mkdir, readFile, readdir, realpath, symlink, utimes } from 'node:fs/promises';
import { join, relative } from 'node:path';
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

test('normal launch reads the v2 sample and the run views without changing either checkout', async t => {
  const fixture = await createFixture(await temp(t));
  write(join(fixture.root, '.cp/harness/lib/docs.mjs'), 'throw Error("Selected checkout code was executed");\n');
  const before = await snapshot(fixture);
  const url = await launch(t, fixture.root);
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(await page.text(), /Harness UI/);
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
  assert.ok((await api(url, 'changes/foundation')).dependents.some(edge => edge.changeId === 'delivery'));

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

  // Change evidence is not in the v2 document list, but its ids still open through the catalog.
  const approved = detail.documents.find(document => document.role === 'approved' && document.path.endsWith('/handoff/requirements.md'));
  assert.ok(approved);
  assert.match((await api(url, 'documents/' + encodeURIComponent(approved.id))).content, /Customers know their order was cancelled/);
  assert.match((await api(url, 'documents/README.md')).content, /<script>alert/);
  const waiting = await api(url, 'changes/ci-wait');
  assert.ok(waiting.documents.some(document => document.role === 'approved'));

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

test('S10-AC-1: the four v2 endpoints return the contract shapes for the sample', async t => {
  const fixture = await createFixture(await temp(t));
  const before = await snapshot(fixture);
  const url = await launch(t, fixture.root);

  const documents = await api(url, 'documents');
  assert.deepEqual(Object.keys(documents).sort(), ['diagnostics', 'documents']);
  for (const document of documents.documents) {
    assert.deepEqual(Object.keys(document).sort(), ['changedSinceAccepted', 'kind', 'path', 'status', 'version', 'warnings']);
  }
  assert.equal(documents.documents.length, 7);
  const prd = await api(url, 'documents/' + encodeURIComponent('context/product/prd.md'));
  assert.equal(prd.kind, 'prd');
  assert.match(prd.content, /## Vision/);
  assert.equal(prd.history.length, 2);

  const { releases } = await api(url, 'releases');
  assert.deepEqual(releases.map(release => release.id), ['mvp', 'r2']);
  const mvp = (await api(url, 'releases/mvp')).release;
  assert.deepEqual(mvp.epics.map(epic => epic.id), ['E-1', 'E-2', 'E-3']);
  assert.equal((await fetch(url + '/api/releases/absent')).status, 404);

  const backlog = await api(url, 'backlog');
  assert.deepEqual(Object.keys(backlog).sort(), ['diagnostics', 'parallel', 'tickets', 'tracker']);
  for (const ticket of backlog.tickets) {
    for (const key of ['ref', 'key', 'title', 'release', 'epic', 'status', 'readiness', 'dependencies', 'blocked', 'blockedBy', 'run', 'runs', 'eligibility']) assert.ok(key in ticket, `${ticket.key}: ${key}`);
  }
  const planning = await api(url, 'planning');
  assert.deepEqual(Object.keys(planning).sort(), ['diagnostics', 'docChanges', 'planning']);
  assert.equal(planning.planning[0].release, 'r2');

  assert.equal((await fetch(url + '/api/roadmap')).status, 404);
  assert.deepEqual(await snapshot(fixture), before);
});

test('S10-AC-3: serving every view spawns no tracker tool and makes no outbound call', async t => {
  const fixture = await createFixture(await temp(t));
  const bin = join(await temp(t), 'bin');
  const log = join(bin, 'calls.log');
  for (const tool of ['gh', 'linear', 'curl', 'wget']) {
    write(join(bin, tool), `#!/bin/sh\necho "${tool} $@" >> "${log}"\nexit 1\n`);
    await chmod(join(bin, tool), 0o755);
  }
  // Both tracker kinds, with and without a cache, are served from files.
  for (const kind of ['files', 'github', 'linear']) {
    const profile = join(fixture.root, '.cp/repository-profile.yaml');
    write(profile, (await readFile(profile, 'utf8')).replace(/tracker: \{ kind: \w+ \}/, `tracker: { kind: ${kind} }`));
    const url = await launch(t, fixture.root, { PATH: `${bin}:${process.env.PATH}`, HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9' });
    for (const path of ['changes', 'changes/delivery', 'documents', 'releases', 'releases/mvp', 'backlog', 'planning', 'worktrees', 'version', 'project']) await api(url, path);
  }
  assert.equal(await readFile(log, 'utf8').catch(() => ''), '');
  // The UI code itself names no tracker tool or network client.
  const sources = [];
  const walk = async dir => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'test') await walk(path); } else if (/\.mjs$/.test(entry.name)) sources.push(path);
    }
  };
  await walk(new URL('..', import.meta.url).pathname);
  for (const path of sources.filter(path => !path.endsWith('public/app.mjs'))) {
    const code = await readFile(path, 'utf8');
    assert.doesNotMatch(code, /(?:execFile|execFileSync|spawn|spawnSync|exec)\(\s*['"`](?!git['"`])/, `${path} spawns something other than git`);
    assert.doesNotMatch(code, /node:(?:https|net|tls|dns|dgram)['"]|\bfetch\(/, `${path} can reach the network`);
    if (!path.endsWith('/server.mjs')) assert.doesNotMatch(code, /node:http['"]/, `${path} opens an HTTP client or server`);
  }
});

test('S10-AC-2: there is no Roadmap view or roadmap code in the UI', async t => {
  const fixture = await createFixture(await temp(t));
  const url = await launch(t, fixture.root);
  assert.equal((await fetch(url + '/api/roadmap')).status, 404);
  const hits = [];
  const walk = async dir => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (!path.includes('/adapters/') && /roadmap/i.test(await readFile(path, 'utf8'))) hits.push(relative(new URL('..', import.meta.url).pathname, path));
    }
  };
  await walk(new URL('..', import.meta.url).pathname);
  // This test names the word itself; the adapters keep a v1 change-evidence catalog (see the completion record).
  assert.deepEqual(hits.filter(hit => hit !== 'test/server.test.mjs'), []);
  const nav = await (await fetch(url)).text();
  assert.doesNotMatch(nav, /Roadmap/i);
  assert.match(nav, /#releases[\s\S]*#backlog[\s\S]*#docs/);
});

test('an empty root, a missing ID and out-of-root symlinks remain isolated', async t => {
  const dir = await temp(t);
  const root = join(dir, 'empty');
  write(join(root, 'README.md'), '# Empty project\n');
  const url = await launch(t, root);
  assert.deepEqual((await api(url, 'changes')).changes, []);
  assert.deepEqual((await api(url, 'documents')).documents, []);
  assert.deepEqual((await api(url, 'releases')).releases, []);
  assert.deepEqual((await api(url, 'backlog')).tickets, []);
  assert.deepEqual((await api(url, 'planning')).planning, []);
  assert.equal((await fetch(url + '/api/changes/absent')).status, 404);
  const outside = join(dir, 'private.md');
  write(outside, 'outside workspace');
  write(join(root, 'context/product/.keep'), '');
  await symlink(outside, join(root, 'context/product/prd.md'));
  await mkdir(join(root, 'context/backlog/mvp'), { recursive: true });
  await symlink(outside, join(root, 'context/backlog/mvp/MVP-001.md'));
  assert.deepEqual((await api(url, 'documents')).documents, []);
  assert.deepEqual((await api(url, 'backlog')).tickets, []);
  for (const path of ['context/product/prd.md', '../private.md', '/etc/passwd']) {
    assert.equal((await fetch(url + '/api/documents/' + encodeURIComponent(path))).status, 404);
  }
});

test('an archived merged run keeps its dependency identity beside a malformed run', async t => {
  const { root } = await createFixture(await temp(t));
  write(join(root, 'context/changes/malformed/run.json'), {
    changeId: 'malformed', source: { kind: 'idea', ref: 42 }, stage: { unexpected: true },
  });
  const url = await launch(t, root);
  const { changes } = await api(url, 'changes');
  assert.equal(changes.find(change => change.id === 'malformed').status, 'malformed');
  const delivery = await api(url, 'changes/delivery');
  const dependency = delivery.prerequisites.find(edge => edge.label === 'files:MVP-001');
  assert.equal(dependency.changeId, 'foundation');
  assert.equal((await api(url, 'changes/' + dependency.changeId)).status, 'closed');
  const backlog = await api(url, 'backlog');
  const ticket = backlog.tickets.find(item => item.key === 'MVP-001');
  assert.equal(ticket.status, 'done');
  assert.equal(ticket.run.changeId, 'foundation');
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
