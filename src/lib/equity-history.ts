import type { SupabaseClient } from "@supabase/supabase-js";
import type { CcxtExchangeId } from "@/src/exchanges/types";
import { YIELD_TREND_SYMBOLS } from "@/src/bot/yield-trend";
import { INITIAL_BALANCE_USD } from "@/src/lib/constants";
import {
  DELTA_BOOK_SYMBOL,
  parseDeltaBookSnapshot,
  type DeltaBookEvent,
  type DeltaBookSnapshot,
} from "@/src/lib/delta-book";
import { parseBotStatusRow } from "@/src/lib/bot-status";
import { legFeeUsd, roundUsd2, tradeQuantity } from "@/src/lib/trade-settlement-maps";
import type { TradeSettlementRow } from "@/src/lib/trade-settlement-maps";
import { loadLatestResetStartAt, loadPnlBaselineAt } from "@/src/lib/performance-analytics";
import { EQUITY_CHART_UI_REVISION } from "@/src/lib/equity-chart-axis";

export type EquityHistoryPoint = {
  at: string;
  equityUsd: number;
  cashUsd: number;
};

export type EquityHistoryBook = {
  bookId: "yield_trend" | "delta_neutral";
  title: string;
  subtitle: string;
  initialBalanceUsd: number;
  currentEquityUsd: number;
  pnlVsInitialUsd: number;
  points: EquityHistoryPoint[];
  dataNote: string;
};

export type EquityHistoryResponse = {
  ok: true;
  asOf: string;
  baselineAt: string | null;
  /** グラフ UI のデプロイ確認用（本番で表示と一致するか見る） */
  uiRevision: string;
  yieldTrend: EquityHistoryBook;
  deltaNeutral: EquityHistoryBook;
};

type BalanceRow = {
  balance: number;
  reason: string;
  executedat: string;
  id?: number;
};

const YIELD_SYMBOL_SET = new Set<string>(YIELD_TREND_SYMBOLS);
const DELTA_TAKER = 0.001;
const MAX_CHART_POINTS = 500;

function downsample(points: EquityHistoryPoint[], max = MAX_CHART_POINTS): EquityHistoryPoint[] {
  if (points.length <= max) return points;
  const out: EquityHistoryPoint[] = [];
  const step = (points.length - 1) / (max - 1);
  for (let i = 0; i < max; i++) {
    const idx = i === max - 1 ? points.length - 1 : Math.round(i * step);
    out.push(points[idx]!);
  }
  return out;
}

function compareAt(a: string, b: string): number {
  const ta = new Date(a).getTime();
  const tb = new Date(b).getTime();
  if (ta !== tb) return ta - tb;
  return a.localeCompare(b);
}

/** グラフに載せる最早時刻（異常な epoch や未設定ベースラインを除外） */
const SERIES_MIN_MS = Date.parse("2024-06-01T00:00:00.000Z");

function parseMs(iso: string): number | null {
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : null;
}

function isSaneSeriesTime(iso: string): boolean {
  const ms = parseMs(iso);
  return ms !== null && ms >= SERIES_MIN_MS;
}

function earliestSaneIso(candidates: Array<string | null | undefined>): string | null {
  let best: string | null = null;
  let bestMs = Infinity;
  for (const raw of candidates) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    if (!isSaneSeriesTime(raw)) continue;
    const ms = parseMs(raw)!;
    if (ms < bestMs) {
      bestMs = ms;
      best = raw;
    }
  }
  return best;
}

function dropAbsurdPoints(points: EquityHistoryPoint[]): EquityHistoryPoint[] {
  return points.filter((p) => isSaneSeriesTime(p.at));
}

type OpenLong = { qty: number; entryPrice: number };

function replayYieldPositions(
  trades: TradeSettlementRow[],
  feeExchangeId: CcxtExchangeId,
  throughAt: string
): { cashReplayed: number; opens: Map<string, OpenLong> } {
  const ordered = [...trades]
    .filter((t) => YIELD_SYMBOL_SET.has(t.symbol))
    .sort((a, b) => {
      const d = compareAt(a.executedat, b.executedat);
      if (d !== 0) return d;
      const idA = Number(a.id) || 0;
      const idB = Number(b.id) || 0;
      return idA - idB;
    });

  let cash = INITIAL_BALANCE_USD;
  const opens = new Map<string, OpenLong>();
  const throughMs = new Date(throughAt).getTime();

  for (const trade of ordered) {
    const execMs = new Date(trade.executedat).getTime();
    if (!Number.isFinite(execMs) || execMs > throughMs) break;

    const side = String(trade.side).toUpperCase();
    const q = tradeQuantity(trade);
    const fee = legFeeUsd(trade, feeExchangeId);

    if (side === "BUY") {
      cash -= trade.price * q + fee;
      opens.set(trade.symbol, { qty: q, entryPrice: trade.price });
    } else if (side === "SELL") {
      cash += trade.price * q - fee;
      opens.delete(trade.symbol);
    }
  }

  return { cashReplayed: cash, opens };
}

function holdingsValue(
  opens: Map<string, OpenLong>,
  marks: Record<string, number> | undefined,
  useMarks: boolean
): number {
  let sum = 0;
  for (const [sym, pos] of opens) {
    const mark = useMarks && marks && Number.isFinite(marks[sym]) ? marks[sym]! : pos.entryPrice;
    sum += pos.qty * mark;
  }
  return sum;
}

export function buildYieldTrendEquitySeries(params: {
  trades: TradeSettlementRow[];
  balances: BalanceRow[];
  baselineAt: string | null;
  feeExchangeId: CcxtExchangeId;
  marks?: Record<string, number>;
}): EquityHistoryPoint[] {
  const { trades, balances, baselineAt, feeExchangeId, marks } = params;
  const sortedBalances = [...balances]
    .filter((b) => isSaneSeriesTime(b.executedat))
    .filter((b) => !baselineAt || compareAt(b.executedat, baselineAt) >= 0)
    .sort((a, b) => {
      const d = compareAt(a.executedat, b.executedat);
      if (d !== 0) return d;
      return (a.id ?? 0) - (b.id ?? 0);
    });

  const firstTradeAt = trades.find((t) => YIELD_SYMBOL_SET.has(t.symbol))?.executedat;
  const bootstrapAt = earliestSaneIso([baselineAt]);
  const firstBalAt = sortedBalances[0]?.executedat ?? null;

  const points: EquityHistoryPoint[] = [];
  if (
    bootstrapAt &&
    firstBalAt &&
    compareAt(bootstrapAt, firstBalAt) < 0
  ) {
    points.push({
      at: bootstrapAt,
      equityUsd: INITIAL_BALANCE_USD,
      cashUsd: INITIAL_BALANCE_USD,
    });
  } else if (!firstBalAt && bootstrapAt) {
    points.push({
      at: bootstrapAt,
      equityUsd: INITIAL_BALANCE_USD,
      cashUsd: INITIAL_BALANCE_USD,
    });
  } else if (!firstBalAt && earliestSaneIso([firstTradeAt])) {
    const at = earliestSaneIso([firstTradeAt])!;
    points.push({
      at,
      equityUsd: INITIAL_BALANCE_USD,
      cashUsd: INITIAL_BALANCE_USD,
    });
  }

  for (let i = 0; i < sortedBalances.length; i++) {
    const row = sortedBalances[i]!;
    const isLast = i === sortedBalances.length - 1;
    const { opens } = replayYieldPositions(trades, feeExchangeId, row.executedat);
    const cash = Number.isFinite(row.balance) ? row.balance : INITIAL_BALANCE_USD;
    const holdings = holdingsValue(opens, marks, isLast);
    points.push({
      at: row.executedat,
      equityUsd: roundUsd2(cash + holdings),
      cashUsd: roundUsd2(cash),
    });
  }

  if (points.length === 0) {
    points.push({
      at: new Date().toISOString(),
      equityUsd: INITIAL_BALANCE_USD,
      cashUsd: INITIAL_BALANCE_USD,
    });
  }

  return downsample(dropAbsurdPoints(points));
}

function deltaExitReason(reason: string): boolean {
  return (
    reason === "FUNDING_APR_EXIT" ||
    reason === "FUNDING_NEGATIVE_EXIT" ||
    reason === "SAFETY_CLOSE_PRICE_SPIKE"
  );
}

/** いま両建て中の銘柄だけ。hedges 配列に旧建玉が残っていても重ねない */
function chartOpenHedgeNotional(snapshot: DeltaBookSnapshot): number {
  const hedgedSymbols = new Set(
    snapshot.quotes.filter((q) => q.hedged).map((q) => q.symbol)
  );
  let total = 0;
  for (const h of snapshot.hedges) {
    if (hedgedSymbols.size > 0 && !hedgedSymbols.has(h.symbol)) continue;
    total += h.entryPrice * h.qty;
  }
  if (total > 0) return total;
  return snapshot.hedges.reduce((m, h) => Math.max(m, h.entryPrice * h.qty), 0);
}

function isoBefore(iso: string, deltaMs = 1): string {
  const ms = parseMs(iso);
  if (ms === null) return iso;
  return new Date(ms - deltaMs).toISOString();
}

/** デルタ口座はイベントが20件しか残らないため、左端に 2,000 起点を必ず挿す */
function ensureDeltaInitialAnchor(
  points: EquityHistoryPoint[],
  baselineAt: string | null,
  snapshot: DeltaBookSnapshot
): EquityHistoryPoint[] {
  const events = snapshot.events.filter((e) => isSaneSeriesTime(e.at));
  const firstAt = earliestSaneIso([baselineAt, events[0]?.at, snapshot.updatedAt]);
  if (!firstAt) {
    return points.length > 0
      ? points
      : [
          {
            at: new Date().toISOString(),
            equityUsd: INITIAL_BALANCE_USD,
            cashUsd: INITIAL_BALANCE_USD,
          },
        ];
  }

  const anchorAt =
    baselineAt && isSaneSeriesTime(baselineAt) && compareAt(baselineAt, firstAt) < 0
      ? baselineAt
      : isoBefore(firstAt);

  const alreadyAnchored = points.some(
    (p) =>
      Math.abs(p.equityUsd - INITIAL_BALANCE_USD) < 0.01 &&
      compareAt(p.at, firstAt) <= 0
  );

  if (alreadyAnchored) return points;

  return [
    {
      at: anchorAt,
      equityUsd: INITIAL_BALANCE_USD,
      cashUsd: INITIAL_BALANCE_USD,
    },
    ...points,
  ];
}

export function buildDeltaEquitySeriesFromEvents(params: {
  snapshot: DeltaBookSnapshot | null;
  baselineAt: string | null;
}): EquityHistoryPoint[] {
  const { snapshot, baselineAt } = params;
  const points: EquityHistoryPoint[] = [];

  if (!snapshot) {
    const lone = earliestSaneIso([baselineAt]);
    if (lone) {
      points.push({
        at: lone,
        equityUsd: INITIAL_BALANCE_USD,
        cashUsd: INITIAL_BALANCE_USD,
      });
    }
    return points.length > 0 ? points : [{ at: new Date().toISOString(), equityUsd: INITIAL_BALANCE_USD, cashUsd: INITIAL_BALANCE_USD }];
  }

  const events = [...snapshot.events].filter((e) => isSaneSeriesTime(e.at)).sort((a, b) => compareAt(a.at, b.at));
  const snapshotNotional = chartOpenHedgeNotional(snapshot);
  const hedgedNow = snapshotNotional > 0;
  let replayNotional = 0;
  let prevCash = INITIAL_BALANCE_USD;

  const equityAtEvent = (e: DeltaBookEvent): number => {
    if (deltaExitReason(e.reason)) return e.cash;
    if (e.reason === "FUNDING_FEE_RECEIVED" && hedgedNow) {
      const locked = Math.min(
        snapshotNotional,
        Math.max(0, snapshot.equity - e.cash)
      );
      return e.cash + locked;
    }
    if (e.reason === "HEDGE_OPENED" && replayNotional > 0) {
      return e.cash + replayNotional;
    }
    return e.cash + replayNotional;
  };

  const pushFromEvent = (e: DeltaBookEvent) => {
    if (e.reason === "HEDGE_OPENED") {
      const deployed = prevCash - e.cash;
      if (deployed > 0) {
        replayNotional = deployed / (1 + 2 * DELTA_TAKER);
      }
    } else if (deltaExitReason(e.reason)) {
      replayNotional = 0;
    }
    points.push({
      at: e.at,
      equityUsd: roundUsd2(equityAtEvent(e)),
      cashUsd: roundUsd2(e.cash),
    });
    prevCash = e.cash;
  };

  for (const e of events) pushFromEvent(e);

  const lastAt = points[points.length - 1]?.at;
  if (snapshot.updatedAt && (!lastAt || compareAt(snapshot.updatedAt, lastAt) > 0)) {
    points.push({
      at: snapshot.updatedAt,
      equityUsd: roundUsd2(snapshot.equity),
      cashUsd: roundUsd2(snapshot.cash),
    });
  } else if (points.length > 0) {
    points[points.length - 1] = {
      at: snapshot.updatedAt,
      equityUsd: roundUsd2(snapshot.equity),
      cashUsd: roundUsd2(snapshot.cash),
    };
  }

  const anchored = ensureDeltaInitialAnchor(points, baselineAt, snapshot);
  return downsample(dropAbsurdPoints(anchored));
}

async function fetchAllTrades(client: SupabaseClient): Promise<TradeSettlementRow[]> {
  const page = 1000;
  let offset = 0;
  const out: TradeSettlementRow[] = [];
  for (;;) {
    const { data, error } = await client
      .from("trades")
      .select(
        "id,symbol,side,price,quantity,fee,net_pnl,pnl,executedat,averageprice,triggerprice,position_size_pct,istest"
      )
      .order("executedat", { ascending: true })
      .order("id", { ascending: true })
      .range(offset, offset + page - 1);
    if (error) throw new Error(error.message);
    const batch = (data ?? []) as TradeSettlementRow[];
    out.push(...batch);
    if (batch.length < page) break;
    offset += page;
  }
  return out;
}

async function fetchAllBalances(client: SupabaseClient): Promise<BalanceRow[]> {
  const page = 1000;
  let offset = 0;
  const out: BalanceRow[] = [];
  for (;;) {
    const { data, error } = await client
      .from("balances")
      .select("id,balance,reason,executedat")
      .order("executedat", { ascending: true })
      .order("id", { ascending: true })
      .range(offset, offset + page - 1);
    if (error) throw new Error(error.message);
    const batch = (data ?? []) as BalanceRow[];
    out.push(...batch);
    if (batch.length < page) break;
    offset += page;
  }
  return out;
}

export async function buildEquityHistoryResponse(params: {
  client: SupabaseClient;
  feeExchangeId: CcxtExchangeId;
  marks?: Record<string, number>;
}): Promise<EquityHistoryResponse> {
  const [trades, balances, baselineAt, resetAt, statusRes] = await Promise.all([
    fetchAllTrades(params.client),
    fetchAllBalances(params.client),
    loadPnlBaselineAt(params.client),
    loadLatestResetStartAt(params.client),
    params.client.from("bot_status").select("symbols,updatedat").eq("id", 1).maybeSingle(),
  ]);

  const effectiveBaseline = earliestSaneIso([baselineAt, resetAt]);

  const yieldPoints = buildYieldTrendEquitySeries({
    trades,
    balances,
    baselineAt: effectiveBaseline,
    feeExchangeId: params.feeExchangeId,
    marks: params.marks,
  });

  const lastYield = yieldPoints[yieldPoints.length - 1];
  const yieldCurrent = lastYield?.equityUsd ?? INITIAL_BALANCE_USD;

  const statusRow = parseBotStatusRow({
    symbols: statusRes.data?.symbols,
    updatedat: statusRes.data?.updatedat,
  });
  const deltaDetail = statusRow?.symbols.find((s) => s.symbol === DELTA_BOOK_SYMBOL)?.detail;
  const deltaSnap = parseDeltaBookSnapshot(deltaDetail);

  const deltaPoints = buildDeltaEquitySeriesFromEvents({
    snapshot: deltaSnap,
    baselineAt: effectiveBaseline,
  });
  const deltaCurrent = deltaSnap?.equity ?? deltaPoints[deltaPoints.length - 1]?.equityUsd ?? INITIAL_BALANCE_USD;

  const asOf = new Date().toISOString();

  return {
    ok: true,
    asOf,
    baselineAt: effectiveBaseline,
    uiRevision: EQUITY_CHART_UI_REVISION,
    yieldTrend: {
      bookId: "yield_trend",
      title: "システムトレード（日足トレンド）",
      subtitle: `別ペーパー ${INITIAL_BALANCE_USD} USD ・ SOL / ETH の現物ロングと現金利回り`,
      initialBalanceUsd: INITIAL_BALANCE_USD,
      currentEquityUsd: roundUsd2(yieldCurrent),
      pnlVsInitialUsd: roundUsd2(yieldCurrent - INITIAL_BALANCE_USD),
      points: yieldPoints,
      dataNote:
        "balances の各更新時点で現金を反映し、建玉はその時点までの約定をリプレイ。過去点は建値ベース、最終点は読込時 Ticker で時価評価。",
    },
    deltaNeutral: {
      bookId: "delta_neutral",
      title: "デルタニュートラル（ファンディング）",
      subtitle: `別ペーパー ${INITIAL_BALANCE_USD} USD ・ BTC / ETH / SOL から1銘柄`,
      initialBalanceUsd: INITIAL_BALANCE_USD,
      currentEquityUsd: roundUsd2(deltaCurrent),
      pnlVsInitialUsd: roundUsd2(deltaCurrent - INITIAL_BALANCE_USD),
      points: deltaPoints,
      dataNote:
        "評価額＝現金＋両建て建値名目。口座は 2,000 USD 開始。保存イベントは最大20件（ファンディング区間が中心）。",
    },
  };
}
