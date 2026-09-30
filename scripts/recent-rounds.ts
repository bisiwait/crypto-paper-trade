/**
 * 直近の決済ラウンドだけを短く出す。
 * 使い方: npx tsx scripts/recent-rounds.ts
 */
import { loadEnvConfig } from "@next/env";
import { mergeEnvLocalIntoProcessEnv } from "./load-env-local";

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
  executedat: string;
};

async function main() {
  const { isSupabaseConfigured, supabase } = await import("../src/lib/supabase");
  if (!isSupabaseConfigured || !supabase) throw new Error("Supabase is not configured.");

  const [{ data: trades, error: tErr }, { data: bals, error: bErr }, { data: status }] =
    await Promise.all([
      supabase
        .from("trades")
        .select("id,symbol,side,price,quantity,fee,net_pnl,executedat")
        .order("executedat", { ascending: true })
        .order("id", { ascending: true }),
      supabase.from("balances").select("reason,executedat").order("executedat", { ascending: true }),
      supabase.from("bot_status").select("symbols,updatedat").eq("id", 1).maybeSingle(),
    ]);
  if (tErr) throw new Error(tErr.message);
  if (bErr) throw new Error(bErr.message);

  const balByTime = new Map<string, string>();
  for (const b of bals ?? []) {
    balByTime.set(new Date(b.executedat).toISOString(), b.reason ?? "(null)");
  }

  const open = new Map<string, TradeRow>();
  const rounds: Array<Record<string, unknown>> = [];
  for (const t of (trades ?? []) as TradeRow[]) {
    const side = String(t.side).toUpperCase();
    if (side === "BUY" || side === "SHORT") {
      open.set(t.symbol, t);
      continue;
    }
    const entry = open.get(t.symbol);
    if (!entry) continue;
    open.delete(t.symbol);
    const entrySide = String(entry.side).toUpperCase();
    const qty =
      typeof entry.quantity === "number" && entry.quantity > 0 ? entry.quantity : 1;
    const gross =
      entrySide === "BUY"
        ? (t.price - entry.price) * qty
        : (entry.price - t.price) * qty;
    const fees = (entry.fee ?? 0) + (t.fee ?? 0);
    const net = typeof t.net_pnl === "number" ? t.net_pnl : gross - fees;
    rounds.push({
      symbol: t.symbol,
      entrySide,
      entryAt: entry.executedat,
      exitAt: t.executedat,
      entry: entry.price,
      exit: t.price,
      movePct: +(((t.price - entry.price) / entry.price) * (entrySide === "BUY" ? 100 : -100)).toFixed(3),
      holdH: +((new Date(t.executedat).getTime() - new Date(entry.executedat).getTime()) / 3_600_000).toFixed(2),
      net: +net.toFixed(4),
      reason: balByTime.get(new Date(t.executedat).toISOString()) ?? "(unmatched)",
    });
  }

  const since = new Date("2026-08-28T00:00:00.000Z").getTime();
  const after = rounds.filter((r) => new Date(String(r.exitAt)).getTime() >= since);
  const last5 = rounds.slice(-5);

  const blockCounts: Record<string, number> = {};
  for (const s of (status?.symbols as Array<{ blocks?: string[] }> | null) ?? []) {
    for (const b of s.blocks ?? []) blockCounts[b] = (blockCounts[b] ?? 0) + 1;
  }

  console.log(
    JSON.stringify(
      {
        totalClosed: rounds.length,
        afterAug28: {
          n: after.length,
          wins: after.filter((r) => Number(r.net) > 0).length,
          sumNet: +after.reduce((a, r) => a + Number(r.net), 0).toFixed(4),
          rounds: after,
        },
        last5Rounds: last5,
        currentBlocks: blockCounts,
        botStatusAt: status?.updatedat ?? null,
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
