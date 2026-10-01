import type { Exchange } from "ccxt";
import type { CcxtExchangeId } from "@/src/exchanges/types";
import { createCcxtExchange } from "@/src/exchanges/create-exchange";
import { readCcxtExchangeEnvConfig } from "@/src/exchanges/read-env-config";

/**
 * プロセス内で取引所ごとに1つだけ持つ。
 * リクエストごとに new すると loadMarkets（現物以外も含む巨大な市場一覧）が積み重なり、
 * ダッシュボードが数分でヒープ不足になる。
 */
const readonlyExchanges = new Map<CcxtExchangeId, Exchange>();

/** 現物 ticker だけ使う。先物・オプションの市場一覧はメモリを大きく増やすので読まない。 */
function restrictToSpotMarkets(ex: Exchange): void {
  const options = ex.options as Record<string, unknown>;
  options.fetchMarkets = { types: ["spot"] };
  options.fetchMargins = false;
  options.loadAllOptions = false;
}

/**
 * チャート／Ticker 用。認証情報なしの公開 API のみ。
 * `CCXT_EXCHANGE_ID` に追従（未設定時は mexc）。
 */
export function createReadonlyMarketExchange(exchangeId: CcxtExchangeId): Exchange {
  const cached = readonlyExchanges.get(exchangeId);
  if (cached) return cached;

  const defaultType = "spot";
  const ex = createCcxtExchange({
    exchangeId,
    apiKey: undefined,
    secret: undefined,
    defaultType,
  });
  restrictToSpotMarkets(ex);
  // 市場一覧の初回取得が 3 秒を超えることがある。短すぎると失敗のたびに一覧を作り直す。
  ex.timeout = Math.max(ex.timeout ?? 0, 15_000);
  // MEXC は短間隔の公開 API でも 510 を返すことがあるため、リクエスト間隔の下限を上げる
  if (exchangeId === "mexc") {
    const minMs = Number(process.env.CCXT_MEXC_MIN_REQUEST_MS ?? "400");
    if (Number.isFinite(minMs) && minMs >= 80) {
      ex.rateLimit = Math.max(ex.rateLimit ?? 50, minMs);
    }
  }
  readonlyExchanges.set(exchangeId, ex);
  return ex;
}

export function marketExchangeIdFromEnv(): CcxtExchangeId {
  return readCcxtExchangeEnvConfig().exchangeId;
}
