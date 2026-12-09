import test from 'node:test';
import assert from 'node:assert/strict';
import { generateSampleDataset, summarizeDataset, mulberry32 } from '../src/sample-data.js';
import { cohortSurvival, latestObservationDate, survivalByLaunchpad } from '../src/metrics.js';
import { addDays, dayKey } from '../src/util.js';

test('mulberry32：同种子同序列，不同种子不同序列', () => {
  const a = mulberry32(42);
  const b = mulberry32(42);
  const c = mulberry32(43);
  const seqA = [a(), a(), a()];
  const seqB = [b(), b(), b()];
  assert.deepEqual(seqA, seqB);
  assert.notDeepEqual(seqA, [c(), c(), c()]);
});

test('样本数据：固定种子完全可复现', () => {
  const one = generateSampleDataset({ seed: 7, days: 20 });
  const two = generateSampleDataset({ seed: 7, days: 20 });
  assert.equal(JSON.stringify(one), JSON.stringify(two));
});

test('样本数据：换种子结果不同', () => {
  const one = generateSampleDataset({ seed: 7, days: 20 });
  const two = generateSampleDataset({ seed: 8, days: 20 });
  assert.notEqual(JSON.stringify(one.pools), JSON.stringify(two.pools));
});

test('样本数据：结构与真实端点归一化后一致', () => {
  const ds = generateSampleDataset({ seed: 11, days: 15 });
  assert.equal(ds.meta.source, 'sample');
  assert.equal(ds.meta.network, 'solana');
  assert.ok(ds.categories.length >= 4);
  assert.ok(ds.pools.length > 0);

  for (const snapshot of ds.categories) {
    assert.match(snapshot.takenAt, /^\d{4}-\d{2}-\d{2}T/);
    for (const c of snapshot.categories) {
      assert.equal(typeof c.id, 'string');
      assert.ok(c.marketCapUsd > 0);
      assert.ok(c.volume24hUsd >= 0);
      assert.equal(typeof c.marketCapChange24hPct, 'number');
    }
  }

  for (const p of ds.pools) {
    assert.match(p.id, /^solana_/);
    assert.match(p.address, /^[1-9A-HJ-NP-Za-km-z]{44}$/, '地址应为 base58 44 位');
    assert.ok(p.launchpad);
    assert.ok(p.history.length > 0, '每个池至少有一条观测');
    const dates = p.history.map((row) => row.date);
    assert.deepEqual(dates, [...dates].sort(), '观测日期必须升序');
    assert.equal(dates[0], dayKey(p.createdAt), '首条观测应等于创建当天');
    for (const row of p.history) {
      assert.ok(row.reserveUsd >= 0);
      assert.ok(row.volume24hUsd >= 0);
      assert.ok(Number.isInteger(row.txns24h));
    }
  }
});

test('样本数据：历史没有超出 endDate', () => {
  const ds = generateSampleDataset({ seed: 13, days: 20 });
  assert.equal(latestObservationDate(ds.pools), ds.meta.endDate);
  assert.equal(ds.meta.startDate, addDays(ds.meta.endDate, -19));
});

test('样本数据：7 日存活率是有信息量的中间值，30 日更低', () => {
  const ds = generateSampleDataset({ seed: 20261206, days: 40, poolsPerDay: 40 });
  const through = ds.meta.endDate;

  const aggregate = (horizonDays) => {
    let n = 0;
    let alive = 0;
    for (let d = 0; d <= 40 - horizonDays; d += 1) {
      const cohortDate = addDays(ds.meta.startDate, d);
      const row = cohortSurvival(ds.pools, { cohortDate, horizonDays, dataThrough: through });
      if (!row.available) continue;
      n += row.n;
      alive += row.alive;
    }
    return { n, alive, rate: n > 0 ? (alive / n) * 100 : null };
  };

  const d7 = aggregate(7);
  const d30 = aggregate(30);
  assert.ok(d7.n > 200, `7 日样本量应足够，实际 ${d7.n}`);
  assert.ok(d7.rate > 5 && d7.rate < 95, `7 日存活率应落在中间区间，实际 ${d7.rate}`);
  assert.ok(d30.rate < d7.rate, `30 日存活率(${d30.rate}) 应低于 7 日(${d7.rate})`);
});

test('样本数据：按 launchpad 分组时各 dex 都有样本', () => {
  const ds = generateSampleDataset({ seed: 20261206, days: 40, poolsPerDay: 60 });
  const cohortDate = addDays(ds.meta.endDate, -7);
  const res = survivalByLaunchpad(ds.pools, {
    cohortDate,
    horizonDays: 7,
    dataThrough: ds.meta.endDate,
  });
  assert.ok(res.rows.length >= 5, `分组数应 >= 5，实际 ${res.rows.length}`);
  const total = res.rows.reduce((s, r) => s + r.n, 0);
  assert.equal(total, res.overall.n, '各组 n 之和应等于总队列');
});

test('样本数据：summary 数字自洽', () => {
  const ds = generateSampleDataset({ seed: 5, days: 12, poolsPerDay: 10 });
  const s = summarizeDataset(ds);
  assert.equal(s.pools, ds.pools.length);
  assert.equal(
    s.observations,
    ds.pools.reduce((sum, p) => sum + p.history.length, 0),
  );
  assert.equal(s.dataThrough, ds.meta.endDate);
});
