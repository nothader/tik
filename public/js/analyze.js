// Turns normalized trades into a replay model: time warp, candles, wallets, story events, verdict.
// Labels are behavioural ("earliest wallet", "same-block buyers") — never "dev".

import { fmtUsd, fmtDur, fmtMult, fmtPct } from './format.js';

export function analyze({ trades, lp = [], meta, userWallet = '', topTraders = [], candles = 60 }) {
  const T = trades
    .filter((t) => t && t.price > 0 && isFinite(t.t))
    .sort((a, b) => a.t - b.t || a.block - b.block);
  const n = T.length;
  if (n < 2) throw new Error('Not enough trades in this window to build a replay (need at least 2).');

  const supply = meta.supply > 0 ? meta.supply : 0;
  const T0 = T[0].t;
  const T1 = T[n - 1].t;
  const span = Math.max(1, T1 - T0);

  // Time warp: half trade-rank, half wall-clock. Busy launches get screen time,
  // quiet hours don't vanish entirely.
  T.forEach((tr, i) => {
    tr.i = i;
    tr.u = 0.5 * (i / (n - 1)) + 0.5 * ((tr.t - T0) / span);
  });
  const uOfT = (t) => {
    if (t <= T0) return 0;
    if (t >= T1) return 1;
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (T[m].t <= t) lo = m; else hi = m; }
    const a = T[lo], b = T[hi];
    const f = b.t === a.t ? 0 : (t - a.t) / (b.t - a.t);
    return a.u + (b.u - a.u) * f;
  };
  const idxAtU = (u) => { // number of trades with tr.u <= u
    let lo = 0, hi = n;
    while (lo < hi) { const m = (lo + hi) >> 1; if (T[m].u <= u) lo = m + 1; else hi = m; }
    return lo;
  };
  const tOfU = (u) => {
    if (u <= 0) return T0;
    if (u >= 1) return T1;
    const k = Math.max(1, idxAtU(u));
    const a = T[k - 1], b = T[Math.min(n - 1, k)];
    const f = b.u === a.u ? 0 : (u - a.u) / (b.u - a.u);
    return a.t + (b.t - a.t) * Math.max(0, Math.min(1, f));
  };

  // ---- candles in warped space ----
  const NC = candles;
  const C = Array.from({ length: NC }, (_, k) => ({ k, s: 0, e: 0 }));
  let ci = 0;
  for (let k = 0; k < NC; k++) {
    const uEnd = (k + 1) / NC;
    C[k].s = ci;
    while (ci < n && (T[ci].u < uEnd || k === NC - 1)) ci++;
    C[k].e = ci;
  }

  // ---- wallets ----
  const W = new Map();
  for (const tr of T) {
    let w = W.get(tr.wallet);
    if (!w) {
      w = {
        addr: tr.wallet, id: W.size + 1, firstT: tr.t, firstBlock: tr.block, firstU: tr.u,
        buyUsd: 0, sellUsd: 0, buyTok: 0, sellTok: 0, buys: 0, sells: 0, tags: new Set(),
      };
      W.set(tr.wallet, w);
    }
    if (tr.side === 'buy') { w.buyUsd += tr.usd; w.buyTok += tr.tok; w.buys++; }
    else { w.sellUsd += tr.usd; w.sellTok += tr.tok; w.sells++; }
    w.lastT = tr.t;
  }
  const wallets = [...W.values()];
  const first = wallets[0];
  first.tags.add('earliest');
  const user = userWallet ? W.get(userWallet.trim()) : null;
  if (user) user.tags.add('you');

  const events = [];
  const push = (e) => events.push({ ...e, u: e.u ?? uOfT(e.t) });

  const totalBuyUsd = T.reduce((s, t) => s + (t.side === 'buy' ? t.usd : 0), 0);
  const totalBuyTok = T.reduce((s, t) => s + (t.side === 'buy' ? t.tok : 0), 0);
  const totalVol = T.reduce((s, t) => s + t.usd, 0);
  const mcap = (p) => (supply ? p * supply : 0);
  const valueLabel = (p) => (supply ? fmtUsd(mcap(p)) + ' mcap' : fmtUsd(p, true));

  // ---- 1. launch snipers ----
  const b0 = T[0].block;
  let sniperBlocks = 0;
  let snipers = new Set(T.filter((t) => t.block === b0 && t.side === 'buy').map((t) => t.wallet));
  if (snipers.size < 2) {
    sniperBlocks = 3;
    snipers = new Set(T.filter((t) => t.block - b0 <= 3 && t.side === 'buy').map((t) => t.wallet));
  }
  if (snipers.size >= 2) {
    const sTrades = T.filter((t) => snipers.has(t.wallet) && t.side === 'buy' && t.block - b0 <= sniperBlocks);
    const tok = sTrades.reduce((s, t) => s + t.tok, 0);
    const pct = supply ? tok / supply : tok / (totalBuyTok || 1);
    const where = sniperBlocks ? `the first ${sniperBlocks + 1} blocks` : 'the first block';
    const what = supply ? 'of supply' : 'of all tokens bought';
    for (const a of snipers) W.get(a).tags.add('sniper');
    push({
      t: T[0].t, u: 0, kind: 'snipers', sev: pct > 0.2 ? 3 : 2, walletIds: [...snipers].map((a) => W.get(a).id),
      text: `${snipers.size} snipers bought ${fmtPct(pct)} ${what} in ${where}`,
      price: T[0].price,
    });
  }

  // ---- 2. ATH ----
  let athI = 0;
  for (let i = 1; i < n; i++) if (T[i].price > T[athI].price) athI = i;
  const openP = median(T.slice(0, Math.min(5, n)).map((t) => t.price));
  const ath = T[athI].price;
  const last = T[n - 1].price;
  const athMult = ath / openP;
  if (athMult >= 1.8 && athI > 0) {
    push({
      t: T[athI].t, u: T[athI].u, kind: 'ath', sev: athMult >= 10 ? 3 : 2, price: ath,
      text: `ATH ${valueLabel(ath)} · ${fmtMult(athMult)} from open`,
    });
  }

  // ---- 3. biggest dumps ----
  const sells = T.filter((t) => t.side === 'sell').sort((a, b) => b.usd - a.usd);
  let dumps = 0;
  for (const s of sells) {
    if (dumps >= 2) break;
    if (s.usd < totalVol * 0.025) break;
    const w = W.get(s.wallet);
    const before = s.i > 0 ? T[s.i - 1].price : s.price;
    const after = T[Math.min(n - 1, s.i + 3)].price;
    const impact = after / before - 1;
    push({
      t: s.t, u: s.u, kind: 'dump', sev: impact < -0.25 || w.tags.has('sniper') || w.id === 1 ? 3 : 2,
      walletIds: [w.id], price: s.price,
      text: `Wallet #${w.id}${tagSuffix(w)} dumped ${fmtUsd(s.usd)}${impact < -0.05 ? ` · ${fmtPct(impact, true)}` : ''}`,
    });
    dumps++;
  }

  // ---- 4. early wallets that sold out ----
  let exits = 0;
  for (const w of wallets) {
    if (exits >= 2) break;
    if (!(w.tags.has('earliest') || w.tags.has('sniper'))) continue;
    if (w.buyTok <= 0) continue;
    let cum = 0;
    for (const tr of T) {
      if (tr.wallet !== w.addr || tr.side !== 'sell') continue;
      cum += tr.tok;
      if (cum >= w.buyTok * 0.9) {
        const mult = w.buyUsd > 0 ? w.sellUsd / w.buyUsd : 0;
        push({
          t: tr.t, u: tr.u, kind: 'exit', sev: 2, walletIds: [w.id], price: tr.price,
          text: `Wallet #${w.id}${tagSuffix(w)} sold out${mult > 0 ? ` · ${fmtMult(mult)} on ${fmtUsd(w.buyUsd)}` : ''}`,
        });
        exits++;
        break;
      }
    }
  }

  // ---- 5. fastest crash ----
  const win = Math.max(60_000, span / 25);
  let best = { drop: 0 };
  const dq = []; // indices with decreasing price
  for (let j = 0; j < n; j++) {
    while (dq.length && T[dq[0]].t < T[j].t - win) dq.shift();
    if (dq.length) {
      const hi = T[dq[0]];
      const drop = 1 - T[j].price / hi.price;
      if (drop > best.drop) best = { drop, j, h: dq[0] };
    }
    while (dq.length && T[dq[dq.length - 1]].price <= T[j].price) dq.pop();
    dq.push(j);
  }

  // ---- 6. liquidity events ----
  const lpIn = lp.filter((e) => e.t >= T0 - 60_000 && e.t <= T1 + 60_000).sort((a, b) => a.t - b.t);
  let lpPulled = false;
  const removes = lpIn.filter((e) => e.kind === 'remove').sort((a, b) => b.usd - a.usd).slice(0, 2);
  for (const e of removes) {
    const u = uOfT(e.t);
    const k = idxAtU(u);
    const before = T[Math.max(0, k - 1)].price;
    let low = before;
    for (let i = k; i < n && T[i].t <= e.t + span / 8; i++) low = Math.min(low, T[i].price);
    const chg = low / before - 1;
    if (chg < -0.5) lpPulled = true;
    push({
      t: e.t, u, kind: 'lp_remove', sev: chg < -0.5 ? 3 : 2, price: low,
      text: chg < -0.3 ? `LP pulled (${fmtUsd(e.usd)}). ${fmtPct(chg, true)}` : `Liquidity removed: ${fmtUsd(e.usd)}`,
    });
  }
  const adds = lpIn.filter((e) => e.kind === 'add').sort((a, b) => b.usd - a.usd);
  if (adds[0] && adds[0].usd > 0) {
    push({ t: adds[0].t, kind: 'lp_add', sev: 1, text: `Liquidity added: ${fmtUsd(adds[0].usd)}` });
  }

  if (best.drop >= 0.4 && !events.some((e) => e.kind === 'lp_remove' && Math.abs(e.t - T[best.j].t) < win)) {
    const hi = T[best.h], lo = T[best.j];
    push({
      t: lo.t, u: lo.u, kind: 'crash', sev: best.drop > 0.7 ? 3 : 2, price: lo.price,
      text: `${fmtPct(-best.drop, true)} in ${fmtDur(lo.t - hi.t)}`,
    });
  }

  // ---- 7. same-block buyer clusters (after launch) ----
  const byBlock = new Map();
  for (const t of T) {
    if (t.side !== 'buy' || t.block - b0 <= 3 || !t.block) continue;
    if (!byBlock.has(t.block)) byBlock.set(t.block, new Set());
    byBlock.get(t.block).add(t.wallet);
  }
  let clusterBlock = null, clusterSize = 0;
  for (const [b, s] of byBlock) if (s.size > clusterSize) { clusterSize = s.size; clusterBlock = b; }
  if (clusterSize >= 4) {
    const tr = T.find((t) => t.block === clusterBlock);
    for (const a of byBlock.get(clusterBlock)) W.get(a).tags.add('cluster');
    push({ t: tr.t, u: tr.u, kind: 'cluster', sev: 2, price: tr.price, text: `${clusterSize} wallets bought in the same block` });
  }

  // ---- 8. your trades ----
  let userStats = null;
  if (user) {
    const mine = T.filter((t) => t.wallet === user.addr);
    const fb = mine.find((t) => t.side === 'buy');
    const ls = [...mine].reverse().find((t) => t.side === 'sell');
    if (fb) push({ t: fb.t, u: fb.u, kind: 'you', sev: 3, price: fb.price, text: `You aped in at ${valueLabel(fb.price)}` });
    if (ls) {
      const m = fb ? ls.price / fb.price : 0;
      push({ t: ls.t, u: ls.u, kind: 'you', sev: 3, price: ls.price, text: `You sold at ${valueLabel(ls.price)}${m ? ` · ${fmtMult(m)}` : ''}` });
    }
    const held = Math.max(0, user.buyTok - user.sellTok);
    userStats = {
      id: user.id, buyUsd: user.buyUsd, sellUsd: user.sellUsd, trades: mine.length,
      heldTok: held, heldUsd: held * last, pnlUsd: user.sellUsd + held * last - user.buyUsd,
    };
  }

  // ---- stats & verdict ----
  const buyers = wallets.filter((w) => w.buys > 0);
  const neverSold = buyers.filter((w) => w.sells === 0).length;
  const drawFromAth = 1 - last / ath;
  const finalMult = last / openP;
  const sniperW = wallets.filter((w) => w.tags.has('sniper'));
  const sniperPct = (() => {
    const e = events.find((x) => x.kind === 'snipers');
    if (!e) return 0;
    const tok = T.filter((t) => snipers.has(t.wallet) && t.side === 'buy' && t.block - b0 <= sniperBlocks).reduce((s, t) => s + t.tok, 0);
    return supply ? tok / supply : tok / (totalBuyTok || 1);
  })();

  let verdict;
  if ((lpPulled && drawFromAth > 0.7) || drawFromAth > 0.9) verdict = 'RUG PATTERN';
  else if (finalMult >= 5 && drawFromAth < 0.5) verdict = 'RUNNER';
  else if (athMult >= 3 && finalMult < 1.5) verdict = 'ROUND TRIP';
  else if (finalMult >= 2) verdict = 'PUMPING';
  else verdict = 'CHOP';

  const flags = [];
  const flag = (id, severity, detail) => flags.push({ id, severity, detail });
  if (sniperPct > 0.1) flag('launch_snipers', sniperPct > 0.3 ? 'high' : 'medium', `${sniperW.length} wallets took ${fmtPct(sniperPct)} ${supply ? 'of supply' : 'of bought tokens'} in the opening blocks`);
  if (lpPulled) flag('liquidity_pulled', 'high', 'A liquidity removal was followed by a >50% price drop');
  if (best.drop >= 0.6) flag('fast_crash', 'high', `${fmtPct(-best.drop, true)} within ${fmtDur(T[best.j].t - T[best.h].t)}`);
  if (clusterSize >= 4) flag('same_block_buyers', clusterSize >= 8 ? 'high' : 'medium', `${clusterSize} distinct wallets bought in one block`);
  if (first.sellTok >= first.buyTok * 0.9 && first.buyTok > 0) flag('earliest_wallet_exited', 'medium', `Earliest wallet sold ${fmtPct(first.sellTok / first.buyTok)} of what it bought`);
  if (drawFromAth > 0.8) flag('deep_drawdown', 'high', `${fmtPct(-drawFromAth, true)} from ATH`);
  const sevScore = { high: 25, medium: 12, low: 5 };
  const risk = Math.min(100, flags.reduce((s, f) => s + sevScore[f.severity], 0));

  // Top traders (CoinGecko top_traders endpoint) mapped onto replay wallet ids.
  const pnlLeaders = topTraders
    .map((t) => ({ addr: t.address, pnl: +t.realized_pnl_usd || 0, w: W.get(t.address) }))
    .filter((x) => x.pnl > 0)
    .slice(0, 3);

  events.sort((a, b) => a.u - b.u);

  return {
    meta, trades: T, n, T0, T1, span, uOfT, tOfU, idxAtU, candles: C, NC,
    wallets, walletMap: W, user, userStats, events, lp: lpIn, supply,
    openP, ath, last, athI,
    stats: {
      trades: n, wallets: wallets.length, buyers: buyers.length, neverSoldPct: buyers.length ? neverSold / buyers.length : 0,
      volumeUsd: totalVol, athMult, finalMult, drawFromAth, sniperPct, snipers: sniperW.length,
      athMcap: mcap(ath), lastMcap: mcap(last), openMcap: mcap(openP),
    },
    verdict, risk, flags, pnlLeaders,
    valueLabel, mcap,
  };
}

function tagSuffix(w) {
  if (w.tags.has('earliest')) return ' (earliest wallet)';
  if (w.tags.has('sniper')) return ' (sniper)';
  if (w.tags.has('you')) return ' (you)';
  return '';
}

function median(a) {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
}

// Machine-readable verdict for bots and agents.
export function verdictJson(m) {
  return {
    schema: 'trench-replay.verdict/v1',
    network: 'solana',
    token: { address: m.meta.address, symbol: m.meta.symbol, name: m.meta.name },
    pool: m.meta.pool || null,
    window: { from: new Date(m.T0).toISOString(), to: new Date(m.T1).toISOString(), truncated: !!m.meta.truncated },
    verdict: m.verdict,
    risk_score: m.risk,
    flags: m.flags,
    stats: {
      trades: m.stats.trades,
      unique_wallets: m.stats.wallets,
      volume_usd: round(m.stats.volumeUsd),
      open_price_usd: m.openP,
      ath_price_usd: m.ath,
      last_price_usd: m.last,
      ath_multiple: round(m.stats.athMult, 3),
      last_multiple: round(m.stats.finalMult, 3),
      drawdown_from_ath: round(m.stats.drawFromAth, 4),
      buyers_never_sold_pct: round(m.stats.neverSoldPct, 4),
      opening_sniper_share: round(m.stats.sniperPct, 4),
    },
    moments: m.events.map((e) => ({ at: new Date(e.t).toISOString(), kind: e.kind, text: e.text })),
    labels_note: 'Wallet labels describe trading behaviour only (e.g. earliest wallet, same-block buyers). They do not identify token creators.',
    source: m.meta.simulated ? 'simulated demo data' : 'CoinGecko API (onchain / GeckoTerminal)',
    generated_at: new Date().toISOString(),
  };
}

const round = (x, d = 2) => (isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : null);
