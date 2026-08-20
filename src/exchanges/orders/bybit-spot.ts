export type BybitSpotMarketOrderDraft = {
  exchangeId: "bybit";
  symbol: string;
  side: "buy" | "sell";
  amount: number;
  params: Record<string, unknown>;
};

/**
 * Bybit 現物（defaultType spot）。無期限とは params が異なるため分離。
 */
export function buildBybitSpotMarketOrderDraft(
  symbol: string,
  side: "buy" | "sell",
  amount: number
): BybitSpotMarketOrderDraft {
  return {
    exchangeId: "bybit",
    symbol,
    side,
    amount,
    params: {},
  };
}

export function bybitPaperOrderNotes(): string {
  return "Bybit spot: set options.defaultType=spot; swap/future would need leverage & position idx separately.";
}
