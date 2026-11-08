import { NextResponse } from "next/server";
import type { Exchange } from "ccxt";
import {
  createReadonlyMarketExchange,
  marketExchangeIdFromEnv,
} from "@/app/api/_lib/market-ccxt";
import { isSupabaseConfigured, supabase } from "@/src/lib/supabase";
import { buildEquityHistoryResponse } from "@/src/lib/equity-history";
import { TRADING_PAIR_KEYS_ORDERED, TRADING_PAIRS } from "@/src/lib/trading-pairs";
import type { CcxtExchangeId } from "@/src/exchanges/types";
import { YIELD_TREND_SYMBOLS } from "@/src/bot/yield-trend";

export const dynamic = "force-dynamic";

function parseLastFromTicker(t: { last?: unknown; close?: unknown }): number | null {
  const lastRaw = t.last ?? t.close;
  const last =
    typeof lastRaw === "string" ? Number(lastRaw) : typeof lastRaw === "number" ? lastRaw : NaN;
  if (!Number.isFinite(last) || last <= 0) return null;
  return last;
}

async function fetchTickerLastOrNull(ex: Exchange, symbol: string): Promise<number | null> {
  try {
    const t = await ex.fetchTicker(symbol);
    return parseLastFromTicker(t);
  } catch {
    return null;
  }
}

async function fetchMarksForYieldTrend(): Promise<Record<string, number>> {
  const marks: Record<string, number> = {};
  const primaryId = marketExchangeIdFromEnv();
  const primary = createReadonlyMarketExchange(primaryId);
  const fallbackId: CcxtExchangeId = primaryId !== "bybit" ? "bybit" : "mexc";
  const fallback = createReadonlyMarketExchange(fallbackId);

  const symbols = [...new Set([...YIELD_TREND_SYMBOLS, ...TRADING_PAIR_KEYS_ORDERED.map((k) => TRADING_PAIRS[k])])];
  for (const sym of symbols) {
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

export async function GET() {
  if (!isSupabaseConfigured || !supabase) {
    return NextResponse.json({ ok: false, error: "Supabase is not configured." }, { status: 503 });
  }

  try {
    const marks = await fetchMarksForYieldTrend();
    const feeExchangeId = marketExchangeIdFromEnv();
    const body = await buildEquityHistoryResponse({
      client: supabase,
      feeExchangeId,
      marks,
    });
    return NextResponse.json(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
