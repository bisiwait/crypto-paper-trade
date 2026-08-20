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

/** 遅延レスポンスで localhost を固めないため厳しめ（レート制限時は 502 で早期返却） */
const CCXT_FETCH_TIMEOUT_MS = 3_000;

function isMainnetFromEnv(): boolean {
  return (process.env.USE_TESTNET ?? "false").trim().toLowerCase() !== "true";
}

async function fetchTickerLastOrNull(ex: Exchange, symbol: string): Promise<number | null> {
  ex.timeout = CCXT_FETCH_TIMEOUT_MS;
  const t = await ex.fetchTicker(symbol);
  const lastRaw = t.last ?? t.close;
  const last =
    typeof lastRaw === "string" ? Number(lastRaw) : typeof lastRaw === "number" ? lastRaw : NaN;
  if (!Number.isFinite(last) || last <= 0) {
    return null;
  }
  return last;
}

export async function GET(req: NextRequest) {
  const symbol = req.nextUrl.searchParams.get("symbol")?.trim() || "BTC/USDT";
  const primaryId = marketExchangeIdFromEnv();
  const mainnet = isMainnetFromEnv();
  const t0 = Date.now();

  console.log(
    `[api/market/ticker] step=request_received symbol=${symbol} primary=${primaryId} mainnet=${mainnet} readonly_public_api=true (no API keys on this route)`
  );

  const primary = createReadonlyMarketExchange(primaryId);
  primary.timeout = CCXT_FETCH_TIMEOUT_MS;

  const tryExchange = async (
    id: CcxtExchangeId,
    label: "primary" | "bybit-fallback" | "mexc-fallback"
  ): Promise<{ last: number; exchangeId: CcxtExchangeId; tickerSource: string } | null> => {
    const ex = id === primaryId ? primary : createReadonlyMarketExchange(id);
    if (id !== primaryId) {
      ex.timeout = CCXT_FETCH_TIMEOUT_MS;
    }
    const t1 = Date.now();
    console.log(`[api/market/ticker] step=ccxt_fetch_start label=${label} exchange=${id}`);
    try {
      const last = await fetchTickerLastOrNull(ex, symbol);
      console.log(
        `[api/market/ticker] step=ccxt_fetch_done label=${label} exchange=${id} elapsedMs=${Date.now() - t1}`
      );
      if (last === null) return null;
      return { last, exchangeId: id, tickerSource: label };
    } catch (e) {
      console.warn(
        `[api/market/ticker] step=ccxt_fetch_fail label=${label} exchange=${id} elapsedMs=${Date.now() - t1}`,
        e
      );
      return null;
    }
  };

  try {
    const fbId: CcxtExchangeId = primaryId !== "bybit" ? "bybit" : "mexc";
    const fbLabel: "bybit-fallback" | "mexc-fallback" =
      primaryId !== "bybit" ? "bybit-fallback" : "mexc-fallback";

    console.log(
      `[api/market/ticker] step=parallel_ccxt_begin primary=${primaryId} fallback=${fbId}`
    );
    const [primaryRes, fallbackRes] = await Promise.all([
      tryExchange(primaryId, "primary"),
      tryExchange(fbId, fbLabel),
    ]);
    console.log(
      `[api/market/ticker] step=parallel_ccxt_end primaryHit=${Boolean(primaryRes)} fallbackHit=${Boolean(fallbackRes)} totalMs=${Date.now() - t0}`
    );

    const pick = primaryRes ?? fallbackRes;
    if (pick) {
      console.log(
        `[api/market/ticker] step=response_json source=mainnet exchangeId=${pick.exchangeId} tickerSource=${pick.tickerSource}`
      );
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
    console.warn(`[api/market/ticker] step=route_fail totalMs=${Date.now() - t0}`, e);
    const raw = e instanceof Error ? e.message : String(e);
    return NextResponse.json(
      { error: formatMarketFetchErrorMessage(raw) },
      { status: 502 }
    );
  }
}
