"use client";

import {
  readMarkPriceFromLocalCache,
  writeMarkPriceToLocalCache,
} from "./mark-price-local-cache";

/**
 * Ticker のみ。チャート（OHLCV）は Speed Mode で完全無効。
 * API Route は ccxt 3s 上限のため、クライアントも短めで打ち切り（遅延で UI を塞がない）。
 */
function readTickerClientTimeoutMs(): number {
  const n = Number.parseInt(String(process.env.NEXT_PUBLIC_MARKET_TICKER_CLIENT_TIMEOUT_MS ?? "").trim(), 10);
  return Number.isFinite(n) && n >= 2_000 && n <= 60_000 ? n : 8_000;
}

const TICKER_CLIENT_TIMEOUT_MS = readTickerClientTimeoutMs();
const TICKER_RETRY_DELAY_MS = 600;
const TICKER_ATTEMPTS = (() => {
  const n = Number.parseInt(String(process.env.NEXT_PUBLIC_MARKET_TICKER_CLIENT_ATTEMPTS ?? "").trim(), 10);
  if (n === 2) return 2;
  return 1;
})();

function clientLog(scope: string, step: string, detail?: string): void {
  const tail = detail ? ` ${detail}` : "";
  console.log(`[market:client][${scope}] step=${step}${tail}`);
}

async function fetchMarketTickerOnce(symbol: string, rid: string, attempt: number): Promise<number> {
  const qs = new URLSearchParams({ symbol: symbol.trim() });
  const sym = symbol.trim();
  clientLog(`ticker:${rid}`, "request_send", `symbol=${sym} attempt=${attempt}`);
  clientLog(`ticker:${rid}`, "awaiting_response", `timeoutMs=${TICKER_CLIENT_TIMEOUT_MS}`);
  const res = await fetch(`/api/market/ticker?${qs.toString()}`, {
    cache: "no-store",
    signal: AbortSignal.timeout(TICKER_CLIENT_TIMEOUT_MS),
  });
  clientLog(`ticker:${rid}`, "response_received", `status=${res.status}`);
  clientLog(`ticker:${rid}`, "json_parse_start");
  const body = (await res.json()) as { last?: unknown; error?: string };
  clientLog(`ticker:${rid}`, "json_parse_done");

  if (res.ok) {
    const parsed =
      typeof body.last === "string" ? Number(body.last) : Number(body.last);
    if (Number.isFinite(parsed) && parsed > 0) {
      writeMarkPriceToLocalCache(sym, parsed);
      clientLog(`ticker:${rid}`, "done_ok", `last=${parsed}`);
      return parsed;
    }
  }
  const cached = readMarkPriceFromLocalCache(sym);
  if (cached !== null) {
    clientLog(`ticker:${rid}`, "done_stale_localStorage", `last=${cached}`);
    return cached;
  }
  throw new Error(body.error ?? `HTTP ${res.status}`);
}

export async function fetchMarketTickerFromApi(symbol: string): Promise<number> {
  const sym = symbol.trim();
  const rid = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : String(Date.now());
  let lastErr: unknown;

  for (let attempt = 0; attempt < TICKER_ATTEMPTS; attempt++) {
    try {
      if (attempt > 0) {
        clientLog(`ticker:${rid}`, "retry_wait", `delayMs=${TICKER_RETRY_DELAY_MS}`);
        await new Promise((r) => setTimeout(r, TICKER_RETRY_DELAY_MS));
        clientLog(`ticker:${rid}`, "retry_attempt", `attempt=${attempt + 1}`);
      }
      return await fetchMarketTickerOnce(sym, rid, attempt + 1);
    } catch (e) {
      lastErr = e;
      const cached = readMarkPriceFromLocalCache(sym);
      if (cached !== null) {
        clientLog(`ticker:${rid}`, "recover_stale_after_error", String(e instanceof Error ? e.message : e));
        return cached;
      }
      clientLog(`ticker:${rid}`, "attempt_failed", String(e instanceof Error ? e.message : e));
    }
  }

  clientLog(`ticker:${rid}`, "failed_all_attempts", String(lastErr instanceof Error ? lastErr.message : lastErr));
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** Speed Mode: ネットワークも ccxt も使わず空配列（互換のため関数は残す） */
export async function fetchMarketOhlcvFromApi(
  _symbol: string,
  _timeframe: string,
  _limit: number,
  _init?: { signal?: AbortSignal }
): Promise<number[][]> {
  console.warn("[market:client] OHLCV fetch bypassed (Speed Mode) → []");
  return [];
}
