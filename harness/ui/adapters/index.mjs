import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { readProjectFile, listProjectDirectory } from '../files.mjs';
import { revisionHash } from '../../lib/util.mjs';

const execFileAsync = promisify(execFile);
const TEXT_LIMIT = 256 * 1024;
const IMAGE_LIMIT = 2 * 1024 * 1024;
const GIT_BUFFER_LIMIT = 8 * 1024 * 1024;
const LISTING_LIMIT = 1000;
const TEXT_EXTENSIONS = new Set(['.md', '.txt', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.csv', '.log', '.diff', '.patch', '.html', '.css', '.js', '.mjs', '.ts', '.tsx', '.xml', '.svg']);
const IMAGE_TYPES = new Map([['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'], ['.webp', 'image/webp']]);

function normalized(p) { return path.resolve(String(p)); }
function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
function toIdPath(rel) { return rel.split(path.sep).join('/'); }
function digest(value) { return createHash('sha256').update(value).digest('hex'); }
function titleFor(rel) {
  const base = path.basename(rel, path.extname(rel));
  return base.replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}
function roleFor(rel) {
  const low = rel.toLowerCase();
  if (/(^|\/)requirements\/ticket\.md$/.test(low)) return 'draft';
  if (/(^|\/)evidence(\/|$)|(^|\/)reviews?(\/|$)|qa-report|check-report/.test(low)) return 'evidence';
  if (/(^|\/)handoff(?:-r\d+)?\//.test(low)) return 'approved';
  if (/(^|\/)(discovery|drafts?)(\/|$)|\.draft\./.test(low)) return 'draft';
  return 'current';
}
function prdRole(rel, content) {
  if (rel !== 'context/foundation/prd.md') return roleFor(rel);
  const frontmatter = content.toString('utf8').match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  return /^\s*status\s*:\s*["']?draft["']?\s*$/im.test(frontmatter?.[1] ?? '') ? 'draft' : 'current';
}
function mediaTypeFor(rel) {
  const ext = path.extname(rel).toLowerCase();
  if (IMAGE_TYPES.has(ext)) return IMAGE_TYPES.get(ext);
  return TEXT_EXTENSIONS.has(ext) ? 'text/plain; charset=utf-8' : null;
}

async function canonicalRoot(root) { return realpath(root); }

async function safeFile(root, rel) {
  if (typeof rel !== 'string' || !rel || path.isAbsolute(rel)) return null;
  const abs = path.resolve(root, rel);
  if (!inside(root, abs)) return null;
  try {
    const [target, info] = await Promise.all([realpath(abs), lstat(abs)]);
    if (!inside(root, target) || !info.isFile() || info.isSymbolicLink()) return null;
    const targetInfo = await lstat(target);
    return targetInfo.isFile() ? { abs: target, info: targetInfo } : null;
  } catch { return null; }
}

async function collectFiles(root, rel, output, diagnostics) {
  if (output.length >= LISTING_LIMIT) return;
  let entries;
  try { entries = await listProjectDirectory(root, toIdPath(rel)); }
  catch { return; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (output.length >= LISTING_LIMIT) break;
    const childRel = path.join(rel, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) await collectFiles(root, childRel, output, diagnostics);
    else if (entry.isFile() && mediaTypeFor(childRel)) output.push(toIdPath(childRel));
  }
}

async function buildCatalog(rootArg, records = []) {
  const root = await canonicalRoot(rootArg);
  const paths = [];
  const diagnostics = [];
  await collectFiles(root, 'docs', paths, diagnostics);
  await collectFiles(root, 'context/foundation', paths, diagnostics);
  if (await safeFile(root, 'README.md')) paths.push('README.md');
  if (await safeFile(root, '.cp/repository-profile.yaml')) paths.push('.cp/repository-profile.yaml');
  const metadataByRun = new Map();
  for (const rec of Array.isArray(records) ? records : []) {
    if (!rec || typeof rec.runPath !== 'string') continue;
    const runAbs = path.resolve(root, rec.runPath);
    if (!inside(root, runAbs)) {
      diagnostics.push(`Skipped unsafe change record: ${String(rec.id ?? '')}`);
      continue;
    }
    await collectFiles(root, rec.runPath, paths, diagnostics);
    try {
      const { buffer, truncated } = await readProjectFile(root, `${rec.runPath.replace(/\/$/, '')}/run.json`, { limit: 512 * 1024 });
      if (!truncated) metadataByRun.set(rec.runPath.replace(/\/$/, ''), JSON.parse(buffer.toString('utf8')));
    } catch { /* malformed or absent runs do not authorize any extra paths */ }
  }
  const unique = [...new Set(paths)].sort((a, b) => a.localeCompare(b));
  const entries = [];
  for (const rel of unique) {
    const mediaType = mediaTypeFor(rel);
    const file = await safeFile(root, rel);
    if (!file || !mediaType) continue;
    let bytes;
    let revision;
    try {
      const read = await readProjectFile(root, rel, { limit: 4 * 1024 * 1024 });
      bytes = read.buffer;
      revision = read.truncated ? null : revisionHash(bytes);
      if (read.truncated) diagnostics.push(`Revision omitted for large document: ${rel}`);
    } catch { continue; }
    const changeRecord = records.find(rec => rel === rec.runPath || rel.startsWith(`${rec.runPath.replace(/\/$/, '')}/`));
    const changeId = changeRecord?.id ?? null;
    const runDir = changeRecord?.runPath?.replace(/\/$/, '');
    let role = prdRole(rel, bytes);
    let pinnedApproval = false;
    const snapshot = runDir && rel.match(/\/handoff(?:-r(\d+))?\/(prd|requirements|roadmap)\.md$/i);
    if (snapshot) {
      const snapshotRevision = snapshot?.[1] ? Number(snapshot[1]) : 1;
      const run = metadataByRun.get(runDir);
      const pinKey = snapshot[2].toLowerCase();
      const currentRevision = Number(run?.handoffRevision ?? 1) === snapshotRevision;
      const pin = run?.pins?.[pinKey];
      const pinned = currentRevision && Boolean(pin) && revisionHash(bytes) === pin;
      pinnedApproval = pinKey === 'prd' && pinned;
      role = pinned ? 'approved' : (run?.handoffRevision && snapshotRevision < run.handoffRevision ? 'evidence' : 'draft');
    }
    const entry = {
      id: rel,
      title: titleFor(rel),
      path: rel,
      role,
      revision,
      counterpartId: null,
      changeId,
      _pinnedApproval: pinnedApproval,
    };
    entries.push(entry);
  }
  // Frozen PRD snapshots are the approved counterpart of the shared current PRD.
  const currentPrd = entries.find(entry => entry.path === 'context/foundation/prd.md');
  for (const entry of entries) {
    if (!entry._pinnedApproval) continue;
    entry.counterpartId = currentPrd?.id ?? null;
    if (currentPrd) currentPrd.counterpartId = entry.id;
  }
  return { entries, diagnostics };
}

function publicDocument(entry) {
  const { _pinnedApproval, ...document } = entry;
  return document;
}

export async function listDocuments(root, records = []) {
  const { entries, diagnostics } = await buildCatalog(root, records);
  return { documents: entries.map(publicDocument), diagnostics };
}

export async function readDocument(root, records = [], id) {
  if (typeof id !== 'string') return null;
  const { entries } = await buildCatalog(root, records);
  const entry = entries.find(item => item.id === id);
  if (!entry) return null;
  const mediaType = mediaTypeFor(entry.path);
  const image = mediaType.startsWith('image/');
  const limit = image ? IMAGE_LIMIT : TEXT_LIMIT;
  try {
    const { buffer: content, truncated } = await readProjectFile(await canonicalRoot(root), entry.path, { limit });
    return {
      ...publicDocument(entry),
      content: image ? content.toString('base64') : content.toString('utf8').replace(/\r\n?/g, '\n'),
      truncated,
      mediaType,
    };
  } catch { return null; }
}

export function worktreeId(worktreePath) {
  return `wt-${digest(normalized(worktreePath)).slice(0, 20)}`;
}

async function git(cwd, args, { maxBuffer = GIT_BUFFER_LIMIT } = {}) {
  const result = await execFileAsync('git', safeGitArgs(args), {
    cwd,
    encoding: 'buffer',
    maxBuffer,
    timeout: 15_000,
    env: safeGitEnv(),
  });
  return result.stdout;
}

function safeGitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, {
    GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
  });
  return env;
}

function safeGitArgs(args) {
  return ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
    '-c', 'diff.external=', '-c', 'diff.renames=false', '-c', 'diff.submodule=short',
    '-c', 'protocol.allow=never', '-c', 'core.quotePath=false', ...args];
}

async function boundedGit(cwd, args, limit) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', safeGitArgs(args), { cwd, env: safeGitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let size = 0;
    let truncated = false;
    let timedOut = false;
    let stderr = '';
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, 15_000);
    child.stdout.on('data', chunk => {
      if (truncated) return;
      const remaining = limit + 1 - size;
      chunks.push(chunk.subarray(0, Math.max(remaining, 0)));
      size += Math.min(chunk.length, Math.max(remaining, 0));
      if (size > limit) { truncated = true; child.kill('SIGTERM'); }
    });
    child.stderr.on('data', chunk => { if (stderr.length < 4096) stderr += chunk.toString('utf8').slice(0, 4096 - stderr.length); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error('Git diff timed out after 15 seconds.'));
      if (truncated) return resolve({ buffer: Buffer.concat(chunks).subarray(0, limit), truncated: true });
      if (code !== 0) return reject(new Error(stderr.trim() || `git exited ${code ?? signal}`));
      resolve({ buffer: Buffer.concat(chunks), truncated: false });
    });
  });
}

function decode(buf) { return Buffer.from(buf).toString('utf8'); }

function parseWorktrees(output) {
  const records = decode(output).split('\0\0').filter(Boolean);
  return records.map(record => {
    const fields = record.split('\0').filter(Boolean);
    const worktreeField = fields.find(field => field.startsWith('worktree '));
    if (!worktreeField) return null;
    const branchField = fields.find(field => field.startsWith('branch '));
    const pathValue = worktreeField.slice('worktree '.length);
    return {
      path: normalized(pathValue),
      branch: branchField ? branchField.slice('branch '.length).replace(/^refs\/heads\//, '') : '(detached)',
      detached: !branchField || fields.includes('detached'),
    };
  }).filter(Boolean);
}

async function registeredWorktrees(rootArg, records = []) {
  const root = await canonicalRoot(rootArg);
  const diagnostics = [];
  let listed = [];
  try { listed = parseWorktrees(await git(root, ['worktree', 'list', '--porcelain', '-z'])); }
  catch (error) { diagnostics.push(`Unable to enumerate Git worktrees: ${error.message}`); }
  const byPath = new Map(listed.map(item => [normalized(item.path), item]));
  const known = new Map();
  for (const item of listed) known.set(normalized(item.path), item);
  for (const rec of Array.isArray(records) ? records : []) {
    if (!rec || typeof rec.worktreePath !== 'string' || !rec.worktreePath) continue;
    const p = path.resolve(root, rec.worktreePath);
    if (!known.has(p)) known.set(p, {
      path: p, branch: rec.worktreeBranch || '(unavailable)',
      detached: !rec.worktreeBranch || rec.worktreeBranch === '(detached)', recordedMissing: true,
    });
  }
  const worktrees = [];
  for (const item of known.values()) {
    let available = false;
    try {
      const actual = await realpath(item.path);
      const stat = await lstat(actual);
      available = stat.isDirectory() && actual === item.path && byPath.has(item.path);
      if (available) {
        const [top, commonRoot, commonTree] = await Promise.all([
          git(actual, ['rev-parse', '--show-toplevel']),
          git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
          git(actual, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
        ]);
        available = normalized(decode(top).trim()) === item.path && normalized(decode(commonRoot).trim()) === normalized(decode(commonTree).trim());
      }
    } catch { available = false; }
    worktrees.push({
      id: worktreeId(item.path), path: item.path, branch: item.branch,
      detached: Boolean(item.detached), primary: item.path === root,
      available,
    });
  }
  worktrees.sort((a, b) => Number(b.primary) - Number(a.primary) || a.path.localeCompare(b.path));
  return { worktrees, diagnostics };
}

export async function listWorktrees(root, records = []) {
  return registeredWorktrees(root, records);
}

function findWorktree(trees, id) { return trees.find(tree => tree.id === id) ?? null; }

function parseStatus(buf) {
  const fields = decode(buf).split('\0');
  const entries = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (!field || field.startsWith('## ')) continue;
    const index = field.slice(0, 2);
    let filePath = field.slice(3);
    let originalPath = null;
    if (index.includes('R') || index.includes('C')) originalPath = fields[++i] || null;
    entries.push({ path: filePath, originalPath, index: index[0] === ' ' ? null : index[0], worktree: index[1] === ' ' ? null : index[1] });
  }
  return entries;
}

function boundedText(buf, limit) {
  const bytes = Buffer.from(buf);
  const truncated = bytes.length > limit;
  return { text: bytes.subarray(0, limit).toString('utf8'), truncated };
}

async function disabledFilterConfig(cwd) {
  // `status` and `diff` can canonicalize changed files. Inspect only local config
  // keys, then disable every configured filter driver before either command.
  const keys = decode(await git(cwd, ['config', '--null', '--name-only', '--list', '--includes'])).split('\0').filter(Boolean);
  const names = new Set();
  for (const key of keys) {
    const match = key.match(/^filter\.(.+)\.(?:clean|smudge|process|required)$/i);
    if (match) names.add(match[1]);
  }
  for (const name of names) if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error('Unsupported Git filter configuration; diff reading was stopped.');
  return [...names].flatMap(name => [
    '-c', `filter.${name}.clean=`, '-c', `filter.${name}.smudge=`, '-c', `filter.${name}.process=`, '-c', `filter.${name}.required=false`,
  ]);
}

export async function readWorktree(root, records = [], id, mode = 'status') {
  if (!['status', 'staged', 'unstaged'].includes(mode)) throw new TypeError(`Unsupported worktree mode: ${mode}`);
  const { worktrees } = await registeredWorktrees(root, records);
  const tree = findWorktree(worktrees, id);
  if (!tree) return null;
  if (!tree.available) return { available: false, entries: [], text: '', truncated: false, message: 'This recorded worktree is unavailable.' };
  try {
    const filters = await disabledFilterConfig(tree.path);
    if (mode === 'status') {
      const output = await git(tree.path, [...filters, 'status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all', '--ignore-submodules=dirty']);
      return { available: true, entries: parseStatus(output), text: '', truncated: false, message: null };
    }
    const args = [...filters, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--ignore-submodules=dirty', ...(mode === 'staged' ? ['--cached'] : []), '--'];
    const bounded = await boundedGit(tree.path, args, 512 * 1024);
    const result = boundedText(bounded.buffer, 512 * 1024);
    return { available: true, entries: [], ...result, truncated: bounded.truncated, message: bounded.truncated ? 'Diff output truncated at 512 KiB.' : null };
  } catch (error) {
    return { available: false, entries: [], text: '', truncated: false, message: `Unable to read this worktree: ${error.message}` };
  }
}

// Cheap change marker for GET /api/version: stat of the files buildCatalog lists
// plus HEAD and index of every registered worktree. Mirrors buildCatalog/registeredWorktrees.
async function statLine(label, target) {
  try { const s = await lstat(target); return `${label}:${s.mtimeMs}:${s.size}`; }
  catch { return `${label}:missing`; }
}
async function gitDirOf(worktreePath) {
  const dotGit = path.join(worktreePath, '.git');
  try {
    const info = await lstat(dotGit);
    if (info.isDirectory()) return dotGit;
    const match = (await readFile(dotGit, 'utf8')).match(/^gitdir:\s*(.+)$/m);
    return match ? path.resolve(worktreePath, match[1].trim()) : null;
  } catch { return null; }
}
export async function adaptersFingerprint(rootArg) {
  const root = await canonicalRoot(rootArg);
  const lines = [];
  const paths = [];
  await collectFiles(root, 'docs', paths, []);
  await collectFiles(root, 'context/foundation', paths, []);
  paths.push('README.md', '.cp/repository-profile.yaml');
  for (const rel of [...new Set(paths)].sort()) lines.push(await statLine(rel, path.resolve(root, rel)));
  let listed = [];
  try { listed = parseWorktrees(await git(root, ['worktree', 'list', '--porcelain', '-z'])); } catch { /* marker below */ }
  for (const item of listed.sort((a, b) => a.path.localeCompare(b.path))) {
    const gitDir = await gitDirOf(item.path);
    lines.push(`wt:${item.path}:${item.branch}`);
    if (!gitDir) { lines.push('gitdir:missing'); continue; }
    lines.push(await statLine(`${item.path}#HEAD`, path.join(gitDir, 'HEAD')));
    lines.push(await statLine(`${item.path}#index`, path.join(gitDir, 'index')));
  }
  return lines.join('\n');
}
