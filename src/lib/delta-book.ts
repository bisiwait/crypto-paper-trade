/**
 * デルタニュートラル検証用の別ペーパー。
 * 日足トレンドの trades / balances には書かず、bot_status の 1 要素としてだけ持つ。
 */

export const DELTA_BOOK_SYMBOL = "DELTA_BOOK";
export const DELTA_BOOK_EVENT_CAP = 20;

export type DeltaBookEvent = {
  at: string;
  symbol: string;
  reason: string;
  /** この記録での増減（ファンディング受取など）。建玉の出入りは 0 でもよい */
  amount: number;
  cash: number;
};

export type DeltaBookHedgeSnap = {
  symbol: string;
  entryPrice: number;
  qty: number;
  lastFundingAtMs: number;
  accruedFundingUsd: number;
};

export type DeltaBookQuote = {
  symbol: string;
  eightHourRate: number | null;
  apr: number | null;
  hedged: boolean;
};

export type DeltaBookSnapshot = {
  cash: number;
  equity: number;
  updatedAt: string;
  hedges: DeltaBookHedgeSnap[];
  quotes: DeltaBookQuote[];
  events: DeltaBookEvent[];
};

function num(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseHedge(value: unknown): DeltaBookHedgeSnap | null {
  if (typeof value !== "object" || value === null) return null;
  const o = value as Record<string, unknown>;
  const entryPrice = num(o.entryPrice);
  const qty = num(o.qty);
  const lastFundingAtMs = num(o.lastFundingAtMs);
  const accruedFundingUsd = num(o.accruedFundingUsd);
  if (typeof o.symbol !== "string" || entryPrice === null || qty === null) return null;
  if (!(entryPrice > 0) || !(qty > 0)) return null;
  return {
    symbol: o.symbol,
    entryPrice,
    qty,
    lastFundingAtMs: lastFundingAtMs !== null && lastFundingAtMs > 0 ? lastFundingAtMs : 0,
    accruedFundingUsd: accruedFundingUsd ?? 0,
  };
}

function parseQuote(value: unknown): DeltaBookQuote | null {
  if (typeof value !== "object" || value === null) return null;
  const o = value as Record<string, unknown>;
  if (typeof o.symbol !== "string") return null;
  const eightHourRate = o.eightHourRate === null ? null : num(o.eightHourRate);
  const apr = o.apr === null ? null : num(o.apr);
  return {
    symbol: o.symbol,
    eightHourRate,
    apr,
    hedged: o.hedged === true,
  };
}

function parseEvent(value: unknown): DeltaBookEvent | null {
  if (typeof value !== "object" || value === null) return null;
  const o = value as Record<string, unknown>;
  const cash = num(o.cash);
  const amount = num(o.amount);
  if (typeof o.at !== "string" || typeof o.reason !== "string" || cash === null) return null;
  return {
    at: o.at,
    symbol: typeof o.symbol === "string" ? o.symbol : "",
    reason: o.reason,
    amount: amount ?? 0,
    cash,
  };
}

/** bot_status.symbols[].detail の JSON を読む。壊れていれば null */
export function parseDeltaBookSnapshot(detail: unknown): DeltaBookSnapshot | null {
  const raw = typeof detail === "string" ? safeJson(detail) : detail;
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const cash = num(o.cash);
  const equity = num(o.equity);
  if (cash === null || equity === null) return null;
  return {
    cash,
    equity,
    updatedAt: typeof o.updatedAt === "string" ? o.updatedAt : "",
    hedges: Array.isArray(o.hedges)
      ? o.hedges.flatMap((item) => {
          const row = parseHedge(item);
          return row ? [row] : [];
        })
      : [],
    quotes: Array.isArray(o.quotes)
      ? o.quotes.flatMap((item) => {
          const row = parseQuote(item);
          return row ? [row] : [];
        })
      : [],
    events: Array.isArray(o.events)
      ? o.events.flatMap((item) => {
          const row = parseEvent(item);
          return row ? [row] : [];
        })
      : [],
  };
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
