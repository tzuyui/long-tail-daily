import test from 'node:test';
import assert from 'node:assert/strict';
import {
  withShares,
  bucketSurvival,
  survivalMatrix,
  sectorRotation,
  topRotations,
  poolState,
  cohortSurvival,
  survivalCurve,
  survivalByLaunchpad,
  buildHeadline,
  buildBrief,
  DEFAULT_THRESHOLDS,
} from '../src/metrics.js';

const cat = (id, marketCapUsd, name = id) => ({ id, name, marketCapUsd });
const pool = (id, launchpad, createdAt, history) => ({ id, launchpad, createdAt, history });
const obs = (date, reserveUsd, volume24hUsd = 500, txns24h = 10) => ({ date, reserveUsd, volume24hUsd, txns24h });

test('withShares：份额按给定分类市值之和归一', () => {
  const { totalUsd, rows } = withShares([cat('a', 60), cat('b', 40)]);
  assert.equal(totalUsd, 100);
  assert.deepEqual(rows.map((r) => r.sharePct), [60, 40]);
});

test('withShares：总量为 0 时不产生 NaN', () => {
  const { totalUsd, rows } = withShares([cat('a', 0), { id: 'b', marketCapUsd: null }]);
  assert.equal(totalUsd, 0);
  assert.deepEqual(rows.map((r) => r.sharePct), [0, 0]);
});

test('sectorRotation：份额 pp 变化与排名变化方向正确', () => {
  const prev = { takenAt: '2026-11-01', categories: [cat('a', 50), cat('b', 30), cat('c', 20)] };
  const curr = { takenAt: '2026-11-08', categories: [cat('a', 35), cat('b', 45), cat('c', 20)] };
  const rot = sectorRotation(prev, curr);

  const byId = Object.fromEntries(rot.rows.map((r) => [r.id, r]));
  assert.equal(byId.a.deltaPp, -15);
  assert.equal(byId.b.deltaPp, 15);
  assert.equal(byId.c.deltaPp, 0);
  assert.equal(byId.b.rankPrev, 2);
  assert.equal(byId.b.rankCurr, 1);
  assert.equal(byId.b.rankChange, 1, '排名从 2 升到 1，rankChange 应为 +1');
  assert.equal(byId.a.rankChange, -1);
  assert.equal(rot.rows[0].id, 'b', '按 deltaPp 降序，涨幅第一在首位');
  assert.equal(rot.prevTakenAt, '2026-11-01');
});

test('sectorRotation：新出现/消失的板块用 0 份额补齐', () => {
  const rot = sectorRotation([cat('a', 100)], [cat('a', 100), cat('d', 100)]);
  const byId = Object.fromEntries(rot.rows.map((r) => [r.id, r]));
  assert.equal(byId.d.sharePrevPct, 0);
  assert.equal(byId.d.shareCurrPct, 50);
  assert.equal(byId.a.deltaPp, -50);
  assert.equal(byId.d.rankPrev, null);
  assert.equal(byId.d.rankChange, null);
});

test('sectorRotation：空输入不炸', () => {
  const rot = sectorRotation([], []);
  assert.deepEqual(rot.rows, []);
  assert.equal(rot.totalCurrUsd, 0);
});

test('topRotations：涨跌各取前 n，跌得最狠排最前', () => {
  const rows = [
    { id: 'a', deltaPp: 3 },
    { id: 'b', deltaPp: 1 },
    { id: 'c', deltaPp: -0.5 },
    { id: 'd', deltaPp: -4 },
    { id: 'e', deltaPp: 0 },
  ];
  const top = topRotations({ rows }, 2);
  assert.deepEqual(top.gainers.map((r) => r.id), ['a', 'b']);
  assert.deepEqual(top.losers.map((r) => r.id), ['d', 'c']);
});

test('poolState：alive / dormant / missing / unborn 四态', () => {
  const p = pool('p1', 'pump.fun', '2026-11-01T03:00:00Z', [
    obs('2026-11-01', 5000),
    obs('2026-11-02', 2000, 10, 1),
  ]);
  assert.equal(poolState(p, '2026-11-02').status, 'alive');
  assert.equal(poolState(p, '2026-11-03').status, 'missing');
  assert.equal(poolState(p, '2026-10-31').status, 'unborn');

  const dead = pool('p2', 'pump.fun', '2026-11-01T03:00:00Z', [obs('2026-11-01', 5000), obs('2026-11-02', 500, 0, 0)]);
  assert.equal(poolState(dead, '2026-11-02').status, 'dormant');
});

test('poolState：阈值可调', () => {
  const p = pool('p1', 'x', '2026-11-01T00:00:00Z', [obs('2026-11-02', 800, 50, 1)]);
  assert.equal(poolState(p, '2026-11-02').status, 'dormant');
  assert.equal(
    poolState(p, '2026-11-02', { minReserveUsd: 500, minVolume24hUsd: 10, minTxns24h: 1 }).status,
    'alive',
  );
});

test('cohortSurvival：只统计当天创建的池，alive 才算存活', () => {
  const pools = [
    pool('alive1', 'pump.fun', '2026-11-01T01:00:00Z', [obs('2026-11-01', 5000), obs('2026-11-08', 3000)]),
    pool('alive2', 'pump.fun', '2026-11-01T05:00:00Z', [obs('2026-11-01', 8000), obs('2026-11-08', 9000)]),
    pool('dormant', 'raydium', '2026-11-01T09:00:00Z', [obs('2026-11-01', 5000), obs('2026-11-08', 200, 0, 0)]),
    pool('missing', 'raydium', '2026-11-01T11:00:00Z', [obs('2026-11-01', 5000)]),
    pool('wrong-day', 'orca', '2026-11-02T01:00:00Z', [obs('2026-11-02', 5000), obs('2026-11-09', 5000)]),
  ];
  const res = cohortSurvival(pools, { cohortDate: '2026-11-01', horizonDays: 7 });
  assert.equal(res.n, 4);
  assert.equal(res.alive, 2);
  assert.equal(res.dormant, 1);
  assert.equal(res.missing, 1);
  assert.equal(res.survivalRate, 50);
  assert.equal(res.targetDate, '2026-11-08');
  assert.equal(res.available, true);
});

test('cohortSurvival：流动性留存中位数只取存活池', () => {
  const pools = [
    pool('p1', 'x', '2026-11-01T00:00:00Z', [obs('2026-11-01', 5000), obs('2026-11-08', 3000)]),
    pool('p2', 'x', '2026-11-01T00:00:00Z', [obs('2026-11-01', 5000), obs('2026-11-08', 5000)]),
    pool('p3', 'x', '2026-11-01T00:00:00Z', [obs('2026-11-01', 5000), obs('2026-11-08', 200, 0, 0)]),
  ];
  const res = cohortSurvival(pools, { cohortDate: '2026-11-01', horizonDays: 7 });
  assert.equal(res.alive, 2);
  assert.equal(res.retentionMedianPct, 80);
});

test('cohortSurvival：三类不可用情况给出 reason，不返回假数字', () => {
  const empty = cohortSurvival([], { cohortDate: '2026-11-01', horizonDays: 7 });
  assert.equal(empty.available, false);
  assert.equal(empty.reason, 'empty-cohort');
  assert.equal(empty.survivalRate, null);

  const p = pool('p1', 'x', '2026-11-01T00:00:00Z', [obs('2026-11-02', 5000)]);
  const beyond = cohortSurvival([p], { cohortDate: '2026-11-01', horizonDays: 30, dataThrough: '2026-11-10' });
  assert.equal(beyond.reason, 'beyond-data');

  const noObs = cohortSurvival([p], { cohortDate: '2026-11-01', horizonDays: 7 });
  assert.equal(noObs.reason, 'no-observation');
  assert.equal(noObs.survivalRate, null);
});

test('cohortSurvival：那天采到了数据但整组全灭时算 0%，不是 null', () => {
  const dead = pool('d1', 'x', '2026-11-01T00:00:00Z', [obs('2026-11-01', 5000)]);
  const other = pool('o1', 'y', '2026-11-01T00:00:00Z', [obs('2026-11-01', 5000), obs('2026-11-08', 5000)]);
  const res = cohortSurvival([dead], {
    cohortDate: '2026-11-01',
    horizonDays: 7,
    universe: [dead, other],
  });
  assert.equal(res.available, true);
  assert.equal(res.survivalRate, 0);
  assert.equal(res.missing, 1);
});

test('survivalCurve：逐 horizon 输出，短窗口也保留在曲线里', () => {
  const pools = [
    pool('p1', 'x', '2026-11-01T00:00:00Z', [
      obs('2026-11-01', 9000),
      obs('2026-11-02', 9000),
      obs('2026-11-04', 9000),
      obs('2026-11-08', 9000),
    ]),
  ];
  const curve = survivalCurve(pools, { cohortDate: '2026-11-01', horizons: [1, 3, 7] });
  assert.deepEqual(curve.rows.map((r) => r.horizonDays), [1, 3, 7]);
  assert.deepEqual(curve.rows.map((r) => r.survivalRate), [100, 100, 100]);
  assert.equal(curve.n, 1);
});

test('survivalByLaunchpad：按组给率，n 大的在前', () => {
  const pools = [
    pool('a1', 'PumpSwap', '2026-11-01T00:00:00Z', [obs('2026-11-01', 5000), obs('2026-11-08', 5000)]),
    pool('a2', 'PumpSwap', '2026-11-01T00:00:00Z', [obs('2026-11-01', 5000), obs('2026-11-08', 5000)]),
    pool('b1', 'Raydium', '2026-11-01T00:00:00Z', [obs('2026-11-01', 5000), obs('2026-11-08', 120, 0, 0)]),
  ];
  const res = survivalByLaunchpad(pools, { cohortDate: '2026-11-01', horizonDays: 7 });
  assert.equal(res.rows[0].launchpad, 'PumpSwap');
  assert.equal(res.rows[0].survivalRate, 100);
  assert.equal(res.rows[1].survivalRate, 0);
  assert.equal(res.overall.survivalRate, 66.67);
});

test('survivalByLaunchpad：整组无观测时给 null，不当成 0%', () => {
  const pools = [pool('b1', 'Raydium', '2026-11-01T00:00:00Z', [obs('2026-11-01', 5000)])];
  const res = survivalByLaunchpad(pools, { cohortDate: '2026-11-01', horizonDays: 7 });
  assert.equal(res.overall.survivalRate, null);
  assert.equal(res.overall.n, 0);
  assert.equal(res.overall.uncovered, 1);
  assert.equal(res.rows.length, 0, '无法测量的组不进表格');
});

test('bucketSurvival：滚动窗口按各自年龄统计，窗口外的池不计入', () => {
  const pools = [
    pool('a', 'x', '2026-11-01T00:00:00Z', [obs('2026-11-08', 5000)]),
    pool('b', 'x', '2026-11-02T00:00:00Z', [obs('2026-11-09', 5000)]),
    pool('c', 'x', '2026-11-04T00:00:00Z', [obs('2026-11-11', 5000)]), // 窗口外
    pool('d', 'x', '2026-11-03T00:00:00Z', [obs('2026-11-03', 5000)]), // 窗口内，但目标日没采到
  ];
  const res = bucketSurvival(pools, {
    anchorDate: '2026-11-10',
    horizonDays: 7,
    bucketDays: 3,
  });
  assert.equal(res.startDate, '2026-11-01');
  assert.equal(res.endDate, '2026-11-03');
  assert.equal(res.n, 2);
  assert.equal(res.alive, 2);
  assert.equal(res.uncovered, 1, '11-10 没有任何观测，d 应算未覆盖而不是死亡');
  assert.equal(res.survivalRate, 100);
});

test('survivalMatrix：每列各用各的窗口，7d 与 30d 的队列不同', () => {
  const rows = [];
  for (let i = 0; i < 20; i += 1) {
    const day = `2026-11-${String(1 + i).padStart(2, '0')}`;
    const created = `${day}T00:00:00Z`;
    const plus7 = new Date(Date.parse(created) + 7 * 86400000).toISOString().slice(0, 10);
    const plus30 = new Date(Date.parse(created) + 30 * 86400000).toISOString().slice(0, 10);
    rows.push(pool(`p${i}`, 'pump.fun', created, [obs(day, 5000), obs(plus7, i < 5 ? 5000 : 100, i < 5 ? 500 : 0, i < 5 ? 10 : 0), obs(plus30, 5000)]));
  }
  const matrix = survivalMatrix(rows, { through: '2026-12-05', horizons: [7, 30] });
  assert.deepEqual(matrix.columns.map((c) => c.horizonDays), [7, 30]);
  assert.ok(matrix.columns[1].startDate < matrix.columns[0].startDate, '30 日窗口应更早');
  assert.notEqual(matrix.columns[0].survivalRate, matrix.columns[1].survivalRate);
  assert.equal(matrix.rows[0].launchpad, 'pump.fun');
});

test('buildHeadline：数字全部来自入参，不用外部模型', () => {
  const rotation = sectorRotation(
    [cat('ai', 100, 'AI'), cat('meme', 100, 'Meme')],
    [cat('ai', 130, 'AI'), cat('meme', 70, 'Meme')],
  );
  const survival = cohortSurvival(
    [pool('p1', 'x', '2026-11-01T00:00:00Z', [obs('2026-11-01', 5000), obs('2026-11-08', 3000)])],
    { cohortDate: '2026-11-01', horizonDays: 7 },
  );
  const { text } = buildHeadline({ rotation, survival, windowDays: 7 });
  assert.match(text, /过去7天/);
  assert.match(text, /AI/);
  assert.match(text, /\+15pp/);
  assert.match(text, /7 日存活率 100%/);
  assert.match(text, /n=1/);
});

test('buildHeadline：数据不足时明确说数据不足，不编数字', () => {
  const { text } = buildHeadline({
    rotation: { rows: [] },
    survival: { available: false, horizonDays: 7 },
  });
  assert.match(text, /没有板块份额净增长/);
  assert.match(text, /数据不足/);
});

test('buildBrief：串起轮动、存活率、结论，并尊重 dataThrough', () => {
  const categories = [
    { takenAt: '2026-11-01T00:00:00Z', categories: [cat('ai', 100, 'AI'), cat('defi', 100, 'DeFi')] },
    { takenAt: '2026-11-08T00:00:00Z', categories: [cat('ai', 140, 'AI'), cat('defi', 100, 'DeFi')] },
  ];
  const pools = [
    pool('p1', 'pump.fun', '2026-11-01T00:00:00Z', [obs('2026-11-01', 5000), obs('2026-11-08', 4000)]),
    pool('p2', 'pump.fun', '2026-11-01T00:00:00Z', [obs('2026-11-01', 5000)]),
  ];
  const brief = buildBrief({ categories, pools, dataThrough: '2026-11-08' });

  assert.equal(brief.meta.currTakenAt, '2026-11-08T00:00:00Z');
  assert.equal(brief.meta.survivalWindow.endDate, '2026-11-01');
  assert.equal(brief.rotation.rows[0].id, 'ai');
  assert.equal(brief.survival.survivalRate, 50);
  assert.equal(brief.byLaunchpad.rows[0].launchpad, 'pump.fun');
  assert.match(brief.headline.text, /AI/);
  assert.equal(brief.meta.thresholds.minReserveUsd, DEFAULT_THRESHOLDS.minReserveUsd);
});

test('buildBrief：少于两个快照直接报错，而不是给半截结论', () => {
  assert.throws(() => buildBrief({ categories: [cat('a', 1)], pools: [] }), /至少两个分类快照/);
});
