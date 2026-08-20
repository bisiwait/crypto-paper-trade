/**
 * Speed Mode: OHLCV（ローソク）取得は無効。ccxt.fetchOHLCV は呼ばない。
 */
import { NextRequest, NextResponse } from "next/server";

export const maxDuration = 60;

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const symbol = searchParams.get("symbol")?.trim() || "ETH/USDT";
  console.log(`[api/market/ohlcv] chartDisabled=true (Speed Mode) symbol=${symbol} — no ccxt`);
  return NextResponse.json({
    ohlcv: [] as number[][],
    chartDisabled: true,
    source: "disabled",
  });
}
