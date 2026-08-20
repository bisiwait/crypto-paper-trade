import { NextResponse } from "next/server";
import ccxt from "ccxt";

type FxCache = {
  rate: number;
  source: string;
  fetchedAt: string;
  expiresAtMs: number;
};

const ONE_HOUR_MS = 60 * 60 * 1000;
let cache: FxCache | null = null;

function finitePositive(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n > 0;
}

async function fetchUsdJpyViaCcxtCross(): Promise<{ rate: number; source: string }> {
  const ex = new ccxt.kraken({ enableRateLimit: true });
  const [btcUsd, btcJpy] = await Promise.all([ex.fetchTicker("BTC/USD"), ex.fetchTicker("BTC/JPY")]);
  const usd = Number(btcUsd.last ?? btcUsd.close);
  const jpy = Number(btcJpy.last ?? btcJpy.close);
  if (!finitePositive(usd) || !finitePositive(jpy)) {
    throw new Error("CCXT cross rate is invalid");
  }
  return { rate: jpy / usd, source: "ccxt:kraken(BTC/JPY÷BTC/USD)" };
}

async function fetchUsdJpyViaOpenErApi(): Promise<{ rate: number; source: string }> {
  const res = await fetch("https://open.er-api.com/v6/latest/USD", {
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`open.er-api HTTP ${res.status}`);
  const body = (await res.json()) as { rates?: Record<string, unknown> };
  const rate = Number(body.rates?.JPY);
  if (!finitePositive(rate)) throw new Error("open.er-api JPY rate is invalid");
  return { rate, source: "open.er-api:USDJPY" };
}

async function refreshRate(): Promise<FxCache> {
  try {
    const r = await fetchUsdJpyViaCcxtCross();
    const now = Date.now();
    return {
      rate: r.rate,
      source: r.source,
      fetchedAt: new Date(now).toISOString(),
      expiresAtMs: now + ONE_HOUR_MS,
    };
  } catch {
    const r = await fetchUsdJpyViaOpenErApi();
    const now = Date.now();
    return {
      rate: r.rate,
      source: r.source,
      fetchedAt: new Date(now).toISOString(),
      expiresAtMs: now + ONE_HOUR_MS,
    };
  }
}

export async function GET() {
  const now = Date.now();
  if (cache && cache.expiresAtMs > now) {
    return NextResponse.json({
      usdJpy: cache.rate,
      source: cache.source,
      fetchedAt: cache.fetchedAt,
      cached: true,
    });
  }

  try {
    cache = await refreshRate();
    return NextResponse.json({
      usdJpy: cache.rate,
      source: cache.source,
      fetchedAt: cache.fetchedAt,
      cached: false,
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ error: msg }, { status: 502 });
  }
}

