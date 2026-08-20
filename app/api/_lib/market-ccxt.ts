import type { Exchange } from "ccxt";
import type { CcxtExchangeId } from "@/src/exchanges/types";
import { createCcxtExchange } from "@/src/exchanges/create-exchange";
import { readCcxtExchangeEnvConfig } from "@/src/exchanges/read-env-config";

/**
 * チャート／Ticker 用。認証情報なしの公開 API のみ。
 * `CCXT_EXCHANGE_ID` に追従（未設定時は mexc）。
 */
export function createReadonlyMarketExchange(exchangeId: CcxtExchangeId): Exchange {
  const defaultType = exchangeId === "bybit" || exchangeId === "mexc" ? "spot" : undefined;
  const ex = createCcxtExchange({
    exchangeId,
    apiKey: undefined,
    secret: undefined,
    defaultType,
  });
  // MEXC は短間隔の公開 API でも 510 を返すことがあるため、リクエスト間隔の下限を上げる
  if (exchangeId === "mexc") {
    const minMs = Number(process.env.CCXT_MEXC_MIN_REQUEST_MS ?? "400");
    if (Number.isFinite(minMs) && minMs >= 80) {
      ex.rateLimit = Math.max(ex.rateLimit ?? 50, minMs);
    }
  }
  return ex;
}

export function marketExchangeIdFromEnv(): CcxtExchangeId {
  return readCcxtExchangeEnvConfig().exchangeId;
}
