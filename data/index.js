// 数据层对外入口：前端/脚本只从这里拿东西，不直接摸 src 内部。
export { loadConfig, requireApiKey, maskKey, GECKOTERMINAL_BASE } from './src/config.js';
export { createFileCache, createMemoryCache } from './src/cache.js';
export { createRateLimiter } from './src/rate-limit.js';
export { createHttpClient, ApiError, buildUrl } from './src/http.js';
export { createCoinGecko, normalizeCategories } from './src/coingecko.js';
export { createGeckoTerminal, normalizePools, launchpadOf, LAUNCHPAD_LABELS } from './src/geckoterminal.js';
export { generateSampleDataset, summarizeDataset, mulberry32 } from './src/sample-data.js';
export {
  SHARE_BASIS,
  SHARE_BASIS_DETAIL,
  LIVE_DEFAULTS,
  LIQUIDITY_BUCKETS,
  missingKeyMessage,
  derivePreviousCategories,
  topByMarketCap,
  buildDerived24hWindow,
  buildArchivedWindow,
  buildRotationWindows,
  mergeArchivePools,
  archiveCategorySnapshots,
  archiveStartDate,
  liquidityBucketOf,
  poolDistribution,
  snapshotStatus,
  buildLiveBrief,
} from './src/live.js';
export {
  DEFAULT_THRESHOLDS,
  withShares,
  sectorRotation,
  topRotations,
  poolState,
  poolStateAtAge,
  selectCohort,
  selectBucket,
  latestObservationDate,
  hasObservationsOn,
  cohortSurvival,
  bucketSurvival,
  survivalCurve,
  survivalByLaunchpad,
  bucketSurvivalByLaunchpad,
  survivalMatrix,
  pickWindowStart,
  buildHeadline,
  buildBrief,
} from './src/metrics.js';
