/**
 * 成績スナップショットを JSON で出す（分析用）。
 * 使い方: npx tsx scripts/performance-snapshot.ts
 */
import { loadEnvConfig } from "@next/env";
import { mergeEnvLocalIntoProcessEnv } from "./load-env-local";
import { INITIAL_BALANCE_USD } from "../src/lib/constants";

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

type Round = {
  symbol: string;
  entryAt: string;
  exitAt: string;
  entrySide: string;
  entry: number;
  exit: number;
  movePct: number;
  net: number;
  reason: string;
};

const PHASES: Array<{ key: string; label: string; since: string; until?: string }> = [
  { key: "all", label: "全期間", since: "1970-01-01" },
  { key: "pre_focus", label: "SOL/ETH厚め以前", since: "1970-01-01", until: "2026-09-26" },
  { key: "sol_eth", label: "SOL/ETH厚め以降", since: "2026-09-26" },
  { key: "railway", label: "Railway移行以降", since: "2026-09-30" },
  { key: "delta", label: "デルタニュートラル導入以降", since: "2026-10-15" },
];

function inRange(iso: string, since: string, until?: string): boolean {
  const t = new Date(iso).getTime();
  if (t < new Date(since).getTime()) return false;
  if (until && t >= new Date(until).getTime()) return false;
  return true;
}

function summarize(rounds: Round[]) {
  const wins = rounds.filter((r) => r.net > 0);
  const losses = rounds.filter((r) => r.net <= 0);
  const grossWin = wins.reduce((s, r) => s + r.net, 0);
  const grossLoss = Math.abs(losses.reduce((s, r) => s + r.net, 0));
  const bySym = new Map<string, Round[]>();
  for (const r of rounds) {
    const a = bySym.get(r.symbol) ?? [];
    a.push(r);
    bySym.set(r.symbol, a);
  }
  const reasons = new Map<string, { n: number; net: number }>();
  for (const r of rounds) {
    const key = r.reason || "(unknown)";
    const cur = reasons.get(key) ?? { n: 0, net: 0 };
    cur.n += 1;
    cur.net += r.net;
    reasons.set(key, cur);
  }
  return {
    closed: rounds.length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: rounds.length ? +((wins.length / rounds.length) * 100).toFixed(1) : 0,
    netPnl: +rounds.reduce((s, r) => s + r.net, 0).toFixed(2),
    avgNet: rounds.length
      ? +(rounds.reduce((s, r) => s + r.net, 0) / rounds.length).toFixed(3)
      : 0,
    profitFactor: grossLoss > 0 ? +(grossWin / grossLoss).toFixed(2) : grossWin > 0 ? null : 0,
    bySymbol: [...bySym.entries()]
      .map(([symbol, rs]) => {
        const w = rs.filter((r) => r.net > 0).length;
        return {
          symbol,
          closed: rs.length,
          wins: w,
          winRatePct: rs.length ? +((w / rs.length) * 100).toFixed(1) : 0,
          netPnl: +rs.reduce((s, r) => s + r.net, 0).toFixed(2),
        };
      })
      .sort((a, b) => b.netPnl - a.netPnl),
    byReason: [...reasons.entries()]
      .map(([reason, v]) => ({
        reason,
        closed: v.n,
        netPnl: +v.net.toFixed(2),
      }))
      .sort((a, b) => a.netPnl - b.netPnl),
    recent: rounds.slice(-8).map((r) => ({
      symbol: r.symbol,
      exitAt: r.exitAt,
      movePct: r.movePct,
      net: +r.net.toFixed(2),
      reason: r.reason,
    })),
  };
}

async function main() {
  const { isSupabaseConfigured, supabase } = await import("../src/lib/supabase");
  if (!isSupabaseConfigured || !supabase) throw new Error("Supabase is not configured.");

  const [{ data: trades, error: tErr }, { data: bals, error: bErr }, { data: status }, { data: bal }] =
    await Promise.all([
      supabase
        .from("trades")
        .select("id,symbol,side,price,quantity,fee,net_pnl,executedat")
        .order("executedat", { ascending: true })
        .order("id", { ascending: true }),
      supabase.from("balances").select("balance,reason,executedat").order("executedat", { ascending: true }),
      supabase.from("bot_status").select("symbols,global_block,updatedat").eq("id", 1).maybeSingle(),
      supabase
        .from("balances")
        .select("balance,reason,executedat")
        .order("executedat", { ascending: false })
        .order("id", { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);
  if (tErr) throw new Error(tErr.message);
  if (bErr) throw new Error(bErr.message);

  const balByTime = new Map<string, string>();
  for (const b of bals ?? []) {
    balByTime.set(new Date(b.executedat).toISOString(), b.reason ?? "(null)");
  }

  const open = new Map<string, TradeRow>();
  const rounds: Round[] = [];
  for (const t of (trades ?? []) as TradeRow[]) {
    const side = String(t.side).toUpperCase();
    if (side === "BUY" || side === "SHORT") {
      open.set(t.symbol, t);
      continue;
    }
    if (side !== "SELL" && side !== "COVER") continue;
    const entry = open.get(t.symbol);
    if (!entry) continue;
    open.delete(t.symbol);
    const entrySide = String(entry.side).toUpperCase();
    const qty =
      typeof entry.quantity === "number" && entry.quantity > 0
        ? entry.quantity
        : typeof t.quantity === "number" && t.quantity > 0
          ? t.quantity
          : 1;
    const gross =
      entrySide === "BUY" ? (t.price - entry.price) * qty : (entry.price - t.price) * qty;
    const fees = (entry.fee ?? 0) + (t.fee ?? 0);
    const net = typeof t.net_pnl === "number" ? t.net_pnl : gross - fees;
    rounds.push({
      symbol: t.symbol,
      entryAt: entry.executedat,
      exitAt: t.executedat,
      entrySide,
      entry: entry.price,
      exit: t.price,
      movePct: +(((t.price - entry.price) / entry.price) * 100).toFixed(3),
      net,
      reason: balByTime.get(new Date(t.executedat).toISOString()) ?? "(unmatched)",
    });
  }

  let delta: Record<string, unknown> | null = null;
  const symbols = (status?.symbols as Array<Record<string, unknown>> | null) ?? null;
  if (Array.isArray(symbols)) {
    const dn = symbols.find((s) => String(s.symbol ?? "").includes("DELTA") || s.detail);
    // detail is often on a synthetic symbol or nested; also check any with detail string
    for (const s of symbols) {
      if (typeof s.detail === "string" && s.detail.includes("hedges")) {
        try {
          const d = JSON.parse(s.detail) as {
            cash?: number;
            equity?: number;
            hedges?: unknown[];
            quotes?: Array<{ symbol: string; apr: number; hedged: boolean }>;
            events?: Array<{ at: string; symbol: string; reason: string; amount: number; cash: number }>;
            updatedAt?: string;
          };
          const fundingEvents = (d.events ?? []).filter((e) =>
            String(e.reason).includes("FUNDING")
          );
          const fundingReceived = fundingEvents
            .filter((e) => e.reason === "FUNDING_FEE_RECEIVED")
            .reduce((s, e) => s + (e.amount ?? 0), 0);
          delta = {
            cash: d.cash,
            equity: d.equity,
            updatedAt: d.updatedAt,
            openHedges: (d.hedges ?? []).length,
            quotes: d.quotes,
            fundingReceivedUsd: +fundingReceived.toFixed(4),
            eventCount: (d.events ?? []).length,
            recentEvents: (d.events ?? []).slice(-10),
          };
        } catch {
          // ignore
        }
      }
    }
    if (!delta) {
      // try global_block / any symbol detail field alternate shapes
      for (const s of symbols) {
        if (typeof s.detail === "string") {
          try {
            const parsed = JSON.parse(s.detail);
            if (parsed && typeof parsed === "object" && ("equity" in parsed || "hedges" in parsed)) {
              delta = parsed as Record<string, unknown>;
            }
          } catch {
            // ignore
          }
        }
      }
    }
  }

  const firstTrade = (trades ?? [])[0]?.executedat ?? null;
  const lastTrade = (trades ?? []).at(-1)?.executedat ?? null;
  const openPositions = [...open.entries()].map(([symbol, t]) => ({
    symbol,
    side: t.side,
    entry: t.price,
    qty: t.quantity,
    entryAt: t.executedat,
  }));

  const out = {
    generatedAt: new Date().toISOString(),
    initialBalanceUsd: INITIAL_BALANCE_USD,
    latestCash: bal?.balance ?? null,
    latestCashReason: bal?.reason ?? null,
    latestCashAt: bal?.executedat ?? null,
    tradeSpan: { first: firstTrade, last: lastTrade, tradeRows: (trades ?? []).length },
    openPositions,
    botStatus: {
      updatedat: status?.updatedat ?? null,
      global_block: status?.global_block ?? null,
    },
    phases: Object.fromEntries(
      PHASES.map((p) => [
        p.key,
        {
          label: p.label,
          since: p.since,
          until: p.until ?? null,
          ...summarize(
            rounds.filter((r) => inRange(r.exitAt, p.since, p.until))
          ),
        },
      ])
    ),
    deltaNeutral: delta,
  };

  console.log(JSON.stringify(out, null, 2));
}

void main().catch((e) => {
  console.error(e);
  process.exit(1);
});
