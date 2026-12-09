# CoinGecko / GeckoTerminal 端点清单

数据层的唯一外部依赖。所有结论都要能追到这里的某个端点和字段。
**核对时间：2026-12-06，2026-12-08 补充 `/global`、`/coins/markets` 实测。** 标 ✅ 的是当天实际发过请求、确认状态码与字段；标 ⚠️ 的是按官方文档写的、尚未在本机验证。

## 1. 认证与地址

| | Demo | Pro |
|---|---|---|
| Base URL | `https://api.coingecko.com/api/v3` ✅ | `https://pro-api.coingecko.com/api/v3` ⚠️ |
| 认证头 | `x-cg-demo-api-key` ✅ | `x-cg-pro-api-key` ⚠️ |
| 限流 | 约 30 次/分钟、1 万次/月 ⚠️（以控制台为准） | 按订阅档位，通常 500 次/分钟起 ⚠️ |
| 环境变量 | `COINGECKO_API_KEY` + `COINGECKO_TIER=demo` | 同上，`COINGECKO_TIER=pro` |

链上数据（Solana 池子）走 GeckoTerminal 公开 API，**不需要 key**：

- Base URL：`https://api.geckoterminal.com/api/v2` ✅
- 限流：30 次/分钟 ⚠️（官方文档口径）
- 可用 `GECKOTERMINAL_BASE_URL` 覆盖（测试/代理用）

> Pro 订阅另外提供 `/api/v3/onchain/...` 前缀的同款链上接口（例如
> `/onchain/networks/solana/new_pools`），返回结构与 GeckoTerminal v2 一致。
> 本骨架用免密的 GT 公开接口，换 Pro 只需改 base URL 与路径前缀。

## 2. CoinGecko v3 端点

| 用途 | 方法 | 路径 | 关键参数 | 用到的字段 | 缓存 TTL |
|---|---|---|---|---|---|
| 连通性 | `ping` | `/ping` ✅ | — | `gecko_says` | 60s |
| 全市场基准 | `global` | `/global` ✅（2026-12-08 实测） | — | `data.total_market_cap.usd`、`market_cap_percentage` | 2min |
| 板块市值 | `categories` | `/coins/categories` ✅ | — | `id`、`name`、`market_cap`、`volume_24h`、`market_cap_change_24h` | 5min |
| 板块字典 | `categoriesList` | `/coins/categories/list` ⚠️ | — | `id`、`name` | 30min |
| 币种行情 | `markets` | `/coins/markets` ✅（2026-12-08 实测） | `vs_currency`、`order`、`per_page`、`page`、`ids`、`category`、`price_change_percentage` | `market_cap`、`total_volume`、`price_change_percentage_24h` | 2min |
| 价格曲线 | `marketChart` | `/coins/{id}/market_chart` ⚠️ | `vs_currency`、`days` | `prices`、`market_caps`、`total_volumes` | 10min |
| 快价 | `simplePrice` | `/simple/price` ⚠️ | `ids`、`vs_currencies`、`include_24hr_change` | 价格与 24h 涨跌 | 60s |
| 热门 | `trending` | `/search/trending` ⚠️ | — | 币/分类/NFT 排行 | 5min |

**当前日报只用 `categories` + `global`。** 其余是备用：`markets` 用于"长尾币种"下钻，`marketChart` 用于板块走势补图。

## 3. GeckoTerminal v2 端点（Solana 新池）

| 用途 | 方法 | 路径 | 关键参数 | 缓存 TTL |
|---|---|---|---|---|
| 新池（主数据源） | `newPools` | `/networks/solana/new_pools` ✅ | `page`（每页 20 条） | 2min |
| 池详情（复核单池） | `pool` | `/networks/solana/pools/{address}` ⚠️ | — | 60s |
| 池列表（按流动性） | `pools` | `/networks/solana/pools` ⚠️ | `page` | 2min |
| 全部 DEX | `dexes` | `/networks/solana/dexes` ✅ | `page` | 24h |
| 某 DEX 的池 | `dexPools` | `/networks/solana/dexes/{dex}/pools` ⚠️ | `page` | 2min |
| 代币信息 | `token` | `/networks/solana/tokens/{address}` ⚠️ | — | 60s |
| K 线 | `ohlcv` | `/networks/solana/pools/{address}/ohlcv/{timeframe}` ⚠️ | `aggregate`、`limit`、`currency` | 30min |

### 实测响应字段（2026-12-06 抓的一条）

```json
{
  "id": "solana_DruuUrpd...",
  "type": "pool",
  "attributes": {
    "address": "Druu...",
    "name": "sxxxy / SOL",
    "pool_created_at": "2026-12-06T07:22:40Z",
    "base_token_price_usd": "0.00000704",
    "reserve_in_usd": "1465.2596",
    "volume_usd": { "m5": "...", "h1": "...", "h24": "4.13" },
    "transactions": { "h24": { "buys": 3, "sells": 0, "buyers": 2, "sellers": 0 } },
    "market_cap_usd": null
  },
  "relationships": {
    "dex":        { "data": { "id": "pump-fun", "type": "dex" } },
    "base_token": { "data": { "id": "solana_3rRd...", "type": "token" } }
  }
}
```

映射规则（`src/geckoterminal.js:normalizePools`）：

| 内部字段 | 来源 |
|---|---|
| `launchpad` | `relationships.dex.data.id` → 展示名（`LAUNCHPAD_LABELS`） |
| `reserveUsd` | `attributes.reserve_in_usd` |
| `volume24hUsd` | `attributes.volume_usd.h24` |
| `txns24h` | `attributes.transactions.h24.buys + sells` |
| `createdAt` | `attributes.pool_created_at` |

`dexes` 实测返回 40 个 DEX，含 `pump-fun`、`pumpswap`、`raydium`、`raydium-clmm`、`meteora`、`orca`、`moonshot` 等。

## 4. 限流与重试（本层的默认值）

| 项 | 值 | 位置 |
|---|---|---|
| 令牌桶 | CoinGecko demo 25 次/分（留 5 次余量）、Pro 250 次/分、GT 25 次/分 | `src/rate-limit.js` |
| 重试 | 3 次，指数退避 500ms 起、上限 8s，带 50%–100% 抖动 | `src/http.js` |
| 可重试 | 408 / 425 / 429 / 5xx、网络错误、超时 | 同上 |
| 不重试 | 400 / 401 / 403 / 404 | 同上 |
| `Retry-After` | 优先于退避值 | 同上 |
| 超时 | 15s（`COINGECKO_TIMEOUT_MS`） | `src/config.js` |
| 缓存 | 文件缓存，按 URL 哈希；TTL 按端点配置 | `src/cache.js` |
| 失败兜底 | 接口全挂时返回过期缓存并标 `stale: true`，日报不会开天窗 | `src/http.js` |

密钥只进请求头，不进 URL、不进缓存文件名、不进日志（`maskKey` 只露头 4 位尾 2 位）。

## 5. 指标 → 端点映射

| 指标 | 端点 | 关键字段 | 刷新 |
|---|---|---|---|
| 板块份额（%） | `/coins/categories` | `market_cap` / 分类市值之和 | 每日 |
| 板块份额周变化（pp） | 同一端点，两个日期快照相减 | `market_cap` | 每日归档 |
| 板块排名变化 | 同上 | 按 `market_cap` 排名 | 每日归档 |
| 新池 7/30 天存活率 | `/networks/solana/new_pools` + 每日快照 | `pool_created_at`、`reserve_in_usd`、`volume_usd.h24` | 每日归档 |
| 按 launchpad 分组 | `relationships.dex.data.id` | 见上 | 随快照 |

## 6. 口径与坑（写文案时别再踩）

1. **分类市值之和 ≠ 全市场市值**：一个币可以同时属于多个分类，分类之间会重复计算。
   所以份额的分母必须是"我们列出的这些分类的市值之和"，`brief.meta.shareBasis` 已经写明。
   要引用全市场占比，另算，别拿分类份额直接说"占全市场 x%"。
2. **`new_pools` 只给最近创建的池**，每页 20 条。Solana 一天上千个新池，翻 10 页也只覆盖几十分钟。
   **没有"某天创建的所有池"这种历史查询**，所以队列存活率必须靠每天归档，不能事后补。
3. **缺席 ≠ 死亡，但不缺席才算活着**：池子在某天没有观测，可能已经关停，也可能是我们没抓到。
   本层用三态区分（见 README 的指标定义），并对"整天没采到"单独记 `uncovered`，从分母里剔除。
4. **"存活"要定义清楚**：默认流动性 ≥ $1,000 且（24h 成交 ≥ $100 或 ≥ 1 笔交易）。
   只留流动性、没有成交的池算 `dormant`，不算存活，也不算死亡。
5. **`page` 分页没有稳定游标**：新池列表随时在变，翻页可能重复或漏。
   归档时按 `pool address` 去重，别按页数算总量。
