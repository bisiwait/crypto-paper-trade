/**
 * 決済ラウンドごとに「値幅・手数料・net」を集計し、手数料負けの度合いを測る。
 * 使い方: npx tsx scripts/analyze-fee-drag.ts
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
  executedat: string;
};

type Round = {
  symbol: string;
  notional: number;
  fees: number;
  gross: number;
  net: number;
  holdMin: number;
  movePct: number;
};

function qtyOf(t: TradeRow): number {
  return typeof t.quantity === "number" && Number.isFinite(t.quantity) && t.quantity > 0
    ? t.quantity
    : 1;
}

async function main() {
  const { isSupabaseConfigured, supabase } = await import("../src/lib/supabase");
  if (!isSupabaseConfigured || !supabase) throw new Error("Supabase is not configured.");

  const { data, error } = await supabase
    .from("trades")
    .select("id,symbol,side,price,quantity,fee,executedat")
    .order("executedat", { ascending: true })
    .order("id", { ascending: true });
  if (error) throw new Error(error.message);

  const rows = (data ?? []) as TradeRow[];
  const open = new Map<string, { row: TradeRow; qty: number; notional: number }>();
  const rounds: Round[] = [];

  for (const t of rows) {
    const side = String(t.side).toUpperCase();
    const qty = qtyOf(t);
    if (side === "BUY" || side === "SHORT") {
      open.set(t.symbol, { row: t, qty, notional: t.price * qty });
      continue;
    }
    const entry = open.get(t.symbol);
    if (!entry) continue;
    open.delete(t.symbol);

    const entrySide = String(entry.row.side).toUpperCase();
    const gross =
      entrySide === "BUY"
        ? (t.price - entry.row.price) * entry.qty
        : (entry.row.price - t.price) * entry.qty;
    const fees = (entry.row.fee ?? 0) + (t.fee ?? 0);
    rounds.push({
      symbol: t.symbol,
      notional: entry.notional,
      fees,
      gross,
      net: gross - fees,
      holdMin:
        (new Date(t.executedat).getTime() - new Date(entry.row.executedat).getTime()) / 60_000,
      movePct: (Math.abs(t.price - entry.row.price) / entry.row.price) * 100,
    });
  }

  const n = rounds.length;
  if (n === 0) {
    console.log("no closed rounds");
    return;
  }
  const avg = (pick: (r: Round) => number) => rounds.reduce((a, r) => a + pick(r), 0) / n;
  const sum = (pick: (r: Round) => number) => rounds.reduce((a, r) => a + pick(r), 0);
  const netWins = rounds.filter((r) => r.net > 0);
  const netLosses = rounds.filter((r) => r.net <= 0);
  const grossWins = rounds.filter((r) => r.gross > 0);
  const avgNotional = avg((r) => r.notional);
  const avgFees = avg((r) => r.fees);

  console.log(
    JSON.stringify(
      {
        rounds: n,
        avgNotionalUsd: +avgNotional.toFixed(2),
        avgFeesPerRoundUsd: +avgFees.toFixed(4),
        feeCostPctOfNotional: +((avgFees / avgNotional) * 100).toFixed(4),
        avgAbsMovePct: +avg((r) => r.movePct).toFixed(4),
        avgHoldMinutes: +avg((r) => r.holdMin).toFixed(1),
        sumGrossUsd: +sum((r) => r.gross).toFixed(2),
        sumFeesUsd: +sum((r) => r.fees).toFixed(2),
        sumNetUsd: +sum((r) => r.net).toFixed(2),
        grossWinRatePct: +((grossWins.length / n) * 100).toFixed(1),
        netWinRatePct: +((netWins.length / n) * 100).toFixed(1),
        roundsFlippedToLossByFees: grossWins.filter((r) => r.net <= 0).length,
        avgWinNetUsd: netWins.length ? +(sum((r) => (r.net > 0 ? r.net : 0)) / netWins.length).toFixed(3) : 0,
        avgLossNetUsd: netLosses.length
          ? +(sum((r) => (r.net <= 0 ? r.net : 0)) / netLosses.length).toFixed(3)
          : 0,
      },
      null,
      2
    )
  );
}

void main().catch((err) => {
  console.error("[analyze-fee-drag] failed:", err);
  process.exit(1);
});
