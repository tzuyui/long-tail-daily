// 口径闸门自测：只测纯函数，import 脚本不触发网络/写文件。
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCaliberGuard, CALIBER_ANOMALY_PCT } from '../scripts/fetch-live.js';
import { buildLiveBrief } from '../src/live.js';

const NOW = new Date('2026-12-08T00:00:00.000Z');
const cat = (id, marketCapUsd, change, name = id) => ({ id, name, marketCapUsd, marketCapChange24hPct: change });

function liveBrief(rows) {
  const categoriesSnapshot = { takenAt: NOW.toISOString(), rows };
  const brief = buildLiveBrief({
    now: NOW,
    categoriesSnapshot,
    archiveDocs: [{ date: '2026-12-08', pools: [] }],
    snapshotsToday: [],
    watchlist: null,
  });
  return { brief, categoriesSnapshot };
}

test('applyCaliberGuard：24h 市值变化 >=20% 时改写 headline 并标记 anomaly', () => {
  const { brief, categoriesSnapshot } = liveBrief([
    cat('rwa', 600, 71.73, 'RWA'),
    cat('defi', 300, -3.93),
    cat('ai', 100, 3.03),
  ]);
  assert.equal(CALIBER_ANOMALY_PCT, 20);
  assert.match(brief.headline.text, /领跑/, '前置条件：原始 headline 宣称领跑');

  applyCaliberGuard(brief, { categoriesSnapshot });

  assert.equal(brief.meta.anomaly.flagged, true);
  assert.equal(brief.meta.anomaly.thresholdPct, 20);
  assert.equal(brief.meta.anomaly.window, '24h');
  assert.deepEqual(brief.meta.anomaly.categories.map((a) => a.id), ['rwa']);
  assert.ok(Math.abs(brief.meta.anomaly.categories[0].mcapChange24hPct - 71.73) < 1e-9);

  assert.doesNotMatch(brief.headline.text, /领跑/, '不得再宣称轮动领跑');
  assert.match(brief.headline.text, /口径变动警示/);
  assert.match(brief.headline.text, /RWA/);
  assert.match(brief.headline.text, /71\.73%/);
  assert.equal(brief.headline.gainer, null);
  assert.equal(brief.headline.loser, null);
  assert.match(brief.headline.text, /存活率/, 'survival 尾巴保留');
  assert.doesNotMatch(JSON.stringify(brief.headline), /NaN|Infinity/);
});

test('applyCaliberGuard：全部在阈值内时不改写，但 meta.anomaly 仍标记未触发', () => {
  const { brief, categoriesSnapshot } = liveBrief([
    cat('a', 600, 10),
    cat('b', 300, -5),
    cat('c', 100, 0),
  ]);
  const before = brief.headline.text;

  applyCaliberGuard(brief, { categoriesSnapshot });

  assert.equal(brief.meta.anomaly.flagged, false);
  assert.deepEqual(brief.meta.anomaly.categories, []);
  assert.equal(brief.headline.text, before);
  assert.match(brief.headline.text, /领跑/);
  assert.ok(brief.headline.gainer);
});

test('applyCaliberGuard：正好 20%（含负向）按阈值触发', () => {
  const { brief, categoriesSnapshot } = liveBrief([
    cat('up', 600, 20),
    cat('down', 300, -20),
    cat('flat', 100, 0),
  ]);

  applyCaliberGuard(brief, { categoriesSnapshot });

  assert.equal(brief.meta.anomaly.flagged, true);
  assert.deepEqual(
    brief.meta.anomaly.categories.map((a) => a.id).sort(),
    ['down', 'up'],
  );
  assert.doesNotMatch(brief.headline.text, /领跑/);
});

test('applyCaliberGuard：归档窗口（非反推 24h）不被 24h 异动误伤', () => {
  const brief = {
    meta: { windowDefault: '7d' },
    rotation: {
      windows: {
        '7d': { derived: false, rows: [{ id: 'x', name: 'X', deltaPp: 2, shareCurrPct: 30 }] },
      },
    },
    headline: { text: '过去7天，X 板块份额 +2pp 至 30%，领跑。', gainer: { id: 'x' }, loser: null },
  };
  const categoriesSnapshot = { rows: [cat('x', 100, 80)] };

  applyCaliberGuard(brief, { categoriesSnapshot });

  assert.equal(brief.meta.anomaly.flagged, false);
  assert.equal(brief.meta.anomaly.window, null);
  assert.equal(brief.headline.text, '过去7天，X 板块份额 +2pp 至 30%，领跑。');
  assert.ok(brief.headline.gainer);
});
