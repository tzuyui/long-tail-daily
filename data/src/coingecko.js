// CoinGecko API v3 薄封装：一个方法对一个端点，参数与字段保持官方命名。
// 归一化（snake_case -> 内部驼峰）只做一层，便于核对原始响应。
import { createHttpClient } from './http.js';
import { createFileCache } from './cache.js';
import { createRateLimiter } from './rate-limit.js';
import { loadConfig, requireApiKey, maskKey } from './config.js';
import { num } from './util.js';

const RATE_PER_MINUTE = { demo: 25, pro: 250 };
const TTL = {
  ping: 60_000,
  global: 2 * 60_000,
  categories: 5 * 60_000,
  markets: 2 * 60_000,
  chart: 10 * 60_000,
  simplePrice: 60_000,
  trending: 5 * 60_000,
};

export function createCoinGecko(config = loadConfig(), deps = {}) {
  const cache = deps.cache ?? createFileCache({ dir: config.cacheDir, ttlMs: config.cacheTtlMs });
  const limiter =
    deps.limiter ?? createRateLimiter({ ratePerMinute: RATE_PER_MINUTE[config.tier] ?? 25, burst: 5 });

  const headers = { 'user-agent': 'long-tail-daily/0.1 (+data layer)' };
  if (config.apiKey) headers[config.keyHeader] = config.apiKey;

  const client = createHttpClient({
    baseUrl: config.baseUrl,
    label: 'coingecko',
    headers,
    cache,
    limiter,
    timeoutMs: config.timeoutMs,
    logger: deps.logger,
    fetchImpl: deps.fetchImpl,
    sleepImpl: deps.sleepImpl,
    random: deps.random,
  });

  const api = {
    client,
    cache,
    limiter,
    hasKey: Boolean(config.apiKey),
    keyHint: maskKey(config.apiKey),

    ping: () => client.getJson('/ping', {}, { ttlMs: TTL.ping }),

    global: () => client.getJson('/global', {}, { ttlMs: TTL.global }),

    /** 分类（含市值/成交量），板块轮动的主数据源。 */
    categories: () => client.getJson('/coins/categories', {}, { ttlMs: TTL.categories }),

    /** 只要 id + name，用于稳定分类字典。 */
    categoriesList: () => client.getJson('/coins/categories/list', {}, { ttlMs: TTL.categories * 6 }),

    markets: (params = {}) =>
      client.getJson(
        '/coins/markets',
        {
          vs_currency: params.vsCurrency ?? 'usd',
          order: params.order ?? 'market_cap_desc',
          per_page: params.perPage ?? 250,
          page: params.page ?? 1,
          sparkline: false,
          price_change_percentage: params.priceChangePercentage ?? '24h,7d,30d',
          ...(params.ids ? { ids: [].concat(params.ids).join(',') } : {}),
          ...(params.category ? { category: params.category } : {}),
        },
        { ttlMs: TTL.markets, label: 'coingecko /coins/markets' },
      ),

    marketChart: (id, { days = 30, vsCurrency = 'usd' } = {}) =>
      client.getJson(
        `/coins/${encodeURIComponent(id)}/market_chart`,
        { vs_currency: vsCurrency, days },
        { ttlMs: TTL.chart },
      ),

    simplePrice: (ids, { vsCurrencies = ['usd'], include24hChange = true } = {}) =>
      client.getJson(
        '/simple/price',
        {
          ids: [].concat(ids).join(','),
          vs_currencies: [].concat(vsCurrencies).join(','),
          include_24hr_change: include24hChange,
        },
        { ttlMs: TTL.simplePrice },
      ),

    trending: () => client.getJson('/search/trending', {}, { ttlMs: TTL.trending }),

    coin: (id) => client.getJson(`/coins/${encodeURIComponent(id)}`, {}, { ttlMs: TTL.markets }),
  };

  return api;
}

/**
 * /coins/categories -> [{id, name, marketCapUsd, volume24hUsd, marketCapChange24hPct, top3}]
 * 注意：分类市值之和 ≠ 全市场市值（一枚币可属多个分类），做份额时必须声明分母。
 */
export function normalizeCategories(raw) {
  const list = Array.isArray(raw) ? raw : raw?.data ?? [];
  return list
    .map((c) => ({
      id: c.id,
      name: c.name,
      marketCapUsd: num(c.market_cap),
      volume24hUsd: num(c.volume_24h),
      // 保留 null：24h 轮动靠这个字段反推前一日市值，缺失不能当 0%。
      marketCapChange24hPct:
        c.market_cap_change_24h === null || c.market_cap_change_24h === undefined
          ? null
          : Number.isFinite(Number(c.market_cap_change_24h))
            ? Number(c.market_cap_change_24h)
            : null,
      top3: Array.isArray(c.top_3_coins) ? c.top_3_coins : [],
    }))
    .filter((c) => c.id && c.marketCapUsd > 0);
}

export function requireKey(config, logger = console) {
  const key = requireApiKey(config);
  logger.info?.(`[coingecko] tier=${config.tier} key=${maskKey(key)}`);
  return key;
}
