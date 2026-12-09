// 配置与密钥处理。
// 唯一密钥来源：环境变量 COINGECKO_API_KEY。任何情况下都不写进代码/仓库/前端。
import { fileURLToPath } from 'node:url';

const BASES = {
  demo: 'https://api.coingecko.com/api/v3',
  pro: 'https://pro-api.coingecko.com/api/v3',
};

const KEY_HEADERS = {
  demo: 'x-cg-demo-api-key',
  pro: 'x-cg-pro-api-key',
};

export const GECKOTERMINAL_BASE = 'https://api.geckoterminal.com/api/v2';

export const DEFAULTS = {
  timeoutMs: 15000,
  cacheDir: fileURLToPath(new URL('../.cache', import.meta.url)),
  cacheTtlMs: 5 * 60 * 1000,
};

/** 只露头尾，用于日志；绝不返回完整 key。 */
export function maskKey(key) {
  if (!key) return '(未设置)';
  if (key.length <= 8) return `****(${key.length} chars)`;
  return `${key.slice(0, 4)}…${key.slice(-2)}(${key.length} chars)`;
}

export function loadConfig(env = process.env) {
  const tier = String(env.COINGECKO_TIER || 'demo').toLowerCase();
  if (!BASES[tier]) {
    throw new Error(`COINGECKO_TIER 只能是 demo 或 pro，收到 "${tier}"`);
  }

  const timeoutMs = Number(env.COINGECKO_TIMEOUT_MS || DEFAULTS.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`COINGECKO_TIMEOUT_MS 必须是正数，收到 "${env.COINGECKO_TIMEOUT_MS}"`);
  }

  return {
    tier,
    baseUrl: env.COINGECKO_BASE_URL || BASES[tier],
    apiKey: env.COINGECKO_API_KEY || null,
    keyHeader: KEY_HEADERS[tier],
    timeoutMs,
    cacheDir: env.COINGECKO_CACHE_DIR || DEFAULTS.cacheDir,
    cacheTtlMs: Number(env.COINGECKO_CACHE_TTL_MS || DEFAULTS.cacheTtlMs),
    geckoterminalUrl: env.GECKOTERMINAL_BASE_URL || GECKOTERMINAL_BASE,
  };
}

export function requireApiKey(config) {
  if (!config?.apiKey) {
    throw new Error(
      '缺少 COINGECKO_API_KEY。请在 shell 里 export，或复制 .env.example 为 .env 后 source；' +
        '没有 key 时用 `npm run sample` 走示例数据。',
    );
  }
  return config.apiKey;
}
