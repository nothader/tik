import { CoinGecko, ApiError, normalizeTrade, fetchTradesChrono, fetchLiquidity, openTradeStream } from './api.js';
import { analyze, verdictJson } from './analyze.js';
import { Renderer, CLIP, FORMATS } from './render.js';
import { demoScenario } from './demo.js';
import { fmtClip, fmtDur, shortAddr, fmtUsd } from './format.js';

const $ = (id) => document.getElementById(id);
const api = new CoinGecko({ base: '/api' });
const renderer = new Renderer($('canvas'));
const CANDLES = { vertical: 48, square: 56, landscape: 80 };
const SOL_ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const state = {
  source: null, // {meta, trades, lp, topTraders}
  model: null,
  c: 0,
  playing: false,
  recording: false,
  stopLive: null,
  liveTimer: null,
};

// ---------------------------------------------------------------- UI helpers

function log(msg, kind = '') {
  const el = $('log');
  const line = document.createElement('div');
  line.className = 'line ' + kind;
  line.textContent = msg;
  el.appendChild(line);
  el.scrollTop = el.scrollHeight;
}
function clearLog() { $('log').textContent = ''; }
function busy(on) {
  for (const id of ['build', 'demoRug', 'demoRunner']) $(id).disabled = on;
}
function enablePlayer(on) {
  for (const id of ['play', 'scrub', 'record', 'thumb', 'shareX', 'shareTg', 'copyCaption', 'verdictDl', 'verdictCopy']) $(id).disabled = !on;
  $('live').disabled = !on || !state.source?.meta.pool || state.source?.meta.simulated;
}

for (const [k, f] of Object.entries(FORMATS)) {
  const o = document.createElement('option');
  o.value = k; o.textContent = f.label;
  $('format').appendChild(o);
}

// ---------------------------------------------------------------- proxy health

(async () => {
  try {
    const r = await fetch('/api/health');
    const j = await r.json();
    if (j.key) {
      $('proxy').textContent = `API proxy ready (${j.plan} plan). Key held server-side.`;
      $('proxy').className = 'proxy ok';
    } else {
      $('proxy').textContent = 'API proxy is running but has no COINGECKO_API_KEY secret yet. Demo replays still work.';
      $('proxy').className = 'proxy warn';
    }
  } catch {
    $('proxy').textContent = 'No API proxy found on this host. Deploy with the Cloudflare Worker (see README). Demo replays still work.';
    $('proxy').className = 'proxy warn';
  }
})();

// ---------------------------------------------------------------- data loading

function poolBaseAddr(pool) {
  return pool.relationships?.base_token?.data?.id?.replace(/^solana_/, '');
}

async function loadReal(ca, windowKey, maxTrades) {
  clearLog();
  log(`Looking up ${shortAddr(ca, 6)} on Solana…`);
  let token = null;
  try {
    token = (await api.token(ca)).data;
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 404)) throw e;
    // Maybe it's a pool address.
    log('Not a token address; trying it as a pool address…');
    const p = (await api.pool(ca)).data;
    ca = poolBaseAddr(p);
    if (!ca) throw new Error('Could not resolve that address to a Solana token or pool.');
    token = (await api.token(ca)).data;
  }
  const ta = token.attributes;
  const meta = {
    address: ca,
    symbol: ta.symbol,
    name: ta.name,
    image: ta.image_url,
    supply: +ta.normalized_total_supply || 0,
  };
  log(`Token: ${ta.name} ($${ta.symbol})`);

  const poolsRes = await api.tokenPools(ca);
  const pools = poolsRes.data || [];
  if (!pools.length) throw new Error('No pools found for this token.');
  const mine = pools.filter((p) => poolBaseAddr(p) === ca);
  const top = mine[0] || pools[0];
  const created = pools.map((p) => Date.parse(p.attributes.pool_created_at)).filter(isFinite);
  meta.launchAt = created.length ? Math.min(...created) : Date.now() - 86_400_000;
  meta.pool = top.attributes.address;
  meta.dex = top.relationships?.dex?.data?.id || '';
  log(`${pools.length} pool(s). Main: ${shortAddr(meta.pool, 5)} on ${meta.dex}. First pool created ${new Date(meta.launchAt).toISOString().slice(0, 16).replace('T', ' ')} UTC.`);

  const { from, to } = windowRange(windowKey, meta.launchAt);
  meta.from = from; meta.to = to;
  log(`Fetching every trade from ${iso(from)} to ${iso(to)} (${fmtDur(to - from)}) across all pools…`);

  let items = [];
  try {
    const r = await fetchTradesChrono(api, ca, from, to, {
      maxTrades,
      onProgress: (p) => { $('progress').textContent = `${p.trades.toLocaleString()} trades · ${p.calls} calls · covered to ${iso(p.until)}`; },
    });
    items = r.items;
    meta.truncated = r.truncated;
    if (r.truncated) {
      meta.to = r.completeUntil;
      log(`Trade cap reached: replay covers ${iso(from)} → ${iso(r.completeUntil)}. Raise the cap or shorten the window for more.`, 'warn');
    }
    log(`${items.length.toLocaleString()} trades in ${r.calls} API calls.`);
  } catch (e) {
    if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
      log('Time-range trades need an Analyst plan or above. Falling back to the last 300 trades of the main pool.', 'warn');
      items = (await api.poolTrades(meta.pool)).data || [];
      meta.truncated = true;
    } else throw e;
  }
  const trades = items.map((x) => normalizeTrade(x, ca)).filter(Boolean);

  let lp = [];
  try {
    lp = await fetchLiquidity(api, meta.pool);
    log(`${lp.length} liquidity add/remove events on the main pool.`);
  } catch (e) {
    log(`No liquidity events (${e.status === 400 ? 'only PumpSwap and Meteora DAMM v2 pools are covered' : e.message}).`, 'dim');
  }

  let topTraders = [];
  try {
    const r = await api.topTraders(ca);
    topTraders = r.data?.attributes?.traders || [];
  } catch { /* optional */ }

  return { meta, trades, lp, topTraders };
}

function windowRange(key, launchAt) {
  const now = Date.now() - 90_000;
  const H = 3600_000, D = 24 * H;
  const dur = { '1h': H, '6h': 6 * H, '24h': D, '7d': 7 * D, '30d': 30 * D - 60_000 }[key.slice(1)];
  if (key[0] === 'L') {
    const from = launchAt - 60_000;
    return { from, to: Math.min(now, from + dur) };
  }
  return { from: Math.max(now - dur, launchAt - 60_000), to: now };
}

const iso = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');

// ---------------------------------------------------------------- build

function buildModel({ live = false } = {}) {
  const src = state.source;
  const format = $('format').value;
  const model = analyze({
    trades: src.trades.map((t) => ({ ...t })),
    lp: src.lp,
    meta: src.meta,
    userWallet: $('wallet').value.trim(),
    topTraders: src.topTraders || [],
    candles: CANDLES[format],
  });
  model.liveFlash = state.model?.liveFlash || new Map();
  state.model = model;
  renderer.setModel(model, { format, live });
  return model;
}

function showModel() {
  const m = state.model;
  state.c = live() ? 0 : CLIP.intro + CLIP.body * 0.0;
  renderer.draw(state.c, { snap: true });
  enablePlayer(true);
  $('scrub').max = CLIP.total;
  $('verdict').textContent = JSON.stringify(verdictJson(m), null, 2);
  const list = $('moments');
  list.textContent = '';
  for (const c of renderer.captions) {
    const li = document.createElement('li');
    li.innerHTML = `<button class="link" data-t="${c.start}">${fmtClip(c.start)}</button> <span class="k k-${c.kind}">${c.kind.replace('_', ' ')}</span> `;
    li.appendChild(document.createTextNode(c.text));
    list.appendChild(li);
  }
  if (!renderer.captions.length) list.innerHTML = '<li class="dim">No standout moments detected in this window.</li>';
  $('summary').textContent = `${m.verdict} · risk ${m.risk}/100 · ${m.n.toLocaleString()} trades · ${m.wallets.length.toLocaleString()} wallets · ${fmtUsd(m.stats.volumeUsd)} volume`;
  $('summary').className = 'summary v-' + m.verdict.split(' ')[0].toLowerCase();
  history.replaceState(null, '', urlFor(m));
  play();
}

const live = () => !!state.stopLive;

function urlFor(m) {
  const u = new URL(location.href);
  u.search = '';
  if (m.meta.simulated) u.searchParams.set('demo', m.meta.symbol === 'RUGGY' ? 'rug' : 'runner');
  else { u.searchParams.set('ca', m.meta.address); u.searchParams.set('win', $('window').value); }
  if ($('wallet').value.trim() && !m.meta.simulated) u.searchParams.set('wallet', $('wallet').value.trim());
  if ($('format').value !== 'vertical') u.searchParams.set('fmt', $('format').value);
  return u.toString();
}

async function build() {
  stopLive();
  const ca = $('ca').value.trim();
  if (!SOL_ADDR.test(ca)) { clearLog(); log('Paste a Solana token (or pool) address: 32–44 base58 characters.', 'err'); return; }
  const w = $('wallet').value.trim();
  if (w && !SOL_ADDR.test(w)) { log('That wallet address does not look like a Solana address.', 'err'); return; }
  busy(true);
  $('progress').textContent = '';
  try {
    state.source = await loadReal(ca, $('window').value, +$('cap').value);
    buildModel();
    if (w && !state.model.user) log('Your wallet has no trades in this window.', 'warn');
    log(`Replay ready: ${state.model.verdict}.`, 'ok');
    showModel();
  } catch (e) {
    log(e.message || String(e), 'err');
    console.error(e);
  } finally {
    busy(false);
  }
}

function loadDemo(kind) {
  stopLive();
  clearLog();
  const d = demoScenario(kind);
  state.source = { meta: d.meta, trades: d.trades, lp: d.lp, topTraders: [] };
  if (!$('wallet').value.trim() || !SOL_ADDR.test($('wallet').value.trim())) $('wallet').value = d.sampleWallet;
  log(`SIMULATED ${kind} scenario loaded (${d.trades.length} synthetic trades). Not real onchain data.`, 'warn');
  log(`Wallet field set to a simulated trader so you can see "Replay my trade".`, 'dim');
  buildModel();
  showModel();
}

// ---------------------------------------------------------------- playback

let lastTs = 0;
function frame(ts) {
  const dt = lastTs ? Math.min(0.1, (ts - lastTs) / 1000) : 0;
  lastTs = ts;
  if (state.model) {
    if (live()) {
      renderer.draw(0);
    } else if (state.playing) {
      state.c += dt;
      if (state.c >= CLIP.total) {
        state.c = CLIP.total;
        if (state.recording) finishRecording();
        state.playing = false;
        $('play').textContent = '▶ Replay';
      }
      renderer.draw(state.c);
      $('scrub').value = state.c;
      $('clock').textContent = `${fmtClip(state.c)} / ${fmtClip(CLIP.total)}`;
    }
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

function play() {
  if (state.c >= CLIP.total - 0.05) { state.c = 0; renderer.draw(0, { snap: true }); }
  state.playing = true;
  $('play').textContent = '❚❚ Pause';
}
function pause() {
  state.playing = false;
  $('play').textContent = '▶ Play';
}

$('play').onclick = () => (state.playing ? pause() : play());
$('scrub').oninput = () => {
  if (state.recording) return;
  pause();
  state.c = +$('scrub').value;
  renderer.draw(state.c, { snap: true });
  $('clock').textContent = `${fmtClip(state.c)} / ${fmtClip(CLIP.total)}`;
};
$('moments').onclick = (e) => {
  const t = e.target.closest('[data-t]');
  if (!t || state.recording) return;
  state.c = +t.dataset.t + 0.3;
  renderer.draw(state.c, { snap: true });
  pause();
};
$('format').onchange = () => { if (state.source) { buildModel({ live: live() }); showModel(); } };

// ---------------------------------------------------------------- export

let recorder = null, chunks = [];
function pickMime() {
  const opts = ['video/mp4;codecs=avc1.42E01E', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  return opts.find((t) => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || '';
}

$('record').onclick = () => {
  if (!window.MediaRecorder) { log('This browser cannot record canvas video. Try Chrome, Edge or Firefox.', 'err'); return; }
  const mime = pickMime();
  const stream = $('canvas').captureStream(30);
  recorder = new MediaRecorder(stream, { mimeType: mime || undefined, videoBitsPerSecond: 10_000_000 });
  chunks = [];
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  recorder.onstop = () => {
    const type = recorder.mimeType || 'video/webm';
    const blob = new Blob(chunks, { type });
    const ext = type.includes('mp4') ? 'mp4' : 'webm';
    download(blob, `trench-replay-${fileStem()}.${ext}`);
    log(`Saved ${ext.toUpperCase()} (${(blob.size / 1e6).toFixed(1)} MB). Upload it to X, TikTok or Telegram.`, 'ok');
    $('record').textContent = '● Record 30s clip';
    $('record').disabled = false;
  };
  state.c = 0;
  renderer.draw(0, { snap: true });
  state.recording = true;
  $('record').textContent = 'Recording… keep this tab visible';
  $('record').disabled = true;
  recorder.start(250);
  state.playing = true;
};

function finishRecording() {
  state.recording = false;
  setTimeout(() => recorder?.state === 'recording' && recorder.stop(), 300);
}

$('thumb').onclick = () => {
  const keep = state.c;
  renderer.draw(CLIP.total - 0.01, { snap: true });
  $('canvas').toBlob((b) => {
    download(b, `trench-replay-${fileStem()}.png`);
    renderer.draw(keep, { snap: true });
  }, 'image/png');
};

function fileStem() {
  const m = state.model;
  return `${(m.meta.symbol || 'token').toLowerCase().replace(/[^a-z0-9]/g, '')}-${$('format').value}`;
}

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}

function captionText() {
  const m = state.model;
  const top = [...m.events].sort((a, b) => b.sev - a.sev).slice(0, 3).map((e) => '• ' + e.text).join('\n');
  return `$${(m.meta.symbol || '').toUpperCase()} instant replay: ${m.verdict}\n${top}\n\n${m.meta.simulated ? '(simulated demo)' : urlFor(m)}\n#TrenchReplay #Solana`;
}

$('copyCaption').onclick = async () => { await navigator.clipboard.writeText(captionText()); log('Post caption copied.', 'ok'); };
$('shareX').onclick = () => window.open('https://x.com/intent/post?text=' + encodeURIComponent(captionText()), '_blank', 'noopener');
$('shareTg').onclick = () => window.open('https://t.me/share/url?url=' + encodeURIComponent(urlFor(state.model)) + '&text=' + encodeURIComponent(captionText()), '_blank', 'noopener');
$('verdictCopy').onclick = async () => { await navigator.clipboard.writeText($('verdict').textContent); log('Verdict JSON copied.', 'ok'); };
$('verdictDl').onclick = () => download(new Blob([$('verdict').textContent], { type: 'application/json' }), `verdict-${fileStem()}.json`);

// ---------------------------------------------------------------- live mode

$('live').onclick = () => (live() ? stopLive() : startLive());

function startLive() {
  const src = state.source;
  if (!src?.meta.pool) return;
  pause();
  const seen = new Set(src.trades.map((t) => t.id));
  log(`Connecting to live trades for pool ${shortAddr(src.meta.pool, 5)}…`);
  state.stopLive = openTradeStream({
    pool: src.meta.pool,
    onStatus: (s) => {
      log('Live: ' + s, s.startsWith('error') || s === 'closed' ? 'warn' : 'dim');
      if (s === 'closed' && state.stopLive) stopLive();
    },
    onTrade: (t) => {
      if (seen.has(t.id)) return;
      seen.add(t.id);
      src.trades.push(t);
      state.model?.liveFlash.set(t.wallet, performance.now());
      $('progress').textContent = `LIVE · ${src.trades.length.toLocaleString()} trades`;
    },
  });
  state.liveTimer = setInterval(() => {
    try { buildModel({ live: true }); } catch { /* not enough trades yet */ }
  }, 1500);
  buildModel({ live: true });
  $('live').textContent = '■ Stop live';
  $('live').classList.add('on');
}

function stopLive() {
  if (!state.stopLive) return;
  const s = state.stopLive;
  state.stopLive = null;
  s();
  clearInterval(state.liveTimer);
  $('live').textContent = '◉ Go live';
  $('live').classList.remove('on');
  if (state.source) { buildModel(); showModel(); }
}

// ---------------------------------------------------------------- wallet + discovery

$('phantom').onclick = async () => {
  const p = window.phantom?.solana || (window.solana?.isPhantom ? window.solana : null) || window.solflare;
  if (!p) { window.open('https://phantom.app/', '_blank', 'noopener'); return; }
  try {
    const r = await p.connect();
    const pk = (r?.publicKey || p.publicKey).toString();
    $('wallet').value = pk;
    log(`Connected wallet ${shortAddr(pk, 5)}. Your entries and exits will be drawn on the clip.`, 'ok');
    if (state.source) { buildModel(); showModel(); }
  } catch (e) {
    log('Wallet connection cancelled.', 'dim');
  }
};

$('wallet').onchange = () => { if (state.source && !live()) { buildModel(); showModel(); } };

async function loadList(kind) {
  const box = $('discover');
  box.innerHTML = '<div class="dim">Loading…</div>';
  try {
    const r = kind === 'trending' ? await api.trendingPools() : await api.newPools();
    box.textContent = '';
    for (const p of (r.data || []).slice(0, 20)) {
      const a = p.attributes;
      const base = poolBaseAddr(p);
      const b = document.createElement('button');
      b.className = 'pick';
      const ch = +a.price_change_percentage?.h24 || 0;
      b.innerHTML = `<span class="nm"></span><span class="${ch >= 0 ? 'up' : 'down'}">${ch >= 0 ? '+' : ''}${ch.toFixed(0)}%</span><span class="dim">${fmtUsd(+a.fdv_usd || +a.reserve_in_usd || 0)}</span>`;
      b.querySelector('.nm').textContent = a.name;
      b.onclick = () => { $('ca').value = base; $('window').value = kind === 'new' ? 'L6h' : 'R24h'; build(); };
      box.appendChild(b);
    }
  } catch (e) {
    box.innerHTML = '';
    const d = document.createElement('div');
    d.className = 'dim';
    d.textContent = 'Could not load list: ' + e.message;
    box.appendChild(d);
  }
}
$('trending').onclick = () => loadList('trending');
$('newpools').onclick = () => loadList('new');

$('build').onclick = build;
$('ca').onkeydown = (e) => { if (e.key === 'Enter') build(); };
$('demoRug').onclick = () => loadDemo('rug');
$('demoRunner').onclick = () => loadDemo('runner');

// ---------------------------------------------------------------- deep links

enablePlayer(false);
const q = new URLSearchParams(location.search);
if (q.get('fmt') && FORMATS[q.get('fmt')]) $('format').value = q.get('fmt');
if (q.get('win')) $('window').value = q.get('win');
if (q.get('wallet')) $('wallet').value = q.get('wallet');
if (q.get('ca')) { $('ca').value = q.get('ca'); build(); }
else if (q.get('demo')) loadDemo(q.get('demo') === 'runner' ? 'runner' : 'rug');
