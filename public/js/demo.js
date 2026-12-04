// SIMULATED data for trying the renderer without spending API calls.
// Every clip built from this is stamped "SIMULATED DATA".

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function demoScenario(kind = 'rug', seed = 42) {
  const r = rng(seed + (kind === 'rug' ? 0 : 999));
  const addr = () => Array.from({ length: 44 }, () => B58[Math.floor(r() * 58)]).join('');
  const logn = (mu, sd) => Math.exp(mu + sd * Math.sqrt(-2 * Math.log(r() + 1e-9)) * Math.cos(2 * Math.PI * r()));

  const supply = 1e9;
  const t0 = Date.now() - 4 * 3600_000;
  const slot0 = 380_000_000;
  const slot = (t) => slot0 + Math.floor((t - t0) / 400);

  // Market-cap path (USD) by minutes since launch.
  const path = kind === 'rug'
    ? [[0, 6e3], [0.05, 22e3], [3, 35e3], [10, 90e3], [22, 180e3], [34, 260e3], [40, 410e3], [42, 260e3], [47, 300e3], [54.9, 280e3], [55.05, 9e3], [70, 7e3], [120, 6e3]]
    : [[0, 5e3], [0.05, 15e3], [5, 40e3], [15, 60e3], [30, 180e3], [45, 140e3], [70, 520e3], [90, 400e3], [130, 1.4e6], [160, 1.1e6], [200, 2.6e6], [240, 2.9e6]];
  const mcapAt = (min) => {
    for (let i = 1; i < path.length; i++) {
      if (min <= path[i][0]) {
        const [a, va] = path[i - 1], [b, vb] = path[i];
        const f = (min - a) / (b - a);
        return Math.exp(Math.log(va) + (Math.log(vb) - Math.log(va)) * f);
      }
    }
    return path[path.length - 1][1];
  };
  const endMin = path[path.length - 1][0];

  const trades = [];
  const wallets = [];
  let id = 0;
  const add = (t, wallet, side, usd, noise = 0.04) => {
    const min = (t - t0) / 60000;
    const price = (mcapAt(min) / supply) * (1 + (r() - 0.5) * noise);
    trades.push({ id: 'demo' + id++, t, block: slot(t), wallet, tx: addr(), side, usd, tok: usd / price, price, pool: null });
  };

  // Opening block: 3 snipers buy ~41% of supply.
  const snipers = [addr(), addr(), addr()];
  wallets.push(...snipers);
  const p0 = 8e3 / supply;
  [0.19, 0.13, 0.09].forEach((share, k) => {
    const usd = share * supply * p0;
    trades.push({ id: 'demo' + id++, t: t0, block: slot0, wallet: snipers[k], tx: addr(), side: 'buy', usd, tok: share * supply, price: p0, pool: null });
  });

  // Crowd.
  let t = t0 + 1500;
  const end = t0 + endMin * 60000;
  while (t < end) {
    const min = (t - t0) / 60000;
    const busy = kind === 'rug' ? (min < 56 ? 1.2 + 3 * Math.exp(-min / 15) : 0.08) : 0.6 + 2 * Math.exp(-min / 30);
    t += (-Math.log(r() + 1e-9) / busy) * 1000 * (kind === 'rug' ? 3 : 6);
    const slope = mcapAt(min + 1) / mcapAt(min);
    const pBuy = Math.min(0.85, Math.max(0.2, 0.5 + (slope - 1) * 4));
    const side = r() < pBuy ? 'buy' : 'sell';
    let w;
    if (side === 'buy' && (r() < 0.45 || wallets.length < 10)) { w = addr(); wallets.push(w); }
    else w = wallets[3 + Math.floor(r() * (wallets.length - 3))] || wallets[0];
    add(t, w, side, logn(4.6, 1.2));
  }

  // Same-block bundle at ~12 min.
  const tb = t0 + 12 * 60000 + 333;
  for (let k = 0; k < 6; k++) { const w = addr(); wallets.push(w); add(tb + k, w, 'buy', logn(6, 0.3), 0.01); }
  trades.forEach((x) => { if (Math.abs(x.t - tb) < 20) x.block = slot(tb); });

  const lp = [];
  if (kind === 'rug') {
    // Earliest wallet dumps everything at 42 min; second sniper at 47 min.
    add(t0 + 42 * 60000, snipers[0], 'sell', 0.19 * supply * (410e3 / supply) * 0.8);
    add(t0 + 47 * 60000 + 2000, snipers[1], 'sell', 0.13 * supply * (300e3 / supply) * 0.9);
    lp.push({ id: 'lp0', t: t0 + 20_000, block: slot0 + 50, wallet: addr(), kind: 'add', usd: 24e3 });
    lp.push({ id: 'lp1', t: t0 + 54.95 * 60000, block: slot(t0 + 54.95 * 60000), wallet: addr(), kind: 'remove', usd: 118e3 });
  } else {
    add(t0 + 31 * 60000, snipers[0], 'sell', 0.19 * supply * (180e3 / supply));
    lp.push({ id: 'lp0', t: t0 + 20_000, block: slot0 + 50, wallet: addr(), kind: 'add', usd: 30e3 });
  }

  // A simulated trader for "Replay my trade": two entries, one exit.
  const fan = addr();
  if (kind === 'rug') {
    add(t0 + 9 * 60000 + 700, fan, 'buy', 400);
    add(t0 + 24 * 60000 + 900, fan, 'buy', 250);
    add(t0 + 39 * 60000 + 300, fan, 'sell', 1900);
  } else {
    add(t0 + 20 * 60000 + 700, fan, 'buy', 500);
    add(t0 + 135 * 60000 + 300, fan, 'sell', 2600);
  }

  trades.sort((a, b) => a.t - b.t);

  return {
    meta: {
      address: 'DEMO' + addr().slice(4),
      symbol: kind === 'rug' ? 'RUGGY' : 'MOONR',
      name: kind === 'rug' ? 'Ruggy Inu (simulated)' : 'Moon Runner (simulated)',
      supply,
      pool: null,
      dex: 'simulated',
      simulated: true,
      launchAt: t0,
    },
    trades,
    lp,
    sampleWallet: fan,
  };
}
