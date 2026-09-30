import { loadEnvConfig } from "@next/env";
import { mergeEnvLocalIntoProcessEnv } from "./load-env-local";

loadEnvConfig(process.cwd());
mergeEnvLocalIntoProcessEnv();

async function main() {
  const { isSupabaseConfigured, supabase } = await import("../src/lib/supabase");
  if (!isSupabaseConfigured || !supabase) {
    throw new Error("Supabase is not configured.");
  }

  const t = await supabase
    .from("trades")
    .select("id,symbol,side,price,quantity,executedat")
    .order("executedat", { ascending: false })
    .limit(30);
  const b = await supabase
    .from("balances")
    .select("id,balance,reason,executedat")
    .order("executedat", { ascending: false })
    .limit(30);
  const s = await supabase.from("bot_settings").select("id,pnl_baseline_at").eq("id", 1).maybeSingle();

  const latestBalance = b.data?.[0] ?? null;
  const migrationChecks = {
    pnlBaselineAt: s.data?.pnl_baseline_at ?? null,
    pnlBaselineCleared: s.data?.pnl_baseline_at == null,
    latestBalanceUsd: latestBalance?.balance ?? null,
    latestBalanceReason: latestBalance?.reason ?? null,
    matches2000UsdBaseline:
      latestBalance?.balance === 2000 &&
      (latestBalance?.reason === "INITIAL_RESET_2000_USD" ||
        latestBalance?.reason === "RESET_START_CASH_2000"),
  };

  console.log(
    JSON.stringify(
      {
        migrationChecks,
        tradesCount: t.data?.length ?? 0,
        trades: t.data,
        tradesErr: t.error,
        balancesCount: b.data?.length ?? 0,
        balances: b.data,
        balancesErr: b.error,
        botSettings: s.data,
        botSettingsErr: s.error,
      },
      null,
      2
    )
  );
}

void main().catch((err) => {
  console.error("[inspect] failed:", err);
  process.exit(1);
});
