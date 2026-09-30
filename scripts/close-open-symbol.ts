/**
 * 監視対象外にする銘柄の未決済ポジションを、現在ティッカーで紙上決済する。
 * 例: npx tsx scripts/close-open-symbol.ts AVAX/USDT
 */
import { loadEnvConfig } from "@next/env";
import { mergeEnvLocalIntoProcessEnv } from "./load-env-local";
import { createCcxtExchange, readCcxtExchangeEnvConfig } from "../src/exchanges";
import { getPaperTakerFeeRate, paperTakerLegFeeUsd } from "../src/exchanges/paper-fee-rates";
import { fetchTickerFresh } from "../src/bot/fetch-ticker";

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

function qtyOf(t: TradeRow): number {
  return typeof t.quantity === "number" && Number.isFinite(t.quantity) && t.quantity > 0
    ? t.quantity
    : 1;
}

async function main() {
  const symbol = (process.argv[2] ?? "").trim();
  if (!symbol) {
    throw new Error("Usage: npx tsx scripts/close-open-symbol.ts SYMBOL  (e.g. AVAX/USDT)");
  }

  const { isSupabaseConfigured, supabase } = await import("../src/lib/supabase");
  if (!isSupabaseConfigured || !supabase) throw new Error("Supabase is not configured.");

  const { data, error } = await supabase
    .from("trades")
    .select("id,symbol,side,price,quantity,fee,executedat")
    .eq("symbol", symbol)
    .order("executedat", { ascending: true })
    .order("id", { ascending: true });
  if (error) throw new Error(error.message);

  let open: TradeRow | null = null;
  for (const t of (data ?? []) as TradeRow[]) {
    const side = String(t.side).toUpperCase();
    if (side === "BUY" || side === "SHORT") open = t;
    else if (side === "SELL" || side === "COVER") open = null;
  }
  if (!open) {
    console.log(JSON.stringify({ symbol, closed: false, reason: "no open position" }, null, 2));
    return;
  }

  const cfg = readCcxtExchangeEnvConfig();
  const exchange = createCcxtExchange(cfg);
  await exchange.loadMarkets();
  const ticker = await fetchTickerFresh(exchange, symbol, {
    timeoutMs: 30_000,
    maxRetries: 3,
  });
  const last =
    typeof ticker.last === "number" && ticker.last > 0
      ? ticker.last
      : typeof ticker.close === "number" && ticker.close > 0
        ? ticker.close
        : null;
  if (last === null) throw new Error(`No last price for ${symbol}`);

  const entrySide = String(open.side).toUpperCase();
  const qty = qtyOf(open);
  const entry = open.price;
  const exitSide = entrySide === "BUY" ? "SELL" : "COVER";
  const grossPnl =
    entrySide === "BUY" ? (last - entry) * qty : (entry - last) * qty;
  const entryFee =
    typeof open.fee === "number" && Number.isFinite(open.fee)
      ? open.fee
      : paperTakerLegFeeUsd(cfg.exchangeId, entry, qty);
  const exitFee = paperTakerLegFeeUsd(cfg.exchangeId, last, qty);
  const netPnl = grossPnl - entryFee - exitFee;

  const { data: balRow, error: balErr } = await supabase
    .from("balances")
    .select("id,balance")
    .order("executedat", { ascending: false })
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (balErr) throw new Error(balErr.message);
  let cash = typeof balRow?.balance === "number" ? balRow.balance : null;
  if (cash === null) throw new Error("No balance row");

  if (exitSide === "SELL") cash += last * qty - exitFee;
  else cash -= last * qty + exitFee;

  const nowIso = new Date().toISOString();
  const reason =
    exitSide === "SELL"
      ? "SELL_PAIR_SWAP_CLOSE"
      : "SHORT_COVER_PAIR_SWAP_CLOSE";

  const { error: tErr } = await supabase.from("trades").insert({
    symbol,
    side: exitSide,
    price: last,
    averageprice: last,
    triggerprice: last,
    quantity: qty,
    fee: exitFee,
    pnl: netPnl,
    net_pnl: netPnl,
    position_size_pct: null,
    istest: true,
    executedat: nowIso,
  });
  if (tErr) throw new Error(tErr.message);

  const { error: bErr } = await supabase.from("balances").insert({
    balance: cash,
    reason,
    side: exitSide,
    price: last,
    executedat: nowIso,
  });
  if (bErr) throw new Error(bErr.message);

  console.log(
    JSON.stringify(
      {
        symbol,
        closed: true,
        entrySide,
        exitSide,
        entry,
        exit: last,
        qty,
        netPnl,
        cashAfter: cash,
        takerRate: getPaperTakerFeeRate(cfg.exchangeId),
        at: nowIso,
      },
      null,
      2
    )
  );
}

void main().catch((err) => {
  console.error("[close-open-symbol] failed:", err);
  process.exit(1);
});
