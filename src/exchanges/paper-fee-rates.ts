import type { CcxtExchangeId } from "./types";

/**
 * ペーパー約定は成行相当として Taker レートで片道手数料を積む。
 * MEXC はシミュレーション上 Maker 0% / Taker 0.01% 固定（上書き不可）。
 *
 * Bybit/Binance 等は従来どおり env で Taker を上書き可能:
 * - CCXT_PAPER_TAKER_FEE_RATE … サーバー
 * - NEXT_PUBLIC_CCXT_PAPER_TAKER_FEE_RATE … ブラウザ
 */
function readPaperTakerFeeOverride(): number | null {
  const serverRaw =
    typeof process !== "undefined" ? process.env.CCXT_PAPER_TAKER_FEE_RATE : undefined;
  const clientRaw =
    typeof process !== "undefined" ? process.env.NEXT_PUBLIC_CCXT_PAPER_TAKER_FEE_RATE : undefined;
  const raw = (serverRaw ?? clientRaw)?.trim();
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 0.2) return null;
  return n;
}

/**
 * 取引所の既定 Taker（成行相当）。
 * MEXC シミュレーションは Maker 0% / Taker 0.01% に固定（env 上書きなし）。
 */
export function getPaperTakerFeeRate(exchangeId: CcxtExchangeId): number {
  if (exchangeId === "mexc") {
    return 0.0001;
  }
  const override = readPaperTakerFeeOverride();
  if (override !== null) return override;
  switch (exchangeId) {
    case "bybit":
    case "binance":
    default:
      return 0.001;
  }
}

export function getPaperMakerFeeRate(exchangeId: CcxtExchangeId): number {
  switch (exchangeId) {
    case "mexc":
      return 0;
    case "bybit":
    case "binance":
    default:
      return 0.001;
  }
}

export function paperTakerLegFeeUsd(
  exchangeId: CcxtExchangeId,
  price: number,
  amount: number
): number {
  return price * amount * getPaperTakerFeeRate(exchangeId);
}
