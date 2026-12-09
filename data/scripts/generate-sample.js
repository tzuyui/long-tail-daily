#!/usr/bin/env node
// 生成示例数据 + 一份算好的日报 JSON（前端可直接渲染，不用等真 key）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateSampleDataset, summarizeDataset } from '../src/sample-data.js';
import { buildBrief } from '../src/metrics.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const [key, inline] = arg.slice(2).split('=');
    const value = inline ?? argv[i + 1];
    if (inline === undefined) i += 1;
    out[key] = value;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const options = {
  seed: args.seed ? Number(args.seed) : undefined,
  days: args.days ? Number(args.days) : undefined,
  poolsPerDay: args['pools-per-day'] ? Number(args['pools-per-day']) : undefined,
  endDate: args.end,
};
for (const key of Object.keys(options)) if (options[key] === undefined) delete options[key];

const dataset = generateSampleDataset(options);
const outDir = path.resolve(ROOT, args['out-dir'] || 'fixtures');
fs.mkdirSync(outDir, { recursive: true });

const datasetPath = path.join(outDir, 'sample-dataset.json');
fs.writeFileSync(datasetPath, `${JSON.stringify(dataset)}\n`);

const brief = buildBrief({
  categories: dataset.categories,
  pools: dataset.pools,
  dataThrough: dataset.meta.endDate,
  windowDays: 7,
});

const briefPath = path.join(outDir, 'brief.sample.json');
fs.writeFileSync(briefPath, `${JSON.stringify(brief, null, 2)}\n`);

const summary = summarizeDataset(dataset);
const kb = (p) => `${(fs.statSync(p).size / 1024).toFixed(0)}KB`;

console.log('示例数据已生成');
console.log(`  数据集  ${path.relative(process.cwd(), datasetPath)} (${kb(datasetPath)})`);
console.log(`  日报    ${path.relative(process.cwd(), briefPath)} (${kb(briefPath)})`);
console.log(`  窗口    ${dataset.meta.startDate} → ${dataset.meta.endDate}，seed=${dataset.meta.seed}`);
console.log(
  `  规模    ${summary.pools} 个池 / ${summary.observations} 条日观测 / ${summary.categorySnapshots} 个分类快照`,
);
console.log(`  launchpad ${summary.launchpads.join(', ')}`);
console.log('');
console.log(`轮动（${brief.meta.actualWindowDays} 天窗口，份额 pp）：`);
for (const row of brief.rotation.rows.slice(0, 4)) {
  console.log(`  ${row.name.padEnd(10)} ${String(row.deltaPp).padStart(6)}pp  份额 ${row.shareCurrPct}%`);
}
console.log('');
console.log('新池存活率（每个 horizon 用各自 7 天窗口）：');
for (const col of brief.byLaunchpad.columns) {
  console.log(
    `  ${String(col.horizonDays).padStart(2)}d  窗口 ${col.startDate}~${col.endDate}  n=${String(col.n).padStart(3)}  ${col.survivalRate === null ? 'NA' : `${col.survivalRate}%`}`,
  );
}
console.log('按 launchpad：');
for (const row of brief.byLaunchpad.rows) {
  const cells = row.cells
    .map((c) => `${c.horizonDays}d ${c.survivalRate === null ? 'NA' : `${c.survivalRate}%`} (n=${c.n})`)
    .join('  ');
  console.log(`  ${row.launchpad.padEnd(12)} ${cells}`);
}
console.log('');
console.log(`一句话：${brief.headline.text}`);
