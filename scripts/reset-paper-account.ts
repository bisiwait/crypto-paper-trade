/**
 * ペーパー口座を $2000 から取り直す（日足トレンド口座 + DELTA_BOOK 別ペーパー）。
 * 使い方: npx tsx scripts/reset-paper-account.ts
 * 実行後は Railway 上のボットを再起動すること（メモリ上の残高・建玉を捨てるため）。
 */
import { loadEnvConfig } from "@next/env";
import { mergeEnvLocalIntoProcessEnv } from "./load-env-local";
import { INITIAL_BALANCE_USD } from "../src/lib/constants";
import { DELTA_BOOK_SYMBOL } from "../src/lib/delta-book";

loadEnvConfig(process.cwd());
mergeEnvLocalIntoProcessEnv();

const WATCH_SYMBOLS = ["BTC/USDT", "SOL/USDT", "ETH/USDT", "ZEC/USDT"] as const;
const DELTA_SYMBOLS = ["BTC/USDT", "ETH/USDT", "SOL/USDT"] as const;

function freshDeltaDetail(nowIso: string): string {
  return JSON.stringify({
    cash: INITIAL_BALANCE_USD,
    equity: INITIAL_BALANCE_USD,
    updatedAt: nowIso,
    hedges: [],
    quotes: DELTA_SYMBOLS.map((symbol) => ({
      symbol,
      eightHourRate: null,
      apr: null,
      hedged: false,
    })),
    events: [
      {
        at: nowIso,
        symbol: DELTA_BOOK_SYMBOL,
        reason: "RESET_START",
        amount: 0,
        cash: INITIAL_BALANCE_USD,
      },
    ],
  });
}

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
    const { error } = await supabase.from(table).delete().not("id", "is", null);
    if (error) {
      console.warn(`[reset] optional table skipped: ${table} (${error.message})`);
    } else {
      console.log(`[reset] optional table cleared: ${table}`);
    }
  }

  const { error: baselineError } = await supabase
    .from("bot_settings")
    .update({ pnl_baseline_at: nowIso })
    .eq("id", 1);
  if (baselineError) {
    console.warn(`[reset] bot_settings skip: ${baselineError.message}`);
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

  const statusSymbols = [
    ...WATCH_SYMBOLS.map((symbol) => ({
      symbol,
      position: null,
      perfectLong: false,
      perfectShort: false,
      blocks: [] as string[],
    })),
    {
      symbol: DELTA_BOOK_SYMBOL,
      position: null,
      perfectLong: false,
      perfectShort: false,
      blocks: [] as string[],
      detail: freshDeltaDetail(nowIso),
    },
  ];

  const { error: statusError } = await supabase.from("bot_status").upsert(
    {
      id: 1,
      symbols: statusSymbols,
      global_block:
        "ペーパー口座をリセットしました。日足口座・デルタ口座とも $2000 から再計測（profit_tactic）",
      updatedat: nowIso,
    },
    { onConflict: "id" }
  );
  if (statusError) {
    throw new Error(`failed to reset bot_status: ${statusError.message}`);
  }

  const [{ count: tradeCount }, { count: balCount }] = await Promise.all([
    supabase.from("trades").select("id", { count: "exact", head: true }),
    supabase.from("balances").select("id", { count: "exact", head: true }),
  ]);

  console.log(
    JSON.stringify(
      {
        ok: true,
        at: nowIso,
        trendCashUsd: INITIAL_BALANCE_USD,
        deltaCashUsd: INITIAL_BALANCE_USD,
        tradeRows: tradeCount ?? 0,
        balanceRows: balCount ?? 0,
        pnlBaselineAt: nowIso,
        note: "Railway の crypto-paper-trade ボットを再起動してください",
      },
      null,
      2
    )
  );
}

void main().catch((err) => {
  console.error("[reset] failed:", err);
  process.exit(1);
});