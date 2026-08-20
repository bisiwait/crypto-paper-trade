/**
 * ダッシュボード・ボットで共有する取引ペア定義。
 * 銘柄を増やすときはこのオブジェクトにキーを足すだけ（他ファイルの配列と二重管理しない）。
 *
 * `BOT_WATCH_SYMBOLS`（カンマ区切り）は既定リストに「追加」され、既定の 5 銘柄は消えません。
 */
export const TRADING_PAIRS = {
  BTC: "BTC/USDT",
  SOL: "SOL/USDT",
  ETH: "ETH/USDT",
  AVAX: "AVAX/USDT",
  PEPE: "PEPE/USDT",
} as const;

export type TradingPairKey = keyof typeof TRADING_PAIRS;

export const DEFAULT_TRADING_PAIR_KEY: TradingPairKey = "ETH";

/** 表示・監視の安定した順序（オブジェクト定義順に依存しない） */
export const TRADING_PAIR_KEYS_ORDERED: TradingPairKey[] = [
  "BTC",
  "SOL",
  "ETH",
  "AVAX",
  "PEPE",
];

/** `TRADING_PAIR_KEYS_ORDERED` と同一（プルダウン等で利用） */
export const TRADING_PAIR_KEYS = TRADING_PAIR_KEYS_ORDERED;

export function symbolForPairKey(key: TradingPairKey): string {
  return TRADING_PAIRS[key];
}

/** 既定の並行監視シンボル（TRADING_PAIRS の順序どおり） */
export function defaultWatchSymbols(): string[] {
  return TRADING_PAIR_KEYS_ORDERED.map((k) => TRADING_PAIRS[k]);
}

/**
 * ボットが並行監視する ccxt シンボル一覧。
 * 環境変数がある場合はそのシンボルを既定リストに追加（重複除去）。空なら既定 5 銘柄のみ。
 */
export function parseWatchSymbolsFromEnv(): string[] {
  const base = defaultWatchSymbols();
  const raw = process.env.BOT_WATCH_SYMBOLS?.trim();
  if (!raw) {
    return [...base];
  }
  const fromEnv = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of base) {
    seen.add(s);
    out.push(s);
  }
  for (const s of fromEnv) {
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

export function pairKeyFromSymbol(sym: string): TradingPairKey | null {
  const t = sym.trim();
  for (const k of TRADING_PAIR_KEYS_ORDERED) {
    if (TRADING_PAIRS[k] === t) return k;
  }
  return null;
}
