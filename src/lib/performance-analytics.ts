import type { SupabaseClient } from "@supabase/supabase-js";
import type { CcxtExchangeId } from "@/src/exchanges/types";
import { INITIAL_BALANCE_USD } from "@/src/lib/constants";
import { TRADING_PAIR_KEYS_ORDERED, TRADING_PAIRS } from "@/src/lib/trading-pairs";
import {
  netPnlForClosingRowOrColumn,
  sumRealizedPnlClosedTradesOnly,
} from "@/src/lib/realized-pnl-from-closes";
import {
  type TradeSettlementRow,
  buildRoundTripSettlementMaps,
  isClosingTradeSide,
  legFeeUsd,
  tradeQuantity,
} from "@/src/lib/trade-settlement-maps";

export type AnalyticsRangeKey = "all" | "24h" | "7d";

export type ClosingTradeMinimal = {
  symbol: string;
  executedat: string;
  id: number;
  pnl: number;
};

export type AnalyticsSymbolRow = {
  symbol: string;
  displayName: string;
  /** 決済済み（SELL/COVER）トレード数 */
  tradeCount: number;
  winCount: number;
  lossCount: number;
  breakevenCount: number;
  winRate: number;
  avgWin: number | null;
  avgLoss: number | null;
  riskReward: number | null;
  /** 決済済みのみの合計 */
  realizedPnl: number;
  /** 勝ちトレード（確定）の利益合計 */
  closedProfitSum: number;
  /** 負けトレード（確定）の損失合計（負の数の和） */
  closedLossSum: number;
  /** 未決済建玉の含み損益（読込時 Ticker。建玉が無ければ 0） */
  floatingPnl: number;
  /** realized + floating（ダッシュボードの銘柄別イメージに合わせる） */
  totalPnl: number;
};

export type AnalyticsSummary = {
  totalPnl: number;
  expectedValue: number;
  totalWinRate: number;
  profitFactor: number | null;
  maxDrawdown: number;
  totalTrades: number;
  winCount: number;
  lossCount: number;
  breakevenCount: number;
};

export type AnalyticsApiResponse = {
  ok: true;
  range: AnalyticsRangeKey;
  sinceEffectiveIso: string | null;
  pnlBaselineAt: string | null;
  initialBalanceUsd: number;
  totalEquityUsd: number;
  /** 決済行の純損益合計（集計レンジ内） */
  realizedClosedPnl: number;
  /** 建玉の含み合計 */
  floatingPnlTotal: number;
  /**
   * 総資産と厳密に整合する「確定」内訳: totalPnlFrom2000 − floating。
   * 決済行 net 合計（realizedClosedPnl）と数セントずれる場合がある（現金リプレイと決済 net の定義差）。
   */
  realizedPnlAssetAligned: number;
  /** |initial + realizedAssetAligned + floating − totalEquity| が 0 でないときのみ */
  pnlIdentityResidualCents: number;
  summary: AnalyticsSummary;
  symbols: AnalyticsSymbolRow[];
};

function toFiniteNumber(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function roundUsd2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * 建玉 MTM 用。`marks` はウォッチリストのスポット短名（例: BTC/USDT）キーが中心のため、
 * DB が `BTC/USDT:USDT` のように settlement を付ける場合はベース銘柄でフォールバックする。
 */
export function markPriceForSymbol(sym: string, marks: Record<string, number>): number | null {
  const t = sym.trim();
  const direct = marks[t];
  if (typeof direct === "number" && Number.isFinite(direct) && direct > 0) return direct;
  const colon = t.indexOf(":");
  if (colon > 0) {
    const base = t.slice(0, colon);
    const b = marks[base];
    if (typeof b === "number" && Number.isFinite(b) && b > 0) return b;
  }
  return null;
}

/** テーブル用の短い銘柄ラベル（例: BTC/USDT:USDT → BTC） */
export function symbolDisplayName(raw: string): string {
  const s = raw.trim();
  const slash = s.indexOf("/");
  if (slash > 0) return s.slice(0, slash);
  return s || "—";
}

function realizedPnlFromRow(netPnl: unknown, pnl: unknown): number {
  const net = toFiniteNumber(netPnl);
  if (net !== null) return roundUsd2(net);
  const gross = toFiniteNumber(pnl);
  if (gross !== null) return roundUsd2(gross);
  return 0;
}

function maxDrawdownUsdFromPnlsSequence(pnlsInTimeOrder: number[]): number {
  let cum = 0;
  let peak = -Infinity;
  let maxDd = 0;
  for (const p of pnlsInTimeOrder) {
    cum += p;
    if (cum > peak) peak = cum;
    const dd = peak - cum;
    if (dd > maxDd) maxDd = dd;
  }
  return roundUsd2(maxDd);
}

function mean(nums: number[]): number | null {
  if (nums.length === 0) return null;
  const s = nums.reduce((a, b) => a + b, 0);
  return roundUsd2(s / nums.length);
}

function aggregateSymbol(rows: ClosingTradeMinimal[]): AnalyticsSymbolRow {
  const symbol = rows[0]?.symbol.trim() || "—";
  const pnls = rows.map((r) => r.pnl);
  let wins = 0;
  let losses = 0;
  let be = 0;
  const winVals: number[] = [];
  const lossVals: number[] = [];
  let totalPnl = 0;
  let closedProfitSum = 0;
  let closedLossSum = 0;
  for (const p of pnls) {
    totalPnl += p;
    if (p > 0) {
      wins += 1;
      winVals.push(p);
      closedProfitSum += p;
    } else if (p < 0) {
      losses += 1;
      lossVals.push(p);
      closedLossSum += p;
    } else {
      be += 1;
    }
  }
  const tradeCount = rows.length;
  const winRate = tradeCount > 0 ? roundUsd2((wins / tradeCount) * 100) : 0;
  const avgWin = mean(winVals);
  const avgLoss = mean(lossVals);
  let riskReward: number | null = null;
  if (avgWin !== null && avgLoss !== null && avgLoss !== 0) {
    riskReward = roundUsd2(avgWin / Math.abs(avgLoss));
  }
  const realized = roundUsd2(totalPnl);
  return {
    symbol,
    displayName: symbolDisplayName(symbol),
    tradeCount,
    winCount: wins,
    lossCount: losses,
    breakevenCount: be,
    winRate,
    avgWin,
    avgLoss,
    riskReward,
    realizedPnl: realized,
    closedProfitSum: roundUsd2(closedProfitSum),
    closedLossSum: roundUsd2(closedLossSum),
    floatingPnl: 0,
    totalPnl: realized,
  };
}

export function buildAnalyticsFromClosingTrades(
  rows: ClosingTradeMinimal[]
): { summary: AnalyticsSummary; symbols: AnalyticsSymbolRow[] } {
  const sorted = [...rows].sort((a, b) => {
    const t = new Date(a.executedat).getTime() - new Date(b.executedat).getTime();
    if (t !== 0) return t;
    return a.id - b.id;
  });

  let wins = 0;
  let losses = 0;
  let be = 0;
  const winVals: number[] = [];
  const lossVals: number[] = [];
  let totalPnl = 0;
  const pnlsOrdered: number[] = [];

  for (const r of sorted) {
    const p = r.pnl;
    pnlsOrdered.push(p);
    totalPnl += p;
    if (p > 0) {
      wins += 1;
      winVals.push(p);
    } else if (p < 0) {
      losses += 1;
      lossVals.push(p);
    } else {
      be += 1;
    }
  }

  const totalTrades = sorted.length;
  const totalWinRate = totalTrades > 0 ? roundUsd2((wins / totalTrades) * 100) : 0;
  const expectedValue = totalTrades > 0 ? roundUsd2(totalPnl / totalTrades) : 0;

  const sumWins = winVals.reduce((a, b) => a + b, 0);
  const sumLosses = lossVals.reduce((a, b) => a + b, 0);
  let profitFactor: number | null = null;
  if (sumLosses < 0) {
    profitFactor = roundUsd2(sumWins / Math.abs(sumLosses));
  } else if (sumWins > 0 && sumLosses === 0) {
    profitFactor = null;
  }

  const maxDrawdown = totalTrades > 0 ? maxDrawdownUsdFromPnlsSequence(pnlsOrdered) : 0;

  const bySymbol = new Map<string, ClosingTradeMinimal[]>();
  for (const r of sorted) {
    const key = r.symbol.trim();
    const list = bySymbol.get(key);
    if (list) list.push(r);
    else bySymbol.set(key, [r]);
  }

  const symbols = Array.from(bySymbol.entries())
    .map(([, list]) => aggregateSymbol(list))
    .sort((a, b) => a.symbol.localeCompare(b.symbol));

  return {
    summary: {
      totalPnl: roundUsd2(totalPnl),
      expectedValue,
      totalWinRate,
      profitFactor,
      maxDrawdown,
      totalTrades,
      winCount: wins,
      lossCount: losses,
      breakevenCount: be,
    },
    symbols,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function withRetry<T>(label: string, fn: () => Promise<T>, attempts = 4): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (i < attempts - 1) {
        await sleep(280 * 2 ** i);
      }
    }
  }
  throw last instanceof Error ? last : new Error(`${label}: ${String(last)}`);
}

function numField(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return NaN;
}

export function normalizeSupabaseTrade(row: Record<string, unknown>): TradeSettlementRow | null {
  const symbol = typeof row.symbol === "string" ? row.symbol.trim() : "";
  const side = typeof row.side === "string" ? row.side : "";
  const executedat = typeof row.executedat === "string" ? row.executedat : "";
  const price = numField(row.price);
  if (!symbol || !executedat || !Number.isFinite(price)) return null;
  const id = row.id as string | number | undefined;
  const pnl = row.pnl === null || row.pnl === undefined ? null : numField(row.pnl);
  const net_pnl =
    row.net_pnl === null || row.net_pnl === undefined ? null : numField(row.net_pnl);
  const fee = row.fee === null || row.fee === undefined ? null : numField(row.fee);
  const quantity =
    row.quantity === null || row.quantity === undefined ? null : numField(row.quantity);
  const position_size_pct =
    row.position_size_pct === null || row.position_size_pct === undefined
      ? null
      : numField(row.position_size_pct);
  const averageprice = numField(row.averageprice);
  const triggerprice = numField(row.triggerprice);
  const istest = Boolean(row.istest);
  return {
    id,
    side,
    symbol,
    price,
    averageprice: Number.isFinite(averageprice) ? averageprice : price,
    triggerprice: Number.isFinite(triggerprice) ? triggerprice : price,
    pnl: pnl !== null && Number.isFinite(pnl) ? pnl : null,
    fee: fee !== null && Number.isFinite(fee) ? fee : null,
    net_pnl: net_pnl !== null && Number.isFinite(net_pnl) ? net_pnl : null,
    quantity: quantity !== null && Number.isFinite(quantity) ? quantity : null,
    position_size_pct:
      position_size_pct !== null && Number.isFinite(position_size_pct) ? position_size_pct : null,
    istest,
    executedat,
  };
}

function maxDrawdownFromEquityPath(equityPoints: number[]): number {
  if (equityPoints.length === 0) return 0;
  let peak = -Infinity;
  let maxDd = 0;
  for (const e of equityPoints) {
    if (e > peak) peak = e;
    const dd = peak - e;
    if (dd > maxDd) maxDd = dd;
  }
  return roundUsd2(maxDd);
}

/**
 * ダッシュボードと同様の現金リプレイ＋建玉 MTM。`equitySamples` は Max DD 用（軍資金起点）。
 */
export function computeEquityPathAndFloatingSplits(
  trades: TradeSettlementRow[],
  marks: Record<string, number>,
  latestCashBalance: number | null,
  feeExchangeId: CcxtExchangeId
): {
  equitySamples: number[];
  cashReplayed: number;
  floatingBySymbol: Map<string, number>;
  holdingsMarketValue: number;
  totalEquity: number;
} {
  const chronological = [...trades].sort((a, b) => {
    const d = new Date(a.executedat).getTime() - new Date(b.executedat).getTime();
    if (d !== 0) return d;
    return (Number(a.id) || 0) - (Number(b.id) || 0);
  });

  let cashReplayed = INITIAL_BALANCE_USD;
  const positions = new Map<string, { quantity: number; entryPrice: number | null }>();

  const mtmOpenHoldings = (): number => {
    let sum = 0;
    for (const [sym, pos] of positions) {
      if (pos.quantity === 0 || pos.entryPrice == null) continue;
      const entry = pos.entryPrice;
      const markPx = markPriceForSymbol(sym, marks) ?? entry;
      sum += pos.quantity * markPx;
    }
    return roundUsd2(sum);
  };

  const equitySamples: number[] = [];
  equitySamples.push(roundUsd2(cashReplayed + mtmOpenHoldings()));

  for (const trade of chronological) {
    const sym = trade.symbol.trim();
    const current = positions.get(sym) ?? { quantity: 0, entryPrice: null };
    const fee = legFeeUsd(trade, feeExchangeId);
    const q = tradeQuantity(trade);
    const side = String(trade.side).toUpperCase();

    if (side === "BUY") {
      cashReplayed -= trade.price * q + fee;
      if (current.quantity < 0) {
        current.quantity = 0;
        current.entryPrice = null;
      } else {
        current.quantity = q;
        current.entryPrice = trade.price;
      }
    } else if (side === "SHORT") {
      cashReplayed += trade.price * q - fee;
      if (current.quantity > 0) {
        current.quantity = 0;
        current.entryPrice = null;
      } else {
        current.quantity = -q;
        current.entryPrice = trade.price;
      }
    } else if (side === "SELL") {
      cashReplayed += trade.price * q - fee;
      current.quantity = 0;
      current.entryPrice = null;
    } else if (side === "COVER") {
      cashReplayed -= trade.price * q + fee;
      current.quantity = 0;
      current.entryPrice = null;
    }
    positions.set(sym, current);
    equitySamples.push(roundUsd2(cashReplayed + mtmOpenHoldings()));
  }

  const cashBasis =
    latestCashBalance != null && Number.isFinite(latestCashBalance)
      ? latestCashBalance
      : cashReplayed;
  const holdingsMarketValue = mtmOpenHoldings();
  const totalEquity = roundUsd2(cashBasis + holdingsMarketValue);
  equitySamples.push(totalEquity);

  const floatingBySymbol = new Map<string, number>();
  for (const [sym, pos] of positions) {
    if (pos.quantity === 0 || pos.entryPrice == null) continue;
    const entry = pos.entryPrice;
    const mark = markPriceForSymbol(sym, marks);
    const qty = pos.quantity;
    const absQ = Math.abs(qty);
    const markPx = mark ?? entry;
    const floatUsd =
      qty > 0 ? (markPx - entry) * absQ : (entry - markPx) * absQ;
    floatingBySymbol.set(sym, roundUsd2(floatUsd));
  }

  return {
    equitySamples,
    cashReplayed,
    floatingBySymbol,
    holdingsMarketValue,
    totalEquity,
  };
}

export function buildClosingRowsFromSettlementTrades(
  trades: TradeSettlementRow[],
  feeExchangeId: CcxtExchangeId
): ClosingTradeMinimal[] {
  const maps = buildRoundTripSettlementMaps(trades, feeExchangeId);
  const chronological = [...trades].sort((a, b) => {
    const d = new Date(a.executedat).getTime() - new Date(b.executedat).getTime();
    if (d !== 0) return d;
    return (Number(a.id) || 0) - (Number(b.id) || 0);
  });
  const out: ClosingTradeMinimal[] = [];
  for (const t of chronological) {
    if (!isClosingTradeSide(t.side)) continue;
    const idNum = t.id != null ? Number(t.id) : NaN;
    if (!Number.isFinite(idNum)) continue;
    const pnl = netPnlForClosingRowOrColumn(t, maps);
    out.push({ symbol: t.symbol.trim(), executedat: t.executedat, id: idNum, pnl });
  }
  return out;
}

function mergeSymbolAnalytics(
  closedSymbols: AnalyticsSymbolRow[],
  floatingBySymbol: Map<string, number>
): AnalyticsSymbolRow[] {
  const bySym = new Map<string, AnalyticsSymbolRow>();
  for (const r of closedSymbols) {
    bySym.set(r.symbol.trim(), { ...r });
  }
  for (const [sym, fl] of floatingBySymbol) {
    const f = roundUsd2(fl);
    const existing = bySym.get(sym);
    if (existing) {
      existing.floatingPnl = f;
      existing.totalPnl = roundUsd2(existing.realizedPnl + existing.floatingPnl);
    } else {
      bySym.set(sym, {
        symbol: sym,
        displayName: symbolDisplayName(sym),
        tradeCount: 0,
        winCount: 0,
        lossCount: 0,
        breakevenCount: 0,
        winRate: 0,
        avgWin: null,
        avgLoss: null,
        riskReward: null,
        realizedPnl: 0,
        closedProfitSum: 0,
        closedLossSum: 0,
        floatingPnl: f,
        totalPnl: f,
      });
    }
  }
  for (const key of TRADING_PAIR_KEYS_ORDERED) {
    const sym = TRADING_PAIRS[key];
    if (bySym.has(sym)) continue;
    bySym.set(sym, {
      symbol: sym,
      displayName: symbolDisplayName(sym),
      tradeCount: 0,
      winCount: 0,
      lossCount: 0,
      breakevenCount: 0,
      winRate: 0,
      avgWin: null,
      avgLoss: null,
      riskReward: null,
      realizedPnl: 0,
      closedProfitSum: 0,
      closedLossSum: 0,
      floatingPnl: 0,
      totalPnl: 0,
    });
  }
  return Array.from(bySym.values()).sort((a, b) => a.symbol.localeCompare(b.symbol));
}

export function buildAnalyticsApiResponse(
  range: AnalyticsRangeKey,
  sinceEffectiveIso: string | null,
  pnlBaselineAt: string | null,
  /** 建玉・総資産・含み損益は常にフル履歴でリプレイする */
  allSettlementTrades: TradeSettlementRow[],
  latestCash: number | null,
  marks: Record<string, number>,
  feeExchangeId: CcxtExchangeId
): AnalyticsApiResponse {
  const tradesInRange = allSettlementTrades;

  const closingRows = buildClosingRowsFromSettlementTrades(tradesInRange, feeExchangeId);
  const closedOnly = buildAnalyticsFromClosingTrades(closingRows);
  const equity = computeEquityPathAndFloatingSplits(
    allSettlementTrades,
    marks,
    latestCash,
    feeExchangeId
  );
  const totalEquity = equity.totalEquity;
  const totalPnlFrom2000 = roundUsd2(totalEquity - INITIAL_BALANCE_USD);
  const realizedClosedPnl = sumRealizedPnlClosedTradesOnly(tradesInRange, feeExchangeId);
  const floatingPnlTotal = roundUsd2(
    [...equity.floatingBySymbol.values()].reduce((a, b) => a + b, 0)
  );
  const realizedPnlAssetAligned = roundUsd2(totalPnlFrom2000 - floatingPnlTotal);
  const identityReconstructed = roundUsd2(
    INITIAL_BALANCE_USD + realizedPnlAssetAligned + floatingPnlTotal
  );
  const pnlIdentityResidualCents = Math.round((totalEquity - identityReconstructed) * 100);
  const maxDd = maxDrawdownFromEquityPath(equity.equitySamples);
  const mergedSymbols = mergeSymbolAnalytics(closedOnly.symbols, equity.floatingBySymbol);
  const closedTrades = closingRows.length;
  const expectedValue =
    closedTrades > 0
      ? roundUsd2(realizedClosedPnl / closedTrades)
      : Math.abs(totalPnlFrom2000) > 0.000_1
        ? totalPnlFrom2000
        : 0;

  return {
    ok: true,
    range,
    sinceEffectiveIso,
    pnlBaselineAt,
    initialBalanceUsd: INITIAL_BALANCE_USD,
    totalEquityUsd: totalEquity,
    realizedClosedPnl,
    floatingPnlTotal,
    realizedPnlAssetAligned,
    pnlIdentityResidualCents,
    summary: {
      totalPnl: totalPnlFrom2000,
      expectedValue,
      totalWinRate: closedOnly.summary.totalWinRate,
      profitFactor: closedOnly.summary.profitFactor,
      maxDrawdown: maxDd,
      totalTrades: closedTrades,
      winCount: closedOnly.summary.winCount,
      lossCount: closedOnly.summary.lossCount,
      breakevenCount: closedOnly.summary.breakevenCount,
    },
    symbols: mergedSymbols,
  };
}

const BATCH_SIZE = 1000;

type RawTradeRow = {
  symbol?: unknown;
  executedat?: unknown;
  id?: unknown;
  pnl?: unknown;
  net_pnl?: unknown;
};

/**
 * 全約定（建玉リプレイ用）をページング取得。通信失敗時はリトライ。
 */
export async function fetchAllSettlementTradesBatched(
  client: SupabaseClient,
  options: { sinceExecutedAtIso: string | null }
): Promise<TradeSettlementRow[]> {
  const since = options.sinceExecutedAtIso;
  const out: TradeSettlementRow[] = [];
  let offset = 0;

  for (;;) {
    const batch = await withRetry(`trades_range_${offset}`, async () => {
      let q = client
        .from("trades")
        .select(
          "id, symbol, side, price, quantity, fee, net_pnl, pnl, position_size_pct, averageprice, triggerprice, istest, executedat"
        )
        .order("executedat", { ascending: true })
        .order("id", { ascending: true })
        .range(offset, offset + BATCH_SIZE - 1);
      if (since) {
        q = q.gte("executedat", since);
      }
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      return (data ?? []) as Record<string, unknown>[];
    });

    if (batch.length === 0) break;

    for (const row of batch) {
      const t = normalizeSupabaseTrade(row);
      if (t) out.push(t);
    }

    if (batch.length < BATCH_SIZE) break;
    offset += BATCH_SIZE;
  }

  return out;
}

export async function fetchLatestCashBalanceWithRetry(client: SupabaseClient): Promise<number | null> {
  return withRetry("balances_latest", async () => {
    const { data, error } = await client
      .from("balances")
      .select("balance")
      .order("executedat", { ascending: false })
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data || typeof data !== "object") return null;
    const b = (data as { balance?: unknown }).balance;
    const n = typeof b === "number" ? b : typeof b === "string" ? Number(b) : NaN;
    return Number.isFinite(n) ? n : null;
  });
}


/**
 * 決済行（SELL / COVER）のみをページング取得（レガシー用途）。
 */
export async function fetchClosingTradesBatched(
  client: SupabaseClient,
  options: { sinceExecutedAtIso: string | null }
): Promise<ClosingTradeMinimal[]> {
  const since = options.sinceExecutedAtIso;
  const out: ClosingTradeMinimal[] = [];
  let offset = 0;

  for (;;) {
    const batch = (await withRetry(`closing_trades_${offset}`, async () => {
      let q = client
        .from("trades")
        .select("symbol, executedat, id, pnl, net_pnl")
        .in("side", ["SELL", "COVER"])
        .order("executedat", { ascending: true })
        .order("id", { ascending: true })
        .range(offset, offset + BATCH_SIZE - 1);

      if (since) {
        q = q.gte("executedat", since);
      }

      const { data, error } = await q;
      if (error) throw new Error(error.message);
      return (data ?? []) as RawTradeRow[];
    })) as RawTradeRow[];
    if (batch.length === 0) break;

    for (const row of batch) {
      const sym = typeof row.symbol === "string" ? row.symbol.trim() : "";
      const exec = typeof row.executedat === "string" ? row.executedat : "";
      const idRaw = row.id;
      const id =
        typeof idRaw === "number" && Number.isFinite(idRaw)
          ? idRaw
          : typeof idRaw === "string" && idRaw.trim() !== ""
            ? Number(idRaw)
            : NaN;
      if (!sym || !exec || !Number.isFinite(id)) continue;
      const pnl = realizedPnlFromRow(row.net_pnl, row.pnl);
      out.push({ symbol: sym, executedat: exec, id, pnl });
    }

    if (batch.length < BATCH_SIZE) break;
    offset += BATCH_SIZE;
  }

  return out;
}

export async function loadPnlBaselineAt(client: SupabaseClient): Promise<string | null> {
  return withRetry("bot_settings_pnl_baseline", async () => {
    const { data, error } = await client
      .from("bot_settings")
      .select("pnl_baseline_at")
      .eq("id", 1)
      .maybeSingle();

    if (error) {
      throw new Error(error.message);
    }
    const raw = (data as { pnl_baseline_at?: unknown } | null)?.pnl_baseline_at;
    if (typeof raw === "string" && raw.trim() !== "") {
      return raw.trim();
    }
    return null;
  });
}

/** 最新のハードリセット起点（balances.reason like RESET_START%） */
export async function loadLatestResetStartAt(client: SupabaseClient): Promise<string | null> {
  return withRetry("balances_reset_start_latest", async () => {
    const { data, error } = await client
      .from("balances")
      .select("executedat")
      .ilike("reason", "RESET_START%")
      .order("executedat", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw new Error(error.message);
    const raw = (data as { executedat?: unknown } | null)?.executedat;
    if (typeof raw === "string" && raw.trim() !== "") return raw.trim();
    return null;
  });
}

export function rangeLowerBoundIso(
  range: AnalyticsRangeKey,
  nowMs: number = Date.now()
): string | null {
  if (range === "all") return null;
  const ms = range === "24h" ? 24 * 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000;
  return new Date(nowMs - ms).toISOString();
}

/** 期間下限と PnL ベースラインのうち、より新しい方（厳しいフィルタ）を採用 */
export function effectiveSinceIso(
  baseline: string | null,
  rangeSince: string | null
): string | null {
  if (!baseline) return rangeSince;
  if (!rangeSince) return baseline;
  const tb = new Date(baseline).getTime();
  const tr = new Date(rangeSince).getTime();
  if (!Number.isFinite(tb)) return rangeSince;
  if (!Number.isFinite(tr)) return baseline;
  return tb >= tr ? baseline : rangeSince;
}
