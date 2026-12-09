// HTTP 内核：URL 构造 + 缓存 + 限流 + 重试 + 超时 + 陈旧兜底。
// 只用 Node 内置能力（globalThis.fetch / AbortSignal.timeout）。
import { sleep } from './rate-limit.js';

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 522, 524]);

export class ApiError extends Error {
  constructor(message, { status = null, url = null, body = null, attempts = 0, cause = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.url = url;
    this.body = body;
    this.attempts = attempts;
    this.retryable = status === null ? true : RETRYABLE_STATUS.has(status);
    if (cause) this.cause = cause;
  }
}

const noopLogger = { info() {}, warn() {}, error() {} };

export function buildUrl(baseUrl, path, params = {}) {
  const url = new URL(baseUrl.replace(/\/+$/, '') + (path.startsWith('/') ? path : `/${path}`));
  const keys = Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort();
  for (const key of keys) {
    url.searchParams.set(key, String(params[key]));
  }
  return url.toString();
}

function parseRetryAfter(value) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - Date.now());
}

export function createHttpClient({
  baseUrl,
  label = 'api',
  headers = {},
  cache = null,
  limiter = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
  retries = 3,
  backoffBaseMs = 500,
  backoffMaxMs = 8000,
  staleIfError = true,
  now = () => Date.now(),
  sleepImpl = sleep,
  random = Math.random,
  logger = noopLogger,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('需要 globalThis.fetch（Node >= 20）或注入 fetchImpl');
  }

  const stats = { requests: 0, cacheHits: 0, retries: 0, failures: 0, staleServed: 0 };

  function backoffMs(attempt, err) {
    const retryAfter = err?.retryAfterMs;
    if (Number.isFinite(retryAfter)) return retryAfter;
    const base = Math.min(backoffMaxMs, backoffBaseMs * 2 ** (attempt - 1));
    return Math.round(base * (0.5 + random() * 0.5));
  }

  async function getJson(path, params = {}, opts = {}) {
    const url = buildUrl(baseUrl, path, params);
    const requestLabel = opts.label || `${label} ${path}`;
    const cacheKey = cache ? cache.keyFor(url) : null;

    if (cache) {
      const hit = cache.read(cacheKey);
      if (hit) {
        stats.cacheHits += 1;
        logger.info(`[cache] ${requestLabel}`);
        return { data: hit.data, cached: true, stale: false, fetchedAt: hit.fetchedAt, attempts: 0 };
      }
    }

    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (attempt > 0) {
        stats.retries += 1;
        const delay = backoffMs(attempt, lastErr);
        logger.warn(`[retry ${attempt}/${retries}] ${requestLabel} in ${delay}ms (${lastErr?.message})`);
        await sleepImpl(delay);
      }

      if (limiter) await limiter.acquire();

      try {
        stats.requests += 1;
        const res = await fetchImpl(url, {
          headers: { accept: 'application/json', ...headers, ...(opts.headers || {}) },
          signal: AbortSignal.timeout(opts.timeoutMs ?? timeoutMs),
        });

        if (!res.ok) {
          const body = (await res.text().catch(() => '')).slice(0, 300);
          const err = new ApiError(`${requestLabel} 返回 HTTP ${res.status}`, {
            status: res.status,
            url,
            body,
            attempts: attempt + 1,
          });
          err.retryAfterMs = parseRetryAfter(res.headers?.get?.('retry-after'));
          throw err;
        }

        const data = await res.json();
        if (cache) cache.write(cacheKey, data, { ttlMs: opts.ttlMs });
        return { data, cached: false, stale: false, fetchedAt: now(), attempts: attempt + 1 };
      } catch (err) {
        lastErr = normalizeError(err, requestLabel, url);
        const isLast = attempt === retries;
        if (!lastErr.retryable || isLast) break;
      }
    }

    stats.failures += 1;
    lastErr.attempts = lastErr.attempts || retries + 1;

    if (cache && staleIfError) {
      const stale = cache.readStale(cacheKey);
      if (stale) {
        stats.staleServed += 1;
        logger.warn(`[stale] ${requestLabel} 用 ${Math.round((now() - stale.fetchedAt) / 1000)}s 前的缓存兜底`);
        return { data: stale.data, cached: true, stale: true, fetchedAt: stale.fetchedAt, attempts: retries + 1 };
      }
    }

    throw lastErr;
  }

  return { getJson, stats, baseUrl };
}

function normalizeError(err, label, url) {
  if (err instanceof ApiError) return err;

  const name = err?.name || '';
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new ApiError(`${label} 请求超时`, { url, cause: err });
  }
  // fetch 网络层失败（DNS / TLS / 连接重置）抛 TypeError，可重试。
  return new ApiError(`${label} 网络错误: ${err?.message || err}`, { url, cause: err });
}
