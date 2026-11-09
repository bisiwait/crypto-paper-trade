"use client";

import Link from "next/link";
import useSWR from "swr";
import { EquityHistorySection } from "@/src/components/equity-history-section";
import { chartYAxisForBook } from "@/src/lib/equity-chart-axis";
import type { EquityHistoryResponse } from "@/src/lib/equity-history";
import { formatBangkokDateTime } from "../lib/dashboard-datetime";

type ApiErrorBody = { ok: false; error: string };

async function fetchEquityHistory(): Promise<EquityHistoryResponse> {
  const res = await fetch("/api/equity-history", { cache: "no-store" });
  const json = (await res.json()) as EquityHistoryResponse | ApiErrorBody;
  if (!res.ok || !("ok" in json) || json.ok === false) {
    const msg = "ok" in json && json.ok === false ? json.error : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return json;
}

export default function EquityHistoryPage() {
  const { data, error: swrError, isLoading } = useSWR("equity-history", fetchEquityHistory);
  const error = swrError instanceof Error ? swrError.message : swrError ? String(swrError) : null;

  return (
    <main className="min-h-screen bg-[radial-gradient(circle_at_top,_#1e293b,_#020617_45%)] p-6 text-zinc-100 md:p-10">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-8">
        <header className="flex flex-col gap-3 border-b border-white/10 pb-4 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="text-sm uppercase tracking-[0.2em] text-sky-300/90">Equity History</p>
            <h1 className="mt-1 text-2xl font-bold md:text-3xl">資産推移（試算別ペーパー）</h1>
            <p className="mt-2 max-w-2xl text-sm text-zinc-400">
              システムトレード（日足トレンド）とデルタニュートラルは、それぞれ初期 2,000 USD
              の別帳簿です。合算せず、下の2グラフで分けて表示しています。トップページの総資産とは別口座です。
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Link
              href="/"
              className="rounded-lg border border-white/20 bg-white/5 px-4 py-2 text-sm font-medium text-sky-200 transition hover:bg-white/10"
            >
              ← Dashboard
            </Link>
            <Link
              href="/analytics"
              className="rounded-lg border border-white/20 bg-white/5 px-4 py-2 text-sm font-medium text-zinc-200 transition hover:bg-white/10"
            >
              Analytics
            </Link>
          </div>
        </header>

        {error ? (
          <div className="rounded-xl border border-rose-500/40 bg-rose-950/50 px-4 py-3 text-sm text-rose-100">
            {error}
          </div>
        ) : null}

        {isLoading ? (
          <p className="text-sm text-zinc-400" aria-busy="true">
            読み込み中…
          </p>
        ) : null}

        {data ? (
          <>
            <p className="text-xs text-zinc-500">
              集計: {formatBangkokDateTime(new Date(data.asOf))}
              {data.baselineAt ? ` ・ 起点 ${formatBangkokDateTime(new Date(data.baselineAt))}` : null}
              {data.uiRevision ? (
                <span className="text-zinc-600">
                  {" "}
                  ・ グラフ UI: <code className="text-zinc-400">{data.uiRevision}</code>
                </span>
              ) : (
                <span className="text-amber-400/90">
                  {" "}
                  ・ グラフ UI: 未更新（ダッシュボードの再デプロイ待ち。下のデルタ欄に「縦軸 $1800–$2200」が無ければ古いビルドです）
                </span>
              )}
            </p>
            <EquityHistorySection
              book={data.yieldTrend}
              yAxis={chartYAxisForBook("yield_trend")}
              formatTimeLabel={formatBangkokDateTime}
            />
            <EquityHistorySection
              book={data.deltaNeutral}
              yAxis={chartYAxisForBook("delta_neutral")}
              formatTimeLabel={formatBangkokDateTime}
            />
          </>
        ) : null}
      </div>
    </main>
  );
}
