# data/ — CoinGecko 数据层（WO-D1）

Solana 长尾日报的数据与指标层。**零第三方依赖**，只要 Node ≥ 20（用到内置 `fetch`）。
密钥只从环境变量 `COINGECKO_API_KEY` 读，不写死在任何文件里。

## 快速开始

```bash
cd data
npm test          # 55 项自测，不需要网络、不需要 key
npm run sample    # 生成示例数据集 + 算好的日报 JSON
npm run smoke     # 真接口冒烟：无 key 自动只跑 GeckoTerminal
npm run live      # 真数据快照：CoinGecko + GeckoTerminal -> fixtures/brief.live.json + archive/
```

有 key 时：

```bash
export COINGECKO_API_KEY=你的key      # 或 source .env（.env 已在 .gitignore）
export COINGECKO_TIER=demo            # demo | pro（Analyst 档用 pro + x-cg-pro-api-key）
npm run smoke -- --require-key
npm run live
```

没有 key 时 `npm run live` 会给出可操作提示并退出（不抛栈）；只想验证链上部分可以用
`node scripts/fetch-live.js --onchain-only`（默认写 `fixtures/brief.onchain.json`，不会覆盖完整快照）。

## 目录

```
data/
├── index.js              对外入口（前端只 import 这个）
├── ENDPOINTS.md          端点清单、字段映射、限流与口径
├── src/
│   ├── config.js         key/tier/base URL，maskKey
│   ├── cache.js          文件缓存 + 内存缓存（测试用）
│   ├── rate-limit.js     令牌桶
│   ├── http.js           缓存 + 限流 + 重试 + 超时 + 陈旧兜底
│   ├── coingecko.js      v3 端点薄封装
│   ├── geckoterminal.js  v2 端点薄封装 + 归一化
│   ├── metrics.js        轮动 / 存活率 / 一句话结论（纯函数）
│   ├── live.js           真数据组装：24h 推导、归档窗口、分布、前端 ui 契约（纯函数）
│   └── sample-data.js    种子确定性生成器
├── scripts/
│   ├── fetch-live.js     拉真数据 -> archive/YYYY-MM-DD.json + fixtures/brief.live.json
│   ├── generate-sample.js
│   └── smoke.js
├── fixtures/             sample-dataset.json（2MB）、brief.sample.json（20KB）、brief.live.json（真快照）
├── archive/              YYYY-MM-DD.json 每日快照（池地址/状态/分类快照），存活率的历史来源
└── test/                 55 项自测
```

## 给前端的契约：`brief.sample.json`

`npm run sample` 产出的 `fixtures/brief.sample.json` 就是日报页需要的全部数字，前端可以直接吃这个结构，真数据接上后结构不变。

```jsonc
{
  "meta": {
    "windowDays": 7,
    "actualWindowDays": 7,              // 归档有缺口时可能小于 windowDays，文案要用实际值
    "prevTakenAt": "2026-11-28T00:00:00.000Z",
    "currTakenAt": "2026-12-05T00:00:00.000Z",
    "poolsThrough": "2026-12-05",
    "survivalWindow": { "startDate": "2026-11-22", "endDate": "2026-11-28", "bucketDays": 7 },
    "curveCohortDate": "2026-11-05",
    "thresholds": { "minReserveUsd": 1000, "minVolume24hUsd": 100, "minTxns24h": 1 },
    "shareBasis": "sum-of-listed-categories"
  },
  "rotation": { "rows": [ { "id": "artificial-intelligence", "name": "AI",
                            "shareCurrPct": 24.41, "deltaPp": 2.82,
                            "rankPrev": 2, "rankCurr": 1, "rankChange": 1 } ] },
  "top": { "gainers": [], "losers": [] },
  "survival": { "horizonDays": 7, "n": 382, "alive": 125, "dormant": 9, "missing": 248,
                "survivalRate": 32.72, "retentionMedianPct": 86.44, "available": true },
  "curve": { "cohortDate": "2026-11-05", "n": 55,
             "rows": [ { "horizonDays": 1, "survivalRate": 87.3, "n": 55 } ] },
  "byLaunchpad": { "columns": [ { "horizonDays": 7, "startDate": "...", "endDate": "...", "n": 382, "survivalRate": 32.72 } ],
                   "rows": [ { "launchpad": "pump.fun",
                               "cells": [ { "horizonDays": 7, "n": 132, "survivalRate": 21.97 } ] } ] },
  "headline": { "text": "过去7天，AI 板块份额 +2.82pp 至 24.41%，领跑；…" }
}
```

前端要遵守的几条：

- 任何存活率旁边都要显示 `n`，`n` 小的时候别把百分比做成大字。
- `available: false` 或 `survivalRate: null` 显示"数据不足"，不要显示 0%。
- 份额变化的单位是 **pp（百分点）**，不是 %。
- `headline.text` 是确定性生成的，可以直接当"自动结论"用；不要改数字，改措辞可以。

## 指标定义

### 板块轮动

- 份额 = 该分类市值 / 所列分类市值之和。分母口径见 `meta.shareBasis`。
- `deltaPp` = 本期份额 − 上期份额，单位百分点。
- `rankChange` = 上期排名 − 本期排名，正数表示排名上升。
- 窗口不是"最后两个快照"，而是往前推 `windowDays` 天取最近的一个快照（`pickWindowStart`），
  归档缺天也不会把 7 天窗口算成 1 天；实际跨度写在 `meta.actualWindowDays`。

### 新池存活率

池子在某个日期的状态：

| 状态 | 条件 | 算存活？ | 算分母？ |
|---|---|---|---|
| `alive` | 流动性 ≥ 1000 USD 且（24h 成交 ≥ 100 USD 或 ≥ 1 笔交易） | ✅ | ✅ |
| `dormant` | 有观测，但没过上面的门槛（有池无成交 / 流动性抽干） | ❌ | ✅ |
| `missing` | 那天采到了数据，但这个池没有记录（通常=已关停） | ❌ | ✅ |
| `uncovered` | 那天整体没采到数据 | — | ❌（剔除） |

- `survivalRate = alive / (alive + dormant + missing) × 100`，保留两位。
- 分组口径有两种，**日报用第二种**：
  - `cohortSurvival`：单日队列（某一天创建的所有池）。
  - `bucketSurvival`：滚动窗口（"h 天前那一周"创建的池，各按自己的 h 天龄统计）。
    单日队列在 30 天口径下常常只剩几十个样本，比例抖得没法上日报；滚 7 天把 n 拉到几百。
- `survivalMatrix` 的每一列用各自的窗口：7d 列看 7 天前那周，30d 列看 30 天前那周。
  所以两列不是同一批池，列里带 `startDate`/`endDate`，文案别写成"同一批池"。
- `curve` 是**同一批池**随年龄的存活曲线（`meta.curveCohortDate`），用来画折线；和表格读数不是同一队列。

## 真数据快照 `brief.live.json`（WO-D2）

```bash
export COINGECKO_API_KEY=...          # 必需；Analyst 档设 COINGECKO_TIER=pro
npm run live                          # 默认 5 页 new_pools，写 archive/ 和 fixtures/brief.live.json
node scripts/fetch-live.js --pages 8 --verbose
node scripts/fetch-live.js --onchain-only   # 只跑 GeckoTerminal，写 fixtures/brief.onchain.json
```

一次运行做三件事：

1. 拉 `/coins/categories`、`/global`，按固定 8 个叙事分类算轮动；
2. 拉 `/networks/solana/new_pools` 多页（按 `address` 去重），归档当天新池；
3. 合并 `archive/YYYY-MM-DD.json`，产出 `fixtures/brief.live.json`。

key 只从环境变量读，日志只出现 `maskKey` 结果；`--allow-anonymous` 是本地开发用的公开端点兜底，
会把 `meta.keyed` 标成 `false`，正式验收请带 key 跑。

### 结构

顶层字段与 `brief.sample.json` 对齐（`meta` / `rotation` / `top` / `survival` / `curve` /
`byLaunchpad` / `headline`），另加 `snapshot`、`global`、`availability` 和前端用的 `ui` 块：

```jsonc
{
  "meta": {
    "sample": false,
    "shareBasis": "market cap",              // 前端按这个值决定文案
    "shareBasisDetail": "share = category market_cap / sum of market_cap over the listed categories; ...",
    "shareBasisDenominator": "sum of market_cap of the 8 narrative categories",
    "windowDefault": "24h",                   // 首日只有 24h 可用，默认窗口不能指向 7d
    "keyed": false, "tier": "demo", "complete": true
  },
  "rotation": {
    "basis": "market cap",
    "denominatorUsd": 160499300464,           // 8 个叙事分类的市值之和
    "denominatorLabel": "sum of market_cap of the 8 tracked narrative categories",
    "rows": [ /* 与 brief.sample 同字段：shareCurrPct / sharePrevPct / deltaPp / rank... */ ],
    "windows": {
      "24h": { "available": true, "method": "derived-from-market_cap_change_24h", "rows": [] },
      "7d":  { "available": false, "reason": "archive-accumulating", "earliestAvailableDate": "2026-12-15", "rows": [] },
      "30d": { "available": false, "reason": "archive-accumulating", "earliestAvailableDate": "2027-01-07", "rows": [] }
    }
  },
  "survival": { "available": false, "reason": "archive-accumulating", "earliestAvailableDate": "2026-12-15", "...": "..." },
  "byLaunchpad": { "columns": [ /* 7d/30d，均 available:false */ ], "rows": [ /* 当日 n 与 sharePct，survivalRate:null */ ] },
  "snapshot": { "pools": { "total": 147, "alive": 99, "launchpads": [], "liquidityBuckets": [] }, "coverage": {} },
  "headline": { "text": "过去1天，…", "newPoolsObserved": 147, "trackedNarrativeMcapUsd": 160499300464,
                "longTailMcapUsd": null, "longTailMcapAvailable": false },
  "availability": { "rotation.24h": { "available": true }, "survival.7d": { "available": false, "earliestAvailableDate": "2026-12-15" } },
  "ui": {
    "meta": { "sample": false, "shareBasis": "market cap", "windowDefault": "24h" },
    "headline": { "longTailMcapUsd": null, "newPoolsObserved": 147, "...": "..." },
    "rotation": { "24h": [ { "id": "...", "name": "AI", "share": 9.67, "prev": 9.31 } ], "7d": [], "30d": [] },
    "rotationWindows": { "7d": { "available": false, "reason": "archive-accumulating", "earliestAvailableDate": "2026-12-15" } },
    "survival": { "horizonDays": 7, "available": false, "groups": [ { "id": "pump.fun", "n": 70, "lambda": null, "k": null } ] }
  }
}
```

### 口径（写文案照这个来）

- **份额分母**：8 个固定叙事分类的市值之和（AI / Meme / RWA / DeFi / DePIN / Gaming / Payments / Social）。
  CoinGecko 分类会重复计币（一个币可同时属于多个分类），所以这不是"占全市场 x%"，也不是"长尾占比"；
  前端文案应说 "share of the tracked narrative basket" 或类似措辞，别写 long-tail market cap。
- **24h 轮动**：`prev = market_cap / (1 + market_cap_change_24h / 100)`，同一个 `/coins/categories`
  响应内推导；缺失 `market_cap_change_24h` 的分类会被剔除并在 `windows["24h"].skipped` 里记录。
- **7d / 30d 轮动**：只认 `archive/` 里的分类快照，取"至少 N 天前、最接近"的一份；
  不够老就 `available:false`，`earliestAvailableDate` 是归档起始日 + N 天。没有合成数据。
- **存活率**：沿用 `metrics.js` 的滚动窗口口径（`bucketSurvival`）。归档从第一天开始，
  7 天口径最早第 8 天（2026-12-15）可算，30 天口径最早 2027-01-07；在那之前
  `survival.available=false`、`curve` 不画线、`byLaunchpad` 的 `survivalRate=null`。
- **当日新池**：`snapshot.pools` 是"抓到的这批新池在观测时的状态"，不是存活率：
  `total` / `alive` / `aliveRatePct` / launchpad 分布 / 流动性分桶，全部来自
  `/networks/solana/new_pools` 的 `reserve_in_usd`、`volume_usd.h24`、`transactions.h24`。
- **长尾市值 KPI 暂不发布**：公开 `/global` 的 `total_market_cap` 比 `/coins/markets` 前 500 名之和还低
  （2026-12-08：1752.85B vs 1799.43B），相减会得到 0。`headline.longTailMcapUsd=null`、
  `availability.longTailMcap.reason="definition-pending"`；需要单独定义长尾宇宙后再补。
- **样本量**：任何存活率都要带 `n`；`available:false` 时显示"样本积累中"，不要显示 0%。

### 归档格式 `archive/YYYY-MM-DD.json`

```jsonc
{
  "format": 1,
  "date": "2026-12-08",
  "generatedAt": "…",
  "network": "solana",
  "coverage": { "pagesFetched": 5, "pools": 80, "spanMinutes": 5, "oldestCreatedAt": "…", "newestCreatedAt": "…", "runs": [] },
  "categories": { "takenAt": "…", "rows": [ { "id": "ai", "marketCapUsd": 1, "marketCapChange24hPct": 2.5 } ] },
  "pools": [ { "address": "…", "launchpad": "pump.fun", "createdAt": "…", "reserveUsd": 1234, "volume24hUsd": 0, "txns24h": 0, "status": "alive" } ],
  "rechecked": { "observed": [], "missing": [], "errors": [], "truncated": false }
}
```

- 同一天多次运行按 `address` 合并，`coverage` 按并集重算；`runs` 记录每次运行。
- 每天跑一次即可；7/30 天口径会自动从这些文件里取"创建日 + h 天"的观测。
- 为了 7 天/30 天存活率，脚本会用 `/pools/{address}` 复检"h 天前创建"的队列（默认上限 120 个/次，
  `--max-recheck` 可调），把结果作为当天观测写进归档；没复检到的池会在目标日算 `missing`，所以
  别把复检关掉还指望存活率可信（`--no-recheck` 只用于调试）。
- 归档体积约 200–300KB/天（80–120 个池 + 382 个分类）；30 天口径至少保留 31 天，建议留 60 天。

### 前端怎么吃

- 静态站只读 `brief.live.json`，key 不进浏览器；页面加载后 `window.LTD_DATA = brief.ui` 即可。
- `ui.rotation["24h"]` 是行数组（与旧契约一致）；`ui.rotationWindows[w].available` 决定是否显示
  "样本积累中"，不要用空数组画 0 值。
- `ui.survival.groups[].lambda/k` 在历史不足时是 `null`；`available:false` 时不要算 Weibull 曲线，
  宁可留空 + 说明最早可算日期。
- `ui.meta.shareBasisDetail` 要出现在图表标题或脚注里，避免把"叙事篮子份额"写成"长尾市值占比"。

## 切真数据

```js
import { loadConfig, createCoinGecko, createGeckoTerminal, normalizeCategories, normalizePools } from './data/index.js';

const config = loadConfig();
const cg = createCoinGecko(config);
const gt = createGeckoTerminal(config);

// 1) 每个交易日归档一次，落盘成 dataset.categories / dataset.pools
const categories = normalizeCategories((await cg.categories()).data);
const page1 = normalizePools((await gt.newPools({ network: 'solana', page: 1 })).data);

// 2) 池快照：把库里的池地址逐个查 /pools/{address}，把当天状态追加到 history
//    （new_pools 只能拿到"刚创建"的池，拿不到"某天创建的所有池"）
```

`src/coingecko.js` / `src/geckoterminal.js` 里的方法都是"一个方法对一个端点"，返回值保留官方字段名；
`normalizeCategories` / `normalizePools` 负责转成内部结构。新增字段时改归一化函数，指标层不用动。

## ⚠️ 数据可行性：30 天存活率需要提前归档

GeckoTerminal 的 `new_pools` 只返回**最近创建**的池，没有"查询历史上某天的队列"的接口。
也就是说：

- **7 天存活率**：从开始每天抓快照起，第 8 天才有数。
- **30 天存活率**：必须连续归档 30 天，第 31 天才有数。

按本次归档起始日 2026-12-08 算：7 天口径最早 2026-12-15 有数，30 天口径最早 2027-01-07。
工单要求"没有历史就如实标注"，所以当前 `brief.live.json` 里 7d/30d 都是
`available:false` + `earliestAvailableDate`，`curve` 不画线，**没有用合成数据补**。

当前示例数据（`npm run sample`）是合成数据，只用于开发联调，**不能当市场事实引用**（`meta.note` 里也写了）。

## 自测覆盖

`npm test`（`node --test`，55 项）：

- 轮动：份额归一、pp 变化、排名变化、新/旧板块补齐、空输入、涨跌榜排序、窗口选取
- 真实数据：24h 反推公式、缺失涨跌剔除、归档窗口（够老/不够老）、watchlist 解析、
  同一天归档合并、流动性分桶、launchpad 分布、`ui` 契约、不可用标记、无 NaN
- 存活：四种状态、阈值可调、单日队列、滚动窗口、未覆盖剔除、全灭 0% vs 无数据 null、
  留存中位数、按 launchpad 分组、矩阵列窗口
- 结论：数字来自入参、数据不足时如实说
- HTTP：缓存命中、429 + Retry-After、5xx 重试用尽、401 不重试、网络错误、超时、陈旧兜底
- 安全：key 只进 header 不进 URL、`maskKey` 不泄露、缺 key 的报错可操作
- 样例数据：同种子可复现、结构与端点一致、存活率随年龄下降
