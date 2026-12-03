import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { git } from './fixture.mjs';

export async function launch(t, root) {
  const child = spawn('npm', ['run', 'workspace', '--', '--root', root], {
    detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise(resolve => child.once('close', resolve));
  t.after(async () => {
    if (child.exitCode === null) process.kill(-child.pid);
    await exited;
  });
  let log = '';
  child.stderr.on('data', chunk => { log += chunk; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Workspace startup timed out: ${log}`)), 15000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); reject(new Error(`Workspace exited (${code}): ${log}`)); });
    child.stdout.on('data', chunk => {
      log += chunk;
      const match = log.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) {
        clearTimeout(timer);
        resolve(match[0]);
      }
    });
  });
}

async function artifactHashes(root, path = join(root, 'context')) {
  const entries = await readdir(path, { withFileTypes: true });
  const pairs = [];
  for (const entry of entries) {
    const file = join(path, entry.name);
    if (entry.isDirectory()) pairs.push(...await artifactHashes(root, file));
    if (entry.isFile()) pairs.push([relative(root, file), createHash('sha256').update(await readFile(file)).digest('hex')]);
  }
  return pairs.sort(([left], [right]) => left.localeCompare(right));
}

export async function snapshot({ root, worktree }) {
  const trees = [root, worktree].map(path => ({
    status: git(path, 'status', '--porcelain=v1', '-z', '--untracked-files=all'),
    entries: git(path, 'ls-files', '--stage', '-z'),
    index: git(path, 'rev-parse', '--path-format=absolute', '--git-path', 'index').trim(),
  }));
  return {
    trees: await Promise.all(trees.map(async ({ index, ...state }) => ({ ...state, index: await readFile(index) }))),
    artifacts: await artifactHashes(root),
  };
}

export async function temp(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'harness-workspace-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
