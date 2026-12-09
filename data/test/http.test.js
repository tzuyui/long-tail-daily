import test from 'node:test';
import assert from 'node:assert/strict';
import { createHttpClient, buildUrl, ApiError } from '../src/http.js';
import { createMemoryCache } from '../src/cache.js';
import { createRateLimiter } from '../src/rate-limit.js';
import { createCoinGecko, normalizeCategories } from '../src/coingecko.js';
import { loadConfig, requireApiKey, maskKey } from '../src/config.js';

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (key) => lower[key.toLowerCase()] ?? null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function makeClient(overrides = {}) {
  const sleeps = [];
  return {
    sleeps,
    client: createHttpClient({
      baseUrl: 'https://api.example.test/v3',
      cache: createMemoryCache(),
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      retries: 3,
      backoffBaseMs: 100,
      random: () => 1,
      ...overrides,
    }),
  };
}

test('buildUrl：参数排序稳定、空值跳过、不带 key', () => {
  const url = buildUrl('https://api.example.test/v3', '/coins/markets', {
    vs_currency: 'usd',
    page: 1,
    ids: undefined,
    empty: '',
  });
  assert.equal(url, 'https://api.example.test/v3/coins/markets?page=1&vs_currency=usd');
  assert.ok(!url.includes('key'));
});

test('缓存：第二次命中缓存，不再发请求', async () => {
  let calls = 0;
  const { client } = makeClient({
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ ok: 1 });
    },
  });
  const first = await client.getJson('/ping');
  const second = await client.getJson('/ping');
  assert.equal(calls, 1);
  assert.equal(first.cached, false);
  assert.equal(second.cached, true);
  assert.equal(client.stats.cacheHits, 1);
  assert.equal(client.stats.requests, 1);
});

test('429 + Retry-After：按头等待后重试成功', async () => {
  let calls = 0;
  const { client, sleeps } = makeClient({
    fetchImpl: async () => {
      calls += 1;
      return calls === 1
        ? jsonResponse({ error: 'rate limited' }, { status: 429, headers: { 'retry-after': '0' } })
        : jsonResponse({ ok: true });
    },
  });
  const res = await client.getJson('/slow');
  assert.equal(res.data.ok, true);
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [0], 'Retry-After: 0 应覆盖指数退避');
  assert.equal(res.attempts, 2);
});

test('5xx：重试用尽后抛 ApiError，attempts 计数正确', async () => {
  let calls = 0;
  const { client, sleeps } = makeClient({
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ error: 'boom' }, { status: 503 });
    },
  });
  await assert.rejects(
    () => client.getJson('/down'),
    (err) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.status, 503);
      assert.equal(err.attempts, 4);
      assert.match(err.body, /boom/);
      return true;
    },
  );
  assert.equal(calls, 4, '1 次首发 + 3 次重试');
  assert.equal(sleeps.length, 3);
  assert.equal(client.stats.retries, 3);
});

test('401：不重试，立即失败', async () => {
  let calls = 0;
  const { client } = makeClient({
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ error: 'invalid api key' }, { status: 401 });
    },
  });
  await assert.rejects(() => client.getJson('/coins/categories'), /HTTP 401/);
  assert.equal(calls, 1);
});

test('网络错误：重试后成功', async () => {
  let calls = 0;
  const { client } = makeClient({
    fetchImpl: async () => {
      calls += 1;
      if (calls < 3) throw new TypeError('fetch failed');
      return jsonResponse({ ok: 'recovered' });
    },
  });
  const res = await client.getJson('/flaky');
  assert.equal(res.data.ok, 'recovered');
  assert.equal(calls, 3);
});

test('超时（TimeoutError）：算可重试，最终抛错', async () => {
  let calls = 0;
  const { client } = makeClient({
    retries: 1,
    fetchImpl: async () => {
      calls += 1;
      const err = new Error('timed out');
      err.name = 'TimeoutError';
      throw err;
    },
  });
  await assert.rejects(() => client.getJson('/hang'), /请求超时/);
  assert.equal(calls, 2);
});

test('全失败时用陈旧缓存兜底，并标记 stale', async () => {
  let clock = 0;
  const cache = createMemoryCache({ ttlMs: 1000, now: () => clock });
  let calls = 0;
  const client = createHttpClient({
    baseUrl: 'https://api.example.test/v3',
    cache,
    retries: 0,
    now: () => clock,
    fetchImpl: async () => {
      calls += 1;
      return calls === 1 ? jsonResponse({ ok: 'fresh' }) : jsonResponse({}, { status: 500 });
    },
  });

  await client.getJson('/data', {}, { ttlMs: 1000 });
  clock += 60_000; // 缓存过期但仍在磁盘/内存里
  const res = await client.getJson('/data', {}, { ttlMs: 1000 });
  assert.equal(res.stale, true);
  assert.equal(res.data.ok, 'fresh');
  assert.equal(client.stats.staleServed, 1);
});

test('限流：burst 1、60 次/分钟时第 2、3 次各等 1 秒', async () => {
  let clock = 0;
  const sleeps = [];
  const limiter = createRateLimiter({
    ratePerMinute: 60,
    burst: 1,
    now: () => clock,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  });
  await limiter.acquire();
  await limiter.acquire();
  await limiter.acquire();
  assert.deepEqual(sleeps, [1000, 1000]);
  assert.equal(clock, 2000);
  assert.equal(limiter.stats.acquired, 3);
});

test('CoinGecko 封装：key 只进 header，不进 URL；分类归一化正确', async () => {
  const seen = [];
  const config = {
    ...loadConfig({}),
    tier: 'demo',
    baseUrl: 'https://api.example.test/api/v3',
    apiKey: 'SECRET123456',
    keyHeader: 'x-cg-demo-api-key',
    cacheDir: '/tmp/unused-because-injected',
  };
  const cg = createCoinGecko(config, {
    cache: createMemoryCache(),
    limiter: { acquire: async () => {}, stats: {} },
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers });
      return jsonResponse([
        { id: 'ai', name: 'AI', market_cap: 1200, volume_24h: 30, market_cap_change_24h: 1.5 },
        { id: 'dust', name: 'Dust', market_cap: 0, volume_24h: 0, market_cap_change_24h: 0 },
      ]);
    },
  });

  assert.equal(cg.hasKey, true);
  assert.ok(!cg.keyHint.includes('SECRET123456'), 'keyHint 不能泄露完整 key');

  const res = await cg.categories();
  assert.equal(seen.length, 1);
  assert.ok(!seen[0].url.includes('SECRET'), 'URL 里不能出现 key');
  assert.equal(seen[0].headers['x-cg-demo-api-key'], 'SECRET123456');

  const rows = normalizeCategories(res.data);
  assert.equal(rows.length, 1, '市值为 0 的分类被过滤');
  assert.deepEqual(rows[0], {
    id: 'ai',
    name: 'AI',
    marketCapUsd: 1200,
    volume24hUsd: 30,
    marketCapChange24hPct: 1.5,
    top3: [],
  });
});

test('config：缺 key 时 requireApiKey 给出可操作提示；maskKey 不泄露', () => {
  const config = loadConfig({});
  assert.equal(config.tier, 'demo');
  assert.equal(config.apiKey, null);
  assert.throws(() => requireApiKey(config), /缺少 COINGECKO_API_KEY/);
  assert.throws(() => loadConfig({ COINGECKO_TIER: 'free' }), /demo 或 pro/);

  const hint = maskKey('abcd1234efgh');
  assert.ok(!hint.includes('abcd1234efgh'));
  assert.equal(maskKey(null), '(未设置)');
  assert.equal(maskKey('short'), '****(5 chars)');
});
