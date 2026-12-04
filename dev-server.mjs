// Zero-dependency local server: serves ./public and proxies /api/* with the key from
// .dev.vars or the COINGECKO_API_KEY environment variable. The key never reaches the browser.
//   node dev-server.mjs            -> http://localhost:8787
// Live mode (/ws) needs the Cloudflare Worker: use `npx wrangler dev` for that.

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from './worker/index.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(root, 'public');

const env = { CG_PLAN: process.env.CG_PLAN || 'pro', COINGECKO_API_KEY: process.env.COINGECKO_API_KEY || '' };
const dv = path.join(root, '.dev.vars');
if (existsSync(dv)) {
  for (const line of readFileSync(dv, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*"?([^"\n]*)"?\s*$/);
    if (m && !process.env[m[1]]) env[m[1]] = m[2];
  }
}

const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
const port = Number(process.env.PORT || 8787);

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);
  try {
    if (url.pathname.startsWith('/api/') || url.pathname === '/img') {
      const r = await worker.fetch(new Request(url, { headers: req.headers }), env, null);
      res.writeHead(r.status, Object.fromEntries(r.headers));
      res.end(Buffer.from(await r.arrayBuffer()));
      return;
    }
    if (url.pathname === '/ws') {
      res.writeHead(501, { 'content-type': 'text/plain' });
      res.end('Live mode needs the Worker: run `npx wrangler dev`.');
      return;
    }
    let p = path.normalize(path.join(pub, decodeURIComponent(url.pathname)));
    if (!p.startsWith(pub)) { res.writeHead(403); res.end(); return; }
    if (url.pathname.endsWith('/')) p = path.join(p, 'index.html');
    const body = await readFile(p);
    res.writeHead(200, { 'content-type': types[path.extname(p)] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404); res.end('Not found');
  }
}).listen(port, () => {
  console.log(`jeets.bid on http://localhost:${port}  (API key ${env.COINGECKO_API_KEY ? 'loaded' : 'MISSING: add it to .dev.vars'})`);
});
