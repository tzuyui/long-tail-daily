# Long Tail Daily

**A one-page visual daily brief on Solana's long-tail market** — narrative-sector
rotation, new-pool survival, and a shareable 1080×1350 poster, all from live
CoinGecko + GeckoTerminal data.

Built for the CoinGecko **Long Tail** hackathon (Analytics, Data & Media track).

- **Live demo:** https://tzuyui.github.io/long-tail-daily/
- **Snapshot:** the page is a static snapshot of real data (2026-12-12 live
  fetch, refreshed before submission) — judges need no API key to view it.

## What it shows

1. **Headline numbers** — total market cap, tracked categories, new Solana
   pools archived, and an auto-generated one-line conclusion.
2. **Narrative rotation** — each CoinGecko category's share of listed market
   cap and its 24h share change in percentage points (24h / 7d / 30d views).
   Share basis is market cap; the denominator is stated on the page, and
   anomalous category moves (likely reclassifications) are flagged inline.
3. **New-pool survival** — newly created Solana pools are archived daily via
   GeckoTerminal; after 7 days we compute what share still hold meaningful
   reserves and volume, broken down by launchpad. Until the archive matures
   the page honestly shows "sample accumulating" instead of a fabricated rate.
4. **Poster export** — one click renders a 1080×1350 daily-brief poster for
   sharing.

## Data sources & methodology

| Layer | Source | Endpoints |
|---|---|---|
| Market-wide | CoinGecko API | `/coins/categories`, `/global` |
| Solana on-chain | GeckoTerminal API | `/networks/solana/new_pools` (+ pool rechecks) |

- Every number traces to a documented endpoint and field — see
  [`data/ENDPOINTS.md`](data/ENDPOINTS.md) for the endpoint map, cache TTLs,
  and rate-limit handling (token bucket + retry + stale fallback).
- Survival thresholds: reserve ≥ $1,000, 24h volume ≥ $100, ≥ 1 txn/24h
  (stated on the page and in the data contract).
- The API key is read **only** from the `COINGECKO_API_KEY` environment
  variable. It never reaches the frontend or this repo.

## Quick start

View the snapshot: open `index.html` in a browser (or the live demo above).

Reproduce the data layer (Node ≥ 20, zero dependencies):

```bash
cd data
npm test          # self-tests, no network, no key needed
npm run sample    # deterministic sample dataset + brief JSON
npm run live      # real snapshot -> fixtures/brief.live.json + archive/
```

`npm run live` needs your own CoinGecko key:

```bash
export COINGECKO_API_KEY=<redacted>
export COINGECKO_TIER=demo   # demo | pro
npm run live
```

## Layout

```
index.html     single-file frontend (embedded live snapshot, poster export)
DESIGN.md      design system spec the UI follows
data/          data + metrics layer (see data/README.md)
  src/         API clients, cache, rate limiter, metrics (pure functions)
  scripts/     fetch-live / generate-sample / smoke
  archive/     daily pool + category snapshots (survival-rate history)
  test/        self-tests
```

## Attribution

Market data by [CoinGecko](https://www.coingecko.com); Solana pool data by
[GeckoTerminal](https://www.geckoterminal.com). Not financial advice.

## License

MIT
