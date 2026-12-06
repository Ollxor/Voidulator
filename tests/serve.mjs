// Shared by the Playwright suites: a static server for the repo root and a
// stub for every request that leaves it.
//
// The stub matters because the app fetches the shared Supabase gallery on
// load. Offline that fails with ERR_NAME_NOT_RESOLVED, which Chromium logs as
// a console error, so error-checking tests failed depending on the network
// (ui-gates gate 9 did). Online it made the scene list whatever strangers had
// last saved. Answering it with an empty 200 makes both deterministic; tests
// that need scenes use Voidulator.DEFAULT_SCENES_DB instead.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon'
};

/** Serve `dir` (default: the repo root) on `port` (0 = any free port).
 *  Resolves to { url, close }. Paths that resolve outside `dir` get a 403. */
export async function startServer(port = 0, dir = root) {
  const base = resolve(dir);
  const server = createServer(async (req, res) => {
    try {
      let p = decodeURIComponent(req.url.split('?')[0]);
      if (p === '/') p = '/index.html';
      const file = resolve(base, '.' + p);
      if (!file.startsWith(base + sep)) { res.writeHead(403); res.end(); return; }
      const data = await readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[extname(p)] || 'application/octet-stream' });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise(r => server.listen(port, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() };
}

/** Answer every request to another host with an empty JSON 200, never the network. */
export async function stubOutsideNetwork(target, baseUrl) {
  const origin = new URL(baseUrl).origin;
  await target.route(u => new URL(u).origin !== origin, route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
}
