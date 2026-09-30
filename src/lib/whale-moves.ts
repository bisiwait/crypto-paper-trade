/**
 * 「大口移動」ダッシュボード用。
 *
 * 現状の4銘柄（BTC/SOL/ETH/ZEC）を横断してオンチェーン監視するには、
 * チェーンごとの API キーとアドレスリストが必要で、特に ZEC は透明アドレス以外が見えない。
 * まずは取引所の公開 aggTrades から「名目が大きい約定」を拾い、全銘柄で同じ粒度のシグナルを出す。
 */

import type { TradingPairKey } from "./trading-pairs";
import { TRADING_PAIR_KEYS_ORDERED, TRADING_PAIRS } from "./trading-pairs";

export type WhaleMoveSide = "BUY" | "SELL";

export type WhaleMove = {
  id: string;
  pairKey: TradingPairKey;
  symbol: string;
  side: WhaleMoveSide;
  price: number;
  quantity: number;
  /** USDT 名目（概算） */
  notionalUsd: number;
  executedAt: string;
  /** データ源の説明（UI 用） */
  source: "exchange_agg_trade";
};

export type WhaleMovesResponse = {
  moves: WhaleMove[];
  thresholdsUsd: Record<TradingPairKey, number>;
  exchangeId: string;
  fetchedAt: string;
  note: string;
};

/** 銘柄ごとの「大口」とみなす名目下限（USDT） */
export const WHALE_NOTIONAL_THRESHOLD_USD: Record<TradingPairKey, number> = {
  BTC: 100_000,
  ETH: 50_000,
  SOL: 25_000,
  ZEC: 10_000,
};

export function whaleThresholdForPair(pairKey: TradingPairKey): number {
  return WHALE_NOTIONAL_THRESHOLD_USD[pairKey];
}

export function allWhaleWatchPairs(): Array<{ pairKey: TradingPairKey; symbol: string }> {
  return TRADING_PAIR_KEYS_ORDERED.map((pairKey) => ({
    pairKey,
    symbol: TRADING_PAIRS[pairKey],
  }));
}
