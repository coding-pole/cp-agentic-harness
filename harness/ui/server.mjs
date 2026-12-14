import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { listChanges, readChange, loadBacklog, loadDocuments, loadPlanning, loadReleases, readProductDocument } from './data/index.mjs';
import { fingerprint } from './fingerprint.mjs';
import { listDocuments, readDocument, listWorktrees, readWorktree, worktreeId } from './adapters/index.mjs';

const host = '127.0.0.1';
const maxResponseBytes = 4 * 1024 * 1024;
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.mjs', ['app.mjs', 'text/javascript']],
  ['/styles.css', ['styles.css', 'text/css']],
]);
const maxJsonBytes = 8 * 1024 * 1024;

function json(res, value, status = 200) {
  const body = JSON.stringify(value);
  if (Buffer.byteLength(body) > maxJsonBytes) {
    return json(res, { error: 'The response exceeds the size limit.' }, 413);
  }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(body);
}

const notFound = res => json(res, { error: 'Item not found.' }, 404);
const publicDocument = ({ changeId, ...entry }) => entry;

function routes(root, initialWorktreeId) {
  return async (segments, res) => {
    const [api, resource, id, mode] = segments;
    if (api !== 'api' || segments.length > 4 || segments.some(segment => !segment)) return notFound(res);
    if (resource === 'releases' && !mode) {
      const result = await loadReleases(root);
      if (!id) return json(res, result);
      const release = result.releases.find(item => item.id === id);
      return release ? json(res, { release, tracker: result.tracker, diagnostics: result.diagnostics }) : notFound(res);
    }
    if (resource === 'backlog' && !id && !mode) return json(res, await loadBacklog(root));
    if (resource === 'planning' && !id && !mode) return json(res, await loadPlanning(root));
    if (resource === 'documents' && !mode) {
      // The v2 documents (context/product, context/tech) first; any other id is a catalog entry (a run's evidence, a change document).
      if (!id) return json(res, await loadDocuments(root));
      const product = await readProductDocument(root, id);
      if (product) return json(res, product);
    }
    if (resource === 'version' && !id && !mode) return json(res, { version: await fingerprint(root) });
    if (resource === 'project' && !id && !mode) return json(res, { name: basename(root), root, initialWorktreeId });
    if (!['changes', 'documents', 'worktrees'].includes(resource)) return notFound(res);

    if (resource === 'changes' && !mode && id) {
      const detail = await readChange(root, id);
      if (!detail) return notFound(res);
      const { runPath, worktreePath, worktreeBranch, ...change } = detail;
      const { documents } = await listDocuments(root, [{ id, runPath, worktreePath, worktreeBranch }]);
      return json(res, {
        ...change,
        documents: documents.filter(entry => entry.changeId === id).map(publicDocument),
        worktreeId: worktreePath ? worktreeId(resolve(root, worktreePath)) : null,
      });
    }

    const { changes, diagnostics, records } = await listChanges(root);
    if (resource === 'changes' && !id && !mode) return json(res, { changes, diagnostics });
    if (resource === 'documents' && !mode && id) {
      const document = await readDocument(root, records, id);
      return document ? json(res, publicDocument(document)) : notFound(res);
    }
    if (resource === 'worktrees') {
      if (!id && !mode) return json(res, await listWorktrees(root, records));
      if (id && ['status', 'staged', 'unstaged'].includes(mode)) {
        const result = await readWorktree(root, records, id, mode);
        return result ? json(res, result) : notFound(res);
      }
    }
    return notFound(res);
  };
}

export async function startServer({ root, port = 0, initialWorktreeId = null }) {
  const route = routes(root, initialWorktreeId ?? null);
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data: 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    if (req.headers.host !== `${host}:${server.address().port}`) {
      return json(res, { error: 'Use the printed loopback address.' }, 403);
    }
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return json(res, { error: 'The Harness UI accepts GET requests only.' }, 405);
    }
    try {
      const { pathname } = new URL(req.url, `http://${host}`);
      const asset = assets.get(pathname);
      if (asset) {
        const [file, type] = asset;
        const body = await readFile(new URL(`./public/${file}`, import.meta.url));
        return res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` }).end(body);
      }
      let segments;
      try {
        segments = pathname.slice(1).split('/').map(decodeURIComponent);
      } catch {
        return json(res, { error: 'Invalid URL encoding.' }, 400);
      }
      return await route(segments, res);
    } catch (error) {
      console.error('Harness UI read failed:', error.message);
      return json(res, { error: 'Unable to read this item.' }, 500);
    }
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  return {
    url: `http://${host}:${server.address().port}`,
    close: () => new Promise(done => {
      server.close(() => done());
      server.closeIdleConnections?.();
    }),
  };
}
