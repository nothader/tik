// jeets.bid edge proxy (Cloudflare Worker).
//
// The CoinGecko API key lives ONLY here, as a Worker secret:
//   npx wrangler secret put COINGECKO_API_KEY
// The browser calls /api/... and /ws on this same origin and never sees the key.
//
// Guard rails, because a public proxy spends your quota:
//   * only GET requests to an allowlist of read-only Solana onchain endpoints
//   * Origin check against ALLOWED_ORIGINS (when set)
//   * edge caching of responses
//   * the WebSocket bridge only forwards OnchainTrade subscribe/set_pools messages
//   * a crude per-IP request budget per isolate (add a Cloudflare rate-limiting rule for real limits)

const ALLOWED = [
  /^\/onchain\/networks\/solana\/tokens\/[1-9A-HJ-NP-Za-km-z]{32,44}$/,
  /^\/onchain\/networks\/solana\/tokens\/[1-9A-HJ-NP-Za-km-z]{32,44}\/pools$/,
  /^\/onchain\/networks\/solana\/tokens\/[1-9A-HJ-NP-Za-km-z]{32,44}\/trades\/range$/,
  /^\/onchain\/networks\/solana\/tokens\/[1-9A-HJ-NP-Za-km-z]{32,44}\/top_traders$/,
  /^\/onchain\/networks\/solana\/pools\/[1-9A-HJ-NP-Za-km-z]{32,44}$/,
  /^\/onchain\/networks\/solana\/pools\/[1-9A-HJ-NP-Za-km-z]{32,44}\/trades$/,
  /^\/onchain\/networks\/solana\/pools\/[1-9A-HJ-NP-Za-km-z]{32,44}\/liquidity_events$/,
  /^\/onchain\/networks\/solana\/(trending_pools|new_pools)$/,
  /^\/onchain\/networks\/solana\/pools\/[1-9A-HJ-NP-Za-km-z]{32,44}\/ohlcv\/(minute|hour|day)$/,
];

const ALLOWED_PARAMS = new Set([
  'include', 'include_inactive_source', 'from', 'to', 'per_page', 'cursor', 'traders', 'page', 'token',
  'aggregate', 'limit', 'currency', 'before_timestamp', 'trade_volume_in_usd_greater_than',
]);

// Seconds to cache at the edge. Historical ranges never change; "latest" lists change fast.
function ttlFor(path, params) {
  if (path.endsWith('/trades/range')) {
    const to = Number(params.get('to'));
    return to && to * 1000 < Date.now() - 10 * 60_000 ? 86_400 : 30;
  }
  if (path.endsWith('/liquidity_events') || path.endsWith('/trades')) return 30;
  if (path.endsWith('_pools')) return 60;
  if (path.includes('/ohlcv/')) {
    const b = Number(params.get('before_timestamp'));
    return b && b * 1000 < Date.now() - 86_400_000 ? 86_400 : 60;
  }
  return 300;
}

const hits = new Map(); // ip -> {n, reset}
function overBudget(ip, limit) {
  const now = Date.now();
  let h = hits.get(ip);
  if (!h || h.reset < now) { h = { n: 0, reset: now + 60_000 }; hits.set(ip, h); }
  h.n++;
  if (hits.size > 5000) hits.clear();
  return h.n > limit;
}

function originOk(request, env) {
  const list = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length) return true;
  const origin = request.headers.get('Origin');
  if (!origin) {
    // Same-origin GETs may omit Origin; fall back to Referer.
    const ref = request.headers.get('Referer');
    return !!ref && list.some((o) => ref.startsWith(o));
  }
  return list.includes(origin);
}

function json(status, body, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra },
  });
}

function upstream(env) {
  const demo = (env.CG_PLAN || 'pro') === 'demo';
  return {
    base: demo ? 'https://api.coingecko.com/api/v3' : 'https://pro-api.coingecko.com/api/v3',
    header: demo ? 'x-cg-demo-api-key' : 'x-cg-pro-api-key',
  };
}

async function handleApi(request, env, ctx) {
  if (request.method !== 'GET') return json(405, { error: 'GET only' });
  if (!env.COINGECKO_API_KEY) return json(500, { error: 'Server is missing COINGECKO_API_KEY secret' });
  if (!originOk(request, env)) return json(403, { error: 'Origin not allowed' });

  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api/, '');
  if (!ALLOWED.some((re) => re.test(path))) return json(404, { error: 'Endpoint not exposed by this proxy' });

  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  if (overBudget(ip, Number(env.REQUESTS_PER_MINUTE || 240))) return json(429, { error: 'Slow down' });

  const params = new URLSearchParams();
  for (const [k, v] of url.searchParams) if (ALLOWED_PARAMS.has(k)) params.set(k, v.slice(0, 512));
  params.sort();

  const { base, header } = upstream(env);
  const qs = params.toString();
  const target = `${base}${path}${qs ? '?' + qs : ''}`;

  // Cache key never includes the API key.
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(`https://jeets-bid.cache${path}?${qs}`);
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }

  const res = await fetch(target, { headers: { accept: 'application/json', [header]: env.COINGECKO_API_KEY } });
  const body = await res.text();
  const ttl = ttlFor(path, params);
  const out = new Response(body, {
    status: res.status,
    headers: {
      'content-type': 'application/json',
      'cache-control': res.ok ? `public, max-age=${Math.min(ttl, 60)}` : 'no-store',
    },
  });
  if (res.ok && cache) {
    const stored = new Response(body, { status: 200, headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${ttl}` } });
    ctx?.waitUntil?.(cache.put(cacheKey, stored));
  }
  return out;
}

// Bridges the browser's WebSocket to CoinGecko's stream, adding the key upstream and
// only letting through OnchainTrade subscription traffic.
async function handleWs(request, env) {
  if (request.headers.get('Upgrade') !== 'websocket') return json(426, { error: 'Expected WebSocket' });
  if (!env.COINGECKO_API_KEY) return json(500, { error: 'Server is missing COINGECKO_API_KEY secret' });
  if (!originOk(request, env)) return json(403, { error: 'Origin not allowed' });

  const up = await fetch(`https://stream.coingecko.com/v1?x_cg_pro_api_key=${encodeURIComponent(env.COINGECKO_API_KEY)}`, {
    headers: { Upgrade: 'websocket' },
  });
  const upstreamWs = up.webSocket;
  if (!upstreamWs) return json(502, { error: 'Upstream stream refused the connection' });
  upstreamWs.accept();

  const [client, server] = Object.values(new WebSocketPair());
  server.accept();

  let pools = 0;
  server.addEventListener('message', (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    let id;
    try { id = JSON.parse(m.identifier || '{}'); } catch { return; }
    if (id.channel !== 'OnchainTrade') return;
    if (m.command === 'subscribe' || m.command === 'unsubscribe') {
      upstreamWs.send(JSON.stringify({ command: m.command, identifier: m.identifier }));
      return;
    }
    if (m.command === 'message') {
      let d;
      try { d = JSON.parse(m.data); } catch { return; }
      const list = d['network_id:pool_addresses'];
      if (!Array.isArray(list) || !['set_pools', 'unset_pools'].includes(d.action)) return;
      const clean = list.filter((p) => /^solana:[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(p)).slice(0, 5);
      if (d.action === 'set_pools') { pools += clean.length; if (pools > 10) return; }
      upstreamWs.send(JSON.stringify({ command: 'message', identifier: m.identifier, data: JSON.stringify({ 'network_id:pool_addresses': clean, action: d.action }) }));
    }
  });
  upstreamWs.addEventListener('message', (ev) => { try { server.send(ev.data); } catch { /* closed */ } });
  const closeBoth = () => { try { server.close(); } catch {} try { upstreamWs.close(); } catch {} };
  server.addEventListener('close', closeBoth);
  upstreamWs.addEventListener('close', closeBoth);
  server.addEventListener('error', closeBoth);
  upstreamWs.addEventListener('error', closeBoth);

  return new Response(null, { status: 101, webSocket: client });
}

const IMG_HOSTS = new Set(['coin-images.coingecko.com', 'assets.coingecko.com', 'assets.geckoterminal.com', 'tokens.geckoterminal.com']);

// Token logos, re-served with CORS so they can be drawn into the exported video.
async function handleImg(request) {
  let u;
  try { u = new URL(new URL(request.url).searchParams.get('u') || ''); } catch { return new Response('Bad url', { status: 400 }); }
  if (u.protocol !== 'https:' || !IMG_HOSTS.has(u.hostname)) return new Response('Host not allowed', { status: 404 });
  const r = await fetch(u.toString(), { cf: { cacheTtl: 86_400, cacheEverything: true } });
  const type = r.headers.get('content-type') || '';
  if (!r.ok || !type.startsWith('image/')) return new Response('Not an image', { status: 404 });
  return new Response(r.body, {
    headers: { 'content-type': type, 'cache-control': 'public, max-age=86400', 'access-control-allow-origin': '*' },
  });
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === '/api/health') return json(200, { ok: true, key: !!env.COINGECKO_API_KEY, plan: env.CG_PLAN || 'pro' });
      if (pathname.startsWith('/api/')) return await handleApi(request, env, ctx);
      if (pathname === '/ws') return await handleWs(request, env);
      if (pathname === '/img') return await handleImg(request);
    } catch (e) {
      return json(502, { error: 'Proxy error: ' + e.message });
    }
    return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
  },
};

export { handleApi };
