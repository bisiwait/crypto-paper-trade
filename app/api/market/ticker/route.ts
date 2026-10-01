import { NextRequest, NextResponse } from "next/server";
import type { Exchange } from "ccxt";
import type { CcxtExchangeId } from "@/src/exchanges/types";
import { formatMarketFetchErrorMessage } from "@/src/lib/market-fetch-error-format";
import {
  createReadonlyMarketExchange,
  marketExchangeIdFromEnv,
} from "@/app/api/_lib/market-ccxt";

/** Vercel 等のホスト上限内で可能な限り長く（未対応プラットフォームでは無視される） */
export const maxDuration = 300;

/** 同じ銘柄への連続ポーリングは、この間キャッシュを返す（ccxt の再取得を抑える） */
const TICKER_CACHE_MS = 4_000;

type TickerHit = {
  last: number;
  exchangeId: CcxtExchangeId;
  tickerSource: string;
};

const tickerCache = new Map<string, { hit: TickerHit; at: number }>();
const tickerInflight = new Map<string, Promise<TickerHit | null>>();

function errorMessage(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  return raw.replace(/\s+/g, " ").slice(0, 240);
}

async function fetchTickerLastOrNull(ex: Exchange, symbol: string): Promise<number | null> {
  const t = await ex.fetchTicker(symbol);
  const lastRaw = t.last ?? t.close;
  const last =
    typeof lastRaw === "string" ? Number(lastRaw) : typeof lastRaw === "number" ? lastRaw : NaN;
  if (!Number.isFinite(last) || last <= 0) {
    return null;
  }
  return last;
}

async function fetchTickerFresh(symbol: string): Promise<TickerHit | null> {
  const primaryId = marketExchangeIdFromEnv();
  const primary = createReadonlyMarketExchange(primaryId);

  const tryExchange = async (
    id: CcxtExchangeId,
    label: "primary" | "bybit-fallback" | "mexc-fallback"
  ): Promise<TickerHit | null> => {
    const ex = id === primaryId ? primary : createReadonlyMarketExchange(id);
    const t1 = Date.now();
    try {
      const last = await fetchTickerLastOrNull(ex, symbol);
      if (last === null) return null;
      return { last, exchangeId: id, tickerSource: label };
    } catch (e) {
      console.warn(
        `[api/market/ticker] step=ccxt_fetch_fail label=${label} exchange=${id} elapsedMs=${Date.now() - t1} ${errorMessage(e)}`
      );
      return null;
    }
  };

  const fbId: CcxtExchangeId = primaryId !== "bybit" ? "bybit" : "mexc";
  const fbLabel: "bybit-fallback" | "mexc-fallback" =
    primaryId !== "bybit" ? "bybit-fallback" : "mexc-fallback";
  const [primaryRes, fallbackRes] = await Promise.all([
    tryExchange(primaryId, "primary"),
    tryExchange(fbId, fbLabel),
  ]);
  return primaryRes ?? fallbackRes;
}

function resolveTicker(symbol: string): Promise<TickerHit | null> {
  const cached = tickerCache.get(symbol);
  if (cached && Date.now() - cached.at < TICKER_CACHE_MS) {
    return Promise.resolve(cached.hit);
  }
  const existing = tickerInflight.get(symbol);
  if (existing) return existing;

  const pending = fetchTickerFresh(symbol)
    .then((hit) => {
      if (hit) tickerCache.set(symbol, { hit, at: Date.now() });
      return hit;
    })
    .finally(() => {
      tickerInflight.delete(symbol);
    });
  tickerInflight.set(symbol, pending);
  return pending;
}

export async function GET(req: NextRequest) {
  const symbol = req.nextUrl.searchParams.get("symbol")?.trim() || "BTC/USDT";
  const t0 = Date.now();

  try {
    const pick = await resolveTicker(symbol);
    if (pick) {
      return NextResponse.json({
        last: pick.last,
        source: "mainnet",
        exchangeId: pick.exchangeId,
        tickerSource: pick.tickerSource,
      });
    }

    return NextResponse.json(
      { error: "Ticker has no usable last price (primary and fallback failed)" },
      { status: 502 }
    );
  } catch (e: unknown) {
    console.warn(
      `[api/market/ticker] step=route_fail totalMs=${Date.now() - t0} ${errorMessage(e)}`
    );
    return NextResponse.json(
      { error: formatMarketFetchErrorMessage(errorMessage(e)) },
      { status: 502 }
    );
  }
}
