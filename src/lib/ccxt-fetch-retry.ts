/** ccxt / MEXC が返すレート制限・過多リクエスト系の判定 */
export function isCcxtRateLimitLikeError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /510|"code"\s*:\s*510|too frequent|too many requests|429|rate limit|RATE_LIMIT|DDoS|banned until|RequestTimeout/i.test(
    msg
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * MEXC 等の一時的レート制限に対し指数バックオフで再試行する。
 * レート以外のエラーは 1 回のみ試行してそのまま投げる。
 */
export async function withCcxtRateLimitRetries<T>(
  run: () => Promise<T>,
  options?: { maxAttempts?: number; baseDelayMs?: number }
): Promise<T> {
  const maxAttempts = Math.min(10, Math.max(2, options?.maxAttempts ?? 6));
  const baseDelayMs = Math.min(5_000, Math.max(300, options?.baseDelayMs ?? 700));
  let last: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await run();
    } catch (e) {
      last = e;
      const rate = isCcxtRateLimitLikeError(e);
      if (!rate || attempt === maxAttempts - 1) {
        throw e;
      }
      const delay = Math.min(
        25_000,
        baseDelayMs * 2 ** attempt + Math.floor(Math.random() * 450)
      );
      await sleep(delay);
    }
  }
  throw last;
}
