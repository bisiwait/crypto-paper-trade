/**
 * ZEC の直近ラウンドと、見逃しの要因をざっくり確認する。
 * 使い方: npx tsx scripts/analyze-zec-round.ts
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
  pnl: number | null;
  executedat: string;
};

async function main() {
  const { isSupabaseConfigured, supabase } = await import("../src/lib/supabase");
  if (!isSupabaseConfigured || !supabase) throw new Error("Supabase is not configured.");

  const [{ data: trades, error: tErr }, { data: bals, error: bErr }, { data: status, error: sErr }] =
    await Promise.all([
      supabase
        .from("trades")
        .select("id,symbol,side,price,quantity,fee,net_pnl,pnl,executedat")
        .eq("symbol", "ZEC/USDT")
        .order("executedat", { ascending: true }),
      supabase
        .from("balances")
        .select("reason,side,price,executedat")
        .order("executedat", { ascending: true }),
      supabase
        .from("bot_status")
        .select("symbols,global_block,updatedat")
        .eq("id", 1)
        .maybeSingle(),
    ]);
  if (tErr) throw new Error(tErr.message);
  if (bErr) throw new Error(bErr.message);
  if (sErr) throw new Error(sErr.message);

  const balByTime = new Map<string, string>();
  for (const b of bals ?? []) {
    balByTime.set(new Date(b.executedat).toISOString(), b.reason ?? "(null)");
  }

  const rows = (trades ?? []) as TradeRow[];
  const rounds: Array<Record<string, unknown>> = [];
  let open: TradeRow | null = null;
  for (const t of rows) {
    const side = String(t.side).toUpperCase();
    if (side === "BUY" || side === "SHORT") {
      open = t;
      continue;
    }
    if (!open) continue;
    const entrySide = String(open.side).toUpperCase();
    const qty =
      typeof open.quantity === "number" && open.quantity > 0 ? open.quantity : 1;
    const gross =
      entrySide === "BUY"
        ? (t.price - open.price) * qty
        : (open.price - t.price) * qty;
    const fees = (open.fee ?? 0) + (t.fee ?? 0);
    const reason = balByTime.get(new Date(t.executedat).toISOString()) ?? "(unmatched)";
    const holdMin =
      (new Date(t.executedat).getTime() - new Date(open.executedat).getTime()) / 60_000;
    const movePct = ((t.price - open.price) / open.price) * 100;
    rounds.push({
      entryId: open.id,
      exitId: t.id,
      entrySide,
      entryAt: open.executedat,
      exitAt: t.executedat,
      entry: open.price,
      exit: t.price,
      qty,
      movePct: +movePct.toFixed(3),
      holdMin: +holdMin.toFixed(1),
      gross: +gross.toFixed(4),
      fees: +fees.toFixed(4),
      net: +((typeof t.net_pnl === "number" ? t.net_pnl : gross - fees)).toFixed(4),
      reason,
    });
    open = null;
  }

  const zecStatus = ((status?.symbols as unknown[]) ?? []).find(
    (s) => typeof s === "object" && s && (s as { symbol?: string }).symbol === "ZEC/USDT"
  );

  console.log(
    JSON.stringify(
      {
        zecTradeCount: rows.length,
        zecRounds: rounds,
        openNow: open
          ? { id: open.id, side: open.side, price: open.price, at: open.executedat }
          : null,
        botStatusZec: zecStatus ?? null,
        botStatusUpdatedAt: status?.updatedat ?? null,
      },
      null,
      2
    )
  );
}

void main().catch((err) => {
  console.error("[analyze-zec-round] failed:", err);
  process.exit(1);
});
