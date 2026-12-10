import { createHash } from 'node:crypto';
import { dataFingerprint, treeFingerprint } from './data/index.mjs';
import { adaptersFingerprint } from './adapters/index.mjs';

// What the v2 loaders read: documents, backlog, readiness records, planning state and the tracker cache.
// The repository profile is included because it picks the tracker kind.
export const V2_PATHS = ['context/product', 'context/tech', 'context/backlog', 'context/readiness', 'context/planning', 'context/tracker-cache', '.cp/repository-profile.yaml'];

// Opaque change marker from stat data only (mtime + size). No file contents are hashed.
export async function fingerprint(root) {
  const [data, adapters, v2] = await Promise.all([dataFingerprint(root), adaptersFingerprint(root), treeFingerprint(root, V2_PATHS)]);
  return `sha256:${createHash('sha256').update(data).update('\0').update(adapters).update('\0').update(v2).digest('hex')}`;
}
