/**
 * 直近の ZEC 約定と、対応する balances だけを出す。
 * 使い方: npx tsx scripts/zec-latest.ts
 */
import { loadEnvConfig } from "@next/env";
import { mergeEnvLocalIntoProcessEnv } from "./load-env-local";

loadEnvConfig(process.cwd());
mergeEnvLocalIntoProcessEnv();

async function main() {
  const { isSupabaseConfigured, supabase } = await import("../src/lib/supabase");
  if (!isSupabaseConfigured || !supabase) throw new Error("Supabase is not configured.");

  const { data: zec, error } = await supabase
    .from("trades")
    .select("id,side,price,quantity,fee,net_pnl,executedat")
    .eq("symbol", "ZEC/USDT")
    .order("executedat", { ascending: false })
    .order("id", { ascending: false })
    .limit(6);
  if (error) throw new Error(error.message);

  const { data: bals } = await supabase
    .from("balances")
    .select("id,balance,reason,side,price,executedat")
    .order("executedat", { ascending: false })
    .order("id", { ascending: false })
    .limit(6);

  console.log(JSON.stringify({ latestZecTrades: zec, latestBalances: bals }, null, 2));
}

void main().catch((e) => {
  console.error(e);
  process.exit(1);
});
