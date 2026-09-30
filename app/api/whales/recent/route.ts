import { NextResponse } from "next/server";
import type { TradingPairKey } from "@/src/lib/trading-pairs";
import {
  allWhaleWatchPairs,
  WHALE_NOTIONAL_THRESHOLD_USD,
  type WhaleMove,
  type WhaleMovesResponse,
} from "@/src/lib/whale-moves";
import { marketExchangeIdFromEnv } from "@/app/api/_lib/market-ccxt";

export const maxDuration = 60;

const FETCH_TIMEOUT_MS = 10_000;
const TRADES_SCAN_LIMIT = 1_000;
const RESULT_LIMIT = 24;
const CACHE_TTL_MS = 20_000;

type CacheEntry = { at: number; body: WhaleMovesResponse };
let cache: CacheEntry | null = null;

/** ccxt の loadMarkets（先物 dapi 含む）を避け、現物の公開 REST だけ叩く */
function toExchangeSymbol(ccxtSymbol: string): string {
  return ccxtSymbol.replace("/", "").toUpperCase();
}

type RawAgg = {
  id: string;
  price: number;
  qty: number;
  timeMs: number;
  /** true = 買いが maker → 成行は売り */
  buyerIsMaker: boolean;
};

async function fetchBinanceAggTrades(symbol: string): Promise<RawAgg[]> {
  const qs = new URLSearchParams({
    symbol: toExchangeSymbol(symbol),
    limit: String(TRADES_SCAN_LIMIT),
  });
  const res = await fetch(`https://api.binance.com/api/v3/aggTrades?${qs}`, {
    cache: "no-store",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`binance aggTrades HTTP ${res.status}`);
  }
  const rows = (await res.json()) as Array<{
    a: number;
    p: string;
    q: string;
    T: number;
    m: boolean;
  }>;
  return rows.map((r) => ({
    id: String(r.a),
    price: Number(r.p),
    qty: Number(r.q),
    timeMs: r.T,
    buyerIsMaker: r.m === true,
  }));
}

async function fetchMexcAggTrades(symbol: string): Promise<RawAgg[]> {
  const qs = new URLSearchParams({
    symbol: toExchangeSymbol(symbol),
    limit: String(TRADES_SCAN_LIMIT),
  });
  const res = await fetch(`https://api.mexc.com/api/v3/aggTrades?${qs}`, {
    cache: "no-store",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`mexc aggTrades HTTP ${res.status}`);
  }
  const rows = (await res.json()) as Array<{
    a?: number;
    p: string;
    q: string;
    T: number;
    m: boolean;
  }>;
  return rows.map((r, i) => ({
    id: String(r.a ?? `${r.T}-${i}`),
    price: Number(r.p),
    qty: Number(r.q),
    timeMs: r.T,
    buyerIsMaker: r.m === true,
  }));
}

async function fetchBybitRecentTrades(symbol: string): Promise<RawAgg[]> {
  const qs = new URLSearchParams({
    category: "spot",
    symbol: toExchangeSymbol(symbol),
    limit: String(Math.min(TRADES_SCAN_LIMIT, 100)),
  });
  const res = await fetch(`https://api.bybit.com/v5/market/recent-trade?${qs}`, {
    cache: "no-store",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`bybit recent-trade HTTP ${res.status}`);
  }
  const body = (await res.json()) as {
    result?: { list?: Array<{ execId: string; price: string; size: string; time: string; side: string }> };
  };
  const list = body.result?.list ?? [];
  return list.map((r) => ({
    id: r.execId,
    price: Number(r.price),
    qty: Number(r.size),
    timeMs: Number(r.time),
    /** Bybit: side はテイカー側 */
    buyerIsMaker: String(r.side).toLowerCase() === "sell",
  }));
}

async function fetchAggTrades(exchangeId: string, symbol: string): Promise<RawAgg[]> {
  switch (exchangeId) {
    case "mexc":
      return fetchMexcAggTrades(symbol);
    case "bybit":
      return fetchBybitRecentTrades(symbol);
    case "binance":
    default:
      return fetchBinanceAggTrades(symbol);
  }
}

async function fetchLargeTradesForSymbol(params: {
  pairKey: TradingPairKey;
  symbol: string;
  exchangeId: string;
}): Promise<WhaleMove[]> {
  const { pairKey, symbol, exchangeId } = params;
  const threshold = WHALE_NOTIONAL_THRESHOLD_USD[pairKey];
  const raw = await fetchAggTrades(exchangeId, symbol);
  const out: WhaleMove[] = [];

  for (const t of raw) {
    if (!(t.price > 0 && t.qty > 0)) continue;
    const notionalUsd = t.price * t.qty;
    if (notionalUsd < threshold) continue;
    out.push({
      id: `${pairKey}-${t.id}`,
      pairKey,
      symbol,
      side: t.buyerIsMaker ? "SELL" : "BUY",
      price: t.price,
      quantity: t.qty,
      notionalUsd,
      executedAt: new Date(t.timeMs).toISOString(),
      source: "exchange_agg_trade",
    });
  }
  return out;
}

export async function GET() {
  const now = Date.now();
  if (cache && now - cache.at < CACHE_TTL_MS) {
    return NextResponse.json(cache.body);
  }

  const exchangeId = marketExchangeIdFromEnv();
  const pairs = allWhaleWatchPairs();
  const settled = await Promise.allSettled(
    pairs.map((p) =>
      fetchLargeTradesForSymbol({
        pairKey: p.pairKey,
        symbol: p.symbol,
        exchangeId,
      })
    )
  );

  const moves: WhaleMove[] = [];
  const errors: string[] = [];
  for (let i = 0; i < settled.length; i += 1) {
    const r = settled[i];
    const pairKey = pairs[i]?.pairKey ?? "?";
    if (r.status === "fulfilled") {
      moves.push(...r.value);
    } else {
      const msg = r.reason instanceof Error ? r.reason.message : String(r.reason);
      errors.push(`${pairKey}: ${msg.slice(0, 120)}`);
      console.warn(`[api/whales/recent] ${pairKey} failed:`, r.reason);
    }
  }

  moves.sort(
    (a, b) => new Date(b.executedAt).getTime() - new Date(a.executedAt).getTime()
  );

  const body: WhaleMovesResponse = {
    moves: moves.slice(0, RESULT_LIMIT),
    thresholdsUsd: WHALE_NOTIONAL_THRESHOLD_USD,
    exchangeId,
    fetchedAt: new Date().toISOString(),
    note:
      errors.length > 0
        ? `一部銘柄の取得に失敗: ${errors.join(" · ")}`
        : "取引所の公開約定から、名目が閾値以上のものを大口として表示しています（オンチェーンのウォレット転送ではありません）。",
  };

  cache = { at: now, body };
  return NextResponse.json(body);
}
