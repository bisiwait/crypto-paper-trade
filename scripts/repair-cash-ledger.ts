import { loadEnvConfig } from "@next/env";
import { mergeEnvLocalIntoProcessEnv } from "./load-env-local";
import { INITIAL_BALANCE_USD } from "../src/lib/constants";
import { getPaperTakerFeeRate } from "../src/exchanges/paper-fee-rates";
import { readCcxtExchangeEnvConfig } from "../src/exchanges/read-env-config";

loadEnvConfig(process.cwd());
mergeEnvLocalIntoProcessEnv();

type TradeRow = {
  id: number;
  side: string;
  price: number;
  quantity: number | null;
  fee: number | null;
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
  if (!isSupabaseConfigured || !supabase) {
    throw new Error("Supabase is not configured.");
  }

  const takerRate = getPaperTakerFeeRate(readCcxtExchangeEnvConfig().exchangeId);
  const { data, error } = await supabase
    .from("trades")
    .select("id,side,price,quantity,fee,executedat")
    .order("executedat", { ascending: true })
    .order("id", { ascending: true });
  if (error) throw new Error(error.message);

  const trades = (data ?? []) as TradeRow[];
  let cash = INITIAL_BALANCE_USD;

  for (const t of trades) {
    const side = String(t.side).toUpperCase();
    const q = qtyOf(t);
    const fee = feeOf(t, takerRate);
    if (side === "BUY" || side === "COVER") {
      cash -= t.price * q + fee;
    } else if (side === "SELL" || side === "SHORT") {
      cash += t.price * q - fee;
    }
  }

  cash = Math.round(cash * 1e8) / 1e8;
  const nowIso = new Date().toISOString();

  const { data: latest, error: latestErr } = await supabase
    .from("balances")
    .select("id,balance,reason")
    .order("executedat", { ascending: false })
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (latestErr) throw new Error(latestErr.message);

  const prev = typeof latest?.balance === "number" ? latest.balance : null;
  console.log(
    JSON.stringify(
      {
        tradesReplayed: trades.length,
        previousLatestBalance: prev,
        repairedCash: cash,
        delta: prev === null ? null : cash - prev,
      },
      null,
      2
    )
  );

  const { error: insertErr } = await supabase.from("balances").insert({
    balance: cash,
    reason: "CASH_LEDGER_REPAIR",
    side: null,
    price: null,
    executedat: nowIso,
  });
  if (insertErr) throw new Error(insertErr.message);

  console.log(`[repair] inserted CASH_LEDGER_REPAIR balance=${cash} at ${nowIso}`);
}

void main().catch((err) => {
  console.error("[repair] failed:", err);
  process.exit(1);
});
