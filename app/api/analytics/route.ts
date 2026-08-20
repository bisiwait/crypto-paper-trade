import { NextRequest, NextResponse } from "next/server";
import type { Exchange } from "ccxt";
import type { CcxtExchangeId } from "@/src/exchanges/types";
import {
  createReadonlyMarketExchange,
  marketExchangeIdFromEnv,
} from "@/app/api/_lib/market-ccxt";
import { isSupabaseConfigured, supabase } from "@/src/lib/supabase";
import {
  type AnalyticsRangeKey,
  buildAnalyticsApiResponse,
  effectiveSinceIso,
  fetchAllSettlementTradesBatched,
  fetchLatestCashBalanceWithRetry,
  loadLatestResetStartAt,
  loadPnlBaselineAt,
  markPriceForSymbol,
  rangeLowerBoundIso,
} from "@/src/lib/performance-analytics";
import { TRADING_PAIR_KEYS_ORDERED, TRADING_PAIRS } from "@/src/lib/trading-pairs";

export const dynamic = "force-dynamic";

const TICKER_MS = 3000;

function parseLastFromTicker(t: { last?: unknown; close?: unknown }): number | null {
  const lastRaw = t.last ?? t.close;
  const last =
    typeof lastRaw === "string" ? Number(lastRaw) : typeof lastRaw === "number" ? lastRaw : NaN;
  if (!Number.isFinite(last) || last <= 0) return null;
  return last;
}

async function fetchTickerLastOrNull(ex: Exchange, symbol: string): Promise<number | null> {
  ex.timeout = TICKER_MS;
  try {
    const t = await ex.fetchTicker(symbol);
    return parseLastFromTicker(t);
  } catch {
    return null;
  }
}

/** Analytics 用: 監視銘柄の Ticker を順次取得（同時多発を避ける） */
async function fetchMarksForWatchlist(): Promise<Record<string, number>> {
  const marks: Record<string, number> = {};
  const primaryId = marketExchangeIdFromEnv();
  const primary = createReadonlyMarketExchange(primaryId);
  const fallbackId: CcxtExchangeId = primaryId !== "bybit" ? "bybit" : "mexc";
  const fallback = createReadonlyMarketExchange(fallbackId);

  for (const key of TRADING_PAIR_KEYS_ORDERED) {
    const sym = TRADING_PAIRS[key];
    let last = await fetchTickerLastOrNull(primary, sym);
    if (last === null) {
      last = await fetchTickerLastOrNull(fallback, sym);
    }
    if (last !== null) {
      marks[sym] = last;
    }
  }
  return marks;
}

function parseRange(raw: string | null): AnalyticsRangeKey {
  if (raw === "24h" || raw === "7d" || raw === "all") return raw;
  return "all";
}

export async function GET(req: NextRequest) {
  if (!isSupabaseConfigured || !supabase) {
    return NextResponse.json(
      { ok: false, error: "Supabase が未設定です。サーバー環境変数を確認してください。" },
      { status: 503 }
    );
  }

  const range = parseRange(req.nextUrl.searchParams.get("range"));

  try {
    const pnlBaselineAt = await loadPnlBaselineAt(supabase);
    const resetStartAt = await loadLatestResetStartAt(supabase);
    const rangeSince = rangeLowerBoundIso(range);
    const baselineOrReset = effectiveSinceIso(pnlBaselineAt, resetStartAt);
    const sinceEffectiveIso = effectiveSinceIso(baselineOrReset, rangeSince);

    /** ベースライン／期間で決済統計を絞っても、建玉・含みはフル履歴で再現する */
    const allSettlementTrades = await fetchAllSettlementTradesBatched(supabase, {
      sinceExecutedAtIso: null,
    });

    const latestCash = await fetchLatestCashBalanceWithRetry(supabase);
    const marks = await fetchMarksForWatchlist();
    const feeExchangeId = marketExchangeIdFromEnv();

    console.log(
      `[analytics][debug] range=${range} baseline=${pnlBaselineAt ?? "null"} resetStart=${resetStartAt ?? "null"} sinceEffective=${sinceEffectiveIso ?? "null"} trades=${allSettlementTrades.length}`
    );
    if (allSettlementTrades.length > 0) {
      const sample = allSettlementTrades.slice(-5).map((t) => ({
        id: t.id,
        side: t.side,
        symbol: t.symbol,
        price: t.price,
        net_pnl: t.net_pnl,
        executedat: t.executedat,
      }));
      console.log(`[analytics][debug] trades(last5)=`, sample);
    }

    const payload = buildAnalyticsApiResponse(
      range,
      sinceEffectiveIso,
      pnlBaselineAt,
      allSettlementTrades,
      latestCash,
      marks,
      feeExchangeId
    );

    const tickerLine = TRADING_PAIR_KEYS_ORDERED.map((k) => {
      const sym = TRADING_PAIRS[k];
      const px = marks[sym];
      return `${k}=${px != null && Number.isFinite(px) ? `$${px.toFixed(2)}` : "—"}`;
    }).join(" · ");
    console.log(`[analytics] Ticker（ページ読込時） ${tickerLine}`);

    let floatLogged = 0;
    for (const row of payload.symbols) {
      if (row.floatingPnl === 0) continue;
      floatLogged += 1;
      const usedMark = markPriceForSymbol(row.symbol, marks);
      const markLabel =
        usedMark != null && Number.isFinite(usedMark)
          ? `$${usedMark.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
          : "Ticker 未取得（建値フォールバック）";
      console.log(
        `[analytics] ${row.displayName}: $${row.floatingPnl.toFixed(2)} (Floating, ${markLabel}) を集計に算入しました`
      );
    }
    if (floatLogged === 0) {
      console.log("[analytics] 未決済含み損益の算入はありません（建玉 0 または建値評価のみ）");
    }
    console.log(
      `[analytics][debug] summary totalPnl=${payload.summary.totalPnl.toFixed(2)} trades=${payload.summary.totalTrades} wins=${payload.summary.winCount} losses=${payload.summary.lossCount}`
    );
    console.log(
      `[analytics][debug] symbols=`,
      payload.symbols.map((s) => ({
        symbol: s.symbol,
        realized: s.realizedPnl,
        floating: s.floatingPnl,
        total: s.totalPnl,
        trades: s.tradeCount,
      }))
    );

    return NextResponse.json(payload);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ ok: false, error: msg }, { status: 502 });
  }
}
