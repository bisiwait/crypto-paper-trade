import { loadEnvConfig } from "@next/env";
import { mergeEnvLocalIntoProcessEnv } from "./load-env-local";
import { INITIAL_BALANCE_USD } from "../src/lib/constants";
import { getPaperTakerFeeRate } from "../src/exchanges/paper-fee-rates";
import { readCcxtExchangeEnvConfig } from "../src/exchanges/read-env-config";

loadEnvConfig(process.cwd());
mergeEnvLocalIntoProcessEnv();

type TradeRow = {
  id: number;
  symbol: string;
  side: string;
  price: number;
  quantity: number | null;
  fee: number | null;
  net_pnl: number | null;
  pnl: number | null;
  executedat: string;
};

function qtyOf(t: TradeRow): number {
  return typeof t.quantity === "number" && Number.isFinite(t.quantity) && t.quantity > 0
    ? t.quantity
    : 1;
}

function feeOf(t: TradeRow, takerRate: number): number {
  if (typeof t.fee === "number" && Number.isFinite(t.fee)) return t.fee;
  return t.price * qtyOf(t) * takerRate;
}

async function main() {
  const { isSupabaseConfigured, supabase } = await import("../src/lib/supabase");
  if (!isSupabaseConfigured || !supabase) throw new Error("Supabase is not configured.");

  const takerRate = getPaperTakerFeeRate(readCcxtExchangeEnvConfig().exchangeId);
  const { data: trades, error } = await supabase
    .from("trades")
    .select("id,symbol,side,price,quantity,fee,net_pnl,pnl,executedat")
    .order("executedat", { ascending: true })
    .order("id", { ascending: true });
  if (error) throw new Error(error.message);

  const { data: bal } = await supabase
    .from("balances")
    .select("balance,reason,executedat")
    .order("executedat", { ascending: false })
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();

  let fees = 0;
  let closedNet = 0;
  let closedGross = 0;
  let cash = INITIAL_BALANCE_USD;
  const exits: Array<Record<string, unknown>> = [];
  const open: Array<Record<string, unknown>> = [];
  const bySymbol = new Map<string, TradeRow | null>();

  for (const t of (trades ?? []) as TradeRow[]) {
    const side = String(t.side).toUpperCase();
    const q = qtyOf(t);
    const fee = feeOf(t, takerRate);
    fees += fee;
    if (side === "BUY" || side === "COVER") cash -= t.price * q + fee;
    else if (side === "SELL" || side === "SHORT") cash += t.price * q - fee;

    if (side === "BUY" || side === "SHORT") {
      bySymbol.set(t.symbol, t);
    } else if (side === "SELL" || side === "COVER") {
      const entry = bySymbol.get(t.symbol);
      bySymbol.set(t.symbol, null);
      const net =
        typeof t.net_pnl === "number" && Number.isFinite(t.net_pnl)
          ? t.net_pnl
          : typeof t.pnl === "number" && Number.isFinite(t.pnl)
            ? t.pnl
            : null;
      const gross =
        typeof t.pnl === "number" && Number.isFinite(t.pnl) ? t.pnl : null;
      if (net !== null) closedNet += net;
      if (gross !== null) closedGross += gross;
      const entryFee = entry ? feeOf(entry, takerRate) : null;
      exits.push({
        symbol: t.symbol,
        side,
        entry: entry?.price ?? null,
        exit: t.price,
        qty: q,
        entryFee,
        exitFee: fee,
        roundTripFees:
          entryFee !== null ? Math.round((entryFee + fee) * 10000) / 10000 : null,
        grossPnl: gross,
        netPnl: net,
        at: t.executedat,
      });
    }
  }

  for (const [symbol, entry] of bySymbol) {
    if (!entry) continue;
    open.push({
      symbol,
      side: entry.side,
      entry: entry.price,
      qty: qtyOf(entry),
      at: entry.executedat,
    });
  }

  console.log(
    JSON.stringify(
      {
        exchange: readCcxtExchangeEnvConfig().exchangeId,
        takerRate,
        tradeCount: trades?.length ?? 0,
        closedRounds: exits.length,
        openPositions: open,
        sumFeesAllLegs: Math.round(fees * 10000) / 10000,
        sumClosedGrossPnl: Math.round(closedGross * 10000) / 10000,
        sumClosedNetPnl: Math.round(closedNet * 10000) / 10000,
        replayedCash: Math.round(cash * 100) / 100,
        latestCashDb: bal?.balance ?? null,
        latestReason: bal?.reason ?? null,
        exits,
      },
      null,
      2
    )
  );
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
