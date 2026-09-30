/**
 * 改善実装後（おおよそ 2026-08-28 以降）の決済だけを集計する。
 * 使い方: npx tsx scripts/analyze-since.ts 2026-08-28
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
  const sinceArg = (process.argv[2] ?? "2026-08-28").trim();
  const sinceMs = new Date(sinceArg).getTime();
  if (!Number.isFinite(sinceMs)) throw new Error(`bad since: ${sinceArg}`);

  const { isSupabaseConfigured, supabase } = await import("../src/lib/supabase");
  if (!isSupabaseConfigured || !supabase) throw new Error("Supabase is not configured.");

  const [{ data: trades, error: tErr }, { data: bals, error: bErr }] = await Promise.all([
    supabase
      .from("trades")
      .select("id,symbol,side,price,quantity,fee,net_pnl,executedat")
      .order("executedat", { ascending: true })
      .order("id", { ascending: true }),
    supabase.from("balances").select("reason,executedat").order("executedat", { ascending: true }),
  ]);
  if (tErr) throw new Error(tErr.message);
  if (bErr) throw new Error(bErr.message);

  const balByTime = new Map<string, string>();
  for (const b of bals ?? []) {
    balByTime.set(new Date(b.executedat).toISOString(), b.reason ?? "(null)");
  }

  const open = new Map<string, TradeRow>();
  const rounds: Array<{
    symbol: string;
    entryAt: string;
    exitAt: string;
    entry: number;
    exit: number;
    movePct: number;
    net: number;
    reason: string;
  }> = [];

  for (const t of (trades ?? []) as TradeRow[]) {
    const side = String(t.side).toUpperCase();
    if (side === "BUY" || side === "SHORT") {
      open.set(t.symbol, t);
      continue;
    }
    const entry = open.get(t.symbol);
    if (!entry) continue;
    open.delete(t.symbol);
    const exitMs = new Date(t.executedat).getTime();
    if (exitMs < sinceMs) continue;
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
      entryAt: entry.executedat,
      exitAt: t.executedat,
      entry: entry.price,
      exit: t.price,
      movePct: +(((t.price - entry.price) / entry.price) * 100).toFixed(3),
      net: +net.toFixed(4),
      reason: balByTime.get(new Date(t.executedat).toISOString()) ?? "(unmatched)",
    });
  }

  const wins = rounds.filter((r) => r.net > 0);
  console.log(
    JSON.stringify(
      {
        since: sinceArg,
        closedRounds: rounds.length,
        wins: wins.length,
        losses: rounds.length - wins.length,
        winRatePct: rounds.length
          ? +((wins.length / rounds.length) * 100).toFixed(1)
          : 0,
        sumNet: +rounds.reduce((a, r) => a + r.net, 0).toFixed(4),
        rounds,
        stillOpen: [...open.entries()].map(([symbol, t]) => ({
          symbol,
          side: t.side,
          price: t.price,
          at: t.executedat,
        })),
      },
      null,
      2
    )
  );
}

void main().catch((err) => {
  console.error("[analyze-since] failed:", err);
  process.exit(1);
});
