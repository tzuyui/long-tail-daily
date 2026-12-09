// 真数据快照的组装层（WO-D2）。
// 纯函数为主：不读文件、不发请求，便于单测；I/O 在 scripts/fetch-live.js。
//
// 口径约定（与 index.html 的 DATA 契约一致）：
// - 板块份额一律用市值（market cap）口径，分母 = 列出的 N 个分类的市值之和。
//   分类之间允许重复计币，所以这不是"全市场占比"，文案必须写清分母。
// - 24h 轮动用 /coins/categories 的 market_cap_change_24h 反推 24h 前市值：
//   prev = curr / (1 + change/100)。这是同一个端点的推导，不是历史归档。
// - 7d / 30d 轮动只认归档快照；没有够老的快照就明确 available:false，不用合成数据。
// - 新池存活率需要"某天创建的池 + h 天后的观测"，归档不足时 available:false。

import {
  DEFAULT_THRESHOLDS,
  sectorRotation,
  topRotations,
  bucketSurvival,
  survivalCurve,
  survivalMatrix,
  buildHeadline,
} from './metrics.js';
import { num, round, dayKey, addDays, daysBetween } from './util.js';

export const SHARE_BASIS = 'market cap';
export const SHARE_BASIS_DETAIL =
  'share = category market_cap / sum of market_cap over the listed categories; ' +
  'a coin can sit in several categories, so this is not a share of total market cap';

export const LIVE_DEFAULTS = Object.freeze({
  topN: 12,
  bucketDays: 7,
  horizons: [7, 30],
  windowDefault: '24h',
});

// 固定的叙事篮子：CoinGecko 的分类互相嵌套（Layer 1 / Smart Contract Platform / PoW 都含 BTC），
// 直接取市值前 N 会得到一堆同义的大类，轮动没有信息量。这里固定跟踪 8 个叙事，
// 每次用同一篮子算份额，id 缺失时按 fallbacks 找等价分类，找不到就记为 missing。
export const NARRATIVE_WATCHLIST = Object.freeze([
  { id: 'artificial-intelligence', name: 'AI', fallbacks: ['ai-agents', 'ai-applications'] },
  { id: 'meme-token', name: 'Meme', fallbacks: ['solana-meme-coins'] },
  { id: 'real-world-assets-rwa', name: 'RWA', fallbacks: ['rwa-protocol', 'tokenized-products'] },
  { id: 'decentralized-finance-defi', name: 'DeFi', fallbacks: ['defi-pulse-index-dpi'] },
  { id: 'depin', name: 'DePIN', fallbacks: [] },
  { id: 'gaming', name: 'Gaming', fallbacks: ['gaming-blockchains', 'on-chain-gaming'] },
  { id: 'payment-solutions', name: 'Payments', fallbacks: [] },
  { id: 'socialfi', name: 'Social', fallbacks: ['decentralized-social-media-desoc'] },
]);

export const LIQUIDITY_BUCKETS = Object.freeze([
  { id: 'zero', label: '$0', minUsd: 0, maxUsd: 1 },
  { id: 'lt1k', label: '< $1k', minUsd: 1, maxUsd: 1000 },
  { id: '1k-10k', label: '$1k–10k', minUsd: 1000, maxUsd: 10000 },
  { id: '10k-100k', label: '$10k–100k', minUsd: 10000, maxUsd: 100000 },
  { id: 'gte100k', label: '≥ $100k', minUsd: 100000, maxUsd: Infinity },
]);

export const WINDOW_DAYS = Object.freeze({ '24h': 1, '7d': 7, '30d': 30 });

/** 无 key 时的可操作提示（不含任何密钥、栈）。 */
export function missingKeyMessage(config = {}) {
  const tier = config.tier === 'pro' ? 'pro' : 'demo';
  return [
    '缺少 COINGECKO_API_KEY，无法拉取 CoinGecko 板块/全市场数据。',
    '修复（任选其一）：',
    '  export COINGECKO_API_KEY=<你的 key>',
    `  export COINGECKO_TIER=${tier}        # demo 免费档；Analyst 档用 pro（pro-api + x-cg-pro-api-key）`,
    '  cp .env.example .env && source .env',
    '只想先验证链上部分：node scripts/fetch-live.js --onchain-only（不生成完整日报）',
    '本地无 key 试跑公开端点：加 --allow-anonymous（仅限开发，会标记 meta.keyed=false）',
  ].join('\n');
}

/** 24h 前市值：curr / (1 + change/100)。change 缺失或 ≤ -100% 的分类剔除并记录。 */
export function derivePreviousCategories(rows) {
  const out = [];
  const skipped = [];
  for (const row of rows ?? []) {
    const curr = num(row.marketCapUsd);
    const change = row.marketCapChange24hPct;
    if (!(curr > 0)) {
      skipped.push({ id: row.id ?? null, name: row.name ?? null, reason: 'no-market-cap' });
      continue;
    }
    if (!Number.isFinite(change) || change <= -100) {
      skipped.push({ id: row.id ?? null, name: row.name ?? null, reason: 'no-24h-change' });
      continue;
    }
    out.push({ ...row, marketCapUsd: curr / (1 + change / 100) });
  }
  return { rows: out, skipped };
}

export function topByMarketCap(rows, n = LIVE_DEFAULTS.topN) {
  return [...(rows ?? [])]
    .filter((r) => num(r.marketCapUsd) > 0)
    .sort((a, b) => num(b.marketCapUsd) - num(a.marketCapUsd))
    .slice(0, Math.max(1, n));
}

/** 按固定 watchlist 取分类；id 缺失时试 fallbacks，标签用 watchlist 里的短名。 */
export function resolveWatchlist(rows, watchlist = NARRATIVE_WATCHLIST) {
  const byId = new Map((rows ?? []).map((r) => [r.id, r]));
  const picked = [];
  const missing = [];
  for (const item of watchlist ?? []) {
    const hit = [item.id, ...(item.fallbacks ?? [])].map((id) => byId.get(id)).find(Boolean);
    if (!hit) {
      missing.push(item.id);
      continue;
    }
    picked.push({ ...hit, name: item.name });
  }
  return { rows: picked, missing };
}

function unavailableWindow(windowDays, reason, extra = {}) {
  return {
    available: false,
    windowDays,
    reason,
    rows: [],
    denominatorUsd: null,
    prevDenominatorUsd: null,
    note: null,
    ...extra,
  };
}

/**
 * 24h 窗口：只用 /coins/categories 当前快照 + market_cap_change_24h 推导。
 * 默认取固定叙事篮子（watchlist）；没有 watchlist 时退回市值前 topN。两个时点同一篮子，份额各自归一到 100%。
 */
export function buildDerived24hWindow(
  currRows,
  { now = new Date(), takenAt = null, topN = LIVE_DEFAULTS.topN, watchlist = null } = {},
) {
  const { rows: basket, missing } = watchlist
    ? resolveWatchlist(currRows, watchlist)
    : { rows: topByMarketCap(currRows, topN), missing: [] };
  const top = basket;
  const { rows: prevRows, skipped } = derivePreviousCategories(top);
  const included = new Set(prevRows.map((r) => r.id));
  const curr = top.filter((r) => included.has(r.id));
  if (curr.length < 3) {
    return unavailableWindow(1, 'insufficient-categories', { skipped, universe: curr.length });
  }
  const prev = prevRows.filter((r) => included.has(r.id));
  const currTakenAt = takenAt ? new Date(takenAt).toISOString() : new Date(now).toISOString();
  const prevTakenAt = new Date(new Date(currTakenAt).getTime() - 86400000).toISOString();
  const rot = sectorRotation(
    { takenAt: prevTakenAt, categories: prev },
    { takenAt: currTakenAt, categories: curr },
  );
  return {
    available: true,
    windowDays: 1,
    method: 'derived-from-market_cap_change_24h',
    derived: true,
    takenAt: currTakenAt,
    prevTakenAt,
    universe: {
      kind: watchlist ? 'tracked-narratives' : 'top-by-market-cap',
      tracked: curr.length,
      missing,
      skipped: skipped.length,
    },
    denominatorUsd: rot.totalCurrUsd,
    prevDenominatorUsd: rot.totalPrevUsd,
    rows: rot.rows,
    skipped,
  };
}

/**
 * 7d / 30d 窗口：从归档快照里取"至多 windowDays 天前、最接近"的一份。
 * 没有够老快照就 available:false，并给出最早可用日期（归档起始日 + 窗口）。
 */
export function buildArchivedWindow(
  currRows,
  archiveSnapshots,
  windowDays,
  { now = new Date(), topN = LIVE_DEFAULTS.topN, archiveStartDate = null, watchlist = null } = {},
) {
  const today = dayKey(now);
  const target = addDays(today, -windowDays);
  const currKey = today;
  const candidates = (archiveSnapshots ?? [])
    .filter((s) => s && s.takenAt && Array.isArray(s.rows))
    .filter((s) => {
      const key = dayKey(s.takenAt);
      return key && key < currKey && key <= target;
    })
    .sort((a, b) => (dayKey(a.takenAt) < dayKey(b.takenAt) ? 1 : -1));

  if (candidates.length === 0) {
    const start = archiveStartDate ?? today;
    return unavailableWindow(windowDays, 'archive-accumulating', {
      earliestAvailableDate: addDays(start, windowDays),
      requiredArchiveDays: windowDays,
    });
  }

  const prevSnap = candidates[0];
  const { rows: basket, missing } = watchlist
    ? resolveWatchlist(currRows, watchlist)
    : { rows: topByMarketCap(currRows, topN), missing: [] };
  const ids = new Set(basket.map((r) => r.id));
  const prevRows = prevSnap.rows.filter((r) => ids.has(r.id));
  const curr = { takenAt: `${today}T00:00:00.000Z`, categories: basket };
  const prev = { takenAt: prevSnap.takenAt, categories: prevRows };
  const rot = sectorRotation(prev, curr);

  return {
    available: true,
    windowDays,
    method: 'archived-category-snapshot',
    derived: false,
    takenAt: curr.takenAt,
    prevTakenAt: prevSnap.takenAt,
    actualWindowDays: daysBetween(dayKey(prevSnap.takenAt), currKey),
    universe: {
      kind: watchlist ? 'tracked-narratives' : 'top-by-market-cap',
      tracked: basket.length,
      missing,
    },
    denominatorUsd: rot.totalCurrUsd,
    prevDenominatorUsd: rot.totalPrevUsd,
    rows: rot.rows,
  };
}

/** 把 24h/7d/30d 三个窗口一次算完；任一窗口失败不影响其它窗口。 */
export function buildRotationWindows({
  categoriesSnapshot,
  archiveSnapshots = [],
  now = new Date(),
  topN = LIVE_DEFAULTS.topN,
  archiveStartDate = null,
  watchlist = NARRATIVE_WATCHLIST,
} = {}) {
  const rows = categoriesSnapshot?.rows ?? [];
  const start = archiveStartDate ?? dayKey(now);
  const windows = {
    '24h': rows.length
      ? buildDerived24hWindow(rows, { now, topN, watchlist, takenAt: categoriesSnapshot?.takenAt })
      : unavailableWindow(1, 'no-category-snapshot'),
    '7d': rows.length
      ? buildArchivedWindow(rows, archiveSnapshots, 7, { now, topN, archiveStartDate, watchlist })
      : unavailableWindow(7, 'no-category-snapshot', { earliestAvailableDate: addDays(start, 7) }),
    '30d': rows.length
      ? buildArchivedWindow(rows, archiveSnapshots, 30, { now, topN, archiveStartDate, watchlist })
      : unavailableWindow(30, 'no-category-snapshot', { earliestAvailableDate: addDays(start, 30) }),
  };
  return windows;
}

/** 归档文件（YYYY-MM-DD.json）里的池观测 -> 带 history 的池对象（按地址合并、日期去重）。 */
export function mergeArchivePools(archiveDocs) {
  const docs = [...(archiveDocs ?? [])].sort((a, b) => String(a?.date ?? '').localeCompare(String(b?.date ?? '')));
  const byAddress = new Map();

  for (const doc of docs) {
    const date = doc?.date ?? dayKey(doc?.generatedAt);
    if (!date) continue;
    for (const pool of doc.pools ?? []) {
      if (!pool?.address) continue;
      let rec = byAddress.get(pool.address);
      if (!rec) {
        rec = {
          id: pool.id || `solana_${pool.address}`,
          address: pool.address,
          name: pool.name ?? null,
          launchpad: pool.launchpad ?? 'unknown',
          createdAt: pool.createdAt ?? null,
          history: [],
        };
        byAddress.set(pool.address, rec);
      }
      if (!rec.launchpad || rec.launchpad === 'unknown') rec.launchpad = pool.launchpad ?? rec.launchpad;
      if (!rec.createdAt) rec.createdAt = pool.createdAt ?? null;
      if (!rec.history.some((h) => h.date === date)) {
        rec.history.push({
          date,
          reserveUsd: num(pool.reserveUsd),
          volume24hUsd: num(pool.volume24hUsd),
          txns24h: num(pool.txns24h),
        });
      }
    }
  }

  return [...byAddress.values()]
    .map((p) => ({ ...p, history: [...p.history].sort((a, b) => a.date.localeCompare(b.date)) }))
    .filter((p) => p.history.length > 0);
}

/** 归档里的分类快照（用于 7d/30d 轮动）。 */
export function archiveCategorySnapshots(archiveDocs) {
  return (archiveDocs ?? [])
    .map((doc) => {
      if (!doc?.categories || !Array.isArray(doc.categories.rows) || doc.categories.rows.length === 0) return null;
      return {
        takenAt: doc.categories.takenAt || `${doc.date}T00:00:00.000Z`,
        rows: doc.categories.rows,
      };
    })
    .filter(Boolean);
}

export function archiveStartDate(archiveDocs) {
  const dates = (archiveDocs ?? [])
    .map((doc) => doc?.date ?? dayKey(doc?.categories?.takenAt))
    .filter(Boolean)
    .sort();
  return dates[0] ?? null;
}

export function liquidityBucketOf(reserveUsd) {
  const value = num(reserveUsd);
  return LIQUIDITY_BUCKETS.find((b) => value >= b.minUsd && value < b.maxUsd)?.id ?? 'gte100k';
}

/**
 * 当日新池的真实分布（不是存活率）：
 * 池数、创建即达标（alive at snapshot）、launchpad 分布、流动性分布。
 */
export function poolDistribution(pools, { thresholds = DEFAULT_THRESHOLDS } = {}) {
  const list = (pools ?? []).filter((p) => p && p.address);
  const total = list.length;
  const launchpadMap = new Map();
  const bucketCounts = Object.fromEntries(LIQUIDITY_BUCKETS.map((b) => [b.id, 0]));
  let alive = 0;
  let dormant = 0;

  for (const pool of list) {
    const status = pool.status ?? derivedStatus(pool, thresholds);
    if (status === 'alive') alive += 1;
    else dormant += 1;

    const id = pool.launchpad ?? 'unknown';
    const row = launchpadMap.get(id) ?? { id, name: id, n: 0, reserveUsd: 0, volume24hUsd: 0 };
    row.n += 1;
    row.reserveUsd += num(pool.reserveUsd);
    row.volume24hUsd += num(pool.volume24hUsd);
    launchpadMap.set(id, row);
    bucketCounts[liquidityBucketOf(pool.reserveUsd)] += 1;
  }

  const launchpads = [...launchpadMap.values()]
    .sort((a, b) => b.n - a.n || a.id.localeCompare(b.id))
    .map((row) => ({
      ...row,
      reserveUsd: round(row.reserveUsd, 2),
      volume24hUsd: round(row.volume24hUsd, 2),
      sharePct: total ? round((row.n / total) * 100, 2) : 0,
    }));

  const liquidityBuckets = LIQUIDITY_BUCKETS.map((b) => ({
    id: b.id,
    label: b.label,
    minUsd: b.minUsd === 0 ? 0 : b.minUsd,
    maxUsd: Number.isFinite(b.maxUsd) ? b.maxUsd : null,
    n: bucketCounts[b.id],
    sharePct: total ? round((bucketCounts[b.id] / total) * 100, 2) : 0,
  }));

  return {
    total,
    alive,
    dormant,
    aliveRatePct: total ? round((alive / total) * 100, 2) : null,
    launchpads,
    liquidityBuckets,
    thresholds,
  };
}

function derivedStatus(pool, thresholds) {
  const liquid = num(pool.reserveUsd) >= num(thresholds.minReserveUsd, 0);
  const traded =
    num(pool.volume24hUsd) >= num(thresholds.minVolume24hUsd, 0) ||
    num(pool.txns24h) >= num(thresholds.minTxns24h, 0);
  return liquid && traded ? 'alive' : 'dormant';
}

/** 单次快照下的池状态（不是存活率，只是"创建/观测当天是否达标"）。 */
export function snapshotStatus(pool, thresholds = DEFAULT_THRESHOLDS) {
  return derivedStatus(pool, thresholds);
}

function aliveRuleText(thresholds = DEFAULT_THRESHOLDS) {
  const fmt = (v) => `$${num(v).toLocaleString('en-US')}`;
  return `reserve >= ${fmt(thresholds.minReserveUsd)} and (24h volume >= ${fmt(
    thresholds.minVolume24hUsd,
  )} or >= ${num(thresholds.minTxns24h)} txns)`;
}

function uiRows(rows) {
  return (rows ?? []).map((r) => ({
    id: r.id,
    name: r.name,
    share: r.shareCurrPct,
    prev: r.sharePrevPct,
  }));
}

/** 前端窗口元信息：available / reason / 分母，rows 单独放在 ui.rotation 里保持数组契约。 */
function uiWindowMeta(win) {
  const out = {
    available: Boolean(win?.available),
    windowDays: win?.windowDays ?? null,
    denominatorUsd: win?.denominatorUsd ?? null,
    denominatorLabel: win?.available
      ? `market_cap share within the ${win?.universe?.tracked ?? 'tracked'} narrative categories`
      : null,
  };
  if (!win?.available) {
    out.reason = win?.reason ?? 'unavailable';
    if (win?.earliestAvailableDate) out.earliestAvailableDate = win.earliestAvailableDate;
  }
  return out;
}

/**
 * 组装 brief.live.json。
 * 顶层与 brief.sample.json 对齐（meta/rotation/top/survival/curve/byLaunchpad/headline），
 * 另外给前端 index.html 的 LTD_DATA 一个 ui 块（meta/headline/rotation/survival）。
 * 不可用的指标一律 null + availability 说明，不填合成值。
 */
export function buildLiveBrief({
  now = new Date(),
  categoriesSnapshot = null,
  archiveDocs = [],
  pools = null,
  snapshotsToday = [],
  longTail = null,
  global = null,
  coverage = null,
  config = {},
  edition = '001',
  topN = LIVE_DEFAULTS.topN,
  thresholds = DEFAULT_THRESHOLDS,
  bucketDays = LIVE_DEFAULTS.bucketDays,
  windowDefault = LIVE_DEFAULTS.windowDefault,
  watchlist = NARRATIVE_WATCHLIST,
} = {}) {
  const today = dayKey(now);
  const generatedAt = new Date(now).toISOString();
  const snaps = archiveCategorySnapshots(archiveDocs);
  const start = archiveStartDate(archiveDocs) ?? today;
  const rotationWindows = buildRotationWindows({
    categoriesSnapshot,
    archiveSnapshots: snaps,
    now,
    topN,
    archiveStartDate: start,
    watchlist,
  });

  let effectiveWindow = windowDefault;
  if (!rotationWindows[effectiveWindow]?.available) {
    effectiveWindow = Object.keys(rotationWindows).find((k) => rotationWindows[k].available) ?? windowDefault;
  }
  const primary = rotationWindows[effectiveWindow];
  const rotationRows = primary?.rows ?? [];

  const poolList = pools ?? mergeArchivePools(archiveDocs);
  const survival7 = bucketSurvival(poolList, {
    anchorDate: today,
    horizonDays: 7,
    bucketDays,
    thresholds,
    dataThrough: today,
  });
  const matrix = survivalMatrix(poolList, { through: today, horizons: [7, 30], bucketDays, thresholds });
  const curveCohortDate = addDays(today, -30);
  const curve = survivalCurve(poolList, {
    cohortDate: curveCohortDate,
    horizons: [1, 3, 7, 14, 30],
    thresholds,
    dataThrough: today,
    universe: poolList,
  });

  const dist = poolDistribution(snapshotsToday, { thresholds });
  const todayDoc = [...(archiveDocs ?? [])].filter((d) => d?.date === today).at(-1) ?? null;
  const recheck = todayDoc?.rechecked
    ? {
        observed: (todayDoc.rechecked.observed ?? []).length,
        missing: (todayDoc.rechecked.missing ?? []).length,
        errors: (todayDoc.rechecked.errors ?? []).length,
        truncated: Boolean(todayDoc.rechecked.truncated),
      }
    : null;
  const earliest7 = addDays(start, 7);
  const earliest30 = addDays(start, 30);

  let headline = buildHeadline({
    rotation: { rows: rotationRows },
    survival: survival7,
    windowDays: primary?.windowDays ?? 1,
  });
  if (!primary?.available) {
    headline = {
      text:
        `CoinGecko 板块数据不可用（${primary?.reason ?? 'unknown'}），轮动暂不展示；` +
        `Solana 新池 7 日存活率数据不足（归档从 ${start} 起积累，最早 ${earliest7} 可算）。`,
      gainer: null,
      loser: null,
      survival: null,
    };
  }

  const availability = {
    'rotation.24h': rotationWindows['24h'].available
      ? {
          available: true,
          source: '/coins/categories',
          method: rotationWindows['24h'].method,
          note: 'prev = market_cap / (1 + market_cap_change_24h/100)',
        }
      : { available: false, reason: rotationWindows['24h'].reason },
    'rotation.7d': rotationWindows['7d'].available
      ? { available: true, source: 'data/archive categories snapshots', actualWindowDays: rotationWindows['7d'].actualWindowDays }
      : {
          available: false,
          reason: rotationWindows['7d'].reason,
          earliestAvailableDate: rotationWindows['7d'].earliestAvailableDate ?? earliest7,
        },
    'rotation.30d': rotationWindows['30d'].available
      ? { available: true, source: 'data/archive categories snapshots', actualWindowDays: rotationWindows['30d'].actualWindowDays }
      : {
          available: false,
          reason: rotationWindows['30d'].reason,
          earliestAvailableDate: rotationWindows['30d'].earliestAvailableDate ?? earliest30,
        },
    'survival.7d': {
      available: Boolean(survival7.available),
      reason: survival7.available ? null : 'archive-accumulating',
      engineReason: survival7.reason,
      earliestAvailableDate: survival7.available ? null : earliest7,
      method: 'bucket cohort: pools created in the 7 days ending 7 days ago, observed on their day-7',
    },
    'survival.30d': {
      available: Boolean(matrix.columns.find((c) => c.horizonDays === 30)?.available),
      earliestAvailableDate: earliest30,
      method: 'same bucket method with a 30-day horizon',
    },
    newPools7d: {
      available: false,
      reason: 'archive-accumulating',
      earliestAvailableDate: earliest7,
      note: 'new_pools only exposes the latest creations; a true 7-day total needs daily archives',
    },
    longTailMcap: longTail?.available
      ? { available: true, source: longTail.source ?? '/global', definition: longTail.definition }
      : { available: false, reason: longTail?.reason ?? 'definition-pending', note: longTail?.note ?? null },
    mcapChange7dPct: { available: false, reason: 'archive-accumulating', earliestAvailableDate: earliest7 },
    volumeChange7dPct: { available: false, reason: 'archive-accumulating', earliestAvailableDate: earliest7 },
  };

  const brief = {
    meta: {
      edition,
      date: today,
      generatedAt,
      sample: false,
      chain: 'Solana',
      windowDefault: effectiveWindow,
      shareBasis: SHARE_BASIS,
      shareBasisDetail: SHARE_BASIS_DETAIL,
      shareBasisDenominator: `sum of market_cap of the ${primary?.universe?.tracked ?? 'tracked'} narrative categories`,
      windowDays: primary?.windowDays ?? 7,
      actualWindowDays: primary?.windowDays ?? 0,
      prevTakenAt: primary?.prevTakenAt ?? null,
      currTakenAt: primary?.takenAt ?? null,
      poolsThrough: survival7.anchorDate ?? today,
      dataThrough: today,
      survivalWindow: {
        startDate: survival7.startDate ?? null,
        endDate: survival7.endDate ?? null,
        bucketDays,
      },
      curveCohortDate,
      thresholds,
      tier: config.tier ?? 'demo',
      keyed: Boolean(config.keyed),
      complete: Boolean(categoriesSnapshot && snapshotsToday.length > 0),
      sources: {
        coingecko: categoriesSnapshot ? ['/coins/categories', '/global'] : [],
        geckoterminal: ['/networks/solana/new_pools', '/networks/solana/pools/{address}'],
      },
    },
    rotation: {
      basis: SHARE_BASIS,
      denominatorUsd: primary?.denominatorUsd ?? null,
      prevDenominatorUsd: primary?.prevDenominatorUsd ?? null,
      denominatorLabel: `sum of market_cap of the ${primary?.universe?.tracked ?? 'tracked'} tracked narrative categories`,
      universe: primary?.universe ?? null,
      topN,
      rows: rotationRows,
      windows: rotationWindows,
    },
    top: topRotations({ rows: rotationRows }, 3),
    survival: {
      ...survival7,
      reason: survival7.available ? null : 'archive-accumulating',
      engineReason: survival7.reason,
      horizonDays: 7,
      bucketDays,
      recheck,
      earliestAvailableDate: survival7.available ? null : earliest7,
      note: survival7.available
        ? recheck?.truncated
          ? '本日复检队列被 --max-recheck 截断，未复检的池会按 missing 计，存活率可能偏低。'
          : null
        : `归档从 ${start} 开始；7 天存活率最早 ${earliest7} 可算，30 天最早 ${earliest30}。`,
    },
    curve: {
      ...curve,
      available: curve.rows.some((r) => r.available),
      cohortDate: curve.rows.some((r) => r.available) ? curve.cohortDate : null,
    },
    byLaunchpad: {
      columns: matrix.columns,
      rows: matrix.rows.length
        ? matrix.rows
        : dist.launchpads.map((lp) => ({
            launchpad: lp.id,
            n: lp.n,
            sharePct: lp.sharePct,
            cells: matrix.horizons.map((h) => ({
              horizonDays: h,
              n: 0,
              survivalRate: null,
              available: false,
            })),
          })),
    },
    snapshot: {
      date: today,
      pools: dist,
      coverage,
      checkedAt: generatedAt,
    },
    global: global
      ? {
          totalMarketCapUsd: global.totalMarketCapUsd ?? null,
          volume24hUsd: global.volume24hUsd ?? null,
          marketCapChange24hPct: global.marketCapChange24hPct ?? null,
          btcDominancePct: global.btcDominancePct ?? null,
          source: '/global',
        }
      : null,
    headline: {
      ...headline,
      trackedNarrativeMcapUsd: primary?.denominatorUsd ?? null,
      longTailMcapUsd: longTail?.available ? longTail.mcapUsd : null,
      longTailMcapAvailable: Boolean(longTail?.available),
      mcapChange7dPct: null,
      volume24hUsd: longTail?.available ? longTail.volume24hUsd : null,
      volumeChange7dPct: null,
      newPools7d: null,
      newPoolsChange7dPct: null,
      newPoolsObserved: dist.total,
      newPoolsPerHourEstimate: coverage?.perHourEstimate ?? null,
    },
    availability,
  };

  brief.ui = {
    meta: {
      edition,
      date: today,
      generatedAt,
      sample: false,
      chain: 'Solana',
      windowDefault: effectiveWindow,
      shareBasis: SHARE_BASIS,
      shareBasisDetail: SHARE_BASIS_DETAIL,
      shareBasisDenominator: 'sum of market_cap over the listed categories',
      complete: brief.meta.complete,
    },
    headline: {
      longTailMcapUsd: brief.headline.longTailMcapUsd,
      longTailMcapAvailable: brief.headline.longTailMcapAvailable,
      trackedNarrativeMcapUsd: brief.headline.trackedNarrativeMcapUsd,
      mcapChange7dPct: null,
      volume24hUsd: brief.headline.volume24hUsd,
      volumeChange7dPct: null,
      newPools7d: null,
      newPoolsChange7dPct: null,
      newPoolsObserved: dist.total,
    },
    rotation: {
      '24h': uiRows(rotationWindows['24h'].rows),
      '7d': uiRows(rotationWindows['7d'].rows),
      '30d': uiRows(rotationWindows['30d'].rows),
    },
    rotationWindows: {
      '24h': uiWindowMeta(rotationWindows['24h']),
      '7d': uiWindowMeta(rotationWindows['7d']),
      '30d': uiWindowMeta(rotationWindows['30d']),
    },
    survival: {
      horizonDays: 7,
      aliveRule: aliveRuleText(thresholds),
      available: Boolean(survival7.available),
      reason: survival7.reason,
      earliestAvailableDate: survival7.available ? null : earliest7,
      groups: dist.launchpads.slice(0, 8).map((lp) => ({
        id: lp.id,
        name: lp.name,
        n: lp.n,
        lambda: null,
        k: null,
        available: false,
      })),
    },
  };

  return brief;
}
