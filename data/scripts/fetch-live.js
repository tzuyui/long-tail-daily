#!/usr/bin/env node
// 真数据快照：CoinGecko 板块/全市场 + GeckoTerminal Solana 新池，产出 brief.live.json 并归档。
//
// 用法：
//   export COINGECKO_API_KEY=... COINGECKO_TIER=demo   # Analyst 档用 pro
//   node scripts/fetch-live.js [--pages 5] [--out fixtures/brief.live.json]
//
// 说明：
// - key 只从环境变量读，日志里只出现 maskKey 结果，不打印、不落盘。
// - 无 key 默认直接给出可操作报错（退出码 1，不抛栈）；--allow-anonymous 用公开端点仅限本地开发。
// - 每次运行都会把当天快照合并进 data/archive/YYYY-MM-DD.json，为 7d/30d 存活率积累历史。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, maskKey } from '../src/config.js';
import { createCoinGecko, normalizeCategories } from '../src/coingecko.js';
import { createGeckoTerminal, normalizePools } from '../src/geckoterminal.js';
import { DEFAULT_THRESHOLDS } from '../src/metrics.js';
import { dayKey, addDays, num } from '../src/util.js';
import {
  buildLiveBrief,
  mergeArchivePools,
  missingKeyMessage,
  snapshotStatus,
  LIVE_DEFAULTS,
} from '../src/live.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ARCHIVE_FORMAT = 1;

// 24h 轮动份额是由 market_cap_change_24h 反推的；分类市值单日变化超过这个幅度时，
// 份额变化很可能是分类重划/新纳入币造成的口径变动，不能当成轮动领跑来宣称。
export const CALIBER_ANOMALY_PCT = 20;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const [key, inline] = arg.slice(2).split('=');
    if (inline !== undefined) {
      out[key] = inline;
    } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
      out[key] = argv[i + 1];
      i += 1;
    } else {
      out[key] = true;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const verbose = Boolean(args.verbose);
const onchainOnly = Boolean(args['onchain-only']);
const allowAnonymous = Boolean(args['allow-anonymous']);
const noArchive = Boolean(args['no-archive']);
const noRecheck = Boolean(args['no-recheck']);
const pages = Math.min(10, Math.max(1, Number(args.pages || 5)));
const maxRecheck = Math.max(0, Number(args['max-recheck'] ?? 120));
const outPath = path.resolve(
  ROOT,
  args.out || (onchainOnly ? 'fixtures/brief.onchain.json' : 'fixtures/brief.live.json'),
);
const archiveDir = path.resolve(ROOT, args['archive-dir'] || 'archive');
const edition = String(args.edition || '001');

const logger = {
  info: (msg) => verbose && console.log(`  · ${msg}`),
  warn: (msg) => console.warn(`  ! ${msg}`),
  error: (msg) => console.error(msg),
};

const config = loadConfig();
const now = new Date();
const today = dayKey(now);

function writeJsonAtomic(target, data) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, target);
}

/**
 * 口径闸门：当 headline 所在窗口是由 market_cap_change_24h 反推的 24h 窗口，且篮子内有分类的
 * 24h 市值变化绝对值 >= thresholdPct 时，禁止 headline 宣称"轮动领跑"，改成口径变动警示，
 * 并在 meta.anomaly 留机器可读标记。纯函数，便于单测；原地返回同一个 brief。
 */
export function applyCaliberGuard(
  brief,
  { categoriesSnapshot = null, thresholdPct = CALIBER_ANOMALY_PCT } = {},
) {
  if (!brief || !brief.meta || !brief.rotation) return brief;

  const headlinedWindow = brief.meta.windowDefault;
  const win = brief.rotation.windows?.[headlinedWindow];
  const derived = Boolean(win?.derived);
  const changeById = new Map(
    (categoriesSnapshot?.rows ?? []).map((row) => [row.id, row.marketCapChange24hPct]),
  );

  const anomalies = (derived ? win?.rows ?? [] : [])
    .map((row) => {
      const change = changeById.get(row.id);
      if (!Number.isFinite(change) || Math.abs(change) < thresholdPct) return null;
      return { id: row.id, name: row.name, mcapChange24hPct: change, deltaPp: row.deltaPp };
    })
    .filter(Boolean);

  brief.meta.anomaly = {
    flagged: anomalies.length > 0,
    thresholdPct,
    window: derived ? headlinedWindow : null,
    categories: anomalies,
    note:
      '24h prior share is derived as market_cap / (1 + market_cap_change_24h/100); a category moving ' +
      `${thresholdPct}%+ in 24h can produce share movement from reclassification or newly listed coins, ` +
      'not from rotation. Not a rotation-leadership signal.',
  };

  if (!anomalies.length || !brief.headline) return brief;

  const text = String(brief.headline.text ?? '');
  const tailIndex = text.indexOf('；Solana');
  const survivalTail = tailIndex >= 0 ? text.slice(tailIndex).replace(/。$/, '') : '';
  const detail = anomalies
    .map((a) => `${a.name} 24h 市值 ${a.mcapChange24hPct >= 0 ? '+' : ''}${a.mcapChange24hPct}%（${a.deltaPp >= 0 ? '+' : ''}${a.deltaPp}pp）`)
    .join('、');
  brief.headline.text =
    `口径变动警示：${detail}，绝对值已超过 ${thresholdPct}%。24h 份额由 market_cap_change_24h 反推，` +
    `变化可能来自分类重划或新纳入币，不能据此判定为轮动领先${survivalTail}。`;
  brief.headline.gainer = null;
  brief.headline.loser = null;
  brief.headline.anomaly = brief.meta.anomaly;

  return brief;
}

function readArchives(dir) {
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  } catch {
    return [];
  }
  const docs = [];
  for (const file of files) {
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      if (doc && doc.date && Array.isArray(doc.pools)) docs.push(doc);
    } catch (err) {
      logger.warn(`归档 ${file} 读不了，已跳过：${err.message}`);
    }
  }
  return docs;
}

function toArchivePool(pool) {
  return {
    id: pool.id ?? `solana_${pool.address}`,
    address: pool.address,
    name: pool.name ?? null,
    dexId: pool.dexId ?? null,
    launchpad: pool.launchpad ?? 'unknown',
    createdAt: pool.createdAt ?? null,
    reserveUsd: round2(pool.reserveUsd),
    volume24hUsd: round2(pool.volume24hUsd),
    txns24h: num(pool.txns24h),
    priceUsd: pool.priceUsd ?? null,
    status: snapshotStatus(pool, DEFAULT_THRESHOLDS),
  };
}

function round2(v) {
  return Math.round(num(v) * 100) / 100;
}

async function fetchCategories(cg) {
  const res = await cg.categories();
  const rows = normalizeCategories(res.data);
  if (rows.length === 0) throw new Error('/coins/categories 返回空数组');
  return { takenAt: new Date(res.fetchedAt ?? Date.now()).toISOString(), rows };
}

async function fetchGlobal(cg) {
  const globalRes = await cg.global();
  const g = globalRes.data?.data ?? {};
  const totalMcap = num(g.total_market_cap?.usd);
  if (!(totalMcap > 0)) throw new Error('/global 缺少 data.total_market_cap.usd');
  return {
    totalMarketCapUsd: totalMcap,
    volume24hUsd: num(g.total_volume?.usd),
    marketCapChange24hPct:
      g.market_cap_change_percentage_24h_usd === undefined ||
      g.market_cap_change_percentage_24h_usd === null
        ? null
        : num(g.market_cap_change_percentage_24h_usd),
    btcDominancePct: num(g.market_cap_percentage?.btc),
  };
}

async function fetchNewPools(gt) {
  const byAddress = new Map();
  const pageErrors = [];
  let pagesFetched = 0;

  for (let page = 1; page <= pages; page += 1) {
    try {
      const res = await gt.newPools({ network: 'solana', page });
      const list = normalizePools(res.data, { network: 'solana' });
      pagesFetched += 1;
      let added = 0;
      for (const pool of list) {
        if (!byAddress.has(pool.address)) {
          byAddress.set(pool.address, pool);
          added += 1;
        }
      }
      if (verbose) logger.info(`new_pools 第 ${page} 页：${list.length} 条，新增 ${added}`);
      if (added === 0 && page > 1) break;
    } catch (err) {
      pageErrors.push({ page, message: err.message, status: err.status ?? null });
      logger.warn(`new_pools 第 ${page} 页失败：${err.message}`);
      if (!err.status || err.status === 401 || err.status === 403) break;
    }
  }

  const pools = [...byAddress.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return { pools, pageErrors, pagesFetched };
}

function computeCoverage(pools, pagesFetched, pageErrors) {
  const timed = pools.filter((p) => Number.isFinite(Date.parse(p.createdAt)));
  const times = timed.map((p) => Date.parse(p.createdAt));
  const oldest = times.length ? new Date(Math.min(...times)).toISOString() : null;
  const newest = times.length ? new Date(Math.max(...times)).toISOString() : null;
  const spanMinutes = times.length ? Math.round((Math.max(...times) - Math.min(...times)) / 60000) : null;
  const perHourEstimate =
    spanMinutes && spanMinutes >= 10 ? Math.round((timed.length / spanMinutes) * 60) : null;
  return {
    pagesRequested: pages,
    pagesFetched,
    pageErrors,
    pools: timed.length,
    observedPools: pools.length,
    oldestCreatedAt: oldest,
    newestCreatedAt: newest,
    spanMinutes,
    perHourEstimate,
    note: 'new_pools only returns the latest creations; coverage is the creation-time span actually captured, not a full day.',
  };
}

async function recheckCohorts(gt, archives, { limit }) {
  const merged = mergeArchivePools(archives);
  const observations = [];
  const missing = [];
  const errors = [];
  const targets = [];

  for (const horizon of [7, 14, 30]) {
    const created = addDays(today, -horizon);
    for (const pool of merged) {
      if (dayKey(pool.createdAt) === created) targets.push(pool);
    }
  }

  const unique = new Map(targets.map((p) => [p.address, p]));
  const list = [...unique.values()];
  const truncated = list.length > limit;

  for (const pool of list.slice(0, limit)) {
    try {
      const res = await gt.pool({ network: 'solana', address: pool.address });
      const [row] = normalizePools({ data: [res.data?.data] }, { network: 'solana' });
      if (!row) {
        missing.push(pool.address);
        continue;
      }
      observations.push({
        address: pool.address,
        observedAt: new Date().toISOString(),
        reserveUsd: round2(row.reserveUsd),
        volume24hUsd: round2(row.volume24hUsd),
        txns24h: num(row.txns24h),
        status: snapshotStatus(row, DEFAULT_THRESHOLDS),
      });
    } catch (err) {
      if (err.status === 404) missing.push(pool.address);
      else errors.push({ address: pool.address, message: err.message, status: err.status ?? null });
    }
  }

  return { observations, missing, errors, truncated, targets: list.length };
}

function mergeSameDay(existing, fresh) {
  if (!existing) return fresh;
  const byAddress = new Map();
  for (const pool of existing.pools ?? []) byAddress.set(pool.address, pool);
  for (const pool of fresh.pools ?? []) byAddress.set(pool.address, pool);
  const mergedPools = [...byAddress.values()];
  const rechecked = fresh.rechecked ?? existing.rechecked ?? {};
  const coverage = computeCoverage(
    mergedPools,
    fresh.coverage?.pagesFetched ?? existing.coverage?.pagesFetched ?? 0,
    fresh.coverage?.pageErrors ?? [],
  );
  const runs = [...(existing.coverage?.runs ?? []), { at: fresh.generatedAt, pools: fresh.pools.length }];
  return {
    ...existing,
    ...fresh,
    generatedAt: fresh.generatedAt,
    categories: fresh.categories ?? existing.categories ?? null,
    coverage: {
      ...coverage,
      runs,
      note: 'Same-day runs are unioned by pool address; coverage is recomputed over the union.',
    },
    pools: mergedPools,
    rechecked: {
      observed: [...(existing.rechecked?.observed ?? []), ...(rechecked.observed ?? [])],
      missing: [...new Set([...(existing.rechecked?.missing ?? []), ...(rechecked.missing ?? [])])],
      errors: [...(existing.rechecked?.errors ?? []), ...(rechecked.errors ?? [])],
      truncated: Boolean(rechecked.truncated),
    },
    source: { ...(existing.source ?? {}), ...(fresh.source ?? {}) },
  };
}

async function main() {
  if (!config.apiKey && !allowAnonymous && !onchainOnly) {
    console.error(missingKeyMessage(config));
    process.exit(1);
  }

  const keyLabel = config.apiKey ? maskKey(config.apiKey) : '(未设置)';
  console.log(`真数据快照 ${today}  tier=${config.tier}  key=${keyLabel}`);

  const archives = readArchives(archiveDir);
  const cg = createCoinGecko(config, { logger });
  const gt = createGeckoTerminal(config, { logger });

  let categoriesSnapshot = null;
  let globalStats = null;
  let cgFailed = false;

  if (!onchainOnly) {
    try {
      categoriesSnapshot = await fetchCategories(cg);
      console.log(`  CoinGecko 分类 ${categoriesSnapshot.rows.length} 个`);
    } catch (err) {
      cgFailed = Boolean(config.apiKey);
      logger.warn(`CoinGecko /coins/categories 失败：${err.message}`);
    }
    if (categoriesSnapshot) {
      try {
        globalStats = await fetchGlobal(cg);
        console.log(
          `  全市场市值 $${(globalStats.totalMarketCapUsd / 1e9).toFixed(2)}B，24h 成交 $${(
            globalStats.volume24hUsd / 1e9
          ).toFixed(2)}B`,
        );
      } catch (err) {
        logger.warn(`CoinGecko /global 失败：${err.message}`);
      }
    }
  } else {
    console.log('  --onchain-only：跳过 CoinGecko');
  }

  const { pools, pageErrors, pagesFetched } = await fetchNewPools(gt);
  const coverage = computeCoverage(pools, pagesFetched, pageErrors);
  if (pools.length === 0) {
    throw new Error('GeckoTerminal 没有返回新池，无法归档（检查网络或稍后重试）');
  }
  console.log(
    `  GeckoTerminal 新池 ${pools.length} 个 / ${pagesFetched} 页 / 覆盖 ${
      coverage.spanMinutes ?? '?'
    } 分钟`,
  );

  let rechecked = { observations: [], missing: [], errors: [], truncated: false, targets: 0 };
  if (!noRecheck) {
    rechecked = await recheckCohorts(gt, archives, { limit: maxRecheck });
    if (rechecked.targets > 0) {
      console.log(
        `  复检队列 ${rechecked.targets} 个（观测 ${rechecked.observations.length}，缺席 ${rechecked.missing.length}，错误 ${rechecked.errors.length}）`,
      );
    }
  }

  const archivePools = pools.map(toArchivePool);
  const observedAddresses = new Set(archivePools.map((p) => p.address));
  for (const obs of rechecked.observations) {
    if (!observedAddresses.has(obs.address)) {
      archivePools.push({
        id: `solana_${obs.address}`,
        address: obs.address,
        launchpad: 'unknown',
        poolRechecked: true,
        ...obs,
      });
      observedAddresses.add(obs.address);
    }
  }

  const freshDoc = {
    format: ARCHIVE_FORMAT,
    date: today,
    generatedAt: new Date().toISOString(),
    network: 'solana',
    source: {
      geckoterminal: 'https://api.geckoterminal.com/api/v2/networks/solana/new_pools',
      pagesFetched,
      pageErrors,
      coingecko: Boolean(categoriesSnapshot),
      tier: config.tier,
      keyed: Boolean(config.apiKey),
    },
    coverage: { ...coverage, runs: [{ at: new Date().toISOString(), pools: archivePools.length }] },
    categories: categoriesSnapshot,
    pools: archivePools,
    rechecked: {
      observed: rechecked.observations,
      missing: rechecked.missing,
      errors: rechecked.errors,
      truncated: rechecked.truncated,
    },
    thresholds: DEFAULT_THRESHOLDS,
    shareBasis: 'market cap',
  };

  const existingToday = archives.find((d) => d.date === today) ?? null;
  const mergedDoc = mergeSameDay(existingToday, freshDoc);
  const allDocs = [...archives.filter((d) => d.date !== today), mergedDoc];

  if (!noArchive) {
    const target = path.join(archiveDir, `${today}.json`);
    writeJsonAtomic(target, mergedDoc);
    console.log(`  归档 ${path.relative(process.cwd(), target)}（${mergedDoc.pools.length} 个池）`);
  }

  const brief = applyCaliberGuard(
    buildLiveBrief({
      now,
      categoriesSnapshot,
      archiveDocs: allDocs,
      pools: mergeArchivePools(allDocs),
      snapshotsToday: mergedDoc.pools.filter((p) => !p.poolRechecked),
      longTail: {
        available: false,
        reason: 'definition-pending',
        note: 'The public /global total_market_cap is not comparable with the sum of the top 500 coins (it is lower), so a naive subtraction gives 0. A dedicated long-tail universe definition is needed before publishing this KPI.',
      },
      global: globalStats,
      coverage: mergedDoc.coverage,
      config: { tier: config.tier, keyed: Boolean(config.apiKey) },
      edition,
      topN: LIVE_DEFAULTS.topN,
      thresholds: DEFAULT_THRESHOLDS,
    }),
    { categoriesSnapshot },
  );

  writeJsonAtomic(outPath, brief);
  console.log(`  日报 ${path.relative(process.cwd(), outPath)}`);
  console.log(
    `  24h 轮动 ${
      brief.rotation.windows['24h'].available
        ? `${brief.rotation.windows['24h'].rows.length} 行，分母 $${(
            brief.rotation.windows['24h'].denominatorUsd / 1e9
          ).toFixed(2)}B（${brief.rotation.universe?.tracked ?? '?'} 个跟踪叙事市值和）`
        : `不可用（${brief.rotation.windows['24h'].reason}）`
    }`,
  );
  console.log(
    `  7d 轮动 ${
      brief.rotation.windows['7d'].available
        ? `可用（实际跨度 ${brief.rotation.windows['7d'].actualWindowDays} 天）`
        : `积累中，最早 ${brief.rotation.windows['7d'].earliestAvailableDate}`
    }`,
  );
  console.log(
    `  7d 存活率 ${
      brief.survival.available
        ? `${brief.survival.survivalRate}%（n=${brief.survival.n}）`
        : `积累中，最早 ${brief.survival.earliestAvailableDate}`
    }`,
  );
  console.log(
    `  当日快照 新池 ${brief.snapshot.pools.total}，观测时达标（alive） ${brief.snapshot.pools.alive}（${brief.snapshot.pools.aliveRatePct}%）`,
  );

  if (brief.meta.anomaly?.flagged) {
    const names = brief.meta.anomaly.categories.map((a) => `${a.name} ${a.mcapChange24hPct}%`).join(', ');
    logger.warn(`口径警示：${names} 的 24h 市值变化超过 ${CALIBER_ANOMALY_PCT}%，headline 已改为口径变动警示，不宣称轮动领跑`);
  }

  if (cgFailed) {
    console.error('CoinGecko 请求失败：已写出部分快照（rotation.available=false），请检查 key/tier。');
    process.exit(1);
  }
}

// 仅直接运行时执行；被测试 import 时不发请求、不写文件。
const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH);

if (invokedDirectly) {
  main().catch((err) => {
    const hint = err?.status === 401 || err?.status === 403 ? '（key 无效或档位不匹配）' : '';
    console.error(`失败：${err.message}${hint}`);
    if (verbose) console.error(err.stack);
    else console.error('加 --verbose 看详细堆栈；geckoterminal 公开接口可用 --onchain-only 单独验证。');
    process.exit(1);
  });
}
