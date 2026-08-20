/**
 * 公開 API Route 等で、一定間隔を空けて最大 N 回試行する（指数バックオフではない）。
 */
export async function withEqualIntervalRetries<T>(
  run: () => Promise<T>,
  options: { attempts: number; delayMs: number }
): Promise<T> {
  const { attempts, delayMs } = options;
  if (attempts < 1) return run();
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await run();
    } catch (e) {
      last = e;
      if (i < attempts - 1) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  throw last;
}
