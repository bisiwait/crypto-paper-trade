import type { CcxtExchangeId } from "@/src/exchanges/types";
import type { RoundTripSettlementMaps } from "@/src/lib/trade-settlement-maps";
import {
  type TradeSettlementRow,
  buildRoundTripSettlementMaps,
  displayNetPnlForClosingRow,
  isClosingTradeSide,
} from "@/src/lib/trade-settlement-maps";

function toFinite(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function netPnlForClosingRowOrColumn(
  t: TradeSettlementRow,
  maps: RoundTripSettlementMaps
): number {
  const fromMaps = displayNetPnlForClosingRow(t, maps);
  if (fromMaps !== null) return fromMaps;
  const net = toFinite(t.net_pnl);
  if (net !== null) return Math.round(net * 100) / 100;
  const pnl = toFinite(t.pnl);
  if (pnl !== null) return Math.round(pnl * 100) / 100;
  return 0;
}

/**
 * trades テーブル由来の約定のうち、決済済み（SELL/COVER）行のみの純損益を合算する。
 * 往復ペア計算は `buildRoundTripSettlementMaps` に準拠（ペア不能時は DB 列にフォールバック）。
 */
export function sumRealizedPnlClosedTradesOnly(
  trades: TradeSettlementRow[],
  feeExchangeId: CcxtExchangeId
): number {
  const maps = buildRoundTripSettlementMaps(trades, feeExchangeId);
  let sum = 0;
  for (const t of trades) {
    if (!isClosingTradeSide(t.side)) continue;
    sum += netPnlForClosingRowOrColumn(t, maps);
  }
  return Math.round(sum * 100) / 100;
}
