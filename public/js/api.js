// CoinGecko onchain API client.
// The browser never holds the API key: every request goes to this site's own /api proxy
// (worker/index.js), which adds the key server-side. Docs: https://docs.coingecko.com/reference/endpoint-overview

const NET = 'solana';

export class ApiError extends Error {
  constructor(status, message, path) {
    super(message);
    this.status = status;
    this.path = path;
  }
}

export class CoinGecko {
  constructor({ base = '/api' } = {}) {
    this.base = base.replace(/\/$/, '');
    this.calls = 0;
    this.memo = new Map(); // url -> {exp, promise}  (dedupes prefetch + repeat lookups)
  }

  // TTL in ms for the in-memory memo; closed historical trade ranges never change.
  ttl(path, params) {
    if (path.endsWith('/trades/range')) return +params.to * 1000 < Date.now() - 10 * 60_000 ? 3600_000 : 20_000;
    if (path.endsWith('_pools')) return 30_000;
    return 120_000;
  }

  get(path, params = {}) {
    const url = new URL(this.base + path, location.href);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    const key = url.toString();
    const hit = this.memo.get(key);
    if (hit && hit.exp > Date.now()) return hit.promise;
    const immutable = path.endsWith('/trades/range') && +params.to * 1000 < Date.now() - 10 * 60_000;
    const promise = this.fetchJson(key, path, immutable);
    this.memo.set(key, { exp: Date.now() + this.ttl(path, params), promise });
    promise.catch(() => this.memo.delete(key));
    if (this.memo.size > 800) this.memo.delete(this.memo.keys().next().value);
    return promise;
  }

  async fetchJson(key, path, immutable) {
    // Closed ranges also go to the browser Cache API, so replays are instant on revisit.
    let store = null;
    if (immutable && 'caches' in window) {
      try {
        store = await caches.open('jeets-bid-v1');
        const c = await store.match(key);
        if (c) return c.json();
      } catch { store = null; }
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      this.calls++;
      let res;
      try {
        res = await fetch(key, { headers: { accept: 'application/json' } });
      } catch (e) {
        if (attempt === 3) throw new ApiError(0, 'Network error. Check your connection.', path);
        await sleep(400 * 2 ** attempt);
        continue;
      }
      if (res.status === 429) { await sleep(900 * 2 ** attempt); continue; }
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch { /* ignore */ }
      if (!res.ok) {
        const msg = body?.status?.error_message || body?.error || body?.errors?.[0]?.title || res.statusText;
        throw new ApiError(res.status, msg || `HTTP ${res.status}`, path);
      }
      if (store) store.put(key, new Response(text, { headers: { 'content-type': 'application/json' } })).catch(() => {});
      return body;
    }
    throw new ApiError(429, 'Busy right now. Try again in a minute.', path);
  }

  token(address) {
    return this.get(`/onchain/networks/${NET}/tokens/${address}`);
  }

  tokenPools(address) {
    return this.get(`/onchain/networks/${NET}/tokens/${address}/pools`, {
      include: 'dex,base_token,quote_token',
      include_inactive_source: true,
    });
  }

  pool(address) {
    return this.get(`/onchain/networks/${NET}/pools/${address}`, { include: 'dex,base_token,quote_token' });
  }

  tokenTradesRange(address, fromSec, toSec, cursor, minUsd) {
    return this.get(`/onchain/networks/${NET}/tokens/${address}/trades/range`, {
      from: fromSec, to: toSec, per_page: 300, cursor,
      trade_volume_in_usd_greater_than: minUsd > 0 ? Math.round(minUsd) : undefined,
    });
  }

  poolTrades(pool) {
    return this.get(`/onchain/networks/${NET}/pools/${pool}/trades`);
  }

  liquidityEvents(pool, cursor) {
    return this.get(`/onchain/networks/${NET}/pools/${pool}/liquidity_events`, { per_page: 50, cursor });
  }

  topTraders(address) {
    return this.get(`/onchain/networks/${NET}/tokens/${address}/top_traders`, { traders: 20 });
  }

  trendingPools() {
    return this.get(`/onchain/networks/${NET}/trending_pools`, { include: 'base_token' });
  }

  ohlcv(pool, timeframe = 'minute', aggregate = 5, limit = 96, { token, before } = {}) {
    return this.get(`/onchain/networks/${NET}/pools/${pool}/ohlcv/${timeframe}`, {
      aggregate, limit, currency: 'usd', token, before_timestamp: before,
    });
  }

  newPools() {
    return this.get(`/onchain/networks/${NET}/new_pools`, { include: 'base_token' });
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- normalisation --------------------------------------------------------

// Turn a CoinGecko trade (pool or token trades) into {t, block, wallet, side, tok, usd, price}
// from the point of view of `token`.
export function normalizeTrade(item, token) {
  const a = item.attributes || item;
  let side, tok, price;
  if (a.to_token_address === token) {
    side = 'buy'; tok = +a.to_token_amount; price = +a.price_to_in_usd;
  } else if (a.from_token_address === token) {
    side = 'sell'; tok = +a.from_token_amount; price = +a.price_from_in_usd;
  } else {
    // Pool trades are always quoted for the base token.
    side = a.kind === 'sell' ? 'sell' : 'buy';
    tok = side === 'buy' ? +a.to_token_amount : +a.from_token_amount;
    price = side === 'buy' ? +a.price_to_in_usd : +a.price_from_in_usd;
  }
  const usd = +a.volume_in_usd;
  if (!(price > 0) || !isFinite(price)) return null;
  return {
    id: item.id || a.tx_hash + ':' + a.block_number,
    t: Date.parse(a.block_timestamp),
    block: +a.block_number || 0,
    wallet: a.tx_from_address,
    tx: a.tx_hash,
    side,
    tok: isFinite(tok) ? tok : 0,
    usd: isFinite(usd) ? usd : 0,
    price,
    pool: a.pool_address || null,
  };
}

export function normalizeWsTrade(m) {
  const price = +m.pu;
  if (!(price > 0)) return null;
  return {
    id: `${m.tx}:${m.bn}:${m.ty}:${m.to}`,
    t: +m.t || Date.now(),
    block: +m.bn || 0,
    wallet: m.txf,
    tx: m.tx,
    side: m.ty === 's' ? 'sell' : 'buy',
    tok: +m.to || 0,
    usd: +m.vo || 0,
    price,
    pool: m.pa,
  };
}

export function normalizeLiquidity(item) {
  const a = item.attributes || item;
  return {
    id: item.id,
    t: Date.parse(a.block_timestamp),
    block: +a.block_number,
    wallet: a.tx_from_address,
    kind: a.kind, // add | remove
    usd: +a.volume_in_usd || 0,
    baseAmt: +a.base_token_amount || 0,
    quoteAmt: +a.quote_token_amount || 0,
  };
}

// ---- trade fetching -------------------------------------------------------

// Fetch every trade for `token` in [fromMs, toMs], fast:
//  * the window is pre-split into chunks that are small near the start (launches are dense),
//  * up to `concurrency` requests run at once, earliest interval first,
//  * an overflowing page is kept: the part of the interval it fully covers is marked done and only
//    the remainder is re-queued (split in two so it can run in parallel),
//  * if the budget runs out, only trades in the unbroken prefix from the start are kept, so a cut
//    always drops the tail, never the launch.
export function fetchTradesChrono(api, token, fromMs, toMs, { maxTrades = 3000, concurrency = 5, denseStart = true, minUsd = 0, onProgress } = {}) {
  const maxCalls = Math.ceil(maxTrades / 300) * 2 + 10 + concurrency;
  const A = Math.floor(fromMs / 1000), B = Math.floor(toMs / 1000);
  const byId = new Map();
  const done = [];
  const queue = [];
  let calls = 0, active = 0, stop = false, finished = false;

  // initial chunks
  const cuts = [A];
  if (denseStart) {
    for (let d = 120; A + d < B; d *= 3) cuts.push(A + d);
  } else {
    const n = 4;
    for (let k = 1; k < n; k++) cuts.push(A + Math.floor(((B - A) * k) / n));
  }
  cuts.push(B + 1);
  const MAXR = 29 * 86_400; // the range endpoint takes at most 30 days per call
  for (let i = 0; i < cuts.length - 1; i++) {
    for (let a = cuts[i]; a <= cuts[i + 1] - 1; a += MAXR) queue.push({ a, b: Math.min(cuts[i + 1] - 1, a + MAXR - 1) });
  }

  const prefix = () => {
    const iv = [...done].sort((x, y) => x[0] - y[0]);
    let end = A - 1;
    for (const [a, b] of iv) { if (a > end + 1) break; end = Math.max(end, b); }
    return end;
  };

  const prefixCount = () => {
    const end = prefix();
    let n = 0;
    for (const x of byId.values()) if (Date.parse(x.attributes.block_timestamp) / 1000 <= end) n++;
    return n;
  };

  return new Promise((resolve, reject) => {
    const finish = () => {
      if (finished) return;
      finished = true;
      const end = Math.min(B, prefix());
      const truncated = end < B;
      let items = [...byId.values()];
      if (truncated) items = items.filter((x) => Date.parse(x.attributes.block_timestamp) / 1000 <= end);
      resolve({ items, truncated, completeUntil: (end + 1) * 1000, calls });
    };
    const report = () => onProgress?.({ trades: byId.size, calls, until: (Math.min(B, prefix()) + 1) * 1000, frac: (prefix() - A + 1) / (B - A + 1) });

    const handle = (job, r) => {
      const page = r.data || [];
      for (const t of page) byId.set(t.id, t);
      const next = r.meta?.next_cursor;
      if (!next) { done.push([job.a, job.b]); return; }
      if (job.cursor || page.length < 2) { queue.push({ ...job, cursor: next }); return; }
      const ts = page.map((x) => Math.floor(Date.parse(x.attributes.block_timestamp) / 1000));
      const desc = ts[0] >= ts[ts.length - 1];
      const lo = Math.min(...ts), hi = Math.max(...ts);
      let rest;
      if (desc) { if (lo + 1 <= job.b) done.push([lo + 1, job.b]); rest = { a: job.a, b: lo }; }
      else { if (job.a <= hi - 1) done.push([job.a, hi - 1]); rest = { a: hi, b: job.b }; }
      if (rest.a === job.a && rest.b === job.b) { queue.push({ ...job, cursor: next }); return; } // one busy second
      if (rest.b - rest.a > 20) {
        const m = rest.a + Math.floor((rest.b - rest.a) / 2);
        queue.push({ a: rest.a, b: m }, { a: m + 1, b: rest.b });
      } else queue.push(rest);
    };

    const pump = () => {
      if (finished) return;
      while (!stop && active < concurrency && queue.length) {
        if (calls >= maxCalls || prefixCount() >= maxTrades) { stop = true; break; }
        queue.sort((x, y) => x.a - y.a);
        const job = queue.shift();
        active++; calls++;
        api.tokenTradesRange(token, job.a, job.b, job.cursor, minUsd).then(
          (r) => { active--; handle(job, r); report(); pump(); },
          (e) => { active--; stop = true; if (!byId.size) { finished = true; reject(e); } else pump(); },
        );
      }
      if (active === 0 && (stop || !queue.length)) finish();
    };
    pump();
  });
}

// Candle sizes the OHLCV endpoint supports: [timeframe, aggregate, seconds].
export const TF = {
  '1m': ['minute', 1, 60], '5m': ['minute', 5, 300], '15m': ['minute', 15, 900],
  '1h': ['hour', 1, 3600], '4h': ['hour', 4, 14_400], '12h': ['hour', 12, 43_200], '1d': ['day', 1, 86_400],
};

// Pool candles from fromMs to now, oldest first: [{t, o, h, l, c, v}] (t = candle start, ms).
// Pages backwards with before_timestamp; each call returns up to 1000 candles.
export async function fetchOhlc(api, pool, tf, { token, fromMs = 0, maxPages = 4 } = {}) {
  const [frame, agg] = TF[tf];
  const out = new Map();
  let before;
  for (let i = 0; i < maxPages; i++) {
    const r = await api.ohlcv(pool, frame, agg, 1000, { token, before });
    const list = r.data?.attributes?.ohlcv_list || [];
    for (const [ts, o, h, l, c, v] of list) if (o > 0 && c > 0) out.set(ts, { t: ts * 1000, o: +o, h: +h, l: +l, c: +c, v: +v || 0 });
    if (list.length < 1000) break;
    const oldest = Math.min(...list.map((x) => x[0]));
    if (oldest * 1000 <= fromMs) break;
    before = oldest - 1;
  }
  return [...out.values()].filter((x) => x.t >= fromMs - TF[tf][2] * 1000).sort((a, b) => a.t - b.t);
}

export async function fetchLiquidity(api, pool, maxPages = 8) {
  const out = [];
  let cursor;
  for (let i = 0; i < maxPages; i++) {
    const r = await api.liquidityEvents(pool, cursor);
    out.push(...(r.data || []));
    cursor = r.meta?.next_cursor;
    if (!cursor) break;
  }
  return out.map(normalizeLiquidity);
}

// ---- live trades over WebSocket ---------------------------------------------

// Connects to this site's /ws endpoint; the worker opens the upstream CoinGecko stream with the key.
export function openTradeStream({ pool, onTrade, onStatus, path = '/ws' }) {
  const url = new URL(path, location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(url.toString());
  const identifier = JSON.stringify({ channel: 'OnchainTrade' });
  ws.onopen = () => onStatus?.('connected');
  ws.onerror = () => onStatus?.('error');
  ws.onclose = () => onStatus?.('closed');
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'welcome' || msg.code === 3000) {
      ws.send(JSON.stringify({ command: 'subscribe', identifier }));
      return;
    }
    if (msg.type === 'confirm_subscription') {
      ws.send(JSON.stringify({
        command: 'message',
        identifier,
        data: JSON.stringify({ 'network_id:pool_addresses': [`solana:${pool}`], action: 'set_pools' }),
      }));
      onStatus?.('subscribed');
      return;
    }
    if (msg.type === 'ping') return;
    const payload = msg.message && typeof msg.message === 'object' ? msg.message : msg;
    if (payload && payload.c === 'G2' && payload.pa) {
      const t = normalizeWsTrade(payload);
      if (t) onTrade(t);
    } else if (msg.code && msg.message && msg.code !== 2000) {
      onStatus?.('error: ' + msg.message);
    }
  };
  return () => { try { ws.close(); } catch { /* ignore */ } };
}
