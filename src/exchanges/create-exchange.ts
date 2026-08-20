import ccxt, { type Exchange } from "ccxt";
import type { CcxtExchangeEnvConfig } from "./types";

type CcxtConstructorOpts = {
  enableRateLimit: boolean;
  apiKey?: string;
  secret?: string;
};

function baseOptions(config: CcxtExchangeEnvConfig): CcxtConstructorOpts {
  const opts: CcxtConstructorOpts = { enableRateLimit: true };
  if (config.apiKey) {
    opts.apiKey = config.apiKey;
  }
  if (config.secret) {
    opts.secret = config.secret;
  }
  return opts;
}

/** `USE_TESTNET=true` のときのみサンドボックス。既定は mainnet（false） */
function readCcxtTestnetFromEnv(): boolean {
  return (process.env.USE_TESTNET ?? "false").trim().toLowerCase() === "true";
}

/**
 * 設定に応じて ccxt の取引所インスタンスを生成する。
 * `USE_TESTNET=false`（既定）で mainnet。テストネットが必要なときだけ `USE_TESTNET=true`。
 */
export function createCcxtExchange(config: CcxtExchangeEnvConfig): Exchange {
  const common = baseOptions(config);
  const useTestnet = readCcxtTestnetFromEnv();

  let exchange: Exchange;

  switch (config.exchangeId) {
    case "bybit": {
      const defaultType = config.defaultType ?? "spot";
      exchange = new ccxt.bybit({
        ...common,
        options: {
          defaultType,
        },
      });
      break;
    }
    case "mexc": {
      const defaultType = config.defaultType ?? "spot";
      exchange = new ccxt.mexc({
        ...common,
        options: {
          defaultType,
          recvWindow: 10_000,
        },
      });
      break;
    }
    case "binance":
    default: {
      exchange = new ccxt.binance(common);
      break;
    }
  }

  if (typeof exchange.setSandboxMode === "function") {
    exchange.setSandboxMode(useTestnet);
  }

  const timeoutMs = Number(process.env.CCXT_TIMEOUT_MS ?? "30000");
  if (Number.isFinite(timeoutMs) && timeoutMs >= 3000) {
    exchange.timeout = timeoutMs;
  }
  if (config.exchangeId === "mexc") {
    exchange.timeout = Math.max(exchange.timeout ?? 0, 30_000);
  }

  /** 中間キャッシュで古いレスポンスが返るのを避ける（CDN / プロキシ対策） */
  const prevHeaders =
    exchange.headers && typeof exchange.headers === "object" ? exchange.headers : {};
  exchange.headers = {
    ...prevHeaders,
    "Cache-Control": "no-store, no-cache, must-revalidate",
    Pragma: "no-cache",
  };

  return exchange;
}

/** ログ用の一行ラベル */
export function formatCcxtExchangeLabel(config: CcxtExchangeEnvConfig): string {
  const hasKey = Boolean(config.apiKey && String(config.apiKey).trim());
  const hasSecret = Boolean(config.secret && String(config.secret).trim());
  const auth =
    hasKey && hasSecret
      ? "apiKey+secret=set"
      : hasKey
        ? "apiKey only (secret missing)"
        : "apiKey=(public only)";
  const net = readCcxtTestnetFromEnv() ? "sandbox" : "mainnet";
  return `${config.exchangeId} (${net}, ${auth})`;
}
