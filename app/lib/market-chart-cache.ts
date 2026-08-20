"use client";

import type { CcxtExchangeId } from "@/src/exchanges/types";
import { clientChartOhlcvExchangeId } from "./chart-ohlcv-exchange-id";

const SUPPORTED: readonly CcxtExchangeId[] = ["binance", "bybit", "mexc"];

/**
 * クライアントの SWR キー用。サーバーの `CCXT_EXCHANGE_ID` と揃えること（ビルド時に埋め込み）
 */
export function clientMarketExchangeId(): CcxtExchangeId {
  const raw =
    process.env.NEXT_PUBLIC_MARKET_EXCHANGE_ID?.trim().toLowerCase() ??
    process.env.NEXT_PUBLIC_CCXT_EXCHANGE_ID?.trim().toLowerCase() ??
    "mexc";
  if ((SUPPORTED as readonly string[]).includes(raw)) {
    return raw as CcxtExchangeId;
  }
  return "mexc";
}

/** lightweight-charts / ccxt で一般的な時間足 */
export const CHART_TIMEFRAMES = ["1m", "5m", "15m", "1h", "1d"] as const;

export type ChartTimeframe = (typeof CHART_TIMEFRAMES)[number];

export const DEFAULT_CHART_TIMEFRAME: ChartTimeframe = "15m";

/** MEXC 等の公開 K 線 API で安定して返る件数帯（大きすぎると 510 や空応答になりやすい） */
export const CHART_OHLCV_LIMIT = 50;

/** MEXC 等のレート制限を避けるため、同一 OHLCV キーの重複フェッチ間隔を長めに */
export const OHLCV_SWR_CACHE_DEDUP_MS = 120_000;

export type MarketOhlcvSwrKey = readonly [
  "market-ohlcv",
  CcxtExchangeId,
  string,
  ChartTimeframe,
  typeof CHART_OHLCV_LIMIT,
];

export function marketOhlcvSwrKey(symbol: string, timeframe: ChartTimeframe): MarketOhlcvSwrKey {
  return ["market-ohlcv", clientChartOhlcvExchangeId(), symbol.trim(), timeframe, CHART_OHLCV_LIMIT];
}

export async function fetchMarketOhlcvForCache(_key: MarketOhlcvSwrKey): Promise<number[][]> {
  return [];
}

export type MarketTickerSwrKey = readonly ["market-ticker", CcxtExchangeId, string];

export function marketTickerSwrKey(symbol: string): MarketTickerSwrKey {
  return ["market-ticker", clientMarketExchangeId(), symbol.trim()];
}

export { clientChartOhlcvExchangeId };
