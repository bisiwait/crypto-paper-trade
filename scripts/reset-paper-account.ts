import { loadEnvConfig } from "@next/env";
import { mergeEnvLocalIntoProcessEnv } from "./load-env-local";
import { INITIAL_BALANCE_USD } from "../src/lib/constants";

loadEnvConfig(process.cwd());
mergeEnvLocalIntoProcessEnv();

async function main() {
  const { isSupabaseConfigured, supabase } = await import("../src/lib/supabase");
  if (!isSupabaseConfigured || !supabase) {
    throw new Error("Supabase is not configured.");
  }

  const nowIso = new Date().toISOString();

  const { error: deleteTradesError } = await supabase
    .from("trades")
    .delete()
    .not("id", "is", null);
  if (deleteTradesError) {
    throw new Error(`failed to delete trades: ${deleteTradesError.message}`);
  }

  const { error: deleteBalancesError } = await supabase
    .from("balances")
    .delete()
    .not("id", "is", null);
  if (deleteBalancesError) {
    throw new Error(`failed to delete balances: ${deleteBalancesError.message}`);
  }

  const optionalHistoryTables = [
    "positions",
    "balance_history",
    "pnl_history",
    "asset_balances",
    "portfolio_positions",
  ] as const;
  for (const table of optionalHistoryTables) {
    const { error } = await supabase
      .from(table)
      .delete()
      .not("id", "is", null);
    if (error) {
      // テーブル未作成環境では削除不可でも続行
      console.warn(`[reset] optional table skipped: ${table} (${error.message})`);
    } else {
      console.log(`[reset] optional table cleared: ${table}`);
    }
  }

  const { error: clearBaselineError } = await supabase
    .from("bot_settings")
    .update({ pnl_baseline_at: null })
    .eq("id", 1);
  if (clearBaselineError) {
    console.warn(`[reset] bot_settings skip: ${clearBaselineError.message}`);
  }

  const { error: insertBalanceError } = await supabase.from("balances").insert({
    balance: INITIAL_BALANCE_USD,
    reason: "RESET_START_CASH_2000",
    side: null,
    price: null,
    executedat: nowIso,
  });
  if (insertBalanceError) {
    throw new Error(`failed to insert initial balance: ${insertBalanceError.message}`);
  }

  console.log(
    `[reset] done: trades=cleared balances=cleared start=$${INITIAL_BALANCE_USD.toFixed(2)} at ${nowIso}`
  );
}

void main().catch((err) => {
  console.error("[reset] failed:", err);
  process.exit(1);
});
