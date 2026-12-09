// WO-D2 自测：只跑纯函数，不发请求、不读归档文件。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  derivePreviousCategories,
  buildDerived24hWindow,
  buildArchivedWindow,
  buildRotationWindows,
  mergeArchivePools,
  poolDistribution,
  liquidityBucketOf,
  buildLiveBrief,
  missingKeyMessage,
  snapshotStatus,
} from '../src/live.js';
import { DEFAULT_THRESHOLDS } from '../src/metrics.js';

const NOW = new Date('2026-12-08T00:00:00.000Z');
const cat = (id, marketCapUsd, change, name = id) => ({ id, name, marketCapUsd, marketCapChange24hPct: change });

test('derivePreviousCategories：按 24h 涨跌反推前一日市值', () => {
  const { rows, skipped } = derivePreviousCategories([cat('a', 100, 25), cat('b', 100, -20), cat('c', 100, 0)]);
  const byId = Object.fromEntries(rows.map((r) => [r.id, r.marketCapUsd]));
  assert.equal(Math.round(byId.a), 80);
  assert.equal(Math.round(byId.b), 125);
  assert.equal(byId.c, 100);
  assert.equal(skipped.length, 0);
});

test('derivePreviousCategories：缺失或 -100% 的涨跌不参与，不伪装 0%', () => {
  const { rows, skipped } = derivePreviousCategories([cat('a', 100, null), cat('b', 100, -100), cat('c', 0, 5)]);
  assert.deepEqual(rows, []);
  assert.deepEqual(skipped.map((s) => s.reason), ['no-24h-change', 'no-24h-change', 'no-market-cap']);
});

test('buildDerived24hWindow：两期份额都归一到 100%，pp 变化与市值一致', () => {
  const win = buildDerived24hWindow([cat('a', 100, 25), cat('b', 100, -20), cat('c', 100, 0)], { now: NOW });
  assert.equal(win.available, true);
  assert.equal(win.method, 'derived-from-market_cap_change_24h');
  assert.equal(Math.round(win.denominatorUsd), 300);
  assert.equal(Math.round(win.prevDenominatorUsd), 305);

  const sumCurr = win.rows.reduce((s, r) => s + r.shareCurrPct, 0);
  const sumPrev = win.rows.reduce((s, r) => s + r.sharePrevPct, 0);
  const sumDelta = win.rows.reduce((s, r) => s + r.deltaPp, 0);
  assert.ok(Math.abs(sumCurr - 100) < 0.05, `当前份额和应约 100，实际 ${sumCurr}`);
  assert.ok(Math.abs(sumPrev - 100) < 0.05);
  assert.ok(Math.abs(sumDelta) < 0.05);

  const a = win.rows.find((r) => r.id === 'a');
  assert.ok(a.deltaPp > 0, '涨 25% 的 a 份额应上升');
  const b = win.rows.find((r) => r.id === 'b');
  assert.ok(b.deltaPp < 0, '跌 20% 的 b 份额应下降');
});

test('buildDerived24hWindow：有效分类不足 3 个时如实不可用', () => {
  const win = buildDerived24hWindow([cat('a', 100, null), cat('b', 100, 5)], { now: NOW });
  assert.equal(win.available, false);
  assert.equal(win.reason, 'insufficient-categories');
});

test('buildArchivedWindow：没有够老快照 -> 积累中，并给出最早日期', () => {
  const rows = [cat('a', 100, 1), cat('b', 50, 1)];
  const snaps = [
    { takenAt: '2026-12-06T00:00:00.000Z', rows },
    { takenAt: '2026-12-07T00:00:00.000Z', rows },
  ];
  const win = buildArchivedWindow(rows, snaps, 7, { now: NOW, archiveStartDate: '2026-12-06' });
  assert.equal(win.available, false);
  assert.equal(win.reason, 'archive-accumulating');
  assert.equal(win.earliestAvailableDate, '2026-12-13');
});

test('buildArchivedWindow：有 8 天前快照 -> 可用，实际跨度写清楚', () => {
  const prevRows = [cat('a', 100, 1), cat('b', 50, 1)];
  const currRows = [cat('a', 80, 1), cat('b', 70, 1)];
  const win = buildArchivedWindow(currRows, [{ takenAt: '2026-11-30T00:00:00.000Z', rows: prevRows }], 7, {
    now: NOW,
  });
  assert.equal(win.available, true);
  assert.equal(win.actualWindowDays, 8);
  assert.equal(win.rows.length, 2);
  assert.equal(Math.round(win.denominatorUsd), 150);
  assert.equal(Math.round(win.prevDenominatorUsd), 150);
});

test('buildRotationWindows：24h 可用时 7d/30d 各自独立标记', () => {
  const windows = buildRotationWindows({
    categoriesSnapshot: { takenAt: NOW.toISOString(), rows: [cat('a', 100, 10), cat('b', 50, -5), cat('c', 25, 0)] },
    archiveSnapshots: [],
    now: NOW,
    watchlist: null,
  });
  assert.equal(windows['24h'].available, true);
  assert.equal(windows['7d'].available, false);
  assert.equal(windows['30d'].available, false);
});

test('mergeArchivePools：按地址合并、同一天去重、history 升序', () => {
  const docs = [
    { date: '2026-12-07', pools: [{ address: 'A', launchpad: 'pump.fun', createdAt: '2026-12-01T00:00:00Z', reserveUsd: 10, volume24hUsd: 1, txns24h: 1 }] },
    { date: '2026-12-08', pools: [{ address: 'A', launchpad: 'pump.fun', createdAt: '2026-12-01T00:00:00Z', reserveUsd: 20, volume24hUsd: 2, txns24h: 2 }] },
    { date: '2026-12-08', pools: [{ address: 'A', reserveUsd: 99 }] },
    { date: '2026-12-08', pools: [{ address: 'B', launchpad: 'orca', createdAt: '2026-12-08T00:00:00Z', reserveUsd: 5 }] },
  ];
  const pools = mergeArchivePools(docs);
  assert.equal(pools.length, 2);
  const a = pools.find((p) => p.address === 'A');
  assert.deepEqual(a.history.map((h) => h.date), ['2026-12-07', '2026-12-08']);
  assert.equal(a.history[1].reserveUsd, 20, '同一天保留先写入的观测（脚本负责同日覆盖）');
});

test('liquidityBucketOf / poolDistribution：分布计数与份额', () => {
  assert.equal(liquidityBucketOf(0), 'zero');
  assert.equal(liquidityBucketOf(500), 'lt1k');
  assert.equal(liquidityBucketOf(5000), '1k-10k');
  assert.equal(liquidityBucketOf(50000), '10k-100k');
  assert.equal(liquidityBucketOf(500000), 'gte100k');

  const pools = [
    { address: '1', launchpad: 'pump.fun', reserveUsd: 0, volume24hUsd: 0, txns24h: 0 },
    { address: '2', launchpad: 'pump.fun', reserveUsd: 500, volume24hUsd: 0, txns24h: 0 },
    { address: '3', launchpad: 'orca', reserveUsd: 5000, volume24hUsd: 200, txns24h: 3 },
    { address: '4', launchpad: 'orca', reserveUsd: 150000, volume24hUsd: 900, txns24h: 10 },
  ];
  const dist = poolDistribution(pools);
  assert.equal(dist.total, 4);
  assert.equal(dist.alive, 2, '只有 3/4 达标');
  assert.equal(dist.launchpads[0].n, 2);
  assert.equal(dist.launchpads[0].sharePct, 50);
  const bucket = Object.fromEntries(dist.liquidityBuckets.map((b) => [b.id, b.n]));
  assert.deepEqual(bucket, { zero: 1, lt1k: 1, '1k-10k': 1, '10k-100k': 0, gte100k: 1 });
});

test('snapshotStatus：与阈值一致', () => {
  assert.equal(snapshotStatus({ reserveUsd: 1000, volume24hUsd: 0, txns24h: 0 }), 'dormant');
  assert.equal(snapshotStatus({ reserveUsd: 1000, volume24hUsd: 0, txns24h: 1 }), 'alive');
  assert.equal(snapshotStatus({ reserveUsd: 999, volume24hUsd: 1000, txns24h: 5 }), 'dormant');
});

test('missingKeyMessage：可操作、含环境变量名、不是堆栈', () => {
  const msg = missingKeyMessage({ tier: 'pro' });
  assert.match(msg, /COINGECKO_API_KEY/);
  assert.match(msg, /COINGECKO_TIER=pro/);
  assert.match(msg, /--onchain-only/);
  assert.doesNotMatch(msg, /\n\s+at /, '不应包含 stack trace');
});

test('buildLiveBrief：首日真实快照的结构、口径与不可用标记', () => {
  const categoriesSnapshot = {
    takenAt: NOW.toISOString(),
    rows: [
      cat('artificial-intelligence', 600, 10),
      cat('meme-token', 300, -5),
      cat('decentralized-finance-defi', 100, 0),
    ],
  };
  const poolsToday = [
    { address: 'P1', launchpad: 'pump.fun', createdAt: '2026-12-08T01:00:00Z', reserveUsd: 2000, volume24hUsd: 300, txns24h: 4 },
    { address: 'P2', launchpad: 'pump.fun', createdAt: '2026-12-08T02:00:00Z', reserveUsd: 100, volume24hUsd: 0, txns24h: 0 },
    { address: 'P3', launchpad: 'orca', createdAt: '2026-12-08T03:00:00Z', reserveUsd: 0, volume24hUsd: 0, txns24h: 0 },
  ];
  const brief = buildLiveBrief({
    now: NOW,
    categoriesSnapshot,
    archiveDocs: [{ date: '2026-12-08', pools: [] }],
    snapshotsToday: poolsToday,
    longTail: { available: true, mcapUsd: 1.5e9, volume24hUsd: 2e8, definition: 'test definition' },
    coverage: { perHourEstimate: 120, spanMinutes: 30 },
    config: { tier: 'demo', keyed: false },
  });

  assert.equal(brief.meta.sample, false);
  assert.equal(brief.meta.shareBasis, 'market cap');
  assert.equal(brief.meta.complete, true);
  assert.match(brief.meta.shareBasisDetail, /sum of market_cap/);
  assert.equal(brief.rotation.basis, 'market cap');
  assert.equal(brief.rotation.windows['24h'].available, true);
  assert.equal(brief.rotation.windows['7d'].available, false);
  assert.equal(brief.rotation.windows['7d'].earliestAvailableDate, '2026-12-15');
  assert.equal(brief.survival.available, false);
  assert.equal(brief.survival.earliestAvailableDate, '2026-12-15');
  assert.equal(brief.curve.available, false);
  assert.equal(brief.headline.longTailMcapUsd, 1.5e9);
  assert.equal(brief.headline.newPools7d, null);
  assert.equal(brief.headline.newPoolsObserved, 3);
  assert.equal(brief.snapshot.pools.total, 3);
  assert.equal(brief.snapshot.pools.alive, 1);
  assert.equal(brief.availability['rotation.7d'].available, false);
  assert.equal(brief.availability['survival.7d'].earliestAvailableDate, '2026-12-15');

  // 前端契约
  assert.equal(brief.ui.meta.sample, false);
  assert.equal(brief.ui.meta.shareBasis, 'market cap');
  assert.equal(brief.ui.meta.windowDefault, '24h');
  assert.equal(brief.ui.rotation['24h'].length, 3, 'ui.rotation 保持数组契约');
  assert.equal(brief.ui.rotationWindows['7d'].available, false);
  assert.equal(brief.ui.rotation['7d'].length, 0);
  const uiSum = brief.ui.rotation['24h'].reduce((s, r) => s + r.share, 0);
  assert.ok(Math.abs(uiSum - 100) < 0.05);
  assert.equal(brief.ui.survival.available, false);
  assert.equal(brief.ui.survival.groups.length, 2);
  assert.equal(brief.ui.survival.groups[0].n, 2);
  assert.equal(brief.ui.survival.groups[0].lambda, null, '没有存活历史就不能给 Weibull 参数');
  assert.match(brief.ui.survival.aliveRule, /reserve >= \$1,000/);

  // 数值可追溯、没有 NaN
  const json = JSON.stringify(brief);
  assert.doesNotMatch(json, /NaN|Infinity/);
});

test('buildLiveBrief：有 8 天前分类归档时 7d 轮动可用，30d 仍积累中', () => {
  const prevRows = [cat('a', 100, 0), cat('b', 100, 0), cat('c', 100, 0)];
  const currRows = [cat('a', 150, 1), cat('b', 100, 1), cat('c', 50, 1)];
  const brief = buildLiveBrief({
    now: NOW,
    categoriesSnapshot: { takenAt: NOW.toISOString(), rows: currRows },
    archiveDocs: [
      { date: '2026-11-30', categories: { takenAt: '2026-11-30T00:00:00.000Z', rows: prevRows }, pools: [] },
      { date: '2026-12-08', pools: [] },
    ],
    snapshotsToday: [],
    watchlist: null,
  });
  assert.equal(brief.rotation.windows['7d'].available, true);
  assert.equal(brief.rotation.windows['7d'].actualWindowDays, 8);
  assert.equal(brief.rotation.windows['30d'].available, false);
  assert.equal(brief.meta.windowDefault, '24h', '默认窗口仍是 24h，不假装有 7d');
  assert.ok(brief.rotation.windows['7d'].denominatorUsd > 0);
});

test('buildLiveBrief：完全没有 CoinGecko 数据时不编造轮动', () => {
  const brief = buildLiveBrief({
    now: NOW,
    categoriesSnapshot: null,
    archiveDocs: [],
    snapshotsToday: [{ address: 'P1', launchpad: 'pump.fun', reserveUsd: 2000, volume24hUsd: 300, txns24h: 4 }],
  });
  assert.equal(brief.meta.sample, false);
  assert.equal(brief.rotation.rows.length, 0);
  assert.equal(brief.rotation.windows['24h'].available, false);
  assert.equal(brief.rotation.windows['24h'].reason, 'no-category-snapshot');
  assert.match(brief.headline.text, /不可用/);
  assert.equal(brief.ui.headline.longTailMcapUsd, null);
});

test('DEFAULT_THRESHOLDS 与文案一致（1k/100/1）', () => {
  assert.deepEqual(DEFAULT_THRESHOLDS, { minReserveUsd: 1000, minVolume24hUsd: 100, minTxns24h: 1 });
});
