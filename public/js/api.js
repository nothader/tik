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
  }

  async get(path, params = {}) {
    const url = new URL(this.base + path, location.href);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }

    for (let attempt = 0; attempt < 4; attempt++) {
      this.calls++;
      let res;
      try {
        res = await fetch(url.toString(), { headers: { accept: 'application/json' } });
      } catch (e) {
        if (attempt === 3) throw new ApiError(0, 'Network error: ' + e.message, path);
        await sleep(600 * 2 ** attempt);
        continue;
      }
      if (res.status === 429) {
        await sleep(1200 * 2 ** attempt);
        continue;
      }
      let body = null;
      try { body = await res.json(); } catch { /* ignore */ }
      if (!res.ok) {
        const msg = body?.status?.error_message || body?.error || body?.errors?.[0]?.title || res.statusText;
        throw new ApiError(res.status, msg || `HTTP ${res.status}`, path);
      }
      return body;
    }
    throw new ApiError(429, 'Rate limited; try again in a minute.', path);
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

  tokenTradesRange(address, fromSec, toSec, cursor) {
    return this.get(`/onchain/networks/${NET}/tokens/${address}/trades/range`, {
      from: fromSec, to: toSec, per_page: 300, cursor,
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

// Fetch every trade for `token` in [fromMs, toMs], walking chronologically from the start so
// that a budget cut drops the tail, never the launch. Intervals that overflow one page are
// split in half until they fit; very short intervals are paged with the cursor.
export async function fetchTradesChrono(api, token, fromMs, toMs, { maxTrades = 3000, onProgress } = {}) {
  const maxCalls = Math.ceil(maxTrades / 300) * 2 + 6;
  const byId = new Map();
  let calls = 0;
  let truncated = false;
  let completeUntil = Math.floor(fromMs / 1000);
  const report = () => onProgress?.({ trades: byId.size, calls, until: completeUntil * 1000 });

  async function rec(a, b) {
    if (truncated) return;
    if (calls >= maxCalls || byId.size >= maxTrades) { truncated = true; return; }
    calls++;
    const first = await api.tokenTradesRange(token, a, b);
    const page = first.data || [];
    if (!first.meta?.next_cursor) {
      for (const t of page) byId.set(t.id, t);
      completeUntil = b;
      report();
      return;
    }
    if (b - a > 20) {
      const m = a + Math.floor((b - a) / 2);
      await rec(a, m);
      await rec(m + 1, b);
      return;
    }
    // Tiny but dense window: page through it.
    for (const t of page) byId.set(t.id, t);
    let cursor = first.meta.next_cursor;
    while (cursor) {
      if (calls >= maxCalls) { truncated = true; break; }
      calls++;
      const r = await api.tokenTradesRange(token, a, b, cursor);
      for (const t of r.data || []) byId.set(t.id, t);
      cursor = r.meta?.next_cursor;
      report();
    }
    if (!truncated) completeUntil = b;
  }

  await rec(Math.floor(fromMs / 1000), Math.floor(toMs / 1000));
  return { items: [...byId.values()], truncated, completeUntil: completeUntil * 1000, calls };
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
