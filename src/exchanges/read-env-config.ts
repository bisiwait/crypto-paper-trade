import type { CcxtExchangeEnvConfig, CcxtExchangeId } from "./types";

const SUPPORTED: readonly CcxtExchangeId[] = ["binance", "bybit", "mexc"];

function parseExchangeId(raw: string | undefined): CcxtExchangeId {
  const id = (raw ?? "mexc").trim().toLowerCase() as CcxtExchangeId;
  if (SUPPORTED.includes(id)) {
    return id;
  }
  console.warn(
    `[CCXT] Unknown CCXT_EXCHANGE_ID="${raw ?? ""}", falling back to "mexc". ` +
      `Supported: ${SUPPORTED.join(", ")}`
  );
  return "mexc";
}

function keysForExchange(exchangeId: CcxtExchangeId): { apiKey?: string; secret?: string } {
  const legacyKey = process.env.CCXT_API_KEY?.trim() || undefined;
  const legacySecret = process.env.CCXT_API_SECRET?.trim() || undefined;

  if (exchangeId === "bybit") {
    return {
      apiKey: process.env.CCXT_BYBIT_API_KEY?.trim() || legacyKey,
      secret: process.env.CCXT_BYBIT_API_SECRET?.trim() || legacySecret,
    };
  }
  if (exchangeId === "mexc") {
    return {
      apiKey: process.env.CCXT_MEXC_API_KEY?.trim() || legacyKey,
      secret: process.env.CCXT_MEXC_API_SECRET?.trim() || legacySecret,
    };
  }
  return {
    apiKey: process.env.CCXT_BINANCE_API_KEY?.trim() || legacyKey,
    secret: process.env.CCXT_BINANCE_API_SECRET?.trim() || legacySecret,
  };
}

/**
 * 環境変数から取引所接続設定を読む。
 *
 * - CCXT_EXCHANGE_ID … binance | bybit | mexc（既定: mexc）
 * - 取引所別キー（推奨）: CCXT_BYBIT_API_KEY / CCXT_BYBIT_API_SECRET、CCXT_MEXC_API_KEY / CCXT_MEXC_API_SECRET
 * - CCXT_API_KEY / CCXT_API_SECRET … 後方互換（取引所別が未設定のときのフォールバック）
 * - CCXT_OPTIONS_DEFAULT_TYPE … 例: spot（未指定時、bybit / mexc は create 側で spot を既定にしうる）
 */
export function readCcxtExchangeEnvConfig(): CcxtExchangeEnvConfig {
  const exchangeId = parseExchangeId(process.env.CCXT_EXCHANGE_ID);
  const { apiKey: rawKey, secret: rawSecret } = keysForExchange(exchangeId);
  const apiKey = rawKey && String(rawKey).trim() !== "" ? String(rawKey).trim() : undefined;
  const secret = rawSecret && String(rawSecret).trim() !== "" ? String(rawSecret).trim() : undefined;
  const defaultType = process.env.CCXT_OPTIONS_DEFAULT_TYPE?.trim() || undefined;

  return {
    exchangeId,
    apiKey,
    secret,
    defaultType,
  };
}
