/**
 * ccxt で切り替え対象にする取引所 ID（小文字・ccxt の id と一致）
 */
export type CcxtExchangeId = "binance" | "bybit" | "mexc";

export type CcxtExchangeEnvConfig = {
  exchangeId: CcxtExchangeId;
  apiKey?: string;
  secret?: string;
  /**
   * Bybit 等で market 種別を固定する場合（未指定時は bybit のみ `spot`）
   * 例: spot / swap / future
   */
  defaultType?: string;
};
