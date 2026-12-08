import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

export const DEFAULT_FILE_LIMIT = 1024 * 1024;

// Repository paths are data. Refuse symlinks even when their target is inside the project.
async function resolveProjectPath(root, relative) {
  const segments = relative.split('/');
  if (isAbsolute(relative) || relative.includes('\\') || relative.includes('\0') ||
    segments.some(segment => !segment || segment === '.' || segment === '..')) {
    throw new Error('Invalid project path');
  }
  let path = root;
  for (const segment of segments) {
    path = resolve(path, segment);
    if ((await lstat(path)).isSymbolicLink()) throw new Error('Symlink in project path');
  }
  if (await realpath(path) !== path) throw new Error('Project path changed while resolving');
  return path;
}

export async function readProjectFile(root, relative, { limit = DEFAULT_FILE_LIMIT } = {}) {
  const path = await resolveProjectPath(root, relative);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw new Error('Expected a regular file');
    const checkedPath = await resolveProjectPath(root, relative);
    const current = await lstat(checkedPath);
    if (opened.dev !== current.dev || opened.ino !== current.ino) throw new Error('Project file changed while opening');
    const buffer = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return { buffer: buffer.subarray(0, Math.min(offset, limit)), truncated: offset > limit };
  } finally {
    await handle.close();
  }
}

export async function listProjectDirectory(root, relative) {
  return readdir(await resolveProjectPath(root, relative), { withFileTypes: true });
}
