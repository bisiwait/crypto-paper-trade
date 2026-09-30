/**
 * balances.reason の分布と、決済理由ごとの net 損益を集計する。
 * 使い方: npx tsx scripts/analyze-exit-reasons.ts
 */
import { loadEnvConfig } from "@next/env";
import { mergeEnvLocalIntoProcessEnv } from "./load-env-local";

loadEnvConfig(process.cwd());
mergeEnvLocalIntoProcessEnv();

type BalRow = { reason: string | null; side: string | null; executedat: string };
type TradeRow = {
  symbol: string;
  side: string;
  net_pnl: number | null;
  pnl: number | null;
  executedat: string;
};

async function main() {
  const { isSupabaseConfigured, supabase } = await import("../src/lib/supabase");
  if (!isSupabaseConfigured || !supabase) throw new Error("Supabase is not configured.");

  const [{ data: bals, error: bErr }, { data: trades, error: tErr }] = await Promise.all([
    supabase.from("balances").select("reason,side,executedat").order("executedat", {
      ascending: true,
    }),
    supabase
      .from("trades")
      .select("symbol,side,net_pnl,pnl,executedat")
      .order("executedat", { ascending: true }),
  ]);
  if (bErr) throw new Error(bErr.message);
  if (tErr) throw new Error(tErr.message);

  const reasonCounts: Record<string, number> = {};
  for (const b of (bals ?? []) as BalRow[]) {
    const key = b.reason ?? "(null)";
    reasonCounts[key] = (reasonCounts[key] ?? 0) + 1;
  }

  /** 決済トレード（SELL/COVER）を、直近の balances.reason に時刻で対応付ける */
  const balByTime = new Map<string, string>();
  for (const b of (bals ?? []) as BalRow[]) {
    balByTime.set(new Date(b.executedat).toISOString(), b.reason ?? "(null)");
  }

  const perReason: Record<string, { n: number; sumNet: number }> = {};
  for (const t of (trades ?? []) as TradeRow[]) {
    const side = String(t.side).toUpperCase();
    if (side !== "SELL" && side !== "COVER") continue;
    const reason = balByTime.get(new Date(t.executedat).toISOString()) ?? "(unmatched)";
    const net = typeof t.net_pnl === "number" ? t.net_pnl : (t.pnl ?? 0);
    const slot = (perReason[reason] ??= { n: 0, sumNet: 0 });
    slot.n += 1;
    slot.sumNet += net;
  }

  console.log(
    JSON.stringify(
      {
        reasonCounts,
        closedByReason: Object.fromEntries(
          Object.entries(perReason).map(([k, v]) => [
            k,
            { trades: v.n, sumNetUsd: +v.sumNet.toFixed(2), avgNetUsd: +(v.sumNet / v.n).toFixed(3) },
          ])
        ),
      },
      null,
      2
    )
  );
}

void main().catch((err) => {
  console.error("[analyze-exit-reasons] failed:", err);
  process.exit(1);
});
