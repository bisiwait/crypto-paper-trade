"use client";

import type { CcxtExchangeId } from "@/src/exchanges/types";

const SUPPORTED: readonly CcxtExchangeId[] = ["binance", "bybit", "mexc"];

/**
 * ダッシュボードのローソク OHLCV のみに使う取引所（Ticker・実注文は別）。
 * 既定 Bybit（MEXC 公開 K 線の代替）。
 */
export function clientChartOhlcvExchangeId(): CcxtExchangeId {
  const raw = process.env.NEXT_PUBLIC_CHART_OHLCV_EXCHANGE_ID?.trim().toLowerCase() ?? "bybit";
  if ((SUPPORTED as readonly string[]).includes(raw)) {
    return raw as CcxtExchangeId;
  }
  return "bybit";
}
