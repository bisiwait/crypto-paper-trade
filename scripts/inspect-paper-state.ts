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

  console.log(
    JSON.stringify(
      {
        tradesCount: t.data?.length ?? 0,
        trades: t.data,
        tradesErr: t.error,
        balancesCount: b.data?.length ?? 0,
        balances: b.data,
        balancesErr: b.error,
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
