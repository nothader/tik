import { CoinGecko, ApiError, normalizeTrade, fetchTradesChrono, fetchLiquidity, fetchOhlc, openTradeStream, TF } from './api.js';
import { analyze, verdictJson } from './analyze.js';
import { Renderer, CLIP, FORMATS } from './render.js';
import { fmtClip, fmtDur, shortAddr, fmtUsd, fmtPct, fmtMult } from './format.js';

const $ = (id) => document.getElementById(id);
const api = new CoinGecko({ base: '/api' });
const renderer = new Renderer($('canvas'));
renderer.brand = 'jeets.bid';
const CANDLES = { vertical: 48, square: 56, landscape: 80 };
const SOL_ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const TF_ORDER = ['1m', '5m', '15m', '1h', '4h', '12h', '1d'];
const MAX_CANDLES = 600; // more than this won't read on a phone-sized clip
const AUTO_CANDLES = { vertical: 160, square: 200, landscape: 280 };
const TF_NAME = { '1m': '1m', '5m': '5m', '15m': '15m', '1h': '1h', '4h': '4h', '12h': '12h', '1d': '1D' };

// Smallest candle size at or above `want` that fits `max` candles over spanMs.
function pickTf(spanMs, want, max) {
  let i = Math.max(0, TF_ORDER.indexOf(want));
  while (i < TF_ORDER.length - 1 && spanMs / 1000 / TF[TF_ORDER[i]][2] > max) i++;
  return TF_ORDER[i];
}

const state = {
  source: null, model: null, c: 0, playing: false,
  format: 'vertical', win: 'auto', depth: 3000, candle: 'auto',
  stopLive: null, liveTimer: null, loadId: 0, avatarImg: null,
  clips: new Map(), // cacheKey -> {blob, url, type}
};

// ================================================================ small helpers

// Coin names are never cut: shrink the text until it fits its box (wrap only as a last resort).
function fitText(el, min = 12) {
  el.style.fontSize = '';
  el.classList.remove('fit-wrap');
  if (!el.isConnected || el.clientWidth === 0) return;
  let size = parseFloat(getComputedStyle(el).fontSize);
  while (el.scrollWidth > el.clientWidth + 1 && size > min) {
    size -= 1;
    el.style.fontSize = size + 'px';
  }
  if (el.scrollWidth > el.clientWidth + 1) el.classList.add('fit-wrap');
}
// Pane titles: shrink first; if the name still doesn't fit, move the caption below it.
function fitTitle(el) {
  const head = el.closest('.pane-h');
  head?.classList.remove('stack');
  fitText(el, 24);
  if (head && el.classList.contains('fit-wrap')) { head.classList.add('stack'); fitText(el, 18); }
}
function setTitle(el, text) {
  el.textContent = text;
  requestAnimationFrame(() => fitTitle(el));
}
function fitAll() {
  for (const el of document.querySelectorAll('.r .nm b')) fitText(el, 12);
  for (const id of ['fSym', 'tSym']) fitTitle($(id));
}
let fitTimer;
window.addEventListener('resize', () => { clearTimeout(fitTimer); fitTimer = setTimeout(fitAll, 120); });

function toast(msg, kind = '') {
  const t = document.createElement('div');
  t.className = 'toast ' + kind;
  t.textContent = msg;
  $('toasts').appendChild(t);
  setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .3s'; }, 2600);
  setTimeout(() => t.remove(), 3000);
}

function segSelect(segId, attr, value) {
  for (const b of $(segId).querySelectorAll('button')) b.classList.toggle('on', b.dataset[attr] === String(value));
}
function onSeg(segId, attr, fn) {
  $(segId).addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    segSelect(segId, attr, b.dataset[attr]);
    fn(b.dataset[attr]);
  });
}

// "$2.94M" -> <span class=i>$2</span><span class=d>.94M</span>  (grey tail, like a terminal quote)
function money(el, text) {
  el.textContent = '';
  const k = text.search(/[.,]/);
  const i = document.createElement('span'); i.className = 'i';
  i.textContent = k < 0 ? text : text.slice(0, k);
  el.appendChild(i);
  if (k >= 0) { const d = document.createElement('span'); d.className = 'd'; d.textContent = text.slice(k); el.appendChild(d); }
}

function setDir(el, v) { el.className = 'dir' + (v > 0 ? ' up' : v < 0 ? ' down' : ''); }

// Soft colour wash behind a pane, like a heat map cell: green when up, red when down.
function wash(el, v, at = '70% 35%') {
  const a = Math.min(0.55, Math.abs(v) / 100 * 0.6 + 0.12);
  const c = v >= 0 ? `rgba(47,191,91,${a})` : `rgba(240,52,47,${a * 0.8})`;
  const c2 = v >= 0 ? `rgba(170,235,150,${a * 0.5})` : `rgba(255,170,120,${a * 0.6})`;
  el.style.setProperty('--wash', `radial-gradient(60% 45% at ${at}, ${c}, transparent 70%), radial-gradient(45% 40% at 20% 85%, ${c2}, transparent 70%)`);
}

const imgUrl = (u) => (u && /^https:\/\//.test(u) && !/missing/.test(u) ? `/img?u=${encodeURIComponent(u)}` : '');

function avatarEl(src, sym, cls = 'avatar') {
  if (src) {
    const im = document.createElement('img');
    im.className = cls;
    im.loading = 'lazy';
    im.alt = '';
    im.src = src;
    im.onerror = () => im.replaceWith(avatarEl('', sym, cls));
    return im;
  }
  const d = document.createElement('span');
  d.className = cls;
  let h = 0;
  for (const ch of sym || '?') h = (h * 31 + ch.charCodeAt(0)) % 360;
  if (cls !== 'ic') d.style.background = `linear-gradient(135deg,hsl(${h},80%,55%),hsl(${(h + 60) % 360},80%,35%))`;
  d.textContent = (sym || '?').slice(0, cls === 'ic' ? 1 : 2).toUpperCase();
  return d;
}

function fmtAge(ms) {
  const s = Math.max(0, ms / 1000);
  if (s < 60) return Math.floor(s) + 's';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  if (s < 86400 * 30) return Math.floor(s / 86400) + 'd';
  if (s < 86400 * 365) return Math.floor(s / 86400 / 30) + 'mo';
  return Math.floor(s / 86400 / 365) + 'y';
}

function pctSpan(v) {
  const n = +v;
  const s = document.createElement('span');
  s.className = 'num ' + (n > 0 ? 'up' : n < 0 ? 'down' : 'muted');
  s.textContent = isFinite(n) && v !== null && v !== undefined ? `${n > 0 ? '+' : ''}${Math.abs(n) >= 100 ? n.toFixed(0) : n.toFixed(1)}%` : '—';
  return s;
}

function friendlyError(e) {
  if (e instanceof ApiError) {
    if (e.status === 404) return ['Token not found', "We couldn't find that address on Solana. Double-check the contract address and try again."];
    if (e.status === 429) return ['Too many requests', 'The trenches are busy right now. Give it a few seconds and try again.'];
    if (e.status >= 500 || e.status === 0) return ['Replays are briefly unavailable', 'We could not reach the data provider. Please try again in a moment.'];
  }
  return ["Couldn't build this replay", e?.message || 'Something went wrong.'];
}

// ================================================================ routing

function showView(v) {
  $('home').hidden = v !== 'home';
  $('replay').hidden = v !== 'replay';
  $('homeControls').hidden = v !== 'home';
  $('replayControls').hidden = v !== 'replay';
  $('navTrenches').classList.toggle('on', v === 'home');
  if (v === 'home') { stopLive(); pause(); loadBoard(); }
  window.scrollTo({ top: 0 });
}

document.addEventListener('click', (e) => {
  const a = e.target.closest('[data-home]');
  if (a) {
    e.preventDefault();
    history.pushState(null, '', location.pathname);
    showView('home');
  }
  const h = e.target.closest('[data-about]');
  if (h) {
    e.preventDefault();
    if ($('home').hidden) { history.pushState(null, '', location.pathname); showView('home'); }
    setTimeout(() => $('about').scrollIntoView({ behavior: 'smooth' }), 50);
  }
});

window.addEventListener('popstate', route);

function route() {
  const q = new URLSearchParams(location.search);
  if (q.get('fmt') && FORMATS[q.get('fmt')]) { state.format = q.get('fmt'); segSelect('fmtSeg', 'f', state.format); }
  if (q.get('win')) { state.win = q.get('win'); segSelect('winSeg', 'w', state.win); }
  if (q.get('c') && (q.get('c') === 'auto' || TF[q.get('c')])) { state.candle = q.get('c'); $('candleSel').value = state.candle; }
  if (q.get('wallet') && SOL_ADDR.test(q.get('wallet'))) $('wallet').value = q.get('wallet');
  const ca = q.get('ca');
  if (ca && SOL_ADDR.test(ca)) openReplay(ca, { push: false });
  else showView('home');
}

function go(ca) {
  ca = (ca || '').trim();
  if (!SOL_ADDR.test(ca)) { toast('That doesn’t look like a Solana address', 'err'); return; }
  openReplay(ca, { push: true });
}

for (const [form, input] of [['navSearch', 'navQ']]) {
  $(form).addEventListener('submit', (e) => { e.preventDefault(); go($(input).value); });
  // Prefetch on paste: the token lookup is already in flight before the user hits Replay.
  $(input).addEventListener('input', () => {
    const v = $(input).value.trim();
    if (SOL_ADDR.test(v)) { api.token(v).catch(() => {}); api.tokenPools(v).catch(() => {}); }
  });
}

// ================================================================ trenches (heat panels)

const board = { data: { new: null, trending: null }, filter: 'all', tf: 'h1', sort: 'rank', timer: null, featKey: '' };

onSeg('filterSeg', 'f', (f) => { board.filter = f; renderBoard(); });
$('tfSel').onchange = () => { board.tf = $('tfSel').value; renderBoard(); };
$('sortSel').onchange = () => { board.sort = $('sortSel').value; renderBoard(); };
$('resetBtn').onclick = () => {
  board.filter = 'all'; board.tf = 'h1'; board.sort = 'rank';
  segSelect('filterSeg', 'f', 'all'); $('tfSel').value = 'h1'; $('sortSel').value = 'rank';
  renderBoard();
};

function poolBaseAddr(p) { return p?.relationships?.base_token?.data?.id?.replace(/^solana_/, ''); }

function rowsFrom(res) {
  const inc = new Map((res.included || []).map((x) => [x.id, x.attributes]));
  return (res.data || []).map((p, rank) => {
    const a = p.attributes;
    const tk = inc.get(p.relationships?.base_token?.data?.id) || {};
    return {
      rank, ca: poolBaseAddr(p), pool: a.address,
      sym: tk.symbol || (a.name || '').split(' / ')[0], name: tk.name || a.name, img: imgUrl(tk.image_url),
      dex: p.relationships?.dex?.data?.id || '',
      age: Date.now() - Date.parse(a.pool_created_at),
      price: +a.base_token_price_usd || 0,
      mcap: +a.market_cap_usd || +a.fdv_usd || 0, liq: +a.reserve_in_usd || 0,
      vol: { m5: +a.volume_usd?.m5 || 0, h1: +a.volume_usd?.h1 || 0, h24: +a.volume_usd?.h24 || 0 },
      tx: a.transactions?.h1 || {},
      chg: { m5: num(a.price_change_percentage?.m5), h1: num(a.price_change_percentage?.h1), h24: num(a.price_change_percentage?.h24) },
    };
  }).filter((r) => r.ca);
}
const num = (v) => (v === null || v === undefined || v === '' ? null : +v);

async function loadBoard() {
  clearInterval(board.timer);
  board.timer = setInterval(() => { if (!$('home').hidden && !document.hidden) loadBoard(); }, 30_000);
  if (!board.data.new) renderSkeleton();
  try {
    const [n, t] = await Promise.all([api.newPools(), api.trendingPools()]);
    board.data = { new: rowsFrom(n), trending: rowsFrom(t) };
    renderBoard();
  } catch {
    if (!board.data.new) {
      for (const id of ['trendRows', 'newRows']) $(id).innerHTML = '<div class="rows-empty">Couldn’t load pairs right now. <button class="line-btn" data-retry>Try again</button></div>';
      for (const b of document.querySelectorAll('[data-retry]')) b.onclick = loadBoard;
    }
  }
}

function renderSkeleton() {
  for (const id of ['trendRows', 'newRows']) {
    const box = $(id);
    box.textContent = '';
    for (let i = 0; i < 7; i++) {
      const r = document.createElement('div');
      r.className = 'r';
      r.innerHTML = `<span class="skel" style="width:${40 + (i * 13) % 35}%"></span><span></span><span class="skel" style="width:110px"></span>`;
      box.appendChild(r);
    }
  }
}

function view(list) {
  const tf = board.tf;
  let out = list.filter((r) => board.filter === 'all' || (board.filter === 'up' ? r.chg[tf] > 0 : r.chg[tf] < 0));
  const by = { rank: (r) => r.rank, mcap: (r) => -r.mcap, vol: (r) => -r.vol[tf], chg: (r) => -(r.chg[tf] ?? -1e9), age: (r) => r.age }[board.sort];
  out = [...out].sort((a, b) => by(a) - by(b));
  if (board.filter === 'down' && board.sort === 'rank') out.sort((a, b) => (a.chg[tf] ?? 0) - (b.chg[tf] ?? 0));
  return out;
}

function renderBoard() {
  const tf = board.tf;
  const trend = view(board.data.trending || []);
  const fresh = view(board.data.new || []);
  renderRows($('trendRows'), trend.slice(0, 9), true);
  renderRows($('newRows'), fresh.slice(0, 14), false);
  const avg = (l) => (l.length ? l.reduce((s, r) => s + (r.chg[tf] || 0), 0) / l.length : 0);
  const ta = avg(trend.slice(0, 9)), na = avg(fresh.slice(0, 14));
  setDir($('tDir'), ta); setDir($('nDir'), na);
  wash($('trendPane'), ta, '75% 30%');
  wash($('newPane'), na, '30% 60%');
  renderFeatured(trend[0] || fresh[0]);
}

function renderRows(box, list, big) {
  box.textContent = '';
  if (!list.length) {
    box.innerHTML = `<div class="rows-empty">${board.filter === 'down' ? 'Nothing is dumping here right now.' : board.filter === 'up' ? 'Nothing is pumping here right now.' : 'No pairs to show yet.'}</div>`;
    return;
  }
  const tf = board.tf;
  const maxV = Math.max(1, ...list.map((r) => r.vol[tf]));
  for (const r of list) {
    const c = r.chg[tf];
    const el = document.createElement('div');
    el.className = 'r ' + (c > 0 ? 'up' : c < 0 ? 'down' : '');
    // Heat-map rhythm: busier pairs get taller rows.
    el.style.setProperty('--h', Math.round((big ? 72 : 62) + Math.sqrt(r.vol[tf] / maxV) * (big ? 70 : 30)) + 'px');
    const nm = document.createElement('div');
    nm.className = 'nm';
    nm.appendChild(avatarEl(r.img, r.sym, 'ic'));
    const b = document.createElement('b'); b.textContent = r.sym; nm.appendChild(b);
    el.appendChild(nm);
    const pill = document.createElement('span');
    pill.className = 'pill ' + (c > 0 ? 'up' : c < 0 ? 'down' : 'flat');
    pill.textContent = c === null ? '—' : `${c > 0 ? '+' : ''}${Math.abs(c) >= 100 ? c.toFixed(0) : c.toFixed(1)}%`;
    el.appendChild(pill);
    const pr = document.createElement('div');
    pr.className = 'price';
    money(pr, fmtUsd(r.mcap));
    el.appendChild(pr);
    const sub = document.createElement('div');
    sub.className = 'sub';
    sub.textContent = `${fmtAge(r.age)} old · liq ${fmtUsd(r.liq)} · vol ${fmtUsd(r.vol[tf])}`;
    el.appendChild(sub);
    el.title = `${r.name} · click to replay`;
    el.onclick = () => openFromBoard(r, big);
    box.appendChild(el);
  }
  requestAnimationFrame(() => { for (const b of box.querySelectorAll('.nm b')) fitText(b, 12); });
}

function openFromBoard(r, trending) {
  state.win = trending && r.age > 86_400_000 ? 'R24h' : 'auto';
  segSelect('winSeg', 'w', state.win);
  go(r.ca);
}

async function renderFeatured(r) {
  if (!r) return;
  const tf = board.tf, c = r.chg[tf];
  setTitle($('fSym'), r.sym);
  $('fName').textContent = r.name;
  setDir($('fDir'), c);
  money($('fPrice'), fmtUsd(r.mcap));
  const meta = $('fMeta');
  meta.textContent = '';
  const kv = (k, v, cls = '') => { const d = document.createElement('div'); d.innerHTML = '<dt></dt><dd></dd>'; d.firstChild.textContent = k; d.lastChild.textContent = v; if (cls) d.lastChild.className = cls; meta.appendChild(d); };
  kv(`Change ${({ m5: '5m', h1: '1h', h24: '24h' })[tf]}`, c === null ? '—' : `${c > 0 ? '+' : ''}${c.toFixed(1)}%`, c > 0 ? 'up-t' : c < 0 ? 'down-t' : '');
  kv('Price', fmtUsd(r.price, true));
  kv('Liquidity', fmtUsd(r.liq));
  kv('Buys / sells 1h', `${r.tx.buys ?? '—'} / ${r.tx.sells ?? '—'}`);
  kv('Age', fmtAge(r.age));
  wash($('featPane'), c ?? 0, '40% 70%');
  $('fReplay').onclick = () => openFromBoard(r, true);
  if (board.featKey === r.pool) return;
  board.featKey = r.pool;
  $('fSpark').innerHTML = '';
  try {
    const res = await api.ohlcv(r.pool, 'minute', 15, 96);
    if (board.featKey !== r.pool) return;
    drawSpark($('fSpark'), (res.data?.attributes?.ohlcv_list || []).slice().reverse());
  } catch { /* chart is decoration; skip quietly */ }
}

function drawSpark(svg, rows) {
  if (rows.length < 3) return;
  const W = 400, H = 150;
  const closes = rows.map((x) => +x[4]), vols = rows.map((x) => +x[5]);
  const lo = Math.min(...closes), hi = Math.max(...closes), vmax = Math.max(1, ...vols);
  const lx = (i) => (i / (rows.length - 1)) * W;
  const ly = (p) => H * 0.62 - ((Math.log(p) - Math.log(lo)) / (Math.log(hi) - Math.log(lo) || 1)) * H * 0.45;
  let bars = '';
  vols.forEach((v, i) => { const h = 18 + (v / vmax) * H * 0.55; bars += `<line class="vol" x1="${lx(i).toFixed(1)}" x2="${lx(i).toFixed(1)}" y1="${H}" y2="${(H - h).toFixed(1)}"/>`; });
  const d = closes.map((p, i) => `${i ? 'L' : 'M'}${lx(i).toFixed(1)},${ly(p).toFixed(1)}`).join('');
  svg.innerHTML = `${bars}<path class="ln" d="${d}"/>`;
}

// ================================================================ loading pipeline

const STEPS = 5;
function setStep(i, extra) {
  for (const li of $('steps').children) {
    const s = +li.dataset.s;
    li.classList.toggle('ok', s < i);
    li.classList.toggle('on', s === i);
  }
  if (extra !== undefined) $('ldTrades').textContent = extra;
}
function setBar(f) { $('ldBar').style.width = Math.round(Math.max(0, Math.min(1, f)) * 100) + '%'; }

function showLoader(on) {
  $('loader').classList.toggle('done', !on);
  $('errorState').hidden = true;
}
function showError(e) {
  const [t, m] = friendlyError(e);
  $('errTitle').textContent = t;
  $('errMsg').textContent = m;
  $('errorState').hidden = false;
  $('loader').classList.add('done');
}

function windowRange(key, launchAt) {
  const now = Date.now() - 90_000;
  const H = 3600_000, D = 24 * H;
  if (key === 'auto') {
    const age = now - launchAt;
    if (age <= 7 * D) return { from: launchAt - 60_000, to: Math.min(now, launchAt + Math.max(H, Math.min(age, D))), dense: true };
    return { from: now - D, to: now, dense: false };
  }
  const dur = { '1h': H, '6h': 6 * H, '24h': D, '7d': 7 * D }[key.slice(1)] || D;
  if (key[0] === 'L') return { from: launchAt - 60_000, to: Math.min(now, launchAt - 60_000 + dur), dense: true };
  return { from: Math.max(now - dur, launchAt - 60_000), to: now, dense: false };
}

function fillTokenCard(meta) {
  setTitle($('tSym'), '$' + (meta.symbol || '').toUpperCase());
  $('tName').textContent = meta.name || '';
  const bits = ['Solana'];
  if (meta.dex) bits.push(meta.dex.replace(/[-_]/g, ' '));
  if (meta.launchAt) bits.push(fmtAge(Date.now() - meta.launchAt) + ' old');
  $('tSub').textContent = bits.join(' · ');
  $('tCaText').textContent = shortAddr(meta.address, 8);
  $('sPool').textContent = meta.pool ? shortAddr(meta.pool, 4) + (meta.truncated ? ' · partial' : '') : '—';
}

async function loadAvatar(meta) {
  state.avatarImg = null;
  renderer.setAvatar(null);
  if (!meta.img) return;
  const im = new Image();
  im.crossOrigin = 'anonymous';
  im.src = meta.img;
  try { await im.decode(); state.avatarImg = im; renderer.setAvatar(im); } catch { /* fallback initials */ }
}

async function loadSource(ca, id) {
  const alive = () => id === state.loadId;
  setStep(0); setBar(0.03);

  // token + pools in parallel (often already prefetched on paste)
  let [tokRes, poolsRes] = await Promise.allSettled([api.token(ca), api.tokenPools(ca)]);
  if (tokRes.status === 'rejected') {
    if (!(tokRes.reason instanceof ApiError && tokRes.reason.status === 404)) throw tokRes.reason;
    const p = (await api.pool(ca)).data; // maybe a pool address
    const base = poolBaseAddr(p);
    if (!base) throw tokRes.reason;
    ca = base;
    [tokRes, poolsRes] = await Promise.allSettled([api.token(ca), api.tokenPools(ca)]);
    if (tokRes.status === 'rejected') throw tokRes.reason;
  }
  if (!alive()) return null;
  const ta = tokRes.value.data.attributes;
  const meta = { address: ca, symbol: ta.symbol, name: ta.name, img: imgUrl(ta.image_url), supply: +ta.normalized_total_supply || 0 };
  fillTokenCard(meta);
  loadAvatar(meta);
  setStep(1); setBar(0.1);

  if (poolsRes.status === 'rejected') throw poolsRes.reason;
  const pools = poolsRes.value.data || [];
  if (!pools.length) throw new Error('This token has no trading pools yet.');
  const top = pools.find((p) => poolBaseAddr(p) === ca) || pools[0];
  const created = pools.map((p) => Date.parse(p.attributes.pool_created_at)).filter(isFinite);
  meta.launchAt = created.length ? Math.min(...created) : Date.now() - 86_400_000;
  meta.pool = top.attributes.address;
  meta.dex = top.relationships?.dex?.data?.id || '';
  const first = pools.reduce((a, p) => (Date.parse(p.attributes.pool_created_at) < Date.parse(a.attributes.pool_created_at) ? p : a), top);
  meta.launchPool = first.attributes.address;
  fillTokenCard(meta);
  if (state.win === 'all') return loadAllTime(ca, meta, alive);

  const { from, to, dense } = windowRange(state.win, meta.launchAt);
  meta.from = from; meta.to = to;
  setStep(2, ''); setBar(0.14);

  // trades, liquidity events and top traders all in parallel
  const lpP = fetchLiquidity(api, meta.pool).catch(() => []);
  const ttP = api.topTraders(ca).then((r) => r.data?.attributes?.traders || []).catch(() => []);
  let items;
  try {
    const r = await fetchTradesChrono(api, ca, from, to, {
      maxTrades: state.depth, denseStart: dense,
      onProgress: (p) => { if (alive()) { setStep(2, p.trades.toLocaleString()); setBar(0.14 + 0.72 * p.frac); } },
    });
    items = r.items;
    meta.truncated = r.truncated;
    if (r.truncated) meta.to = r.completeUntil;
  } catch (e) {
    if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
      items = (await api.poolTrades(meta.pool)).data || [];
      meta.truncated = true;
    } else throw e;
  }
  if (!alive()) return null;
  setStep(3); setBar(0.9);
  const [lp, topTraders] = await Promise.all([lpP, ttP]);
  const trades = items.map((x) => normalizeTrade(x, ca)).filter(Boolean);
  if (trades.length < 2) throw new Error('Not enough trades in this window yet. Try a longer window or come back in a minute.');
  setStep(4); setBar(1);
  return { meta, trades, lp, topTraders };
}

// Pool candles for the coin's whole life. A coin that moved pools (e.g. a bonding curve
// that migrated) gets the launch pool's candles stitched in before the main pool's.
async function loadOhlc(meta, tf) {
  const opt = { token: meta.address, fromMs: meta.launchAt - 3600_000 };
  const [main, early] = await Promise.all([
    fetchOhlc(api, meta.pool, tf, opt),
    meta.launchPool && meta.launchPool !== meta.pool ? fetchOhlc(api, meta.launchPool, tf, opt).catch(() => []) : [],
  ]);
  const start = main.length ? main[0].t : Infinity;
  return [...early.filter((x) => x.t < start), ...main];
}

function allTimeTf(meta) {
  const span = Date.now() - meta.launchAt;
  const want = state.candle === 'auto' ? pickTf(span, '1m', AUTO_CANDLES[state.format]) : state.candle;
  const tf = pickTf(span, want, MAX_CANDLES);
  return { tf, bumped: state.candle !== 'auto' && tf !== state.candle };
}

async function loadAllTime(ca, meta, alive) {
  const now = Date.now() - 60_000;
  const H = 3600_000;
  meta.from = meta.launchAt - 60_000; meta.to = now;
  setStep(2, ''); setBar(0.14);
  const { tf, bumped } = allTimeTf(meta);
  const lpP = fetchLiquidity(api, meta.pool).catch(() => []);
  const ttP = api.topTraders(ca).then((r) => r.data?.attributes?.traders || []).catch(() => []);
  const ohlcP = loadOhlc(meta, tf).catch(() => []);
  const half = Math.round(state.depth / 2);
  let got = 0;
  const prog = (base) => (p) => { if (alive()) { setStep(2, (got + p.trades).toLocaleString()); setBar(0.14 + 0.36 * base + 0.36 * p.frac); } };
  const fallback = async (e) => {
    if (e instanceof ApiError && (e.status === 401 || e.status === 403)) { meta.truncated = true; return (await api.poolTrades(meta.pool)).data || []; }
    throw e;
  };
  // every trade in the launch hour, then only the bigger trades for the rest of its life
  const launchEnd = Math.min(now, meta.launchAt + H);
  const launchP = fetchTradesChrono(api, ca, meta.from, launchEnd, { maxTrades: half, denseStart: true, onProgress: prog(0) })
    .then((r) => { got += r.items.length; return r.items; }, fallback);
  const ohlc = await ohlcP;
  if (!alive()) return null;
  let rest = [];
  if (now > launchEnd + 60_000) {
    const vol = ohlc.filter((x) => x.t >= launchEnd).reduce((s, x) => s + x.v, 0);
    meta.minUsd = Math.max(25, Math.round(vol / half));
    rest = await fetchTradesChrono(api, ca, launchEnd + 1000, now, { maxTrades: half, denseStart: false, minUsd: meta.minUsd, onProgress: prog(1) })
      .then((r) => r.items.filter((x) => +x.attributes.volume_in_usd >= meta.minUsd), fallback)
      .catch(() => []);
  }
  const launch = await launchP;
  if (!alive()) return null;
  setStep(3); setBar(0.9);
  const byId = new Map([...launch, ...rest].map((x) => [x.id, x]));
  const [lp, topTraders] = await Promise.all([lpP, ttP]);
  const trades = [...byId.values()].map((x) => normalizeTrade(x, ca)).filter(Boolean);
  if (trades.length < 2) throw new Error('Not enough trades found for this coin yet.');
  setStep(4); setBar(1);
  if (bumped) toast(`Showing ${TF_NAME[tf]} candles. ${TF_NAME[state.candle]} would be too many to draw for the whole history.`);
  return { meta, trades, lp, topTraders, ohlc: ohlc.length >= 2 ? ohlc : null, tf };
}

async function openReplay(ca, { push = true } = {}) {
  stopLive();
  pause();
  const id = ++state.loadId;
  if (push) {
    const u = new URL(location.href);
    u.search = '';
    u.searchParams.set('ca', ca);
    history.pushState(null, '', u);
  }
  $('navQ').value = ca;
  showView('replay');
  showLoader(true);
  resetPanels();
  try {
    const src = await loadSource(ca, id);
    if (!src || id !== state.loadId) return;
    state.source = src;
    buildModel();
    showModel();
    showLoader(false);
    play(true);
  } catch (e) {
    if (id !== state.loadId) return;
    console.error(e);
    showError(e);
  }
}

function resetPanels() {
  setTitle($('tSym'), '—'); $('tName').textContent = 'Loading'; $('tSub').textContent = 'Solana'; $('tCaText').textContent = '—';
  for (const k of ['sAth', 'sVol', 'sTrades', 'sWallets', 'sHold', 'sPool']) $(k).textContent = '—';
  money($('sMcap'), '—');
  setDir($('tokDir'), 0);
  $('tokPane').style.removeProperty('--wash');
  $('vBadge').textContent = '—'; $('vBadge').className = 'v-word'; $('vRisk').style.width = '0'; $('vRiskTxt').textContent = '';
  $('vFlags').textContent = ''; $('moments').innerHTML = '';
  setPlayerEnabled(false);
}

// ================================================================ model + panels

// Candle settings for the model: OHLCV for all-time, real-time buckets for a picked size, else Auto.
function candleOpts(src, live) {
  if (src.ohlc && !live) return { ohlc: src.ohlc, candleSec: TF[src.tf][2] };
  if (state.candle === 'auto') return {};
  const ts = src.trades.map((t) => t.t);
  const span = Math.max(...ts) - Math.min(...ts);
  const tf = pickTf(span, state.candle, MAX_CANDLES);
  if (tf !== state.candle && src.bumpNote !== tf) {
    src.bumpNote = tf;
    toast(`Showing ${TF_NAME[tf]} candles. ${TF_NAME[state.candle]} would be too many to draw for this window.`);
  }
  return { candleSec: TF[tf][2] };
}

function buildModel({ live = false } = {}) {
  const src = state.source;
  const model = analyze({
    trades: src.trades.map((t) => ({ ...t })),
    lp: src.lp, meta: src.meta,
    userWallet: $('wallet').value.trim(),
    topTraders: src.topTraders || [],
    candles: CANDLES[state.format],
    ...candleOpts(src, live),
  });
  model.liveFlash = state.model?.liveFlash || new Map();
  state.model = model;
  renderer.setModel(model, { format: state.format, live });
  renderer.setAvatar(state.avatarImg);
  $('canvas').className = state.format;
  return model;
}

function showModel() {
  const m = state.model;
  fillTokenCard(m.meta);
  const st = m.stats;
  money($('sMcap'), m.supply ? fmtUsd(st.lastMcap) : fmtUsd(m.last, true));
  $('sAth').textContent = (m.supply ? fmtUsd(st.athMcap) : fmtUsd(m.ath, true)) + ` · ${fmtMult(st.athMult)}`;
  const chg = (st.finalMult - 1) * 100;
  setDir($('tokDir'), chg);
  wash($('tokPane'), Math.max(-100, Math.min(100, chg)), '60% 22%');
  $('sVol').textContent = fmtUsd(st.volumeUsd);
  $('sTrades').textContent = st.trades.toLocaleString() + (st.sampledTrades && m.meta.minUsd ? ` · over ${fmtUsd(m.meta.minUsd)}` : '');
  $('sWallets').textContent = st.wallets.toLocaleString();
  $('sHold').textContent = fmtPct(st.neverSoldPct);

  const vb = $('vBadge');
  vb.textContent = m.verdict;
  vb.className = 'v-word ' + m.verdict.split(' ')[0].toLowerCase();
  $('vRisk').style.width = m.risk + '%';
  $('vRiskTxt').textContent = `Risk ${m.risk} / 100`;
  const fl = $('vFlags');
  fl.textContent = '';
  const items = m.flags.length ? m.flags : [{ severity: 'ok', detail: 'No major red flags in this window' }];
  for (const f of items) {
    const li = document.createElement('li');
    li.className = f.severity;
    li.textContent = f.detail;
    fl.appendChild(li);
  }

  const list = $('moments');
  list.textContent = '';
  for (const c of renderer.captions) {
    const li = document.createElement('li');
    li.dataset.t = c.start;
    li.className = 'e-' + c.kind;
    li.innerHTML = `<time>${fmtClip(c.start)}</time><div><span class="k">${labelFor(c.kind)}</span></div>`;
    li.lastChild.appendChild(document.createTextNode(c.text));
    list.appendChild(li);
  }
  if (!renderer.captions.length) list.innerHTML = '<li class="empty">A quiet window. Nothing stood out.</li>';

  const u = m.userStats;
  $('youStats').hidden = !u;
  if (u) {
    $('yIn').textContent = fmtUsd(u.buyUsd);
    $('yOut').textContent = fmtUsd(u.sellUsd);
    $('yHeld').textContent = fmtUsd(u.heldUsd);
    $('yPnl').textContent = (u.pnlUsd >= 0 ? '+' : '') + fmtUsd(u.pnlUsd);
    $('yPnl').className = u.pnlUsd >= 0 ? 'up-t' : 'down-t';
    $('youHint').textContent = 'Your entries and exits are drawn on the clip in blue.';
  } else {
    $('youHint').textContent = $('wallet').value.trim()
      ? 'No trades from this wallet in the replay window.'
      : 'Connect your wallet to draw your entries and exits on the clip.';
  }

  setPlayerEnabled(true);
  $('liveBtn').disabled = !m.meta.pool;
  renderer.draw(state.c, { snap: true });
}

const labelFor = (k) => ({ snipers: 'Opening block', ath: 'All-time high', dump: 'Big sell', exit: 'Early wallet out', crash: 'Crash', lp_remove: 'Liquidity pulled', lp_add: 'Liquidity added', cluster: 'Same-block buyers', you: 'Your trade' }[k] || k);

function setPlayerEnabled(on) {
  for (const id of ['play', 'scrub', 'shareBtn', 'saveBtn', 'liveBtn', 'jsonBtn']) $(id).disabled = !on;
}

// ================================================================ playback

let lastTs = 0;
function frame(ts) {
  const dt = lastTs ? Math.min(0.1, (ts - lastTs) / 1000) : 0;
  lastTs = ts;
  if (state.model && !$('replay').hidden) {
    if (state.stopLive) renderer.draw(0);
    else if (state.playing) {
      state.c += dt;
      if (state.c >= CLIP.total) { state.c = CLIP.total; pause(); }
      renderer.draw(state.c);
      syncPlayer();
    }
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

function syncPlayer() {
  $('scrub').value = state.c;
  $('clock').textContent = fmtClip(state.c);
  let cur = null;
  for (const li of $('moments').children) if (li.dataset.t && +li.dataset.t <= state.c) cur = li;
  for (const li of $('moments').children) li.classList.toggle('on', li === cur);
}

function play(fromStart = false) {
  if (!state.model) return;
  if (fromStart || state.c >= CLIP.total - 0.05) { state.c = 0; renderer.draw(0, { snap: true }); }
  state.playing = true;
  $('playIco').setAttribute('d', 'M7 5h4v14H7zM13 5h4v14h-4z');
}
function pause() {
  state.playing = false;
  $('playIco').setAttribute('d', 'M8 5l11 7-11 7z');
}

$('play').onclick = () => (state.playing ? pause() : play());
$('scrub').oninput = () => { pause(); state.c = +$('scrub').value; renderer.draw(state.c, { snap: true }); syncPlayer(); };
$('moments').onclick = (e) => {
  const li = e.target.closest('li[data-t]');
  if (!li) return;
  state.c = +li.dataset.t + 0.35;
  renderer.draw(state.c, { snap: true });
  syncPlayer();
  pause();
};
$('canvas').onclick = () => (state.playing ? pause() : play());

onSeg('fmtSeg', 'f', (f) => {
  state.format = f;
  if (state.source) { buildModel({ live: !!state.stopLive }); showModel(); }
  updateUrl();
});
onSeg('winSeg', 'w', (w) => { state.win = w; updateUrl(); if (state.source) openReplay(state.source.meta.address, { push: false }); });
$('candleSel').onchange = async () => {
  state.candle = $('candleSel').value;
  const src = state.source;
  if (!src) return;
  updateUrl();
  if (state.stopLive) return; // live mode keeps its own axis; applies when live stops
  if (src.ohlc) {
    const { tf, bumped } = allTimeTf(src.meta);
    if (tf !== src.tf) {
      try {
        const o = await loadOhlc(src.meta, tf);
        if (src !== state.source || o.length < 2) return;
        src.ohlc = o; src.tf = tf;
      } catch { toast('Could not load those candles. Try again.'); return; }
    }
    if (bumped) toast(`Showing ${TF_NAME[tf]} candles. ${TF_NAME[state.candle]} would be too many to draw for the whole history.`);
  }
  const at = state.c, was = state.playing;
  pause();
  buildModel();
  showModel();
  state.c = at;
  renderer.draw(state.c, { snap: true });
  syncPlayer();
  if (was) play();
};
$('depthSel').onchange = () => { state.depth = +$('depthSel').value; if (state.source) openReplay(state.source.meta.address, { push: false }); };

function updateUrl() {
  if (!state.source) return;
  history.replaceState(null, '', shareUrl());
}

function shareUrl() {
  const u = new URL(location.origin + location.pathname);
  u.searchParams.set('ca', state.source.meta.address);
  if (state.win !== 'auto') u.searchParams.set('win', state.win);
  if (state.candle !== 'auto') u.searchParams.set('c', state.candle);
  if (state.format !== 'vertical') u.searchParams.set('fmt', state.format);
  const w = $('wallet').value.trim();
  if (w && state.model?.user) u.searchParams.set('wallet', w);
  return u.toString();
}

$('tCa').onclick = async () => {
  if (!state.source) return;
  await navigator.clipboard.writeText(state.source.meta.address);
  toast('Contract address copied', 'ok');
};
$('jsonBtn').onclick = async () => {
  await navigator.clipboard.writeText(JSON.stringify(verdictJson(state.model), null, 2));
  toast('Verdict JSON copied', 'ok');
};

// ================================================================ wallet

function setWallet(pk) {
  $('wallet').value = pk || '';
  $('walletBtn').classList.toggle('on', !!pk);
  $('walletLabel').textContent = pk ? shortAddr(pk, 4) : 'Connect';
  if (state.source && !state.stopLive) { buildModel(); showModel(); updateUrl(); }
}

async function connectWallet() {
  const p = window.phantom?.solana || (window.solana?.isPhantom ? window.solana : null) || window.solflare || window.backpack;
  if (!p) { toast('No Solana wallet found. Install Phantom to connect.', 'err'); window.open('https://phantom.app/', '_blank', 'noopener'); return; }
  try {
    const r = await p.connect();
    const pk = (r?.publicKey || p.publicKey).toString();
    localStorage.setItem('tr_wallet', pk);
    setWallet(pk);
    toast('Wallet connected', 'ok');
  } catch { /* user cancelled */ }
}

$('walletBtn').onclick = () => {
  if ($('walletBtn').classList.contains('on')) {
    localStorage.removeItem('tr_wallet');
    window.phantom?.solana?.disconnect?.();
    setWallet('');
    toast('Wallet disconnected');
  } else connectWallet();
};
$('youConnect').onclick = connectWallet;
$('wallet').onchange = () => {
  const v = $('wallet').value.trim();
  if (v && !SOL_ADDR.test(v)) { toast('That doesn’t look like a Solana wallet', 'err'); return; }
  setWallet(v);
};
{
  const saved = localStorage.getItem('tr_wallet');
  if (saved && SOL_ADDR.test(saved)) { $('wallet').value = saved; $('walletBtn').classList.add('on'); $('walletLabel').textContent = shortAddr(saved, 4); }
}

// ================================================================ live

$('liveBtn').onclick = () => (state.stopLive ? stopLive() : startLive());

function startLive() {
  const src = state.source;
  if (!src?.meta.pool) return;
  pause();
  const seen = new Set(src.trades.map((t) => t.id));
  let warned = false;
  state.stopLive = openTradeStream({
    pool: src.meta.pool,
    onStatus: (s) => {
      if (s === 'subscribed') toast('Live: new trades will appear as they happen', 'ok');
      if ((s === 'closed' || s.startsWith('error')) && state.stopLive && !warned) { warned = true; toast('Live feed disconnected', 'err'); stopLive(); }
    },
    onTrade: (t) => {
      if (seen.has(t.id)) return;
      seen.add(t.id);
      src.trades.push(t);
      state.model?.liveFlash.set(t.wallet, performance.now());
    },
  });
  state.liveTimer = setInterval(() => { try { buildModel({ live: true }); showStatsOnly(); } catch { /* */ } }, 1500);
  buildModel({ live: true });
  $('liveBtn').classList.add('on');
}

function showStatsOnly() {
  const m = state.model, st = m.stats;
  money($('sMcap'), m.supply ? fmtUsd(st.lastMcap) : fmtUsd(m.last, true));
  $('sVol').textContent = fmtUsd(st.volumeUsd);
  $('sTrades').textContent = st.trades.toLocaleString() + (st.sampledTrades && m.meta.minUsd ? ` · over ${fmtUsd(m.meta.minUsd)}` : '');
  $('sWallets').textContent = st.wallets.toLocaleString();
}

function stopLive() {
  if (!state.stopLive) return;
  const s = state.stopLive;
  state.stopLive = null;
  s();
  clearInterval(state.liveTimer);
  $('liveBtn').classList.remove('on');
  if (state.source) { buildModel(); showModel(); }
}

// ================================================================ share sheet

const sheet = $('shareSheet');
let rec = null; // active recording {recorder, renderer, raf, cancelled}
let sheetTab = 'video';

$('shareBtn').onclick = () => openSheet('video');
$('saveBtn').onclick = () => openSheet('video');
$('sheetClose').onclick = () => sheet.close();
sheet.addEventListener('click', (e) => { if (e.target === sheet) sheet.close(); });
sheet.addEventListener('close', () => { cancelRecording(); $('previewVideo').pause(); });
onSeg('sheetTabs', 't', (t) => showSheetTab(t));

function clipKey() {
  const m = state.model;
  return [m.meta.address, m.T0, m.T1, m.n, m.mode, m.candleSec, state.format, m.user?.addr || ''].join('|');
}

function captionText() {
  const m = state.model;
  const sym = (m.meta.symbol || '').toUpperCase();
  const top = [...m.events].sort((a, b) => b.sev - a.sev).slice(0, 3).map((e) => '• ' + e.text).join('\n');
  const you = m.userStats ? `\nMy trade: ${m.userStats.pnlUsd >= 0 ? '+' : ''}${fmtUsd(m.userStats.pnlUsd)}` : '';
  return `$${sym} instant replay: ${m.verdict}\n${top}${you}\n\nWatch it: ${shareUrl()}\n#JEETS #Solana`;
}

function openSheet(tab) {
  if (!state.model) return;
  pause();
  $('caption').value = captionText();
  $('sheetTitle').textContent = `$${(state.model.meta.symbol || '').toUpperCase()} · ${state.model.verdict.toLowerCase()}`;
  $('preview').className = 'preview ' + state.format;
  sheet.showModal();
  sheetTab = tab;
  segSelect('sheetTabs', 't', tab);
  showSheetTab(tab);
}

function showSheetTab(t) {
  sheetTab = t;
  const v = $('previewVideo'), im = $('previewImg'), cv = $('recCanvas');
  if (t === 'image') {
    v.pause(); v.hidden = true; cv.hidden = true;
    im.hidden = false;
    $('recBadge').hidden = true;
    $('recProg').hidden = true;
    $('recHint').textContent = 'The end card: verdict, peak and key stats. Great as a reply or thumbnail.';
    makeImage();
    setShareEnabled(true);
    return;
  }
  im.hidden = true;
  const cached = state.clips.get(clipKey());
  if (cached) {
    cv.hidden = true;
    v.hidden = false;
    if (v.src !== cached.url) v.src = cached.url;
    v.play().catch(() => {});
    $('recBadge').hidden = true;
    $('recProg').hidden = true;
    $('recHint').textContent = `30-second ${FORMATS[state.format].label.split(' ')[0]} clip, ${(cached.blob.size / 1e6).toFixed(1)} MB.`;
    setShareEnabled(true);
  } else {
    v.hidden = true;
    cv.hidden = false;
    startRecording();
  }
}

function setShareEnabled(on) {
  for (const id of ['shNative', 'shSave']) $(id).disabled = !on;
}

function pickMime() {
  const opts = ['video/mp4;codecs=avc1.42E01E', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  return opts.find((t) => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || '';
}

function startRecording() {
  if (rec) return;
  setShareEnabled(false);
  $('recBadge').hidden = false;
  $('recBadge').className = 'rec-badge';
  $('recTxt').textContent = 'Rendering';
  $('recProg').hidden = false;
  $('recBar').style.width = '0';
  $('recHint').textContent = 'The clip renders in real time, about 30 seconds. Keep this tab open. The image is ready now.';

  if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) {
    $('recTxt').textContent = 'Video not supported in this browser';
    $('recHint').textContent = 'Your browser can’t record video. Use the Image tab, or open JEETS in Chrome or Safari.';
    return;
  }
  const cv = $('recCanvas');
  const r = new Renderer(cv);
  r.brand = renderer.brand;
  r.setModel(state.model, { format: state.format });
  r.setAvatar(state.avatarImg);
  r.draw(0, { snap: true });
  const key = clipKey();
  const mime = pickMime();
  const recorder = new MediaRecorder(cv.captureStream(30), { mimeType: mime || undefined, videoBitsPerSecond: 10_000_000 });
  const chunks = [];
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const job = { recorder, cancelled: false, raf: 0 };
  rec = job;
  recorder.onstop = () => {
    if (job.cancelled) return;
    const type = recorder.mimeType || 'video/webm';
    const blob = new Blob(chunks, { type });
    const prev = state.clips.get(key);
    if (prev) URL.revokeObjectURL(prev.url);
    state.clips.set(key, { blob, url: URL.createObjectURL(blob), type });
    rec = null;
    if (sheet.open && sheetTab === 'video') showSheetTab('video');
  };
  recorder.start(250);
  const t0 = performance.now();
  const step = () => {
    if (job.cancelled) return;
    const c = (performance.now() - t0) / 1000;
    r.draw(Math.min(c, CLIP.total));
    $('recBar').style.width = Math.min(100, (c / CLIP.total) * 100) + '%';
    $('recTxt').textContent = `Rendering ${Math.min(99, Math.floor((c / CLIP.total) * 100))}%`;
    if (c >= CLIP.total + 0.25) { recorder.stop(); return; }
    job.raf = requestAnimationFrame(step);
  };
  job.raf = requestAnimationFrame(step);
}

function cancelRecording() {
  if (!rec) return;
  rec.cancelled = true;
  cancelAnimationFrame(rec.raf);
  try { rec.recorder.stop(); } catch { /* */ }
  rec = null;
}

let imageBlob = null, imageKey = '';
function makeImage() {
  const key = clipKey();
  if (imageBlob && imageKey === key) { showImage(); return Promise.resolve(imageBlob); }
  return new Promise((resolve) => {
    const cv = document.createElement('canvas');
    const r = new Renderer(cv);
    r.brand = renderer.brand;
    r.setModel(state.model, { format: state.format });
    r.setAvatar(state.avatarImg);
    r.draw(CLIP.total - 0.01, { snap: true });
    cv.toBlob((b) => { imageBlob = b; imageKey = key; showImage(); resolve(b); }, 'image/png');
  });
}
function showImage() {
  const im = $('previewImg');
  if (im.dataset.key !== imageKey) {
    if (im.src.startsWith('blob:')) URL.revokeObjectURL(im.src);
    im.src = URL.createObjectURL(imageBlob);
    im.dataset.key = imageKey;
  }
}

function currentFile() {
  const m = state.model;
  const stem = `jeets-${(m.meta.symbol || 'token').toLowerCase().replace(/[^a-z0-9]/g, '')}`;
  if (sheetTab === 'image') return imageBlob ? new File([imageBlob], stem + '.png', { type: 'image/png' }) : null;
  const c = state.clips.get(clipKey());
  if (!c) return null;
  const ext = c.type.includes('mp4') ? 'mp4' : 'webm';
  return new File([c.blob], `${stem}.${ext}`, { type: c.type.split(';')[0] });
}

function download(file) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}

$('shSave').onclick = () => {
  const f = currentFile();
  if (!f) return;
  download(f);
  toast(sheetTab === 'image' ? 'Image saved' : 'Clip saved. Post it anywhere', 'ok');
};

$('shNative').onclick = async () => {
  const f = currentFile();
  const text = $('caption').value;
  if (f && navigator.canShare?.({ files: [f] })) {
    try { await navigator.share({ files: [f], text, title: 'JEETS' }); } catch { /* cancelled */ }
    return;
  }
  if (navigator.share) {
    try { await navigator.share({ text, url: shareUrl(), title: 'JEETS' }); return; } catch { return; }
  }
  if (f) download(f);
  await navigator.clipboard.writeText(text);
  toast('Saved the file and copied your post text', 'ok');
};

$('shX').onclick = () => {
  const f = currentFile();
  if (f) { download(f); toast('Clip saved. Attach it to your post', 'ok'); }
  window.open('https://x.com/intent/post?text=' + encodeURIComponent($('caption').value), '_blank', 'noopener');
};
$('shTg').onclick = () => {
  const text = $('caption').value.replace(shareUrl(), '').trim();
  window.open('https://t.me/share/url?url=' + encodeURIComponent(shareUrl()) + '&text=' + encodeURIComponent(text), '_blank', 'noopener');
};
$('shLink').onclick = async () => { await navigator.clipboard.writeText(shareUrl()); toast('Replay link copied', 'ok'); };
$('shCopy').onclick = async () => { await navigator.clipboard.writeText($('caption').value); toast('Post text copied', 'ok'); };

// ================================================================ boot

document.fonts?.ready.then(() => { if (state.model) renderer.draw(state.c, { snap: true }); });
setPlayerEnabled(false);
route();
