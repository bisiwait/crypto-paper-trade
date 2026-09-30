/**
 * 2026-09-05 付近の trades / balances だけを確認する。
 * 使い方: npx tsx scripts/sep5-activity.ts
 */
import { loadEnvConfig } from "@next/env";
import { mergeEnvLocalIntoProcessEnv } from "./load-env-local";

loadEnvConfig(process.cwd());
mergeEnvLocalIntoProcessEnv();

async function main() {
  const { isSupabaseConfigured, supabase } = await import("../src/lib/supabase");
  if (!isSupabaseConfigured || !supabase) throw new Error("Supabase is not configured.");

  const since = "2026-09-05T00:00:00.000Z";
  const [{ data: trades, error: tErr }, { data: bals, error: bErr }] = await Promise.all([
    supabase
      .from("trades")
      .select("id,symbol,side,price,quantity,fee,net_pnl,executedat")
      .gte("executedat", since)
      .order("executedat", { ascending: true }),
    supabase
      .from("balances")
      .select("id,balance,reason,side,price,executedat")
      .gte("executedat", since)
      .order("executedat", { ascending: true }),
  ]);
  if (tErr) throw new Error(tErr.message);
  if (bErr) throw new Error(bErr.message);

  console.log(JSON.stringify({ trades, bals }, null, 2));
}

void main().catch((e) => {
  console.error(e);
  process.exit(1);
});
