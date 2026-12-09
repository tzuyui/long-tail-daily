#!/usr/bin/env node
// 真接口冒烟：有 key 跑 CoinGecko v3，无 key 只跑免密的 GeckoTerminal，并明确标注 SKIP。
// 用法：COINGECKO_API_KEY=xxx node scripts/smoke.js [--require-key] [--verbose]
import { loadConfig, maskKey } from '../src/config.js';
import { createCoinGecko, normalizeCategories } from '../src/coingecko.js';
import { createGeckoTerminal, normalizePools } from '../src/geckoterminal.js';

const args = process.argv.slice(2);
const requireKey = args.includes('--require-key');
const verbose = args.includes('--verbose');

const logger = {
  info: (msg) => verbose && console.log(`  · ${msg}`),
  warn: (msg) => console.warn(`  ! ${msg}`),
  error: (msg) => console.error(msg),
};

const config = loadConfig();
let failures = 0;

async function guarded(label, fn) {
  try {
    return await fn();
  } catch (err) {
    failures += 1;
    console.log(`FAIL  ${label} — ${err.message}`);
    if (err.body) console.log(`      响应片段: ${err.body.replace(/\s+/g, ' ').slice(0, 160)}`);
    return null;
  }
}

async function runKeyed() {
  const cg = createCoinGecko(config, { logger });

  const ping = await guarded('GET /ping', () => cg.ping());
  if (ping) console.log(`PASS  GET /ping — ${ping.data.gecko_says}`);

  const global = await guarded('GET /global', () => cg.global());
  if (global) {
    const total = global.data?.data?.total_market_cap?.usd;
    console.log(
      total
        ? `PASS  GET /global — 全市场市值 $${(total / 1e9).toFixed(1)}B`
        : 'FAIL  GET /global — 响应里没有 total_market_cap.usd',
    );
    if (!total) failures += 1;
  }

  const cats = await guarded('GET /coins/categories', () => cg.categories());
  if (cats) {
    const rows = normalizeCategories(cats.data);
    const top = [...rows].sort((a, b) => b.marketCapUsd - a.marketCapUsd).slice(0, 3);
    console.log(
      `PASS  GET /coins/categories — ${rows.length} 个分类，市值前三 ${top
        .map((r) => `${r.name} $${(r.marketCapUsd / 1e9).toFixed(1)}B`)
        .join(' / ')}`,
    );
    if (rows.length < 20) {
      failures += 1;
      console.log('FAIL  分类数少于 20，响应可能被截断');
    }
  }

  const stats = cg.client.stats;
  console.log(`      请求 ${stats.requests} 次，缓存命中 ${stats.cacheHits}，重试 ${stats.retries}`);
  console.log(`      rate limiter 已放行 ${cg.limiter.stats.acquired} 次，累计等待 ${cg.limiter.stats.waitedMs}ms`);
}

async function runOnchain() {
  const gt = createGeckoTerminal(config, { logger });

  const res = await guarded('GET /networks/solana/new_pools', () =>
    gt.newPools({ network: 'solana', page: 1 }),
  );
  if (res) {
    const pools = normalizePools(res.data, { network: 'solana' });
    const reserve = pools.reduce((sum, p) => sum + p.reserveUsd, 0);
    const dexes = [...new Set(pools.map((p) => p.launchpad))];
    console.log(
      `PASS  GET /networks/solana/new_pools — ${pools.length} 个新池，合计流动性 $${reserve.toFixed(0)}，dex: ${dexes.join(', ')}`,
    );
    const newest = pools.map((p) => p.createdAt).filter(Boolean).sort().at(-1);
    if (newest) console.log(`      最新池创建时间 ${newest}`);
  }

  const dexList = await guarded('GET /networks/solana/dexes', () => gt.dexes({ network: 'solana' }));
  if (dexList) console.log(`PASS  GET /networks/solana/dexes — ${dexList.data.data?.length ?? 0} 个 DEX`);
}

async function main() {
  console.log(`CoinGecko 冒烟测试  tier=${config.tier}  key=${maskKey(config.apiKey)}`);

  if (!config.apiKey) {
    console.log('SKIP  CoinGecko v3 需要 COINGECKO_API_KEY，本次跳过');
    if (requireKey) failures += 1;
  } else {
    await runKeyed();
  }

  await runOnchain();

  console.log('');
  console.log(failures === 0 ? '结果：通过' : `结果：${failures} 项失败`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
