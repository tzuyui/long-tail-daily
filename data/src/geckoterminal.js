// GeckoTerminal API v2 薄封装（CoinGecko 的链上 DEX 数据，公开无需 key，30 次/分钟）。
// 新池存活率的数据源：/networks/{network}/new_pools + /networks/{network}/pools/{address}
import { createHttpClient } from './http.js';
import { createFileCache } from './cache.js';
import { createRateLimiter } from './rate-limit.js';
import { loadConfig } from './config.js';
import { num } from './util.js';

const TTL = {
  newPools: 2 * 60_000,
  pool: 60_000,
  dexes: 24 * 60 * 60_000,
  ohlcv: 30 * 60_000,
};

// dex id -> 展示名。分组粒度就是 dex（pump.fun 与 PumpSwap、Meteora DBC 与 DAMM 算不同组）。
// 2026-12-06 实测 Solana 共有 40 个 dex，这里覆盖新池里常见的那些，其余原样透出。
export const LAUNCHPAD_LABELS = {
  'pump-fun': 'pump.fun',
  pumpswap: 'PumpSwap',
  raydium: 'Raydium',
  'raydium-clmm': 'Raydium CLMM',
  'raydium-launchlab': 'Raydium LaunchLab',
  meteora: 'Meteora',
  'meteora-dbc': 'Meteora DBC',
  'meteora-damm-v2': 'Meteora DAMM v2',
  'meteora-dlmm-pro': 'Meteora DLMM Pro',
  orca: 'Orca',
  'bags-fm': 'Bags',
  moonshot: 'Moonshot',
  'boop-fun': 'Boop',
  'letsbonk-fun': 'LetsBonk',
  heaven: 'Heaven',
  'clanker-solana': 'Clanker',
  'virtuals-solana': 'Virtuals',
  'daos-fun': 'daos.fun',
  'token-mill': 'Token Mill',
  believe: 'Believe',
  bags: 'Bags',
};

export function launchpadOf(dexId) {
  if (!dexId) return 'unknown';
  return LAUNCHPAD_LABELS[dexId] ?? dexId;
}

export function createGeckoTerminal(config = loadConfig(), deps = {}) {
  const cache = deps.cache ?? createFileCache({ dir: config.cacheDir, ttlMs: config.cacheTtlMs });
  const limiter = deps.limiter ?? createRateLimiter({ ratePerMinute: 25, burst: 5 });

  const client = createHttpClient({
    baseUrl: config.geckoterminalUrl,
    label: 'geckoterminal',
    headers: { 'user-agent': 'long-tail-daily/0.1 (+data layer)' },
    cache,
    limiter,
    timeoutMs: config.timeoutMs,
    logger: deps.logger,
    fetchImpl: deps.fetchImpl,
    sleepImpl: deps.sleepImpl,
    random: deps.random,
  });

  return {
    client,
    cache,
    limiter,

    networks: () => client.getJson('/networks', { page: 1 }, { ttlMs: TTL.dexes }),

    newPools: ({ network = 'solana', page = 1 } = {}) =>
      client.getJson(
        `/networks/${encodeURIComponent(network)}/new_pools`,
        { page },
        { ttlMs: TTL.newPools, label: `geckoterminal new_pools ${network} p${page}` },
      ),

    pools: ({ network = 'solana', page = 1 } = {}) =>
      client.getJson(`/networks/${encodeURIComponent(network)}/pools`, { page }, { ttlMs: TTL.newPools }),

    pool: ({ network = 'solana', address }) =>
      client.getJson(
        `/networks/${encodeURIComponent(network)}/pools/${encodeURIComponent(address)}`,
        {},
        { ttlMs: TTL.pool },
      ),

    dexes: ({ network = 'solana' } = {}) =>
      client.getJson(`/networks/${encodeURIComponent(network)}/dexes`, { page: 1 }, { ttlMs: TTL.dexes }),

    dexPools: ({ network = 'solana', dex, page = 1 }) =>
      client.getJson(
        `/networks/${encodeURIComponent(network)}/dexes/${encodeURIComponent(dex)}/pools`,
        { page },
        { ttlMs: TTL.newPools },
      ),

    token: ({ network = 'solana', address }) =>
      client.getJson(
        `/networks/${encodeURIComponent(network)}/tokens/${encodeURIComponent(address)}`,
        {},
        { ttlMs: TTL.pool },
      ),

    ohlcv: ({ network = 'solana', address, timeframe = 'day', aggregate = 1, limit = 100 }) =>
      client.getJson(
        `/networks/${encodeURIComponent(network)}/pools/${encodeURIComponent(address)}/ohlcv/${timeframe}`,
        { aggregate, limit, currency: 'usd' },
        { ttlMs: TTL.ohlcv },
      ),
  };
}

/**
 * JSON:API 响应 -> 内部扁平结构。
 * 字段核对（2026-12 实测）：attributes.reserve_in_usd / volume_usd.h24 /
 * pool_created_at / transactions.h24.{buys,sells} / relationships.dex.data.id
 */
export function normalizePools(payload, { network = 'solana' } = {}) {
  const list = Array.isArray(payload) ? payload : payload?.data ?? [];
  return list
    .map((row) => {
      const a = row?.attributes ?? {};
      const dexId = row?.relationships?.dex?.data?.id ?? null;
      const tx24 = a.transactions?.h24 ?? {};
      return {
        id: row?.id ?? `${network}_${a.address ?? 'unknown'}`,
        network,
        address: a.address ?? null,
        name: a.name ?? null,
        dexId,
        launchpad: launchpadOf(dexId),
        baseTokenId: row?.relationships?.base_token?.data?.id ?? null,
        priceUsd: num(a.base_token_price_usd),
        reserveUsd: num(a.reserve_in_usd),
        volume24hUsd: num(a.volume_usd?.h24),
        txns24h: num(tx24.buys) + num(tx24.sells),
        createdAt: a.pool_created_at ?? null,
      };
    })
    .filter((p) => p.address);
}
