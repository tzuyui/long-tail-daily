// 指标纯函数：板块轮动 + 新池存活率 + 一句话结论。
// 约定：本文件不读文件、不发请求、不看时钟；输入输出都是普通对象，便于单测与复算。
import { num, round, median, dayKey, addDays, daysBetween } from './util.js';

export const DEFAULT_THRESHOLDS = Object.freeze({
  minReserveUsd: 1000, // 池内流动性下限
  minVolume24hUsd: 100, // 24h 成交量下限
  minTxns24h: 1, // 或至少 1 笔交易
});

const asList = (input) => (Array.isArray(input) ? input : input?.categories ?? []);

function indexById(list, idKey) {
  const map = new Map();
  for (const item of list) {
    const id = item?.[idKey];
    if (id !== undefined && id !== null && !map.has(id)) map.set(id, item);
  }
  return map;
}

function rankMap(list, idKey, valueKey) {
  const sorted = [...list].sort((a, b) => num(b[valueKey]) - num(a[valueKey]));
  const ranks = new Map();
  sorted.forEach((item, i) => ranks.set(item[idKey], i + 1));
  return ranks;
}

/** 份额：分母是"所给分类市值之和"，不是全市场市值。调用方需在文案里说明口径。 */
export function withShares(items, { idKey = 'id', valueKey = 'marketCapUsd' } = {}) {
  const list = asList(items);
  const totalUsd = list.reduce((sum, item) => sum + Math.max(0, num(item[valueKey])), 0);
  const rows = list.map((item) => {
    const value = Math.max(0, num(item[valueKey]));
    return { ...item, sharePct: totalUsd > 0 ? round((value / totalUsd) * 100, 2) : 0 };
  });
  return { totalUsd, rows };
}

/**
 * 板块轮动：两个时点的分类快照 -> 每个分类的份额变化（pp）与排名变化。
 * @returns {{rows: Array, totalPrevUsd:number, totalCurrUsd:number,
 *            prevCount:number, currCount:number, prevTakenAt:string|null, currTakenAt:string|null}}
 */
export function sectorRotation(prevInput, currInput, opts = {}) {
  const { idKey = 'id', nameKey = 'name', valueKey = 'marketCapUsd' } = opts;
  const prevList = asList(prevInput);
  const currList = asList(currInput);
  const prev = indexById(prevList, idKey);
  const curr = indexById(currList, idKey);

  const totalPrevUsd = prevList.reduce((s, it) => s + Math.max(0, num(it[valueKey])), 0);
  const totalCurrUsd = currList.reduce((s, it) => s + Math.max(0, num(it[valueKey])), 0);
  const rankPrev = rankMap(prevList, idKey, valueKey);
  const rankCurr = rankMap(currList, idKey, valueKey);

  const ids = [...new Set([...prev.keys(), ...curr.keys()])];

  const rows = ids.map((id) => {
    const p = prev.get(id);
    const c = curr.get(id);
    const prevVal = p ? Math.max(0, num(p[valueKey])) : 0;
    const currVal = c ? Math.max(0, num(c[valueKey])) : 0;
    const sharePrevRaw = totalPrevUsd > 0 ? (prevVal / totalPrevUsd) * 100 : 0;
    const shareCurrRaw = totalCurrUsd > 0 ? (currVal / totalCurrUsd) * 100 : 0;
    const rankPrevVal = p ? rankPrev.get(id) ?? null : null;
    const rankCurrVal = c ? rankCurr.get(id) ?? null : null;

    return {
      id,
      name: c?.[nameKey] ?? p?.[nameKey] ?? id,
      marketCapPrevUsd: prevVal,
      marketCapCurrUsd: currVal,
      sharePrevPct: round(sharePrevRaw, 2),
      shareCurrPct: round(shareCurrRaw, 2),
      deltaPp: round(shareCurrRaw - sharePrevRaw, 2),
      mcapChangePct: prevVal > 0 ? round(((currVal - prevVal) / prevVal) * 100, 2) : null,
      rankPrev: rankPrevVal,
      rankCurr: rankCurrVal,
      rankChange:
        rankPrevVal !== null && rankCurrVal !== null ? rankPrevVal - rankCurrVal : null, // 正数=排名上升
    };
  });

  rows.sort((a, b) => b.deltaPp - a.deltaPp || b.shareCurrPct - a.shareCurrPct);

  return {
    rows,
    totalPrevUsd,
    totalCurrUsd,
    prevCount: prevList.length,
    currCount: currList.length,
    prevTakenAt: prevInput?.takenAt ?? null,
    currTakenAt: currInput?.takenAt ?? null,
  };
}

/** 涨得最多 / 跌得最多的各 n 个板块。 */
export function topRotations(rotation, n = 3) {
  const rows = rotation?.rows ?? [];
  const gainers = rows.filter((r) => r.deltaPp > 0).slice(0, n);
  const losers = rows
    .filter((r) => r.deltaPp < 0)
    .slice(-n)
    .reverse();
  return { gainers, losers };
}

/** 单个池在指定日期的状态。missing 表示当日没有观测（可能已死，也可能没抓到）。 */
export function poolState(pool, date, thresholds = DEFAULT_THRESHOLDS) {
  const created = dayKey(pool?.createdAt);
  const target = dayKey(date);
  if (!target) return { date: null, status: 'unknown' };
  if (!created) return { date: target, status: 'unknown' };
  if (daysBetween(created, target) < 0) return { date: target, status: 'unborn' };

  const history = Array.isArray(pool.history) ? pool.history : [];
  const observation = history.find((row) => dayKey(row.date) === target) ?? null;
  if (!observation) return { date: target, status: 'missing' };

  const reserveUsd = num(observation.reserveUsd);
  const volume24hUsd = num(observation.volume24hUsd);
  const txns24h = num(observation.txns24h);
  const liquid = reserveUsd >= num(thresholds.minReserveUsd, 0);
  const traded =
    volume24hUsd >= num(thresholds.minVolume24hUsd, 0) || txns24h >= num(thresholds.minTxns24h, 0);

  return {
    date: target,
    status: liquid && traded ? 'alive' : 'dormant',
    reserveUsd,
    volume24hUsd,
    txns24h,
  };
}

export function selectCohort(pools, cohortDate) {
  const key = dayKey(cohortDate);
  if (!key) throw new Error('selectCohort 需要合法的 cohortDate');
  return (pools ?? []).filter((pool) => dayKey(pool?.createdAt) === key);
}

/** 这一天到底有没有采集到数据（任意池有观测即视为采到了）。 */
export function hasObservationsOn(pools, date) {
  const key = dayKey(date);
  if (!key) return false;
  return (pools ?? []).some((pool) => (pool.history ?? []).some((row) => dayKey(row.date) === key));
}

/** 数据覆盖到哪一天，用来避免把"还没到那天"误判成"池子死了"。 */
export function latestObservationDate(pools) {
  let latest = null;
  for (const pool of pools ?? []) {
    for (const row of pool.history ?? []) {
      const key = dayKey(row.date);
      if (key && (!latest || key > latest)) latest = key;
    }
  }
  return latest;
}

/** 池子在"出生后第 ageDays 天"的状态。 */
export function poolStateAtAge(pool, ageDays, thresholds = DEFAULT_THRESHOLDS) {
  const created = dayKey(pool?.createdAt);
  if (!created) return { date: null, status: 'unknown' };
  return poolState(pool, addDays(created, ageDays), thresholds);
}

/** 用一个集合回答"哪些日期确实采到了数据"，避免逐次全量扫描。 */
function observationDateSet(pools) {
  const dates = new Set();
  for (const pool of pools ?? []) {
    for (const row of pool.history ?? []) {
      const key = dayKey(row.date);
      if (key) dates.add(key);
    }
  }
  return dates;
}

/**
 * 统一的统计口径：
 * - covered = 目标日有采集记录的池（分母）
 * - uncovered = 目标日压根没采集的池（剔除，不当作死亡）
 * - alive / dormant / missing = covered 里的三种结局
 * - 只有整组 missing（那天采到了、池子全没了）才算 0%，不是 null
 */
function summarize(entries, { thresholds = DEFAULT_THRESHOLDS, coveredDates }) {
  let alive = 0;
  let dormant = 0;
  let missing = 0;
  let uncovered = 0;
  const retentions = [];

  for (const { pool, targetDate } of entries) {
    if (!coveredDates.has(targetDate)) {
      uncovered += 1;
      continue;
    }
    const state = poolState(pool, targetDate, thresholds);
    if (state.status === 'alive') {
      alive += 1;
      const launch = poolState(pool, dayKey(pool.createdAt), thresholds);
      const baseReserve = num(launch.reserveUsd);
      if (baseReserve > 0) retentions.push((state.reserveUsd / baseReserve) * 100);
    } else if (state.status === 'dormant') {
      dormant += 1;
    } else {
      missing += 1;
    }
  }

  const n = alive + dormant + missing;
  return {
    n,
    alive,
    dormant,
    missing,
    uncovered,
    available: n > 0,
    survivalRate: n > 0 ? round((alive / n) * 100, 2) : null,
    retentionMedianPct: retentions.length ? round(median(retentions), 2) : null,
  };
}

const EMPTY_SURVIVAL = {
  n: 0,
  alive: 0,
  dormant: 0,
  missing: 0,
  uncovered: 0,
  survivalRate: null,
  retentionMedianPct: null,
  available: false,
  reason: null,
};

/**
 * 单日队列存活率：cohortDate 当天创建的新池，在 cohortDate + horizonDays 那天还有多少活着。
 * @returns {{available:boolean, reason?:string, cohortDate:string, targetDate:string,
 *            n:number, alive:number, dormant:number, missing:number,
 *            survivalRate:number|null, retentionMedianPct:number|null}}
 */
export function cohortSurvival(
  pools,
  { cohortDate, horizonDays = 7, thresholds = DEFAULT_THRESHOLDS, dataThrough = null, universe = null } = {},
) {
  const cohortKey = dayKey(cohortDate);
  if (!cohortKey) throw new Error('cohortSurvival 需要合法的 cohortDate');

  const targetDate = addDays(cohortKey, horizonDays);
  const cohort = selectCohort(pools, cohortKey);
  const base = { ...EMPTY_SURVIVAL, cohortDate: cohortKey, targetDate, horizonDays };

  if (cohort.length === 0) return { ...base, reason: 'empty-cohort' };
  if (dataThrough && targetDate > dayKey(dataThrough)) {
    return { ...base, uncovered: cohort.length, reason: 'beyond-data' };
  }

  const summary = summarize(
    cohort.map((pool) => ({ pool, targetDate })),
    { thresholds, coveredDates: observationDateSet(universe ?? pools) },
  );
  if (!summary.available) return { ...base, ...summary, reason: 'no-observation' };
  return { ...base, ...summary };
}

/** 取一段创建日期窗口 [anchor-horizon-bucket+1, anchor-horizon]。 */
export function selectBucket(pools, { anchorDate, horizonDays = 7, bucketDays = 7 } = {}) {
  const anchor = dayKey(anchorDate);
  if (!anchor) throw new Error('selectBucket 需要合法的 anchorDate');
  const endDate = addDays(anchor, -horizonDays);
  const startDate = addDays(endDate, -(bucketDays - 1));
  return {
    startDate,
    endDate,
    pools: (pools ?? []).filter((pool) => {
      const created = dayKey(pool?.createdAt);
      return created && created >= startDate && created <= endDate;
    }),
  };
}

/**
 * 滚动窗口队列存活率：把"h 天前那一周"创建的池按各自的 h 天龄统计。
 * 单日队列在 30 天口径下往往只剩几十个样本，波动大到没法上日报；滚 7 天能稳住。
 */
export function bucketSurvival(
  pools,
  { anchorDate, horizonDays = 7, bucketDays = 7, thresholds = DEFAULT_THRESHOLDS, dataThrough = null } = {},
) {
  const anchor = dayKey(anchorDate) ?? latestObservationDate(pools);
  if (!anchor) throw new Error('bucketSurvival 需要 anchorDate，或能从池数据推断出最新观测日');

  const { startDate, endDate, pools: bucket } = selectBucket(pools, { anchorDate: anchor, horizonDays, bucketDays });
  const base = {
    ...EMPTY_SURVIVAL,
    anchorDate: anchor,
    startDate,
    endDate,
    horizonDays,
    bucketDays,
  };

  if (bucket.length === 0) return { ...base, reason: 'empty-bucket' };
  if (dataThrough && endDate > dayKey(dataThrough)) {
    return { ...base, uncovered: bucket.length, reason: 'beyond-data' };
  }

  const summary = summarize(
    bucket.map((pool) => ({ pool, targetDate: addDays(dayKey(pool.createdAt), horizonDays) })),
    { thresholds, coveredDates: observationDateSet(pools) },
  );
  if (!summary.available) return { ...base, ...summary, reason: 'no-observation' };
  return { ...base, ...summary };
}

export function survivalCurve(pools, { cohortDate, horizons = [1, 3, 7, 14, 30], ...rest } = {}) {
  const rows = horizons.map((horizonDays) => cohortSurvival(pools, { cohortDate, horizonDays, ...rest }));
  return {
    cohortDate: dayKey(cohortDate),
    n: rows[0]?.n ?? 0,
    rows,
  };
}

const groupKeyOf = (pool) => pool.launchpad ?? pool.dexId ?? 'unknown';

/** 把一批池按 launchpad 分组，各自算一次存活率。measure 决定用单日队列还是滚动窗口。 */
function groupSurvival(population, measure) {
  const groups = new Map();
  for (const pool of population) {
    const key = groupKeyOf(pool);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(pool);
  }

  return [...groups.entries()]
    .map(([launchpad, subset]) => {
      const row = measure(subset);
      return {
        launchpad,
        n: row.n,
        alive: row.alive,
        dormant: row.dormant,
        missing: row.missing,
        uncovered: row.uncovered,
        survivalRate: row.survivalRate,
        retentionMedianPct: row.retentionMedianPct,
        available: row.available,
      };
    })
    .filter((row) => row.n > 0)
    .sort((a, b) => b.n - a.n || (b.survivalRate ?? -1) - (a.survivalRate ?? -1));
}

/** 按 launchpad（= dex）分组、单个队列的存活率。 */
export function survivalByLaunchpad(pools, { cohortDate, horizonDays = 7, thresholds, dataThrough } = {}) {
  const cohort = selectCohort(pools, cohortDate);
  const rows = groupSurvival(cohort, (subset) =>
    cohortSurvival(subset, { cohortDate, horizonDays, thresholds, dataThrough, universe: pools }),
  );
  const overall = cohortSurvival(pools, { cohortDate, horizonDays, thresholds, dataThrough, universe: pools });
  return { cohortDate: dayKey(cohortDate), horizonDays, overall, rows };
}

/** 按 launchpad 分组、滚动窗口的存活率（日报表格用这个）。 */
export function bucketSurvivalByLaunchpad(
  pools,
  { anchorDate, horizonDays = 7, bucketDays = 7, thresholds, dataThrough = null } = {},
) {
  const anchor = dayKey(anchorDate) ?? latestObservationDate(pools);
  if (!anchor) throw new Error('bucketSurvivalByLaunchpad 需要 anchorDate，或能推断出最新观测日');

  const { startDate, endDate, pools: bucket } = selectBucket(pools, { anchorDate: anchor, horizonDays, bucketDays });
  const rows = groupSurvival(bucket, (subset) =>
    bucketSurvival(subset, { anchorDate: anchor, horizonDays, bucketDays, thresholds, dataThrough }),
  );
  const overall = bucketSurvival(pools, { anchorDate: anchor, horizonDays, bucketDays, thresholds, dataThrough });
  return { anchorDate: anchor, startDate, endDate, horizonDays, bucketDays, overall, rows };
}

/**
 * 仪表盘表格：每个 launchpad 在 7d / 30d 的存活率。
 * 每一列用各自的时间窗：7d 看 7 天前那一周，30d 看 30 天前那一周，
 * 否则 30 日存活率要等 30 天才有数。列里带上窗口日期，避免被读成同一批池。
 */
export function survivalMatrix(pools, { through, horizons = [7, 30], bucketDays = 7, thresholds } = {}) {
  const throughKey = dayKey(through) ?? latestObservationDate(pools);
  if (!throughKey) throw new Error('survivalMatrix 需要 through，或能从池数据推断出最新观测日');

  const perHorizon = horizons.map((horizonDays) => {
    const block = bucketSurvivalByLaunchpad(pools, {
      anchorDate: throughKey,
      horizonDays,
      bucketDays,
      thresholds,
      dataThrough: throughKey,
    });
    return { horizonDays, block };
  });

  const launchpads = new Set();
  for (const { block } of perHorizon) for (const row of block.rows) launchpads.add(row.launchpad);

  const rows = [...launchpads].map((launchpad) => ({
    launchpad,
    cells: perHorizon.map(({ horizonDays, block }) => {
      const hit = block.rows.find((r) => r.launchpad === launchpad);
      return {
        horizonDays,
        startDate: block.startDate,
        endDate: block.endDate,
        n: hit?.n ?? 0,
        survivalRate: hit?.survivalRate ?? null,
      };
    }),
  }));

  const totalN = (row) => row.cells.reduce((sum, c) => sum + c.n, 0);
  rows.sort((a, b) => totalN(b) - totalN(a) || (b.cells[0]?.survivalRate ?? -1) - (a.cells[0]?.survivalRate ?? -1));

  return {
    through: throughKey,
    horizons,
    bucketDays,
    columns: perHorizon.map(({ horizonDays, block }) => ({
      horizonDays,
      startDate: block.startDate,
      endDate: block.endDate,
      n: block.overall.n,
      survivalRate: block.overall.survivalRate,
      available: block.overall.available,
    })),
    rows,
  };
}

/** 确定性文案：不调模型，数字全部来自入参，方便回归比对。 */
export function buildHeadline({ rotation, survival, windowDays = 7 } = {}) {
  const parts = [];
  const rows = rotation?.rows ?? [];
  const gainer = rows.find((r) => r.deltaPp > 0) ?? null;
  const loser = [...rows].reverse().find((r) => r.deltaPp < 0) ?? null;

  if (gainer) {
    parts.push(
      `过去${windowDays}天，${gainer.name} 板块份额 +${gainer.deltaPp}pp 至 ${gainer.shareCurrPct}%，领跑`,
    );
  } else {
    parts.push(`过去${windowDays}天，没有板块份额净增长`);
  }

  if (loser) {
    parts.push(`${loser.name} 份额 ${loser.deltaPp}pp 至 ${loser.shareCurrPct}%`);
  }

  let text = parts.join('；');

  if (survival?.available) {
    const ret = survival.retentionMedianPct === null ? '' : `，流动性留存中位数 ${survival.retentionMedianPct}%`;
    text += `；Solana 新池 ${survival.horizonDays} 日存活率 ${survival.survivalRate}%（n=${survival.n}）${ret}`;
  } else {
    text += `；Solana 新池 ${survival?.horizonDays ?? windowDays} 日存活率数据不足`;
  }

  return { text: `${text}。`, gainer, loser, survival: survival?.available ? survival : null };
}

/** 取 curr 之前、日期最接近的窗口起点快照（归档有缺口时也不会算错窗口）。 */
export function pickWindowStart(snapshots, curr, windowDays) {
  const currKey = dayKey(curr?.takenAt);
  if (!currKey) throw new Error('快照缺少 takenAt');
  const target = addDays(currKey, -windowDays);
  const candidates = snapshots
    .filter((s) => dayKey(s?.takenAt) && dayKey(s.takenAt) < currKey && dayKey(s.takenAt) <= target)
    .sort((a, b) => (dayKey(a.takenAt) < dayKey(b.takenAt) ? 1 : -1));
  return candidates[0] ?? snapshots[0];
}

/** 一次算完日报需要的全部数字。 */
export function buildBrief({
  categories,
  pools,
  windowDays = 7,
  horizons = [1, 3, 7, 14, 30],
  thresholds = DEFAULT_THRESHOLDS,
  dataThrough = null,
} = {}) {
  const snapshots = asList(categories);
  if (snapshots.length < 2) throw new Error('buildBrief 需要至少两个分类快照');

  const curr = snapshots[snapshots.length - 1];
  const prev = pickWindowStart(snapshots, curr, windowDays);
  if (prev === curr) throw new Error(`没有 ${windowDays} 天前的分类快照，无法计算轮动`);

  const rotation = sectorRotation(prev, curr);
  const actualWindowDays = daysBetween(dayKey(prev.takenAt), dayKey(curr.takenAt));

  const poolList = pools ?? [];
  const through = dataThrough ?? latestObservationDate(poolList) ?? dayKey(curr.takenAt);

  const survival = bucketSurvival(poolList, {
    anchorDate: through,
    horizonDays: windowDays,
    bucketDays: 7,
    thresholds,
    dataThrough: through,
  });
  // 存活曲线看同一批池随年龄怎么掉；日报的 7/30 天读数用滚动窗口，见 survival。
  const curveCohortDate = addDays(through, -Math.max(...horizons));
  const curve = survivalCurve(poolList, {
    cohortDate: curveCohortDate,
    horizons,
    thresholds,
    dataThrough: through,
    universe: poolList,
  });
  const byLaunchpad = survivalMatrix(poolList, { through, horizons, thresholds, bucketDays: 7 });

  return {
    meta: {
      windowDays,
      actualWindowDays,
      prevTakenAt: prev.takenAt ?? null,
      currTakenAt: curr.takenAt ?? null,
      poolsThrough: through,
      dataThrough: through,
      survivalWindow: { startDate: survival.startDate, endDate: survival.endDate, bucketDays: survival.bucketDays },
      curveCohortDate,
      thresholds,
      shareBasis: 'sum-of-listed-categories',
    },
    rotation,
    top: topRotations(rotation, 3),
    survival,
    curve,
    byLaunchpad,
    headline: buildHeadline({ rotation, survival, windowDays: actualWindowDays }),
  };
}
