// 令牌桶限流：控制每分钟请求数，避免触发 CoinGecko / GeckoTerminal 的 429。
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {object} opts
 * @param {number} opts.ratePerMinute 每分钟允许的稳定速率
 * @param {number} [opts.burst] 桶容量（允许的瞬时突发），默认等于 ratePerMinute
 */
export function createRateLimiter({
  ratePerMinute,
  burst = ratePerMinute,
  now = () => Date.now(),
  sleepImpl = sleep,
} = {}) {
  if (!Number.isFinite(ratePerMinute) || ratePerMinute <= 0) {
    throw new Error(`ratePerMinute 必须是正数，收到 ${ratePerMinute}`);
  }
  if (!Number.isFinite(burst) || burst < 1) {
    throw new Error(`burst 必须 >= 1，收到 ${burst}`);
  }

  const refillPerMs = ratePerMinute / 60000;
  let tokens = burst;
  let last = now();
  const stats = { acquired: 0, waitedMs: 0 };

  return {
    stats,
    get available() {
      return tokens;
    },
    async acquire() {
      for (;;) {
        const t = now();
        tokens = Math.min(burst, tokens + (t - last) * refillPerMs);
        last = t;
        if (tokens >= 1) {
          tokens -= 1;
          stats.acquired += 1;
          return;
        }
        const waitMs = Math.max(1, Math.ceil((1 - tokens) / refillPerMs));
        stats.waitedMs += waitMs;
        await sleepImpl(waitMs);
      }
    },
  };
}
