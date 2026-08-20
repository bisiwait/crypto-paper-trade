/**
 * ティッカー API が一時失敗しても、直前の有効価格を localStorage に保持して表示が空にならないようにする。
 */

const STORAGE_KEY = "paperTradeMarkPriceV1";

type StoredMap = Record<string, { p: number; t: number }>;

function parseStored(raw: string | null): StoredMap {
  if (!raw) return {};
  try {
    const o = JSON.parse(raw) as unknown;
    if (!o || typeof o !== "object") return {};
    return o as StoredMap;
  } catch {
    return {};
  }
}

export function readMarkPriceFromLocalCache(symbol: string): number | null {
  if (typeof window === "undefined") return null;
  const sym = symbol.trim();
  if (!sym) return null;
  const row = parseStored(window.localStorage.getItem(STORAGE_KEY))[sym];
  if (!row || !Number.isFinite(row.p) || row.p <= 0) return null;
  return row.p;
}

export function writeMarkPriceToLocalCache(symbol: string, price: number): void {
  if (typeof window === "undefined") return;
  const sym = symbol.trim();
  if (!sym || !Number.isFinite(price) || price <= 0) return;
  try {
    const map = parseStored(window.localStorage.getItem(STORAGE_KEY));
    map[sym] = { p: price, t: Date.now() };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    /* quota / private mode */
  }
}

/** マウント時に markPrices のシード用 */
export function readAllMarkPricesFromLocalCache(): Partial<Record<string, number>> {
  if (typeof window === "undefined") return {};
  const map = parseStored(window.localStorage.getItem(STORAGE_KEY));
  const out: Partial<Record<string, number>> = {};
  for (const [sym, row] of Object.entries(map)) {
    if (row && Number.isFinite(row.p) && row.p > 0) {
      out[sym] = row.p;
    }
  }
  return out;
}
