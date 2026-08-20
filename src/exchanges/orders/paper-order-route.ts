import type { CcxtExchangeId } from "../types";
import { buildBybitSpotMarketOrderDraft, bybitPaperOrderNotes } from "./bybit-spot";
import { buildMexcSpotMarketOrderDraft, mexcPaperOrderNotes } from "./mexc-spot";

/**
 * 将来の実注文用に、取引所ごとの成行ドラフトを返す（現状はペーパーで未使用）。
 */
export function buildSpotMarketOrderDraft(
  exchangeId: CcxtExchangeId,
  symbol: string,
  side: "buy" | "sell",
  amount: number
) {
  switch (exchangeId) {
    case "mexc":
      return buildMexcSpotMarketOrderDraft(symbol, side, amount);
    case "bybit":
      return buildBybitSpotMarketOrderDraft(symbol, side, amount);
    case "binance":
    default:
      return {
        exchangeId: "binance" as const,
        symbol,
        side,
        amount,
        params: {},
      };
  }
}

export function paperOrderEngineNotes(exchangeId: CcxtExchangeId): string {
  switch (exchangeId) {
    case "mexc":
      return mexcPaperOrderNotes();
    case "bybit":
      return bybitPaperOrderNotes();
    default:
      return "Generic spot market draft; confirm ccxt params for this exchange.";
  }
}
