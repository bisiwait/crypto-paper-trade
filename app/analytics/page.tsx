"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import useSWR from "swr";
import type { AnalyticsApiResponse, AnalyticsRangeKey, AnalyticsSymbolRow } from "@/src/lib/performance-analytics";

type ApiErrorBody = { ok: false; error: string };

type SortKey =
  | "symbol"
  | "trades"
  | "winRate"
  | "totalPnl"
  | "floating"
  | "totalProfit"
  | "totalLoss"
  | "avgWin"
  | "riskReward";

function formatUsd2(n: number): string {
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(2)}`;
}

function formatPct1(n: number): string {
  return `${n.toFixed(1)}%`;
}

function formatPf(n: number | null, wins: number, losses: number): string {
  if (n !== null && Number.isFinite(n)) return n.toFixed(2);
  if (wins > 0 && losses === 0) return "∞";
  return "—";
}

function toneByNumber(n: number): string {
  if (n > 0) return "text-emerald-300";
  if (n < 0) return "text-rose-300";
  return "text-zinc-300";
}

function perSymbolExpectedValue(row: AnalyticsSymbolRow): number {
  if (row.tradeCount <= 0) return 0;
  return row.realizedPnl / row.tradeCount;
}

function compareSymbolRows(a: AnalyticsSymbolRow, b: AnalyticsSymbolRow, key: SortKey): number {
  switch (key) {
    case "symbol":
      return a.displayName.localeCompare(b.displayName, "en");
    case "trades":
      return b.tradeCount - a.tradeCount;
    case "winRate":
      return b.winRate - a.winRate;
    case "totalPnl":
      return b.totalPnl - a.totalPnl;
    case "floating":
      return b.floatingPnl - a.floatingPnl;
    case "totalProfit":
      return b.closedProfitSum - a.closedProfitSum;
    case "totalLoss":
      return a.closedLossSum - b.closedLossSum;
    case "avgWin":
      return (b.avgWin ?? -Infinity) - (a.avgWin ?? -Infinity);
    case "riskReward":
      return (b.riskReward ?? -Infinity) - (a.riskReward ?? -Infinity);
    default:
      return 0;
  }
}

async function fetchAnalytics(range: AnalyticsRangeKey): Promise<AnalyticsApiResponse> {
  const res = await fetch(`/api/analytics?range=${encodeURIComponent(range)}`, {
    cache: "no-store",
  });
  const json = (await res.json()) as AnalyticsApiResponse | ApiErrorBody;
  if (!res.ok || !("ok" in json) || json.ok === false) {
    const msg = "ok" in json && json.ok === false ? json.error : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return json;
}

export default function AnalyticsPage() {
  const [range, setRange] = useState<AnalyticsRangeKey>("all");
  const [sortKey, setSortKey] = useState<SortKey>("totalPnl");

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.removeItem("paperTradeMarkPriceV1");
      window.sessionStorage.clear();
    } catch {
      // ignore storage access errors (private mode etc.)
    }
  }, []);

  const {
    data,
    error: swrError,
    isLoading: loading,
  } = useSWR(["analytics", range] as const, ([, r]) => fetchAnalytics(r));
  const error = swrError instanceof Error ? swrError.message : swrError ? String(swrError) : null;

  const sortedSymbols = useMemo(() => {
    if (!data?.symbols) return [];
    return [...data.symbols].sort((a, b) => compareSymbolRows(a, b, sortKey));
  }, [data, sortKey]);

  const rangeTabs: { key: AnalyticsRangeKey; label: string }[] = [
    { key: "all", label: "全期間" },
    { key: "24h", label: "直近24時間" },
    { key: "7d", label: "直近7日間" },
  ];

  return (
    <main className="min-h-screen bg-[radial-gradient(circle_at_top,_#1e293b,_#020617_45%)] p-6 text-zinc-100 md:p-10">
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-6">
        <header className="flex flex-col gap-3 border-b border-white/10 pb-4 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="text-sm uppercase tracking-[0.2em] text-sky-300/90">Performance Analytics</p>
            <h1 className="mt-1 text-2xl font-bold md:text-3xl">成績分析（全銘柄）</h1>
            <p className="mt-2 max-w-2xl text-sm text-zinc-400">
              総損益・総資産・銘柄別「合計」は、ページ読込時点の Ticker で再計算した未決済含み損益を含みます（API
              呼び出しのたびに ccxt で最新価格を取得）。勝率・PF・取引回数・銘柄別の確定損益列は、
              <code className="rounded bg-black/30 px-1 text-xs">pnl_baseline_at</code> および期間タブで絞った決済（SELL/COVER）のみです。
              建玉の評価は常に全約定履歴でリプレイした上で行います。
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            <Link
              href="/"
              className="rounded-lg border border-white/20 bg-white/5 px-4 py-2 text-sm font-medium text-sky-200 transition hover:bg-white/10"
            >
              ← Dashboard
            </Link>
            <Link
              href="/equity"
              className="rounded-lg border border-white/20 bg-white/5 px-4 py-2 text-sm font-medium text-violet-200 transition hover:bg-white/10"
            >
              資産推移
            </Link>
          </div>
        </header>

        <div className="flex flex-wrap gap-2" role="tablist" aria-label="集計期間">
          {rangeTabs.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={range === t.key}
              onClick={() => setRange(t.key)}
              className={`rounded-lg border px-4 py-2 text-sm font-medium transition ${
                range === t.key
                  ? "border-sky-500/50 bg-sky-500/20 text-sky-100"
                  : "border-white/10 bg-black/20 text-zinc-300 hover:border-white/20"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {error ? (
          <div className="rounded-xl border border-rose-500/40 bg-rose-950/50 px-4 py-3 text-sm text-rose-100">
            {error}
          </div>
        ) : null}

        {loading ? (
          <p className="text-sm text-zinc-400" aria-busy="true">
            集計を読み込み中…
          </p>
        ) : null}

        {!loading && data ? (
          <>
            <p className="text-xs text-zinc-500">
              総資産（USD 建て）:{" "}
              <span className="font-semibold text-zinc-200">${data.totalEquityUsd.toFixed(2)}</span>
              {" · "}
              確定（決済 net 合計）: ${data.realizedClosedPnl.toFixed(2)} / 確定（資産整合）: $
              {data.realizedPnlAssetAligned.toFixed(2)} / 含み: ${data.floatingPnlTotal.toFixed(2)}
            </p>
            <p className="text-[11px] text-zinc-500">
              検算: ${data.initialBalanceUsd.toFixed(2)} + {data.realizedPnlAssetAligned.toFixed(2)} +{" "}
              {data.floatingPnlTotal.toFixed(2)} ={" "}
              {(
                Math.round(
                  (data.initialBalanceUsd + data.realizedPnlAssetAligned + data.floatingPnlTotal) * 100
                ) / 100
              ).toFixed(2)}{" "}
              {data.pnlIdentityResidualCents === 0 ? (
                <span className="text-emerald-400/90">⇔ 総資産と一致</span>
              ) : (
                <span className="text-amber-300">（残差 {data.pnlIdentityResidualCents}¢）</span>
              )}
            </p>
            <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
              <article className="rounded-2xl border border-white/10 bg-white/5 p-4 backdrop-blur-xl">
                <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">Total PNL</p>
                <p
                  className={`mt-1 text-2xl font-bold tabular-nums ${
                    data.summary.totalPnl > 0
                      ? "text-emerald-300"
                      : data.summary.totalPnl < 0
                        ? "text-rose-300"
                        : "text-zinc-200"
                  }`}
                >
                  ${formatUsd2(data.summary.totalPnl)}
                </p>
                <p className="mt-2 text-xs text-zinc-500">期待値（1 トレードあたり平均）</p>
                <p className="text-sm font-semibold tabular-nums text-zinc-200">
                  ${formatUsd2(data.summary.expectedValue)}
                </p>
              </article>
              <article className="rounded-2xl border border-white/10 bg-white/5 p-4 backdrop-blur-xl">
                <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">Total Win Rate</p>
                <p className="mt-1 text-2xl font-bold tabular-nums text-zinc-100">
                  {formatPct1(data.summary.totalWinRate)}
                </p>
                <p className="mt-2 text-xs text-zinc-500">
                  勝ち {data.summary.winCount} / 負け {data.summary.lossCount}
                  {data.summary.breakevenCount > 0 ? ` / 建値 ${data.summary.breakevenCount}` : ""}
                  <span className="mt-1 block text-[11px] text-zinc-600">
                    ※ 決済のみカウント。未決済の含みは銘柄別「合計」列と Total PNL に反映。
                  </span>
                </p>
              </article>
              <article className="rounded-2xl border border-white/10 bg-white/5 p-4 backdrop-blur-xl">
                <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">Profit Factor</p>
                <p className="mt-1 text-2xl font-bold tabular-nums text-zinc-100">
                  {formatPf(data.summary.profitFactor, data.summary.winCount, data.summary.lossCount)}
                </p>
                <p className="mt-2 text-xs text-zinc-500">総利益 ÷ |総損失|</p>
              </article>
              <article className="rounded-2xl border border-white/10 bg-white/5 p-4 backdrop-blur-xl">
                <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">Max Drawdown</p>
                <p className="mt-1 text-2xl font-bold tabular-nums text-amber-200">
                  ${data.summary.maxDrawdown.toFixed(2)}
                </p>
                <p className="mt-2 text-xs text-zinc-500">
                  総資産サンプル（軍資金起点リプレイ＋現在 Ticker の MTM）からの最大ピーク下落（USD）
                </p>
              </article>
              <article className="rounded-2xl border border-white/10 bg-white/5 p-4 backdrop-blur-xl sm:col-span-2 lg:col-span-1">
                <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">トレード数</p>
                <p className="mt-1 text-2xl font-bold tabular-nums text-zinc-100">{data.summary.totalTrades}</p>
                {data?.sinceEffectiveIso ? (
                  <p className="mt-2 text-[11px] leading-snug text-zinc-500">
                    下限: {new Date(data.sinceEffectiveIso).toISOString().slice(0, 19)}Z 以降
                  </p>
                ) : (
                  <p className="mt-2 text-[11px] text-zinc-500">全履歴（ベースライン・期間フィルタなし）</p>
                )}
              </article>
            </section>

            <section className="rounded-2xl border border-white/10 bg-white/5 p-4 backdrop-blur-xl md:p-5">
              <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <h2 className="text-lg font-semibold text-zinc-100">銘柄別パフォーマンス</h2>
                <label className="flex items-center gap-2 text-sm text-zinc-400">
                  <span>並び替え</span>
                  <select
                    className="rounded-lg border border-white/20 bg-black/40 px-3 py-2 text-sm text-zinc-100 outline-none"
                    value={sortKey}
                    onChange={(e) => setSortKey(e.target.value as SortKey)}
                  >
                    <option value="totalPnl">累計損益（高い順）</option>
                    <option value="floating">未決済含み損益（高い順）</option>
                    <option value="totalProfit">Total Profit（高い順）</option>
                    <option value="totalLoss">Total Loss（大きい損失順）</option>
                    <option value="winRate">勝率（高い順）</option>
                    <option value="trades">取引回数（多い順）</option>
                    <option value="avgWin">平均利益（高い順）</option>
                    <option value="riskReward">リスクリワード比（高い順）</option>
                    <option value="symbol">銘柄名（A→Z）</option>
                  </select>
                </label>
              </div>

              <div className="space-y-3">
                {sortedSymbols.length === 0 ? (
                  <div className="rounded-xl border border-white/10 bg-black/20 px-3 py-8 text-center text-zinc-500">
                    この範囲の銘柄データはありません（約定が無いか、取得に失敗しました）。
                  </div>
                ) : (
                  sortedSymbols.map((row) => {
                    const ev = perSymbolExpectedValue(row);
                    return (
                      <article
                        key={row.symbol}
                        className="rounded-xl border border-white/10 bg-black/20 p-4"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h3 className="text-base font-semibold text-zinc-100">{row.symbol}</h3>
                          <p className={`text-lg font-bold tabular-nums ${toneByNumber(row.totalPnl)}`}>
                            ${formatUsd2(row.totalPnl)}
                          </p>
                        </div>
                        <div className="mt-3 grid gap-2 text-sm sm:grid-cols-2">
                          <p className="text-zinc-300">
                            実現損益: <span className={`tabular-nums font-semibold ${toneByNumber(row.realizedPnl)}`}>${formatUsd2(row.realizedPnl)}</span>
                          </p>
                          <p className="text-zinc-300">
                            含み損益: <span className={`tabular-nums font-semibold ${toneByNumber(row.floatingPnl)}`}>${formatUsd2(row.floatingPnl)}</span>
                          </p>
                          <p className="text-zinc-300">
                            勝率: <span className="tabular-nums font-semibold text-zinc-100">{formatPct1(row.winRate)}</span>{" "}
                            <span className="text-zinc-500">({row.winCount}/{row.tradeCount})</span>
                          </p>
                          <p className="text-zinc-300">
                            平均利益 vs 平均損失:{" "}
                            <span className="tabular-nums font-semibold text-emerald-300">
                              {row.avgWin !== null ? `$${formatUsd2(row.avgWin)}` : "$0.00"}
                            </span>{" "}
                            /{" "}
                            <span className="tabular-nums font-semibold text-rose-300">
                              {row.avgLoss !== null ? `$${formatUsd2(row.avgLoss)}` : "$0.00"}
                            </span>
                          </p>
                          <p className="text-zinc-300">
                            期待値 (EV): <span className={`tabular-nums font-semibold ${toneByNumber(ev)}`}>${formatUsd2(ev)}</span>
                          </p>
                          <p className="text-zinc-500">
                            Total Profit / Loss:{" "}
                            <span className="tabular-nums text-emerald-300">${formatUsd2(row.closedProfitSum)}</span>{" "}
                            /{" "}
                            <span className="tabular-nums text-rose-300">${formatUsd2(row.closedLossSum)}</span>
                          </p>
                        </div>
                      </article>
                    );
                  })
                )}
              </div>
            </section>
          </>
        ) : null}
      </div>
    </main>
  );
}
