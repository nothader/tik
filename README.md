# ▶ JEETS (jeets.bid)

**Instant-replay videos for Solana memecoin charts.** Paste a contract address and get a 30-second clip of the coin's life, rebuilt trade by trade from onchain data:

- candles form in real time
- every wallet is a bubble sized by how much it traded (green = net buyer, red = net seller)
- captions call the moments: *"3 snipers bought 41% of supply in the first block"*, *"Wallet #1 (earliest wallet) dumped $62k"*, *"LP pulled ($118k). −95%"*
- an end card gives a verdict (`RUG PATTERN`, `RUNNER`, `ROUND TRIP`, `PUMPING`, `CHOP`)

Sports highlights for the trenches: rug post-mortems, 100× runners and big dumps, as watchable clips.

Built from scratch during the hackathon (from 1 Dec 2026). Everything in this repo is new.

## Features

| | What it does |
| --- | --- |
| **Trenches board** | Live list of new pairs, trending pairs and the ones dumping, with market cap, liquidity, 1h volume, buys/sells and 5m/1h/24h moves. One click replays any of them. Refreshes every 30 seconds, with a trending ticker on top. |
| **Replay a coin** | Paste any Solana token or pool address. The window is picked automatically (launch onward for young coins, last 24h for older ones) or set by hand: launch +1h/6h/24h/7d, last 24h, or **All time**. |
| **Candle size** | Auto, 1m, 5m, 15m, 1h, 4h or 1D. Auto compresses time so a frantic launch gets screen time; a picked size switches to real time so every candle covers the same period. If a size would mean more than 600 candles, the next size up is used and a note says so. |
| **All time** | The coin's whole life. Candles come from the pool's OHLCV history (with the launch pool stitched in if the coin migrated, e.g. from a bonding curve). Every trade from the launch hour is fetched; after that only trades above a size cut worked out from total volume, so whales, dumps and LP pulls still show up without fetching millions of trades. |
| **Replay my trade** | Connect Phantom, Solflare or Backpack, or paste a wallet. Your buys and sells are drawn on the chart, your bubble is ringed in blue, and your PnL goes on the end card. |
| **Verdict panel** | A pattern label (`RUG PATTERN`, `RUNNER`, `ROUND TRIP`, `PUMPING`, `CHOP`), a risk meter, red flags, and the key moments, each clickable to jump the clip there. |
| **Share sheet** | Every share opens a preview. The clip renders right there, then plays back. Save it, use the phone's share menu (with the video file attached), post to X or Telegram, or copy the link. The Image tab gives the end card as a PNG instantly. |
| **Live** | Streams new trades over the CoinGecko WebSocket and grows the chart and bubbles as they happen. |
| **Verdict JSON** | `{ }` on the verdict card copies a machine-readable verdict for bots and agents. |

## CoinGecko API usage (core of the product)

All data comes from the CoinGecko onchain (GeckoTerminal) API on network `solana`:

| Endpoint | Used for |
| --- | --- |
| `GET /onchain/networks/solana/tokens/{address}` | name, symbol, supply (for market cap) |
| `GET /onchain/networks/solana/tokens/{address}/pools` | main pool, launch time (earliest `pool_created_at`) |
| `GET /onchain/networks/solana/tokens/{address}/trades/range` | **every trade** in the window, across all pools, with `tx_from_address` per trade (`trade_volume_in_usd_greater_than` for all-time history) |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/{minute,hour,day}` | all-time candles (paged with `before_timestamp`) and the Trenches sparkline |
| `GET /onchain/networks/solana/pools/{pool}/liquidity_events` | LP add/remove → "LP pulled" moments (PumpSwap and Meteora DAMM v2) |
| `GET /onchain/networks/solana/tokens/{address}/top_traders` | top realised PnL on the end card |
| `GET /onchain/networks/solana/pools/{pool}` | resolves a pasted pool address to its token |
| `GET /onchain/networks/solana/pools/{pool}/trades` | fallback (last 300 trades) on plans without time-range access |
| `GET /onchain/networks/solana/trending_pools`, `/new_pools` | Trenches board and ticker |
| `wss://stream.coingecko.com/v1` `OnchainTrade` channel | live mode |

**Why it's fast:**
- The token and pool lookups start as soon as a valid address is pasted, before Replay is pressed.
- Token, pools, trades, liquidity events and top traders are fetched in parallel.
- The trade window is pre-split into chunks that are small near launch, where trading is densest, and up to 5 requests run at once.
- A page that overflows is kept: the part of the interval it fully covers is marked done, and only the remainder is fetched, split in two so it can run in parallel. No calls are wasted.
- Closed historical ranges are cached at the edge (1 day), in the browser's Cache API, and in memory, so replays are instant on revisit.
- If the trade cap is hit, only the unbroken run from launch is kept, so a launch's opening blocks are never lost.

## Keeping the API key secret

The browser **never** receives the key. The site calls `/api/*` and `/ws` on its own origin, and a Cloudflare Worker (`worker/index.js`) adds the key server-side:

- the key is a Worker **secret** (`wrangler secret put`), never stored in the repo or the static files
- only an **allowlist** of read-only Solana onchain endpoints and parameters is forwarded; anything else returns 404
- **origin check** (`ALLOWED_ORIGINS`) and a per-IP request budget
- **edge caching**: historical trade ranges are cached for a day, so replaying the same coin repeatedly costs nothing
- token logos are re-served through `/img` from an allowlist of CoinGecko image hosts, so they can be drawn into exported videos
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

`wrangler.toml` serves the site on `jeets.bid` (the domain must be a zone in the same Cloudflare account) and only lets `https://jeets.bid` and `https://www.jeets.bid` use the API proxy. Add your `workers.dev` URL to `ALLOWED_ORIGINS` if you use it. Set `CG_PLAN = "demo"` if you use a Demo key (time-range trades, liquidity events and top traders need Analyst or above, so the app falls back to the last 300 trades).

## Project layout

```
public/            static site (no build step)
  index.html
  css/style.css
  js/app.js        board, routing, loading pipeline, player, share sheet, wallet, live mode
  js/api.js        CoinGecko client (via /api proxy), trade normalisation, chronological fetcher
  js/analyze.js    time warp, candles, wallets, moment detection, verdict JSON
  js/render.js     canvas renderer (header, candles, bubbles, captions, end card, watermark)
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

With Auto candles, time is warped (half trade-count, half wall-clock), so a frantic first minute gets screen time without the quiet hours vanishing. With a picked candle size or All time, the axis is real time. The header always shows real elapsed time and the candle size.

## Honesty rules

- CoinGecko does not mark the token creator, so wallets are labelled **by behaviour only**: *earliest wallet*, *sniper*, *same-block buyers*. The app never says "dev".
- Every clip carries a permanent watermark in two places (in the chart and in the footer), the source label, and "Behaviour labels, not accusations · NFA". This makes clips harder to reuse as fake-profit marketing.

## Known limits

- Liquidity events only cover PumpSwap and Meteora DAMM v2 pools, with history from May 2026.
- Whether pump.fun bonding-curve trades show up depends on CoinGecko indexing that pool. Token-level trades include every indexed pool, so check a few fresh launches before relying on it.
- All-time trades are sampled (trades above the size cut after the launch hour), so wallet counts and "buyers who never sold" describe those trades; the trade count shows the cut. Volume, ATH and candles come from OHLCV and cover everything.
- Clips render in real time in the browser (about 30 seconds); keep the tab open while it renders.

## Roadmap

- Pay per render in USDC/SOL (Solana Pay) for clean, custom or high-resolution server-side renders.
- Auto-highlights bot: "Rug of the Day" / "Runner of the Day" from new and trending pools.
- A paid `/verdict` endpoint for agents on the same pay-per-call rails.

Onchain data [powered by CoinGecko API](https://www.coingecko.com/en/api).
