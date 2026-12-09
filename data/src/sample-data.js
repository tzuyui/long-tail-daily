// 示例数据生成器：固定种子 -> 固定数据，用于无 key 时的开发、自测与前端联调。
// 生成的结构与真实端点归一化后的结构完全一致，切真数据时上层代码不用改。
import { addDays, dayKey, round, daysBetween } from './util.js';

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SECTORS = [
  { id: 'artificial-intelligence', name: 'AI', base: 9.4e9, drift: 0.022, vol: 0.035 },
  { id: 'decentralized-physical-infrastructure-network', name: 'DePIN', base: 5.2e9, drift: 0.006, vol: 0.03 },
  { id: 'payments', name: 'Payments', base: 4.6e9, drift: 0.009, vol: 0.025 },
  { id: 'real-world-assets', name: 'RWA', base: 3.9e9, drift: 0.013, vol: 0.024 },
  { id: 'meme-token', name: 'Meme', base: 6.6e9, drift: -0.017, vol: 0.05 },
  { id: 'decentralized-finance-defi', name: 'DeFi', base: 7.2e9, drift: 0.002, vol: 0.018 },
  { id: 'gaming', name: 'Gaming', base: 2.3e9, drift: -0.006, vol: 0.04 },
  { id: 'liquid-staking-tokens', name: 'LST', base: 3.1e9, drift: 0.001, vol: 0.015 },
  { id: 'decentralized-exchanges', name: 'DEX', base: 2.7e9, drift: 0.004, vol: 0.028 },
  { id: 'ai-meme', name: 'AI Meme', base: 1.1e9, drift: 0.03, vol: 0.09 },
];

// 存活曲线锚点：day -> 仍存活概率。launchpad 差异要明显，图表才有信息量。
const LAUNCHPADS = [
  { dexId: 'pump-fun', weight: 0.34, day7: 0.24, day30: 0.07, medianLiquidity: 11000 },
  { dexId: 'pumpswap', weight: 0.16, day7: 0.34, day30: 0.12, medianLiquidity: 18000 },
  { dexId: 'raydium', weight: 0.14, day7: 0.58, day30: 0.3, medianLiquidity: 52000 },
  { dexId: 'meteora', weight: 0.12, day7: 0.52, day30: 0.26, medianLiquidity: 46000 },
  { dexId: 'orca', weight: 0.08, day7: 0.67, day30: 0.41, medianLiquidity: 88000 },
  { dexId: 'believe', weight: 0.1, day7: 0.19, day30: 0.05, medianLiquidity: 9000 },
  { dexId: 'moonshot', weight: 0.06, day7: 0.31, day30: 0.11, medianLiquidity: 15000 },
];

const LABELS = {
  'pump-fun': 'pump.fun',
  pumpswap: 'PumpSwap',
  raydium: 'Raydium',
  meteora: 'Meteora',
  orca: 'Orca',
  believe: 'Believe',
  moonshot: 'Moonshot',
};

function gaussian(rng) {
  const u = Math.max(rng(), 1e-9);
  const v = Math.max(rng(), 1e-9);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function randomAddress(rng, length = 44) {
  let out = '';
  for (let i = 0; i < length; i += 1) out += BASE58[Math.floor(rng() * BASE58.length)];
  return out;
}

/** 分段 log 线性插值：保证曲线单调、day7/day30 命中锚点。 */
function survivalProbability(launchpad, day) {
  const anchors = [
    [0, 1],
    [1, 0.86],
    [7, launchpad.day7],
    [30, launchpad.day30],
    [90, Math.max(0.005, launchpad.day30 * 0.32)],
  ];
  if (day <= 0) return 1;
  for (let i = 1; i < anchors.length; i += 1) {
    const [d1, p1] = anchors[i];
    if (day <= d1) {
      const [d0, p0] = anchors[i - 1];
      const t = (day - d0) / (d1 - d0);
      return Math.exp(Math.log(p0) + (Math.log(p1) - Math.log(p0)) * t);
    }
  }
  return anchors[anchors.length - 1][1];
}

function pickLaunchpad(rng) {
  let r = rng();
  for (const lp of LAUNCHPADS) {
    if (r < lp.weight) return lp;
    r -= lp.weight;
  }
  return LAUNCHPADS[LAUNCHPADS.length - 1];
}

function buildCategories({ rng, startDate, endDate }) {
  const state = SECTORS.map((s) => ({ ...s, value: s.base }));
  const totalDays = daysBetween(startDate, endDate) + 1;

  // 最后三天给 AI/AI Meme 一波拉升、Meme 回撤：保证 7 日轮动图有明确故事。
  const shockDays = new Map([
    [totalDays - 3, 0.015],
    [totalDays - 2, 0.03],
    [totalDays - 1, 0.08],
  ]);

  const snapshots = [];
  for (let d = 0; d < totalDays; d += 1) {
    if (d > 0) {
      for (const s of state) {
        // drift/vol 按"周"给的，日均摊到 7 天。
        let step = s.drift / 7 + (s.vol / Math.sqrt(7)) * gaussian(rng);
        const shock = shockDays.get(d) ?? 0;
        if (s.id === 'artificial-intelligence' || s.id === 'ai-meme') step += shock;
        if (s.id === 'meme-token') step -= shock * 1.15;
        s.value = Math.max(1e7, s.value * Math.exp(step));
      }
    }
    const takenAt = `${addDays(startDate, d)}T00:00:00.000Z`;
    const prev = snapshots[snapshots.length - 1];
    snapshots.push({
      takenAt,
      categories: state.map((s, i) => {
        const prevValue = prev?.categories[i]?.marketCapUsd ?? s.value;
        return {
          id: s.id,
          name: s.name,
          marketCapUsd: Math.round(s.value),
          volume24hUsd: Math.round(s.value * (0.03 + rng() * 0.05)),
          marketCapChange24hPct: prev ? round(((s.value - prevValue) / prevValue) * 100, 2) : 0,
        };
      }),
    });
  }

  return snapshots;
}

function buildPools({ rng, startDate, endDate, poolsPerDay }) {
  const pools = [];
  const totalDays = daysBetween(startDate, endDate) + 1;

  for (let d = 0; d < totalDays; d += 1) {
    const createdDate = addDays(startDate, d);
    const count = Math.max(4, Math.round(poolsPerDay * (0.75 + rng() * 0.5)));

    for (let i = 0; i < count; i += 1) {
      const lp = pickLaunchpad(rng);
      const address = randomAddress(rng);
      const launchReserve = Math.exp(Math.log(lp.medianLiquidity) + 0.85 * gaussian(rng));
      const u = rng();
      const dormantFromDay = rng() < 0.09 ? Math.max(1, Math.floor(rng() * 12)) : null;

      // 单一 u 决定死亡日：存活到第 d 天的概率正好等于 survivalProbability(d)。
      let deathDay = null;
      for (let day = 1; day <= 90; day += 1) {
        if (u > survivalProbability(lp, day)) {
          deathDay = day;
          break;
        }
      }

      const history = [];
      let reserve = launchReserve;
      let price = Math.exp(-11 + 2.4 * gaussian(rng));

      for (let offset = 0; offset < totalDays - d; offset += 1) {
        if (deathDay !== null && offset >= deathDay) break;
        if (offset > 0) {
          reserve *= Math.exp(-0.018 + 0.12 * gaussian(rng));
          reserve = Math.max(35, reserve);
          price *= Math.exp(-0.02 + 0.4 * gaussian(rng));
        }
        const dormant = dormantFromDay !== null && offset >= dormantFromDay;
        const volume = dormant ? 0 : reserve * Math.exp(-2.2 + 0.9 * gaussian(rng));
        const txns = dormant ? 0 : Math.max(1, Math.round(volume / (40 + rng() * 120)));
        const date = addDays(createdDate, offset);

        history.push({
          date,
          reserveUsd: Math.round(reserve),
          volume24hUsd: Math.round(volume),
          txns24h: txns,
          priceUsd: round(price, 8),
        });
      }

      pools.push({
        id: `solana_${address}`,
        network: 'solana',
        address,
        name: `TOKEN${(pools.length % 9973).toString(36).toUpperCase()} / SOL`,
        dexId: lp.dexId,
        launchpad: LABELS[lp.dexId] ?? lp.dexId,
        createdAt: `${createdDate}T${String(Math.floor(rng() * 24)).padStart(2, '0')}:${String(Math.floor(rng() * 60)).padStart(2, '0')}:00Z`,
        history,
      });
    }
  }

  return pools;
}

/**
 * @returns {{meta:object, categories:Array, pools:Array}}
 */
export function generateSampleDataset({
  seed = 20261206,
  days = 40,
  poolsPerDay = 50,
  endDate = '2026-12-05',
} = {}) {
  const rng = mulberry32(seed);
  const end = dayKey(endDate);
  if (!end) throw new Error(`endDate 非法: ${endDate}`);
  if (days < 8) throw new Error(`days 至少 8（要覆盖 7 日轮动窗口），收到 ${days}`);
  const startDate = addDays(end, -(days - 1));

  const categories = buildCategories({ rng, startDate, endDate: end });
  const pools = buildPools({ rng, startDate, endDate: end, poolsPerDay });

  return {
    meta: {
      source: 'sample',
      generator: 'sample-data v1',
      seed,
      generatedAt: `${end}T00:00:00.000Z`,
      startDate,
      endDate: end,
      network: 'solana',
      poolsPerDay,
      days,
      note: '合成数据，仅用于开发/自测；结构与真实端点归一化后一致，不可当作市场事实引用。',
    },
    categories,
    pools,
  };
}

export function summarizeDataset(dataset) {
  const pools = dataset?.pools ?? [];
  const dailyCounts = new Map();
  for (const pool of pools) {
    const day = dayKey(pool.createdAt);
    dailyCounts.set(day, (dailyCounts.get(day) ?? 0) + 1);
  }
  const observations = pools.reduce((sum, p) => sum + (p.history?.length ?? 0), 0);
  const launchpads = new Set(pools.map((p) => p.launchpad));
  return {
    categorySnapshots: dataset?.categories?.length ?? 0,
    pools: pools.length,
    observations,
    launchpads: [...launchpads].sort(),
    days: dailyCounts.size,
    avgPoolsPerDay: dailyCounts.size ? round(pools.length / dailyCounts.size, 1) : 0,
    dataThrough: dataset?.meta?.endDate ?? null,
  };
}
