import { NextRequest, NextResponse } from "next/server";
import { createReadonlyMarketExchange } from "@/app/api/_lib/market-ccxt";

/** 後方互換: Bybit mainnet 固定 Ticker */
const BYBIT_TICKER_TIMEOUT_MS = 3_000;

export async function GET(req: NextRequest) {
  const symbol = req.nextUrl.searchParams.get("symbol")?.trim() || "BTC/USDT";
  const ex = createReadonlyMarketExchange("bybit");
  ex.timeout = BYBIT_TICKER_TIMEOUT_MS;
  try {
    const t = await ex.fetchTicker(symbol);
    const lastRaw = t.last ?? t.close;
    const last =
      typeof lastRaw === "string" ? Number(lastRaw) : typeof lastRaw === "number" ? lastRaw : NaN;
    if (!Number.isFinite(last) || last <= 0) {
      return NextResponse.json({ error: "Ticker has no usable last price" }, { status: 502 });
    }
    return NextResponse.json({ last, source: "mainnet", exchangeId: "bybit" });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ error: msg }, { status: 502 });
  }
}
