# ▶ Trench Replay

**Instant-replay videos for Solana memecoin charts.** Paste a contract address and get a 30-second clip of the coin's life, rebuilt trade by trade from onchain data:

- candles form in real time
- every wallet is a bubble sized by how much it traded (green = net buyer, red = net seller)
- captions call the moments: *"3 snipers bought 41% of supply in the first block"*, *"Wallet #1 (earliest wallet) dumped $62k"*, *"LP pulled ($118k). −95%"*
- an end card gives a verdict (`RUG PATTERN`, `RUNNER`, `ROUND TRIP`, `PUMPING`, `CHOP`)

Sports highlights for the trenches: rug post-mortems, 100× runners and big dumps, as watchable clips.

Built from scratch during the hackathon (from 1 Dec 2026). Everything in this repo is new.

## Features

| Mode | What it does |
| --- | --- |
| **Replay a coin** | Any Solana token or pool address, with a window such as *launch → +6h* or *last 24h*. Pulls every trade across all of the token's pools. |
| **Replay my trade** | Paste or connect (Phantom / Solflare) your wallet. Your buys and sells are drawn on the chart, your bubble is ringed in blue, and the end card shows your PnL. |
| **Go live** | Streams new trades over the CoinGecko WebSocket and updates the chart and bubbles as they happen. |
| **Export** | Records a watermarked 30-second MP4/WebM (9:16, 1:1 or 16:9) in the browser. Also saves an end-card PNG and opens share links for X and Telegram. |
| **Verdict JSON** | A machine-readable risk verdict (flags, stats, key moments) for trading bots and AI agents. |
| **Discover** | Pick a coin from trending or new Solana pools. |
| **Simulated demos** | Synthetic rug and runner scenarios for trying the app without API calls. They are stamped `SIMULATED DATA` everywhere. |

## CoinGecko API usage (core of the product)

All data comes from the CoinGecko onchain (GeckoTerminal) API on network `solana`:

| Endpoint | Used for |
| --- | --- |
| `GET /onchain/networks/solana/tokens/{address}` | name, symbol, supply (for market cap) |
| `GET /onchain/networks/solana/tokens/{address}/pools` | main pool, launch time (earliest `pool_created_at`) |
| `GET /onchain/networks/solana/tokens/{address}/trades/range` | **every trade** in the window, across all pools, with `tx_from_address` per trade |
| `GET /onchain/networks/solana/pools/{pool}/liquidity_events` | LP add/remove → "LP pulled" moments (PumpSwap and Meteora DAMM v2) |
| `GET /onchain/networks/solana/tokens/{address}/top_traders` | top realised PnL on the end card |
| `GET /onchain/networks/solana/pools/{pool}` | resolves a pasted pool address to its token |
| `GET /onchain/networks/solana/pools/{pool}/trades` | fallback (last 300 trades) on plans without time-range access |
| `GET /onchain/networks/solana/trending_pools`, `/new_pools` | discovery list |
| `wss://stream.coingecko.com/v1` `OnchainTrade` channel | live mode |

**How trades are fetched:** the range endpoint is walked in time order from launch. Any interval that overflows one page is split in half until each piece fits, and a very short, dense interval is paged with `cursor`. If the trade cap is hit, the replay keeps an unbroken run from launch and only the tail is cut. A launch's opening blocks are never lost.

## Keeping the API key secret

The browser **never** receives the key. The site calls `/api/*` and `/ws` on its own origin, and a Cloudflare Worker (`worker/index.js`) adds the key server-side:

- the key is a Worker **secret** (`wrangler secret put`), never stored in the repo or the static files
- only an **allowlist** of read-only Solana onchain endpoints and parameters is forwarded; anything else returns 404
- **origin check** (`ALLOWED_ORIGINS`) and a per-IP request budget
- **edge caching**: historical trade ranges are cached for a day, so replaying the same coin repeatedly costs nothing
- the WebSocket bridge only forwards `OnchainTrade` subscribe / `set_pools` messages for Solana pools (max 10 pools per connection)

For a public launch, also add a [Cloudflare rate-limiting rule](https://developers.cloudflare.com/waf/rate-limiting-rules/) on `/api/*`, since the in-worker budget is per isolate.

## Run locally

Requires Node 18+.

```bash
cp .dev.vars.example .dev.vars
```

Put your key in `.dev.vars`, which is gitignored:

```
COINGECKO_API_KEY=your-key
CG_PLAN=pro
```

```bash
node dev-server.mjs
```

Open http://localhost:8787. The zero-dependency dev server serves `public/` and proxies `/api/*` through the same worker code. Live mode needs the real Worker runtime:

```bash
npx wrangler dev
```

## Deploy (Cloudflare Workers + static assets)

```bash
npx wrangler secret put COINGECKO_API_KEY
```

```bash
npx wrangler deploy
```

Then set `ALLOWED_ORIGINS` in `wrangler.toml` to your deployed URL (e.g. `https://trench-replay.<you>.workers.dev`) and deploy again. Set `CG_PLAN = "demo"` if you use a Demo key (time-range trades, liquidity events and top traders need Analyst or above, so the app falls back to the last 300 trades).

## Project layout

```
public/            static site (no build step)
  index.html
  css/style.css
  js/app.js        UI, playback, recording, sharing, live mode
  js/api.js        CoinGecko client (via /api proxy), trade normalisation, chronological fetcher
  js/analyze.js    time warp, candles, wallets, moment detection, verdict JSON
  js/render.js     canvas renderer (header, candles, bubbles, captions, end card, watermark)
  js/demo.js       simulated scenarios
  js/format.js
worker/index.js    Cloudflare Worker: key-holding API + WebSocket proxy
dev-server.mjs     local server using the same worker code
wrangler.toml
```

## How moments are detected

- **Snipers**: distinct wallets buying in the first block (or the first 4 blocks), with their share of supply.
- **ATH**: peak price and multiple from the open.
- **Dumps**: the largest single sells (≥ 2.5% of window volume), with price impact.
- **Sold out**: the earliest wallet or a sniper selling ≥ 90% of what it bought.
- **LP pulled**: a liquidity removal, followed by the price low shortly after.
- **Fastest crash**: the largest drop inside a sliding window.
- **Same-block buyers**: the biggest cluster of distinct wallets buying in one block after launch.
- **Your trades**: your first entry and last exit, with the multiple.

Time is warped (half trade-count, half wall-clock), so a frantic first minute gets screen time without the quiet hours vanishing. The header always shows real elapsed time.

## Honesty rules

- CoinGecko does not mark the token creator, so wallets are labelled **by behaviour only**: *earliest wallet*, *sniper*, *same-block buyers*. The app never says "dev".
- Every clip carries a permanent watermark in two places (in the chart and in the footer), the source label, and "Behaviour labels, not accusations · NFA". This makes clips harder to reuse as fake-profit marketing.
- Simulated demos are stamped `SIMULATED DATA` across the frame.

## Known limits

- Liquidity events only cover PumpSwap and Meteora DAMM v2 pools, with history from May 2026.
- Whether pump.fun bonding-curve trades show up depends on CoinGecko indexing that pool. Token-level trades include every indexed pool, so check a few fresh launches before relying on it.
- Recording happens in real time in the browser; keep the tab visible while recording.

## Roadmap

- Pay per render in USDC/SOL (Solana Pay) for clean, custom or high-resolution server-side renders.
- Auto-highlights bot: "Rug of the Day" / "Runner of the Day" from new and trending pools.
- A paid `/verdict` endpoint for agents on the same pay-per-call rails.

Onchain data [powered by CoinGecko API](https://www.coingecko.com/en/api).
