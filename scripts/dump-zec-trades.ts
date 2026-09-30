/**
 * ZEC の trades 生行をすべて出す。
 * 使い方: npx tsx scripts/dump-zec-trades.ts
 */
import { loadEnvConfig } from "@next/env";
import { mergeEnvLocalIntoProcessEnv } from "./load-env-local";

loadEnvConfig(process.cwd());
mergeEnvLocalIntoProcessEnv();

async function main() {
  const { isSupabaseConfigured, supabase } = await import("../src/lib/supabase");
  if (!isSupabaseConfigured || !supabase) throw new Error("Supabase is not configured.");

  const { data, error } = await supabase
    .from("trades")
    .select("id,symbol,side,price,quantity,fee,net_pnl,pnl,executedat")
    .eq("symbol", "ZEC/USDT")
    .order("executedat", { ascending: true })
    .order("id", { ascending: true });
  if (error) throw new Error(error.message);

  const { data: recent } = await supabase
    .from("trades")
    .select("id,symbol,side,price,quantity,fee,net_pnl,executedat")
    .gte("executedat", "2026-08-28T00:00:00.000Z")
    .order("executedat", { ascending: true })
    .order("id", { ascending: true });

  const { data: recentBal } = await supabase
    .from("balances")
    .select("id,balance,reason,side,price,executedat")
    .gte("executedat", "2026-08-28T00:00:00.000Z")
    .order("executedat", { ascending: true });

  console.log(
    JSON.stringify(
      {
        allZec: data,
        tradesSinceAug28: recent,
        balancesSinceAug28: recentBal,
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
