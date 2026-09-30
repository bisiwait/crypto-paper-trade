/**
 * 主要取引所ホット／コールド等の初期名簿。
 * 元データ: 公開ラベルセット（dawsbot/eth-labels）+ 補完。
 * 再生成: npx tsx scripts/build-eth-exchange-directory.ts
 */
import directoryJson from "./eth-exchange-directory.json";

export type ExchangeDirectoryEntry = {
  exchange: string;
  label: string;
};

export type CounterpartyKind = "exchange" | "wallet_or_unknown";

export type CounterpartyInfo = {
  address: string;
  kind: CounterpartyKind;
  exchange: string | null;
  label: string | null;
  /** 例: "→ Binance" / "← Coinbase" / "→ wallet・不明" */
  routeLabel: string;
};

const DIRECTORY = directoryJson as Record<string, ExchangeDirectoryEntry>;

/** ネームタグ文字列から取引所名を推定 */
export function exchangeNameFromLabel(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const l = raw.toLowerCase();
  if (l.includes("binance")) return "Binance";
  if (l.includes("coinbase")) return "Coinbase";
  if (l.includes("kraken")) return "Kraken";
  if (l.includes("okex") || /\bokx\b/.test(l)) return "OKX";
  if (l.includes("gemini")) return "Gemini";
  if (l.includes("bitfinex")) return "Bitfinex";
  if (l.includes("kucoin")) return "KuCoin";
  if (l.includes("huobi") || /\bhtx\b/.test(l)) return "HTX";
  if (l.includes("gate")) return "Gate";
  if (l.includes("bybit")) return "Bybit";
  if (l.includes("bitstamp")) return "Bitstamp";
  if (l.includes("crypto.com") || l.includes("crypto com")) return "Crypto.com";
  if (l.includes("upbit")) return "Upbit";
  if (l.includes("robinhood")) return "Robinhood";
  if (l.includes("mexc")) return "MEXC";
  if (l.includes("bitget")) return "Bitget";
  if (l.includes("bitmex")) return "Bitmex";
  return null;
}

export function lookupExchangeDirectory(
  address: string | null | undefined
): ExchangeDirectoryEntry | null {
  if (!address) return null;
  return DIRECTORY[address.toLowerCase()] ?? null;
}

/**
 * 送金の相手先を分類する。
 * @param direction 監視アドレスから見た向き
 * @param counterpartyAddress OUT なら to、IN なら from
 * @param hintLabel リッチリスト等で分かっている相手のラベル（任意）
 */
export function classifyCounterparty(params: {
  direction: "IN" | "OUT";
  counterpartyAddress: string;
  hintLabel?: string | null;
}): CounterpartyInfo {
  const address = params.counterpartyAddress;
  const fromDir = lookupExchangeDirectory(address);
  const fromHint = exchangeNameFromLabel(params.hintLabel ?? null);
  const exchange = fromDir?.exchange ?? fromHint;
  const label = fromDir?.label ?? params.hintLabel ?? null;

  if (exchange) {
    const arrow = params.direction === "OUT" ? "→" : "←";
    return {
      address,
      kind: "exchange",
      exchange,
      label,
      routeLabel: `${arrow} ${exchange}`,
    };
  }

  const arrow = params.direction === "OUT" ? "→" : "←";
  return {
    address,
    kind: "wallet_or_unknown",
    exchange: null,
    label: null,
    routeLabel: `${arrow} wallet・不明`,
  };
}

export function exchangeDirectoryStats(): { total: number; byExchange: Record<string, number> } {
  const byExchange: Record<string, number> = {};
  for (const v of Object.values(DIRECTORY)) {
    byExchange[v.exchange] = (byExchange[v.exchange] ?? 0) + 1;
  }
  return { total: Object.keys(DIRECTORY).length, byExchange };
}
