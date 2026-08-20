import type { CcxtExchangeId } from "@/src/exchanges/types";
import { paperTakerLegFeeUsd } from "@/src/exchanges/paper-fee-rates";

/** ダッシュボード / Analytics で共有する約定行（Supabase trades 互換） */
export type TradeSettlementRow = {
  id?: number | string;
  side: string;
  symbol: string;
  price: number;
  averageprice?: number;
  triggerprice?: number;
  pnl: number | null;
  fee?: number | null;
  net_pnl?: number | null;
  quantity?: number | null;
  position_size_pct?: number | null;
  istest?: boolean;
  executedat: string;
};

export function tradeQuantity(trade: { quantity?: number | null }): number {
  const q = trade.quantity;
  if (typeof q === "number" && Number.isFinite(q) && q > 0) return q;
  return 1;
}

export function roundUsd2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function isClosingTradeSide(side: string): boolean {
  const u = String(side).toUpperCase();
  return u === "SELL" || u === "COVER";
}

export function legFeeUsd(
  trade: { fee?: number | null; price: number; quantity?: number | null },
  feeExchangeId: CcxtExchangeId
): number {
  if (typeof trade.fee === "number" && Number.isFinite(trade.fee)) return trade.fee;
  return paperTakerLegFeeUsd(feeExchangeId, trade.price, tradeQuantity(trade));
}

export function toFiniteNumber(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function tradeRowKey(t: TradeSettlementRow): string {
  const idNum = t.id != null ? Number(t.id) : NaN;
  if (Number.isFinite(idNum)) return `id:${idNum}`;
  return `row:${t.executedat}:${String(t.side).toUpperCase()}:${t.price}:${t.symbol}`;
}

export type RoundTripSettlementMaps = {
  netByClosingKey: Map<string, number>;
  grossByClosingKey: Map<string, number>;
  entryPriceByClosingKey: Map<string, number>;
  pnlPercentByClosingKey: Map<string, number>;
  openEntryBySymbol: Map<string, TradeSettlementRow>;
};

export function buildRoundTripSettlementMaps(
  trades: TradeSettlementRow[],
  feeExchangeId: CcxtExchangeId
): RoundTripSettlementMaps {
  const sorted = [...trades].sort((a, b) => {
    const d = new Date(a.executedat).getTime() - new Date(b.executedat).getTime();
    if (d !== 0) return d;
    return (Number(a.id) || 0) - (Number(b.id) || 0);
  });
  const netByClosingKey = new Map<string, number>();
  const grossByClosingKey = new Map<string, number>();
  const entryPriceByClosingKey = new Map<string, number>();
  const pnlPercentByClosingKey = new Map<string, number>();
  const open = new Map<string, TradeSettlementRow>();

  for (const t of sorted) {
    const side = String(t.side).toUpperCase();
    const sym = t.symbol.trim();

    if (side === "BUY") {
      open.set(sym, t);
    } else if (side === "SHORT") {
      open.set(sym, t);
    } else if (side === "SELL") {
      const entry = open.get(sym);
      if (entry && String(entry.side).toUpperCase() === "BUY") {
        const q = tradeQuantity(entry);
        const gross = (t.price - entry.price) * q;
        const fees = legFeeUsd(entry, feeExchangeId) + legFeeUsd(t, feeExchangeId);
        const net = roundUsd2(gross - fees);
        const key = tradeRowKey(t);
        netByClosingKey.set(key, net);
        grossByClosingKey.set(key, roundUsd2(gross));
        entryPriceByClosingKey.set(key, entry.price);
        const denom = entry.price * q;
        if (Number.isFinite(denom) && denom > 0) {
          pnlPercentByClosingKey.set(key, Math.round((net / denom) * 10_000) / 100);
        }
        open.delete(sym);
      }
    } else if (side === "COVER") {
      const entry = open.get(sym);
      if (entry && String(entry.side).toUpperCase() === "SHORT") {
        const q = tradeQuantity(entry);
        const gross = (entry.price - t.price) * q;
        const fees = legFeeUsd(entry, feeExchangeId) + legFeeUsd(t, feeExchangeId);
        const net = roundUsd2(gross - fees);
        const key = tradeRowKey(t);
        netByClosingKey.set(key, net);
        grossByClosingKey.set(key, roundUsd2(gross));
        entryPriceByClosingKey.set(key, entry.price);
        const denom = entry.price * q;
        if (Number.isFinite(denom) && denom > 0) {
          pnlPercentByClosingKey.set(key, Math.round((net / denom) * 10_000) / 100);
        }
        open.delete(sym);
      }
    }
  }

  return {
    netByClosingKey,
    grossByClosingKey,
    entryPriceByClosingKey,
    pnlPercentByClosingKey,
    openEntryBySymbol: new Map(open),
  };
}

export function displayNetPnlForClosingRow(
  trade: TradeSettlementRow,
  maps: RoundTripSettlementMaps
): number | null {
  if (!isClosingTradeSide(trade.side)) return null;
  const key = tradeRowKey(trade);
  const fromPair = maps.netByClosingKey.get(key);
  if (typeof fromPair === "number" && Number.isFinite(fromPair)) return fromPair;
  const fromNetCol = toFiniteNumber(trade.net_pnl);
  if (fromNetCol !== null) return fromNetCol;
  const fromPnlCol = toFiniteNumber(trade.pnl);
  if (fromPnlCol !== null) return fromPnlCol;
  return null;
}

export function floatingPnlUsdForOpenEntryRow(
  trade: TradeSettlementRow,
  maps: RoundTripSettlementMaps,
  marks: Partial<Record<string, number>>
): number | null {
  const side = String(trade.side).toUpperCase();
  if (side !== "BUY" && side !== "SHORT") return null;
  const sym = trade.symbol.trim();
  const openEntry = maps.openEntryBySymbol.get(sym);
  if (!openEntry) return null;
  if (tradeRowKey(openEntry) !== tradeRowKey(trade)) return null;
  const raw = marks[sym] ?? marks[trade.symbol.trim()];
  const mark = typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : null;
  if (mark === null) return null;
  const q = tradeQuantity(trade);
  if (side === "BUY") {
    return roundUsd2((mark - trade.price) * q);
  }
  return roundUsd2((trade.price - mark) * q);
}

export function feeUsdForExecution(
  trade: TradeSettlementRow,
  feeExchangeId: CcxtExchangeId
): number {
  return legFeeUsd(trade, feeExchangeId);
}

export function isOpenEntryRow(trade: TradeSettlementRow, maps: RoundTripSettlementMaps): boolean {
  const side = String(trade.side).toUpperCase();
  if (side !== "BUY" && side !== "SHORT") return false;
  const sym = trade.symbol.trim();
  const openEntry = maps.openEntryBySymbol.get(sym);
  if (!openEntry) return false;
  return tradeRowKey(openEntry) === tradeRowKey(trade);
}
