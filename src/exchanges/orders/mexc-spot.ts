/** MEXC 現物・成行相当の ccxt パラメータ案（実注文は PAPER_TRADE_ONLY で禁止） */
export type MexcSpotMarketOrderDraft = {
  exchangeId: "mexc";
  symbol: string;
  side: "buy" | "sell";
  amount: number;
  /** ccxt.createOrder に渡す MEXC 固有の params 例 */
  params: Record<string, unknown>;
};

/**
 * MEXC 現物は Bybit の無期限と異なり、レバレッジ／マージンモードは不要。
 * 成行は type `market`、数量は amount（USDT 建てではなく base 数量）。
 */
export function buildMexcSpotMarketOrderDraft(
  symbol: string,
  side: "buy" | "sell",
  amount: number
): MexcSpotMarketOrderDraft {
  return {
    exchangeId: "mexc",
    symbol,
    side,
    amount,
    params: {
      // MEXC API の追加フラグが必要になったらここに集約
    },
  };
}

export function mexcPaperOrderNotes(): string {
  return "MEXC spot: no setLeverage/setMarginMode; use defaultType spot; market uses taker fee tier.";
}
