// Canvas renderer for a replay model. Deterministic given clip time (except smoothing of the
// price axis, which is advanced frame by frame and snaps on seeks).

import { fmtUsd, fmtDur, fmtPct, fmtMult, shortAddr } from './format.js';

export const CLIP = { intro: 1.5, body: 25, outro: 3.5 };
CLIP.total = CLIP.intro + CLIP.body + CLIP.outro;

export const FORMATS = {
  vertical: { w: 1080, h: 1920, label: '9:16 (TikTok / Reels / Shorts)' },
  square: { w: 1080, h: 1080, label: '1:1 (X / Telegram)' },
  landscape: { w: 1920, h: 1080, label: '16:9 (X / YouTube)' },
};

const COL = {
  bg: '#ffffff', panel: '#faf8f2', grid: 'rgba(0,0,0,0.07)', text: '#121212', dim: '#8a8d87', ink: '#0b0b0b', upInk: '#1c8a3e',
  up: '#2fbf5b', down: '#f0342f', you: '#2f7df6', gold: '#ff8a3d', purple: '#8b5cf6',
};
const KIND_COL = {
  snipers: COL.gold, ath: COL.up, dump: COL.down, exit: '#ff8a3d', crash: COL.down, lp_remove: COL.down,
  lp_add: COL.up, cluster: COL.purple, you: COL.you, live: COL.down,
};
const VERDICT_COL = { 'RUG PATTERN': COL.down, RUNNER: COL.up, 'ROUND TRIP': '#ff8a3d', PUMPING: COL.up, CHOP: COL.dim, LIVE: COL.down };
const FONT = '"Inter Tight", "Helvetica Neue", Helvetica, Arial, sans-serif';
const MONO = '"JetBrains Mono", ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace';

export class Renderer {
  constructor(canvas) {
    this.cv = canvas;
    this.ctx = canvas.getContext('2d');
    this.format = 'vertical';
    this.m = null;
    this.live = false;
    this.avatar = null;
    this.brand = 'jeets.bid';
  }

  setAvatar(img) { this.avatar = img && img.naturalWidth ? img : null; }

  setModel(m, { format = this.format, live = false } = {}) {
    this.m = m;
    this.live = live;
    this.format = format;
    const f = FORMATS[format];
    this.cv.width = f.w;
    this.cv.height = f.h;
    this.W = f.w; this.H = f.h;
    this.s = Math.min(f.w, f.h) / 1080;
    this.L = layout(format, f.w, f.h);
    this.yLo = this.yHi = null;
    this.cursor = 0;
    this.cumBuy = new Float64Array(m.wallets.length + 1);
    this.cumSell = new Float64Array(m.wallets.length + 1);
    this.lastU = new Float64Array(m.wallets.length + 1).fill(-1);
    for (const tr of m.trades) tr.wid = m.walletMap.get(tr.wallet).id;
    this.pack();
    this.schedule();
  }

  // ---------- precomputation ----------

  pack() {
    const { m } = this;
    const R = this.L.bubbles;
    const vol = (w) => w.buyUsd + w.sellUsd;
    const ws = [...m.wallets].sort((a, b) => vol(b) - vol(a));
    const keep = ws.slice(0, 180);
    if (m.user && !keep.includes(m.user)) keep[keep.length - 1] = m.user;
    this.hidden = ws.length - keep.length;
    const maxV = Math.max(1, vol(keep[0]));
    const rmin = 3 * this.s;
    let k = (Math.min(R.w, R.h) * 0.16) / Math.sqrt(maxV);
    const cx = R.x + R.w / 2, cy = R.y + R.h / 2;
    const ax = R.w / Math.max(R.w, R.h), ay = R.h / Math.max(R.w, R.h);

    for (let attempt = 0; attempt < 8; attempt++) {
      const placed = [];
      let ok = true;
      for (const w of keep) {
        const r = rmin + k * Math.sqrt(vol(w));
        let th = 0, found = false;
        for (let step = 0; step < 4000; step++) {
          const rho = 2.2 * this.s * th;
          const x = cx + Math.cos(th) * rho * ax, y = cy + Math.sin(th) * rho * ay;
          th += Math.max(0.05, 0.6 / (1 + th * 0.15));
          if (x - r < R.x || x + r > R.x + R.w || y - r < R.y || y + r > R.y + R.h) {
            if (rho > Math.max(R.w, R.h)) break;
            continue;
          }
          let hit = false;
          for (const p of placed) {
            const dx = p.x - x, dy = p.y - y, rr = p.r + r + 2 * this.s;
            if (dx * dx + dy * dy < rr * rr) { hit = true; break; }
          }
          if (!hit) { placed.push({ x, y, r, w }); found = true; break; }
        }
        if (!found) { ok = false; break; }
      }
      if (ok) { this.bubbles = placed; this.k = k; this.rmin = rmin; return; }
      k *= 0.8;
    }
    this.bubbles = [];
    this.k = k; this.rmin = rmin;
  }

  schedule() {
    const { m } = this;
    const must = new Set(['snipers', 'lp_remove', 'you']);
    let ev = [...m.events].sort((a, b) => (must.has(b.kind) - must.has(a.kind)) || b.sev - a.sev).slice(0, 7);
    ev.sort((a, b) => a.u - b.u);
    let prev = -10;
    this.captions = [];
    for (const e of ev) {
      const start = Math.max(CLIP.intro + e.u * CLIP.body, prev + 2.3);
      if (start > CLIP.intro + CLIP.body + 0.3) continue;
      this.captions.push({ ...e, start, end: start + 2.8 });
      prev = start;
    }
    for (let i = 0; i < this.captions.length - 1; i++) {
      this.captions[i].end = Math.min(this.captions[i].end, this.captions[i + 1].start);
    }
  }

  // ---------- frame ----------

  uAt(c) {
    if (this.live) return 1;
    return Math.max(0, Math.min(1, (c - CLIP.intro) / CLIP.body));
  }

  advance(idx) {
    const { m } = this;
    if (idx < this.cursor) {
      this.cursor = 0;
      this.cumBuy.fill(0); this.cumSell.fill(0); this.lastU.fill(-1);
    }
    for (let i = this.cursor; i < idx; i++) {
      const tr = m.trades[i];
      if (tr.side === 'buy') this.cumBuy[tr.wid] += tr.usd; else this.cumSell[tr.wid] += tr.usd;
      this.lastU[tr.wid] = tr.u;
    }
    this.cursor = idx;
  }

  draw(c, { snap = false } = {}) {
    const { ctx, m, W, H, s } = this;
    if (!m) return;
    const u = this.uAt(c);
    const idx = m.idxAtU(u);
    this.advance(idx);

    ctx.fillStyle = COL.bg;
    ctx.fillRect(0, 0, W, H);

    const lastTr = m.trades[Math.max(0, idx - 1)];
    this.drawHeader(u, lastTr);
    this.drawChart(u, idx, snap);
    this.drawBubbles(u);
    this.drawCaption(c, u);
    this.drawFooter();
    if (!this.live && c < CLIP.intro + 0.4) this.drawIntro(c);
    if (!this.live && c > CLIP.intro + CLIP.body) {
      this.drawOutro(c - CLIP.intro - CLIP.body);
      this.drawFooter(); // watermark stays on top of the end card
    }
  }

  drawHeader(u, tr) {
    const { ctx, m, s, L } = this;
    const R = L.header;
    const pad = 40 * s;
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = COL.ink;
    ctx.fillRect(0, 0, this.W, R.y + R.h);
    const av = 92 * s;
    drawAvatar(ctx, this.avatar, m.meta.symbol, R.x + pad, R.y + 34 * s, av);
    const tx = R.x + pad + av + 22 * s;
    ctx.fillStyle = '#fff';
    ctx.font = `400 ${62 * s}px ${FONT}`;
    ctx.textAlign = 'left';
    const sym = '$' + (m.meta.symbol || '???').toUpperCase();
    // full symbol: shrink to fit the space left of the price
    const hp = m.priceAtU(u, m.idxAtU(u));
    ctx.font = `300 ${66 * s}px ${FONT}`;
    const pw = ctx.measureText(fmtUsd(m.supply ? m.mcap(hp) : hp, !m.supply)).width;
    const room = R.x + R.w - pad - pw - 28 * s - tx;
    ctx.font = `400 ${fitFont(ctx, sym, room, 62 * s, 16 * s, FONT, 400)}px ${FONT}`;
    ctx.fillText(sym, tx, R.y + 82 * s);
    ctx.font = `500 ${21 * s}px ${MONO}`;
    ctx.fillStyle = '#8a8a8a';
    ctx.fillText(`SOLANA · ${shortAddr(m.meta.address, 5)}`, tx, R.y + 120 * s);

    // value
    const price = m.priceAtU(u, m.idxAtU(u));
    const val = m.supply ? m.mcap(price) : price;
    const chg = price / m.openP - 1;
    drawMoney(ctx, fmtUsd(val, !m.supply), R.x + R.w - pad, R.y + 80 * s, `300 ${66 * s}px ${FONT}`, '#fff', '#8a8a8a');
    ctx.textAlign = 'right';
    ctx.font = `500 ${22 * s}px ${FONT}`;
    ctx.fillStyle = chg >= 0 ? '#3fd16b' : '#ff5a52';
    ctx.fillText(`${fmtPct(chg, true)} vs open · ${m.supply ? 'market cap' : 'price'}`, R.x + R.w - pad, R.y + 120 * s);

    // clock
    ctx.textAlign = 'left';
    ctx.font = `600 ${24 * s}px ${MONO}`;
    if (this.live) {
      ctx.fillStyle = COL.down;
      const blink = Math.floor(performance.now() / 500) % 2;
      ctx.beginPath(); ctx.arc(R.x + pad + 8 * s, R.y + 156 * s, 8 * s, 0, 7); if (blink) ctx.fill();
      ctx.fillText('LIVE', R.x + pad + 24 * s, R.y + 164 * s);
      ctx.fillStyle = '#8a8a8a';
      ctx.fillText(`${m.n} trades · ${m.wallets.length} wallets`, R.x + pad + 110 * s, R.y + 164 * s);
    } else {
      const t = m.tOfU(u);
      ctx.fillStyle = '#8a8a8a';
      const tf = m.candleSec ? ` · ${tfLabel(m.candleSec)} candles` : '';
      ctx.fillText(`+${fmtDur(t - m.T0)} ${m.mode === 'ohlc' ? 'since launch' : 'after first trade'} · ${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC${tf}`, R.x + pad, R.y + 164 * s);
    }
  }

  xOfU(u) {
    const R = this.L.chart;
    return R.x + Math.min(1, Math.max(0, u)) * R.w;
  }

  drawChart(u, idx, snap) {
    const { ctx, m, s, L } = this;
    const R = L.chart;
    const volH = R.h * 0.18;
    const PH = R.h - volH - 10 * s;
    const NC = m.NC;
    const cw = R.w / NC;
    const kNow = Math.min(NC - 1, Math.floor(u * NC));

    ctx.fillStyle = COL.panel;
    roundRect(ctx, R.x - 10 * s, R.y - 10 * s, R.w + 20 * s, R.h + 20 * s, 0);
    ctx.fill();

    // candles
    const cs = [];
    let lo = Infinity, hi = -Infinity, vmax = 0;
    for (let k = 0; k <= kNow; k++) {
      const raw = m.candleAt(k, idx, u);
      if (!raw) { cs.push(null); continue; }
      let { o, h, l, c: cl, vb, vs } = raw;
      // open at previous close for continuity
      const prev = m.mode === 'ohlc' ? null : cs.length ? cs[cs.length - 1] : null;
      if (prev) { o = prev.c; h = Math.max(h, o); l = Math.min(l, o); }
      h = Math.min(h, Math.max(o, cl) * 4);
      l = Math.max(l, Math.min(o, cl) / 4);
      const c = { k, o, h, l, c: cl, vb, vs };
      cs.push(c);
      lo = Math.min(lo, l); hi = Math.max(hi, h); vmax = Math.max(vmax, vb + vs);
    }
    if (!isFinite(lo)) { lo = m.openP * 0.8; hi = m.openP * 1.25; }
    let tLo = Math.log(lo), tHi = Math.log(hi);
    if (tHi - tLo < 0.2) { const mid = (tHi + tLo) / 2; tLo = mid - 0.1; tHi = mid + 0.1; }
    const pad = (tHi - tLo) * 0.1;
    tLo -= pad; tHi += pad;
    if (snap || this.yLo === null) { this.yLo = tLo; this.yHi = tHi; }
    else { this.yLo += (tLo - this.yLo) * 0.18; this.yHi += (tHi - this.yHi) * 0.18; }
    const yOf = (p) => R.y + PH - ((Math.log(p) - this.yLo) / (this.yHi - this.yLo)) * PH;
    this.yOf = yOf;

    // grid + labels
    ctx.font = `500 ${20 * s}px ${MONO}`;
    ctx.textAlign = 'right';
    for (let g = 0; g <= 4; g++) {
      const y = R.y + (PH * g) / 4;
      ctx.strokeStyle = COL.grid; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(R.x, y); ctx.lineTo(R.x + R.w, y); ctx.stroke();
      const p = Math.exp(this.yHi - ((this.yHi - this.yLo) * g) / 4);
      ctx.fillStyle = COL.dim;
      ctx.fillText(m.supply ? fmtUsd(m.mcap(p)) : fmtUsd(p, true), R.x + R.w - 6 * s, y + 22 * s);
    }

    // LP markers
    for (const e of m.lp) {
      const eu = m.uOfT(e.t);
      if (eu > u) continue;
      const x = this.xOfU(eu);
      ctx.strokeStyle = e.kind === 'remove' ? COL.down : COL.up;
      ctx.setLineDash([8 * s, 8 * s]); ctx.lineWidth = 2 * s;
      ctx.beginPath(); ctx.moveTo(x, R.y); ctx.lineTo(x, R.y + R.h); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = ctx.strokeStyle;
      ctx.font = `700 ${20 * s}px ${FONT}`;
      ctx.textAlign = x > R.x + R.w * 0.8 ? 'right' : 'left';
      ctx.fillText(`${e.kind === 'remove' ? 'LP −' : 'LP +'}${fmtUsd(e.usd)}`, x + (ctx.textAlign === 'left' ? 8 : -8) * s, R.y + 26 * s);
    }

    // candles + volume
    const bw = Math.max(1, cw * (NC > 300 ? 0.8 : 0.66));
    for (const c of cs) {
      if (!c) continue;
      const x = R.x + (c.k + 0.5) * cw;
      const up = c.c >= c.o;
      ctx.strokeStyle = ctx.fillStyle = up ? COL.up : COL.down;
      ctx.lineWidth = Math.max(1, 2 * s);
      ctx.beginPath(); ctx.moveTo(x, yOf(c.h)); ctx.lineTo(x, yOf(c.l)); ctx.stroke();
      const y1 = yOf(Math.max(c.o, c.c)), y2 = yOf(Math.min(c.o, c.c));
      ctx.fillRect(x - bw / 2, y1, bw, Math.max(2 * s, y2 - y1));
      if (vmax > 0) {
        const vb = (c.vb / vmax) * volH, vs = (c.vs / vmax) * volH;
        const base = R.y + R.h;
        ctx.globalAlpha = 0.6;
        ctx.fillStyle = COL.up; ctx.fillRect(x - bw / 2, base - vb, bw, vb);
        ctx.fillStyle = COL.down; ctx.fillRect(x - bw / 2, base - vb - vs, bw, vs);
        ctx.globalAlpha = 1;
      }
    }

    // live price line
    {
      const y = yOf(m.priceAtU(u, idx));
      ctx.strokeStyle = 'rgba(0,0,0,0.3)'; ctx.setLineDash([4 * s, 6 * s]); ctx.lineWidth = 1.5 * s;
      ctx.beginPath(); ctx.moveTo(R.x, y); ctx.lineTo(R.x + R.w, y); ctx.stroke(); ctx.setLineDash([]);
    }

    // your trades (label only the first buy and the last sell to avoid clutter)
    if (m.user) {
      const mine = [];
      for (let i = 0; i < idx; i++) if (m.trades[i].wid === m.user.id) mine.push(m.trades[i]);
      const firstBuy = mine.find((t) => t.side === 'buy');
      const lastSell = [...mine].reverse().find((t) => t.side === 'sell');
      for (const tr of mine) {
        const x = this.xOfU(tr.u), y = yOf(tr.price);
        const buy = tr.side === 'buy';
        const d = 13 * s;
        ctx.fillStyle = COL.you;
        ctx.beginPath();
        if (buy) { ctx.moveTo(x, y + 6 * s); ctx.lineTo(x - d, y + 6 * s + d * 1.4); ctx.lineTo(x + d, y + 6 * s + d * 1.4); }
        else { ctx.moveTo(x, y - 6 * s); ctx.lineTo(x - d, y - 6 * s - d * 1.4); ctx.lineTo(x + d, y - 6 * s - d * 1.4); }
        ctx.fill();
        if (tr === firstBuy || tr === lastSell) {
          ctx.font = `600 ${20 * s}px ${FONT}`;
          const label = buy ? 'YOU BUY' : 'YOU SELL';
          const tw = ctx.measureText(label).width;
          ctx.textAlign = 'left';
          const lx = Math.min(R.x + R.w - tw - 4 * s, Math.max(R.x + 4 * s, x - tw / 2));
          ctx.fillText(label, lx, buy ? y + 6 * s + d * 1.4 + 24 * s : y - 6 * s - d * 1.4 - 8 * s);
        }
      }
    }

    // in-chart watermark (survives cropping)
    ctx.save();
    ctx.globalAlpha = 0.14;
    ctx.fillStyle = '#000';
    ctx.font = `600 ${30 * s}px ${FONT}`;
    ctx.textAlign = 'left';
    ctx.fillText('▶ JEETS', R.x + 14 * s, R.y + PH - 16 * s);
    ctx.restore();
  }

  drawBubbles(u) {
    const { ctx, m, s, L } = this;
    const R = L.bubbles;
    ctx.fillStyle = COL.panel;
    roundRect(ctx, R.x - 10 * s, R.y - 10 * s, R.w + 20 * s, R.h + 20 * s, 0);
    ctx.fill();
    const flashU = this.live ? 0.02 : 0.45 / CLIP.body;
    const now = performance.now();
    let shown = 0;
    for (const b of this.bubbles) {
      const id = b.w.id;
      const buy = this.cumBuy[id], sell = this.cumSell[id];
      const v = buy + sell;
      if (v <= 0) continue;
      shown++;
      const r = Math.min(b.r, this.rmin + this.k * Math.sqrt(v));
      const net = (buy - sell) / v;
      const col = net >= 0 ? COL.up : COL.down;
      let flash = 0;
      if (this.live) {
        const lw = m.liveFlash?.get(b.w.addr);
        if (lw) flash = Math.max(0, 1 - (now - lw) / 900);
      } else if (this.lastU[id] >= 0) flash = Math.max(0, 1 - (u - this.lastU[id]) / flashU);
      ctx.globalAlpha = 0.28 + 0.5 * Math.abs(net) * 0.5 + flash * 0.4;
      ctx.fillStyle = col;
      ctx.beginPath(); ctx.arc(b.x, b.y, r * (1 + flash * 0.18), 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = 1;
      const tags = b.w.tags;
      if (tags.has('you') || tags.has('sniper') || tags.has('earliest') || tags.has('cluster') || flash > 0.5) {
        ctx.lineWidth = (tags.has('you') ? 5 : 3) * s;
        ctx.strokeStyle = tags.has('you') ? COL.you : tags.has('sniper') || tags.has('earliest') ? COL.gold : tags.has('cluster') ? COL.purple : COL.ink;
        ctx.beginPath(); ctx.arc(b.x, b.y, r * (1 + flash * 0.18) + 2 * s, 0, Math.PI * 2); ctx.stroke();
      }
      if (r > 22 * s || tags.has('you')) {
        ctx.fillStyle = COL.ink;
        ctx.textAlign = 'center';
        ctx.font = `600 ${Math.max(14 * s, Math.min(30 * s, r * 0.45))}px ${FONT}`;
        ctx.fillText(tags.has('you') ? 'YOU' : `#${id}`, b.x, b.y + 6 * s);
      }
    }
    ctx.textAlign = 'left';
    ctx.font = `600 ${20 * s}px ${MONO}`;
    ctx.fillStyle = COL.dim;
    const active = this.live ? m.wallets.length : countActive(this.cumBuy, this.cumSell);
    ctx.fillText(`WALLETS ${active}${this.hidden ? ` · top ${this.bubbles.length} shown` : ''}`, R.x + 6 * s, R.y + 22 * s);
    // legend
    ctx.textAlign = 'right';
    const lg = [['net buyer', COL.up], ['net seller', COL.down], ['opening/earliest', COL.gold]];
    if (m.user) lg.push(['you', COL.you]);
    let x = R.x + R.w - 6 * s;
    ctx.font = `500 ${18 * s}px ${FONT}`;
    for (const [t, c] of lg.reverse()) {
      ctx.fillStyle = COL.dim; ctx.fillText(t, x, R.y + R.h - 6 * s);
      x -= ctx.measureText(t).width + 8 * s;
      ctx.fillStyle = c; ctx.beginPath(); ctx.arc(x, R.y + R.h - 12 * s, 7 * s, 0, 7); ctx.fill();
      x -= 22 * s;
    }
  }

  drawCaption(c, u) {
    const { ctx, m, s, L } = this;
    const R = L.caption;
    let cap = null, age = 0;
    if (this.live) {
      const e = m.events[m.events.length - 1];
      if (e) { cap = e; age = 1; }
    } else {
      for (const k of this.captions) if (c >= k.start && c < k.end) { cap = k; age = c - k.start; }
    }
    if (!cap) {
      // ticker: latest trade
      const tr = m.trades[Math.max(0, m.idxAtU(u) - 1)];
      if (!tr || u <= 0) return;
      const w = m.walletMap.get(tr.wallet);
      ctx.font = `500 ${26 * s}px ${MONO}`;
      ctx.textAlign = 'left';
      ctx.fillStyle = tr.side === 'buy' ? COL.upInk : COL.down;
      ctx.fillText(`${tr.side === 'buy' ? 'BUY ' : 'SELL'} ${fmtUsd(tr.usd).padStart(7)}  wallet #${w.id}`, R.x + 10 * s, R.y + R.h / 2 + 10 * s);
      return;
    }
    const col = KIND_COL[cap.kind] || COL.text;
    const slide = (1 - Math.min(1, age / 0.25)) ** 3;
    ctx.save();
    ctx.globalAlpha = Math.min(1, age / 0.15);
    ctx.translate(R.x + R.w / 2 + slide * 40 * s, R.y + R.h / 2);
    ctx.fillStyle = COL.panel;
    ctx.fillRect(-R.w / 2, -R.h / 2, R.w, R.h);
    ctx.fillStyle = col;
    ctx.fillRect(-R.w / 2, -R.h / 2, 14 * s, R.h);
    ctx.textAlign = 'left';
    ctx.fillStyle = COL.dim;
    ctx.font = `500 ${22 * s}px ${FONT}`;
    ctx.fillText(this.live ? 'Live' : `${labelOf(cap.kind)} · +${fmtDur(cap.t - m.T0)}`, -R.w / 2 + 44 * s, -R.h / 2 + 40 * s);
    ctx.fillStyle = COL.text;
    const size = fitFont(ctx, cap.text, R.w - 80 * s, 54 * s, 24 * s, FONT, 500);
    ctx.font = `500 ${size}px ${FONT}`;
    ctx.fillText(cap.text, -R.w / 2 + 44 * s, -R.h / 2 + 38 * s + size + 10 * s);
    ctx.restore();

    // pin on chart
    if (cap.price && this.yOf) {
      const x = this.xOfU(cap.u), y = this.yOf(cap.price);
      const pulse = (c * 2) % 1;
      ctx.strokeStyle = col; ctx.lineWidth = 3 * s;
      ctx.globalAlpha = 1 - pulse;
      ctx.beginPath(); ctx.arc(x, y, (10 + 26 * pulse) * s, 0, 7); ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.fillStyle = col; ctx.beginPath(); ctx.arc(x, y, 7 * s, 0, 7); ctx.fill();
    }
  }

  drawFooter() {
    const { ctx, m, s, L } = this;
    const R = L.footer;
    ctx.fillStyle = COL.ink;
    ctx.fillRect(R.x, R.y, R.w, R.h);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    drawMark(ctx, R.x + 40 * s, R.y + R.h / 2 - 15 * s, 30 * s);
    ctx.fillStyle = '#fff';
    ctx.font = `600 ${28 * s}px ${FONT}`;
    ctx.fillText('JEETS', R.x + 84 * s, R.y + R.h / 2 + 1);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#8a8a8a';
    ctx.font = `500 ${18 * s}px ${FONT}`;
    ctx.fillText(`Replay any coin at ${this.brand} · data: CoinGecko API`, R.x + R.w - 40 * s, R.y + R.h / 2 - 12 * s);
    ctx.fillText('Behaviour labels, not accusations · NFA', R.x + R.w - 40 * s, R.y + R.h / 2 + 14 * s);
    ctx.textBaseline = 'alphabetic';
  }

  drawIntro(c) {
    const { ctx, m, W, H, s } = this;
    const a = c < CLIP.intro - 0.3 ? 1 : Math.max(0, 1 - (c - (CLIP.intro - 0.3)) / 0.7);
    ctx.save();
    ctx.globalAlpha = a;
    ctx.fillStyle = COL.ink;
    ctx.fillRect(0, 0, W, H);
    ctx.textAlign = 'center';
    ctx.fillStyle = '#8a8a8a';
    ctx.font = `400 ${32 * s}px ${FONT}`;
    ctx.fillText('Replay', W / 2, H / 2 - 110 * s);
    ctx.fillStyle = '#fff';
    const sym = '$' + (m.meta.symbol || '???').toUpperCase();
    ctx.font = `300 ${fitFont(ctx, sym, W * 0.85, 170 * s, 60 * s, FONT, 300)}px ${FONT}`;
    ctx.fillText(sym, W / 2, H / 2 + 30 * s);
    ctx.font = `400 ${28 * s}px ${FONT}`;
    ctx.fillStyle = '#8a8a8a';
    ctx.fillText(`${fmtDur(m.span)} · ${m.n.toLocaleString()} trades · ${m.wallets.length.toLocaleString()} wallets`, W / 2, H / 2 + 100 * s);
    ctx.restore();
  }

  drawOutro(t) {
    const { ctx, m, W, H, s } = this;
    const a = Math.min(1, t / 0.5);
    ctx.save();
    ctx.globalAlpha = a * 0.97;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, this.L.header.y + this.L.header.h, W, this.L.footer.y - this.L.header.y - this.L.header.h);
    ctx.globalAlpha = a;
    const col = VERDICT_COL[m.verdict] || COL.text;
    const x0 = W * 0.08, x1 = W * 0.92;
    // verdict word with a heavy edge bar, sliding in
    const slide = (1 - Math.min(1, t / 0.35)) ** 3;
    const vy = this.L.header.y + this.L.header.h + (this.format === 'vertical' ? 150 : 70) * s;
    ctx.fillStyle = COL.dim;
    ctx.font = `400 ${28 * s}px ${FONT}`;
    ctx.textAlign = 'left';
    ctx.fillText('Verdict', x0, vy - 20 * s);
    ctx.fillStyle = col;
    ctx.fillRect(x0, vy, 16 * s, 120 * s);
    ctx.fillStyle = COL.text;
    ctx.font = `400 ${fitFont(ctx, m.verdict, x1 - x0 - 50 * s, 120 * s, 40 * s, FONT, 400)}px ${FONT}`;
    ctx.fillText(m.verdict, x0 + 44 * s - slide * 60 * s, vy + 100 * s);

    const st = m.stats;
    const lines = [
      [`$${(m.meta.symbol || '').toUpperCase()}`, `${fmtDur(m.span)} replayed`],
      ['Peak', `${fmtMult(st.athMult)} from open${m.supply ? ` · ${fmtUsd(st.athMcap)} mcap` : ''}`],
      ['Now', `${fmtPct(-st.drawFromAth, true)} from ATH`],
      ['Wallets', `${st.wallets.toLocaleString()} · ${fmtPct(st.neverSoldPct)} of buyers never sold`],
    ];
    if (st.snipers) lines.push(['Opening snipers', `${st.snipers} wallets · ${fmtPct(st.sniperPct)}${m.supply ? ' of supply' : ''}`]);
    if (m.pnlLeaders[0]) {
      const p = m.pnlLeaders[0];
      lines.push(['Top realised PnL', `${p.w ? `wallet #${p.w.id}` : shortAddr(p.addr)} +${fmtUsd(p.pnl)}`]);
    }
    if (m.userStats) {
      const u = m.userStats;
      lines.push(['YOU', `${u.pnlUsd >= 0 ? '+' : ''}${fmtUsd(u.pnlUsd)} (${fmtUsd(u.buyUsd)} in, ${fmtUsd(u.sellUsd)} out${u.heldUsd > 1 ? `, ${fmtUsd(u.heldUsd)} held` : ''})`]);
    }
    let y = vy + 200 * s;
    const bottom = this.L.footer.y - 70 * s;
    const step = Math.min(78 * s, (bottom - y) / lines.length);
    for (const [k, v] of lines) {
      ctx.strokeStyle = 'rgba(0,0,0,0.09)'; ctx.lineWidth = 2 * s;
      ctx.beginPath(); ctx.moveTo(x0, y - step * 0.62); ctx.lineTo(x1, y - step * 0.62); ctx.stroke();
      if (k === 'YOU') { ctx.fillStyle = COL.you; ctx.fillRect(x0 - 24 * s, y - step * 0.62, 10 * s, step); }
      ctx.textAlign = 'left'; ctx.fillStyle = k === 'YOU' ? COL.you : COL.dim;
      ctx.font = `400 ${28 * s}px ${FONT}`;
      ctx.fillText(k === 'YOU' ? 'Your trade' : k, x0, y);
      ctx.textAlign = 'right'; ctx.fillStyle = COL.text;
      ctx.font = `500 ${fitFont(ctx, v, (x1 - x0) * 0.64, 34 * s, 18 * s, FONT, 500)}px ${FONT}`;
      ctx.fillText(v, x1, y);
      y += step;
    }
    ctx.textAlign = 'left';
    ctx.fillStyle = COL.dim;
    ctx.font = `500 ${22 * s}px ${MONO}`;
    ctx.fillText(m.meta.address.slice(0, 60), x0, this.L.footer.y - 30 * s);
    ctx.restore();
  }
}

const LABELS = { snipers: 'Opening block', ath: 'All-time high', dump: 'Big sell', exit: 'Early wallet out', crash: 'Crash', lp_remove: 'Liquidity pulled', lp_add: 'Liquidity added', cluster: 'Same-block buyers', you: 'Your trade' };
const labelOf = (k) => LABELS[k] || '';

// "$2.94M": integer part in `a`, the tail in grey `b`, right-aligned at x.
function drawMoney(ctx, text, x, y, font, a, b) {
  ctx.font = font;
  const k = text.search(/[.,]/);
  const head = k < 0 ? text : text.slice(0, k), tail = k < 0 ? '' : text.slice(k);
  const wt = ctx.measureText(tail).width;
  ctx.textAlign = 'right';
  ctx.fillStyle = b; ctx.fillText(tail, x, y);
  ctx.fillStyle = a; ctx.fillText(head, x - wt, y);
}

// The JEETS checker mark.
function tfLabel(sec) {
  if (sec % 86_400 === 0) return sec / 86_400 + 'd';
  if (sec % 3600 === 0) return sec / 3600 + 'h';
  return sec / 60 + 'm';
}

function drawMark(ctx, x, y, d) {
  // gold tile, black candlestick, arrow heading down and out
  const k = d / 36;
  ctx.save();
  ctx.translate(x, y); ctx.scale(k, k);
  ctx.fillStyle = '#f5b800';
  roundRect(ctx, 0, 0, 36, 36, 9); ctx.fill();
  ctx.fillStyle = ctx.strokeStyle = '#0b0b0b';
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.lineWidth = 2.4;
  ctx.beginPath(); ctx.moveTo(12, 6.5); ctx.lineTo(12, 29.5); ctx.stroke();
  roundRect(ctx, 8, 11, 8, 13, 1.5); ctx.fill();
  ctx.lineWidth = 2.8;
  ctx.beginPath(); ctx.moveTo(20, 13.5); ctx.lineTo(28.5, 22); ctx.moveTo(28.5, 15.5); ctx.lineTo(28.5, 22); ctx.lineTo(22, 22); ctx.stroke();
  ctx.restore();
}

function drawAvatar(ctx, img, sym, x, y, d) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(x + d / 2, y + d / 2, d / 2, 0, Math.PI * 2);
  ctx.clip();
  if (img) {
    ctx.drawImage(img, x, y, d, d);
  } else {
    let h = 0;
    for (const ch of sym || '?') h = (h * 31 + ch.charCodeAt(0)) % 360;
    const g = ctx.createLinearGradient(x, y, x + d, y + d);
    g.addColorStop(0, `hsl(${h},80%,55%)`);
    g.addColorStop(1, `hsl(${(h + 60) % 360},80%,35%)`);
    ctx.fillStyle = g;
    ctx.fillRect(x, y, d, d);
    ctx.fillStyle = '#fff';
    ctx.font = `600 ${d * 0.42}px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText((sym || '?').slice(0, 2).toUpperCase(), x + d / 2, y + d / 2 + 2);
    ctx.textBaseline = 'alphabetic';
  }
  ctx.restore();
  ctx.strokeStyle = 'rgba(255,255,255,0.2)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(x + d / 2, y + d / 2, d / 2, 0, Math.PI * 2);
  ctx.stroke();
}

function layout(format, W, H) {
  const s = Math.min(W, H) / 1080;
  if (format === 'landscape') {
    return {
      header: { x: 0, y: 0, w: W, h: 190 * s },
      chart: { x: 50 * s, y: 200 * s, w: 1180 * s, h: 640 * s },
      bubbles: { x: 1270 * s, y: 200 * s, w: W - 1270 * s - 50 * s, h: 640 * s },
      caption: { x: 50 * s, y: 870 * s, w: W - 100 * s, h: 120 * s },
      footer: { x: 0, y: H - 70 * s, w: W, h: 70 * s },
    };
  }
  if (format === 'square') {
    return {
      header: { x: 0, y: 0, w: W, h: 185 * s },
      chart: { x: 40 * s, y: 195 * s, w: W - 80 * s, h: 420 * s },
      bubbles: { x: 40 * s, y: 645 * s, w: W - 80 * s, h: 200 * s },
      caption: { x: 40 * s, y: 865 * s, w: W - 80 * s, h: 120 * s },
      footer: { x: 0, y: H - 75 * s, w: W, h: 75 * s },
    };
  }
  return {
    header: { x: 0, y: 30 * s, w: W, h: 190 * s },
    chart: { x: 50 * s, y: 240 * s, w: W - 100 * s, h: 760 * s },
    bubbles: { x: 50 * s, y: 1040 * s, w: W - 100 * s, h: 500 * s },
    caption: { x: 40 * s, y: 1580 * s, w: W - 80 * s, h: 150 * s },
    footer: { x: 0, y: H - 110 * s, w: W, h: 110 * s },
  };
}

function countActive(b, sl) {
  let n = 0;
  for (let i = 1; i < b.length; i++) if (b[i] + sl[i] > 0) n++;
  return n;
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function fitFont(ctx, text, maxW, max, min, family, weight) {
  let size = max;
  while (size > min) {
    ctx.font = `${weight} ${size}px ${family}`;
    if (ctx.measureText(text).width <= maxW) break;
    size -= 2;
  }
  return size;
}

function easeOutBack(x) {
  const c1 = 1.70158, c3 = c1 + 1;
  return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
}
