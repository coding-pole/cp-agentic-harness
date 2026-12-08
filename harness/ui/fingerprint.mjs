import { createHash } from 'node:crypto';
import { dataFingerprint } from './data/index.mjs';
import { adaptersFingerprint } from './adapters/index.mjs';

// Opaque change marker from stat data only (mtime + size). No file contents are hashed.
export async function fingerprint(root) {
  const [data, adapters] = await Promise.all([dataFingerprint(root), adaptersFingerprint(root)]);
  return `sha256:${createHash('sha256').update(data).update('\0').update(adapters).digest('hex')}`;
}
