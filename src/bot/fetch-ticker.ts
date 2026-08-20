import type { Exchange, Ticker } from "ccxt";
import { withTimeout } from "../lib/with-timeout";

export type FetchTickerFreshOptions = {
  timeoutMs: number;
  maxRetries: number;
};

/**
 * fetchTicker をタイムアウト付きで複数回試行する。
 * 途中で失敗が続く場合は一度 loadMarkets(true) で ccxt の市場キャッシュを捨ててから最終試行する。
 */
export async function fetchTickerFresh(
  exchange: Exchange,
  symbol: string,
  options: FetchTickerFreshOptions
): Promise<Ticker> {
  const { timeoutMs, maxRetries } = options;
  const attempts = Math.max(1, maxRetries);
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const call = exchange.fetchTicker(symbol);
      const ticker = await withTimeout(
        call,
        timeoutMs,
        `${exchange.id} fetchTicker(${symbol})`
      );
      return ticker;
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[TICKER] ${exchange.id} ${symbol} attempt ${attempt + 1}/${attempts} failed: ${msg}`
      );

      if (attempt === attempts - 2) {
        try {
          console.warn("[TICKER] reloading markets (loadMarkets(true)) …");
          await exchange.loadMarkets(true);
        } catch (reloadErr) {
          console.warn(
            "[TICKER] loadMarkets(true) failed:",
            reloadErr instanceof Error ? reloadErr.message : reloadErr
          );
        }
      }

      if (attempt < attempts - 1) {
        const backoff = 200 * (attempt + 1) + Math.floor(Math.random() * 150);
        await new Promise((r) => setTimeout(r, backoff));
      }
    }
  }

  throw lastError;
}
