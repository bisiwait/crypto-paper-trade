"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import useSWR from "swr";
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { EquityHistoryBook, EquityHistoryResponse } from "@/src/lib/equity-history";
import { formatBangkokDateTime } from "../lib/dashboard-datetime";

type ApiErrorBody = { ok: false; error: string };

function formatUsd(n: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(n);
}

function pnlTone(n: number): string {
  if (n > 0) return "text-emerald-300";
  if (n < 0) return "text-rose-300";
  return "text-zinc-300";
}

async function fetchEquityHistory(): Promise<EquityHistoryResponse> {
  const res = await fetch("/api/equity-history", { cache: "no-store" });
  const json = (await res.json()) as EquityHistoryResponse | ApiErrorBody;
  if (!res.ok || !("ok" in json) || json.ok === false) {
    const msg = "ok" in json && json.ok === false ? json.error : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return json;
}

function chartRows(book: EquityHistoryBook) {
  return book.points.map((p) => ({
    at: p.at,
    label: formatBangkokDateTime(new Date(p.at)),
    equity: p.equityUsd,
    cash: p.cashUsd,
  }));
}

function EquitySection({
  book,
  showCashLine,
}: {
  book: EquityHistoryBook;
  showCashLine: boolean;
}) {
  const rows = useMemo(() => chartRows(book), [book]);
  const yDomain: [number, number] = [0, 3000];

  return (
    <section className="rounded-2xl border border-white/10 bg-black/25 p-5 shadow-lg backdrop-blur-sm md:p-6">
      <p className="mb-3 rounded-lg border border-sky-500/20 bg-sky-950/30 px-3 py-2 text-sm text-sky-100/90">
        <strong className="text-sky-200">見方:</strong>{" "}
        <span className="text-sky-100">水色の「評価額」＝現金＋保有コイン（または両建て分）の合計</span>
        です。損益は右上の「初期比」と、点線の「初期 $2,000」から読みます。
        {showCashLine ? (
          <>
            {" "}
            紫の「現金」はウォレット残高だけ（コイン買いで下がっても、評価額はコイン分が足されて残ります）。
          </>
        ) : null}
      </p>

      <header className="mb-4 flex flex-col gap-2 border-b border-white/10 pb-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-xl font-bold text-zinc-50">{book.title}</h2>
          <p className="mt-1 text-sm text-zinc-400">{book.subtitle}</p>
        </div>
        <div className="text-right">
          <p className="text-xs uppercase tracking-wider text-zinc-500">評価額</p>
          <p className="text-2xl font-bold text-sky-100">{formatUsd(book.currentEquityUsd)}</p>
          <p className={`text-sm font-medium ${pnlTone(book.pnlVsInitialUsd)}`}>
            初期比 {book.pnlVsInitialUsd >= 0 ? "+" : ""}
            {formatUsd(book.pnlVsInitialUsd)}（{book.initialBalanceUsd} 起点）
          </p>
        </div>
      </header>

      <div className="h-72 w-full min-w-0 md:h-80">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={rows} margin={{ top: 8, right: 12, left: 4, bottom: 0 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.08)" />
            <XAxis
              dataKey="label"
              tick={{ fill: "#a1a1aa", fontSize: 10 }}
              interval="preserveStartEnd"
              minTickGap={28}
            />
            <YAxis
              domain={yDomain}
              tick={{ fill: "#a1a1aa", fontSize: 11 }}
              tickFormatter={(v) => `$${v}`}
              width={56}
            />
            <Tooltip
              contentStyle={{
                background: "rgba(15,23,42,0.95)",
                border: "1px solid rgba(255,255,255,0.15)",
                borderRadius: 8,
              }}
              labelStyle={{ color: "#e4e4e7" }}
              formatter={(value, name) => {
                const n = typeof value === "number" ? value : Number(value);
                const label = name === "equity" ? "評価額" : "現金";
                return [Number.isFinite(n) ? formatUsd(n) : "—", label];
              }}
            />
            <Legend
              formatter={(value) => (value === "equity" ? "評価額" : "現金")}
              wrapperStyle={{ fontSize: 12, color: "#d4d4d8" }}
            />
            <ReferenceLine
              y={book.initialBalanceUsd}
              stroke="rgba(56,189,248,0.55)"
              strokeDasharray="4 4"
              label={{ value: "初期", fill: "#7dd3fc", fontSize: 11, position: "insideTopRight" }}
            />
            <Line
              type="monotone"
              dataKey="equity"
              name="equity"
              stroke="#38bdf8"
              strokeWidth={2}
              dot={false}
              activeDot={{ r: 4 }}
            />
            {showCashLine ? (
              <Line
                type="monotone"
                dataKey="cash"
                name="cash"
                stroke="#a78bfa"
                strokeWidth={1.5}
                dot={false}
                strokeDasharray="5 3"
                opacity={0.85}
              />
            ) : null}
          </LineChart>
        </ResponsiveContainer>
      </div>

      <p className="mt-3 text-xs leading-relaxed text-zinc-500">{book.dataNote}</p>
      <p className="mt-1 text-xs text-zinc-600">データ点: {book.points.length} 件</p>
    </section>
  );
}

export default function EquityHistoryPage() {
  const [showCashLine, setShowCashLine] = useState(false);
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
            <label className="mt-3 flex cursor-pointer items-center gap-2 text-sm text-zinc-300">
              <input
                type="checkbox"
                className="rounded border-white/30"
                checked={showCashLine}
                onChange={(e) => setShowCashLine(e.target.checked)}
              />
              内訳として「現金」線も表示（評価額だけ見るときはオフ推奨）
            </label>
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
            </p>
            <EquitySection book={data.yieldTrend} showCashLine={showCashLine} />
            <EquitySection book={data.deltaNeutral} showCashLine={showCashLine} />
          </>
        ) : null}
      </div>
    </main>
  );
}
