"use client";

import { createContext, useContext, type ReactNode } from "react";

/**
 * アプリ共通の評価・ヘッダー表示価格（ccxt Ticker・CCXT_EXCHANGE_ID に一致）。
 * balances は Supabase の現金残高のみに利用。銘柄の現在レートは API Route の Ticker 由来。
 */
export type MarketPricesContextValue = {
  /** ccxt ticker last（ペアごと） */
  markPrices: Partial<Record<string, number>>;
  /** ヘッダー・チャートなどが同期すべき現在のシンボル */
  activePairSymbol: string;
};

const MarketPricesContext = createContext<MarketPricesContextValue | null>(null);

export function MarketPricesProvider({
  value,
  children,
}: {
  value: MarketPricesContextValue;
  children: ReactNode;
}) {
  return (
    <MarketPricesContext.Provider value={value}>{children}</MarketPricesContext.Provider>
  );
}

export function useMarketPrices(): MarketPricesContextValue {
  const v = useContext(MarketPricesContext);
  if (!v) {
    throw new Error("useMarketPrices は MarketPricesProvider 内でのみ利用できます");
  }
  return v;
}
